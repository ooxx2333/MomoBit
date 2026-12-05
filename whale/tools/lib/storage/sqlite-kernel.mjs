// S2：SQLite Kernel —— 与 JSON Kernel 同一套原语契约（docs/phase22/S2_SQLITE_KERNEL_PLAN.md v4）
// 第二轮修复：复用 docs/phase2/schema.sql 的正式结构（meta/runtime_state/archives 带 fp）、
// COMMIT 失败统一 TXN_UNKNOWN、BEGIN 退避用 Atomics.wait 有界等待。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

export const OP_DEADLINE_MS = 4096
const BUSY_ATTEMPT_MS = 100
const BACKOFF_MS = 50
const sleeper = new Int32Array(new SharedArrayBuffer(4))
const sleepSync = ms => { if (ms > 0) Atomics.wait(sleeper, 0, 0, ms) }

export class KernelError extends Error {
  constructor(code, message, info = {}) {
    super(message); this.name = 'KernelError'; this.code = code; this.info = info
  }
}

export const digestOf = state => crypto.createHash('sha256').update(JSON.stringify(state)).digest('hex')

class Gate {
  constructor(clock) { this.clock = clock; this.queue = []; this.held = null }
  acquire(deadline, stage = 'gate') {
    const remaining = deadline - this.clock()
    if (remaining <= 0) return Promise.reject(new KernelError('MEMORY_DB_BUSY', '等待连接超时', { stage, attempts: 0, elapsedMs: OP_DEADLINE_MS }))
    const node = { cancelled: false, timer: null }
    const p = new Promise((resolve, reject) => {
      node.resolve = resolve
      node.timer = setTimeout(() => {
        if (node.cancelled) return
        node.cancelled = true
        this.queue = this.queue.filter(n => n !== node)
        reject(new KernelError('MEMORY_DB_BUSY', '等待连接超时（排队已取消）', { stage, attempts: 0, elapsedMs: OP_DEADLINE_MS }))
      }, remaining)
    })
    this.queue.push(node)
    this._drain()
    return p
  }
  _drain() {
    if (this.held) return
    let node = this.queue.shift()
    while (node && node.cancelled) node = this.queue.shift()
    if (!node) return
    clearTimeout(node.timer)
    this.held = node
    let released = false
    node.resolve(() => {
      if (released) return
      released = true
      this.held = null
      this._drain()
    })
  }
}

const SCHEMA_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../docs/phase2/schema.sql')

export function createSqliteKernel(opts = {}) {
  const dir = opts.dir
  const clock = opts.clock || (() => performance.now())
  const fp = String(opts.fp || 'default')
  const als = new AsyncLocalStorage()
  if (!dir) throw new KernelError('KERNEL_OPTIONS', '缺少 dir')
  fs.mkdirSync(dir, { recursive: true })
  const dbPath = path.join(dir, 'momo.sqlite')
  const archiveDir = path.join(dir, 'archives')
  fs.mkdirSync(archiveDir, { recursive: true })

  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA busy_timeout = 5000')
  // 正式 schema（docs/phase2/schema.sql）——不复制 DDL；并发首建时重试
  {
    const ddl = fs.readFileSync(SCHEMA_FILE, 'utf8')
    let lastErr = null
    for (let i = 0; i < 40; i++) {
      try { db.exec(ddl); lastErr = null; break }
      catch (e) { lastErr = e; sleepSync(100) }
    }
    if (lastErr) throw lastErr
  }
  db.prepare('INSERT OR IGNORE INTO namespace(fp, account, owner, created_at) VALUES(?, ?, ?, ?)')
    .run(fp, String(opts.account ?? ''), String(opts.owner ?? ''), Date.now())

  const gate = new Gate(clock)
  const initial = () => JSON.parse(JSON.stringify(opts.initialState ?? { events: [], memories: [], settings: {} }))
  const metaStmt = db.prepare('INSERT INTO meta(fp, key, value) VALUES(?, ?, ?) ON CONFLICT(fp, key) DO UPDATE SET value = excluded.value')
  const metaGet = db.prepare('SELECT value FROM meta WHERE fp = ? AND key = ?')
  const projStmt = db.prepare('INSERT INTO runtime_state(fp, key, value, digest, updated_at) VALUES(?, ?, ?, ?, ?) ON CONFLICT(fp, key) DO UPDATE SET value = excluded.value, digest = excluded.digest, updated_at = excluded.updated_at')

  const readCheckpoint = () => {
    const row = metaGet.get(fp, 'kernel.checkpoint')
    if (!row) return null
    const payload = JSON.parse(row.value)
    if (digestOf(payload.state) !== payload.digest) throw new KernelError('CHECKPOINT_DIGEST_MISMATCH', 'checkpoint 摘要不一致')
    return payload
  }
  const writeCheckpoint = state => {
    metaStmt.run(fp, 'kernel.checkpoint', JSON.stringify({ state, digest: digestOf(state), account: opts.account ?? null, owner: opts.owner ?? null, at: Date.now() }))
  }
  const writeProjection = state => {
    const at = Date.now()
    for (const [k, v] of Object.entries(state)) {
      const value = JSON.stringify(v)
      projStmt.run(fp, `state.${k}`, value, crypto.createHash('sha256').update(value).digest('hex'), at)
    }
  }
  const rollbackQuiet = () => { try { db.exec('ROLLBACK') } catch { /* 无活动事务 */ } }
  const commitOrUnknown = stage => {
    try { db.exec('COMMIT') }
    catch (e) {
      const err = new KernelError('TXN_UNKNOWN', '事务提交结果不确定', { stage, cause: String(e?.message || e) })
      rollbackQuiet()
      throw err
    }
  }
  const begin = (deadline, stage) => {
    let attempts = 0
    for (;;) {
      const remaining = deadline - clock()
      if (remaining <= 0) throw new KernelError('MEMORY_DB_BUSY', '获取写锁超时', { stage, attempts, elapsedMs: OP_DEADLINE_MS })
      try { db.exec(`PRAGMA busy_timeout = ${Math.max(1, Math.min(BUSY_ATTEMPT_MS, Math.floor(remaining)))}`) } catch { /* 只读场景忽略 */ }
      try { db.exec('BEGIN IMMEDIATE'); return attempts }
      catch (e) {
        if (!/SQLITE_BUSY|database is locked|SQLITE_LOCKED/i.test(String(e?.message))) throw e
        attempts++
        const wait = Math.max(0, Math.min(BACKOFF_MS, deadline - clock()))
        if (wait <= 0) throw new KernelError('MEMORY_DB_BUSY', '获取写锁超时', { stage, attempts, elapsedMs: OP_DEADLINE_MS })
        sleepSync(wait) // 有界退避：不忙循环，且不越过 deadline
      }
    }
  }

  return {
    read: async () => {
      const release = await gate.acquire(clock() + OP_DEADLINE_MS, 'gate')
      try { const cp = readCheckpoint(); return cp ? cp.state : initial() } finally { release() }
    },
    tx: async (mutator, hooks = {}) => {
      const deadline = clock() + OP_DEADLINE_MS
      const release = await gate.acquire(deadline)
      let committed = false
      try {
        begin(deadline, 'begin')
        return await als.run({ txId: crypto.randomUUID(), fp }, async () => {
          const cp = readCheckpoint()
          const state = cp ? cp.state : initial()
          const ret = mutator(state)
          if (ret && typeof ret.then === 'function') throw new KernelError('TX_ASYNC_CALLBACK', 'mutator 必须同步')
          if (hooks.afterMutate) await hooks.afterMutate(state)
          writeCheckpoint(state)
          let projectionError = null
          try { writeProjection(state) } catch (e) { projectionError = e }
          commitOrUnknown('commit')
          committed = true
          if (hooks.afterCommit) await hooks.afterCommit(state)
          return { state, projectionError }
        })
      } catch (e) {
        if (!committed && e?.code !== 'TXN_UNKNOWN') rollbackQuiet()
        throw e
      } finally { release() }
    },
    lock: async () => {
      const deadline = clock() + OP_DEADLINE_MS
      const ctx = als.getStore()
      if (ctx && ctx.fp === fp) return { acquired: true, release: async () => {} }
      const release = await gate.acquire(deadline)
      try { begin(deadline, 'begin') } catch (e) { release(); throw e }
      let done = false
      return {
        acquired: true,
        release: async () => {
          if (done) return
          done = true
          try { commitOrUnknown('lease-release') }
          finally { release() }
        },
      }
    },
    checkpoint: async state => {
      const release = await gate.acquire(clock() + OP_DEADLINE_MS)
      try {
        db.exec('BEGIN IMMEDIATE')
        writeCheckpoint(state)
        commitOrUnknown('commit')
        return state
      } catch (e) {
        if (e?.code !== 'TXN_UNKNOWN') rollbackQuiet()
        throw e
      } finally { release() }
    },
    project: async state => {
      const release = await gate.acquire(clock() + OP_DEADLINE_MS)
      try { writeProjection(state) } finally { release() }
    },
    archiveWrite: async (name, payload) => {
      const release = await gate.acquire(clock() + OP_DEADLINE_MS)
      try {
        const file = path.join(archiveDir, `${name}.json`)
        fs.writeFileSync(file, JSON.stringify(payload) + '\n', { mode: 0o600 })
        const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
        const count = Array.isArray(payload?.events) ? payload.events.length : 0
        const at = Date.now()
        db.prepare(`INSERT INTO archives(name, fp, status, expected_count, indexed_count, count, digest, path, created_at, updated_at, completed_at)
          VALUES(?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(name) DO UPDATE SET status = excluded.status, expected_count = excluded.expected_count,
            indexed_count = excluded.indexed_count, count = excluded.count, digest = excluded.digest, path = excluded.path,
            updated_at = excluded.updated_at, completed_at = excluded.completed_at`)
          .run(name, fp, count, count, count, digest, file, at, at, at)
        return { file, digest, count }
      } finally { release() }
    },
    archiveRead: async name => {
      const release = await gate.acquire(clock() + OP_DEADLINE_MS)
      try {
        const row = db.prepare('SELECT path, digest FROM archives WHERE name = ?').get(name)
        if (!row) throw new KernelError('ARCHIVE_NOT_FOUND', `归档不存在：${name}`)
        const bytes = fs.readFileSync(row.path)
        if (crypto.createHash('sha256').update(bytes).digest('hex') !== row.digest) {
          throw new KernelError('ARCHIVE_DIGEST_MISMATCH', `归档摘要不一致：${name}`)
        }
        return JSON.parse(bytes.toString('utf8'))
      } finally { release() }
    },
    meta: () => ({ dir, db: dbPath, archiveDir, fp }),
    close: () => { try { db.close() } catch { /* 已关闭 */ } },
    _raw: db,
  }
}
