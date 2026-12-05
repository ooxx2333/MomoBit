// S2：SQLite Kernel —— 与 JSON Kernel 同一套原语契约（实现见 docs/phase22/S2_SQLITE_KERNEL_PLAN.md）
//
// 关键点：
// 1) 所有数据库访问都经 ConnectionGate，超出「操作总 deadline」（单调时钟）即抛 MEMORY_DB_BUSY；
// 2) gate 队列可取消：超时节点彻底失效，不会在之后补执行；
// 3) 重入只认 AsyncLocalStorage 的当前事务上下文，绝不用全局布尔；
// 4) checkpoint 是唯一权威（meta['kernel.checkpoint']），runtime_state 只是投影；
// 5) 投影失败允许 COMMIT；checkpoint 失败必须 ROLLBACK。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseSync } from 'node:sqlite'

export const OP_DEADLINE_MS = 4096
const BUSY_ATTEMPT_MS = 100
const BACKOFF_MS = 50

export class KernelError extends Error {
  constructor(code, message, info = {}) {
    super(message)
    this.name = 'KernelError'
    this.code = code
    this.info = info
  }
}

const digestOf = state => crypto.createHash('sha256').update(JSON.stringify(state)).digest('hex')

class Gate {
  constructor(clock) {
    this.clock = clock
    this.tailing = Promise.resolve()
    this.queue = []
    this.held = null
  }

  // 返回 release()；超时节点从队列移除并 reject，绝不延后执行
  acquire(deadline, stage = 'gate') {
    const remaining = deadline - this.clock()
    if (remaining <= 0) {
      return Promise.reject(new KernelError('MEMORY_DB_BUSY', '等待连接超时', { stage, attempts: 0, elapsedMs: 0 }))
    }
    const node = { cancelled: false, timer: null, resolve: null, reject: null }
    const p = new Promise((resolve, reject) => { node.resolve = resolve; node.reject = reject })
    node.timer = setTimeout(() => {
      if (node.cancelled) return
      node.cancelled = true
      this.queue = this.queue.filter(n => n !== node)
      node.reject(new KernelError('MEMORY_DB_BUSY', '等待连接超时（排队已取消）', {
        stage, attempts: 0, elapsedMs: this.clock() - (deadline - OP_DEADLINE_MS),
      }))
    }, remaining)
    this.queue.push(node)
    this._drain()
    return p.then(release => {
      clearTimeout(node.timer)
      return release
    })
  }

  _drain() {
    if (this.held) return
    const node = this.queue.shift()
    if (!node) return
    if (node.cancelled) { this._drain(); return }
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
  // 并发建库：多个进程同时首次打开时会撞 database is locked，重试到 deadline
  const ddl = `
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS runtime_state (fp TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (fp, key));
    CREATE TABLE IF NOT EXISTS archives (name TEXT PRIMARY KEY, file TEXT NOT NULL, digest TEXT NOT NULL, count INTEGER NOT NULL, created_at INTEGER NOT NULL);
  `
  {
    const sleeper = new Int32Array(new SharedArrayBuffer(4))
    let lastErr = null
    for (let i = 0; i < 40; i++) {
      try { db.exec(ddl); lastErr = null; break }
      catch (e) { lastErr = e; Atomics.wait(sleeper, 0, 0, 100) }
    }
    if (lastErr) throw lastErr
  }
  const gate = new Gate(clock)
  const stmt = sql => db.prepare(sql)
  const initial = () => JSON.parse(JSON.stringify(opts.initialState ?? { events: [], memories: [], settings: {} }))
  const readCheckpoint = () => {
    const row = stmt('SELECT value FROM meta WHERE key = ?').get('kernel.checkpoint')
    if (!row) return null
    const payload = JSON.parse(row.value)
    if (digestOf(payload.state) !== payload.digest) throw new KernelError('CHECKPOINT_DIGEST_MISMATCH', 'checkpoint 摘要不一致')
    return payload
  }
  const writeCheckpoint = state => {
    const at = Date.now()
    stmt('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('kernel.checkpoint', JSON.stringify({ state, digest: digestOf(state), account: opts.account ?? null, owner: opts.owner ?? null, at }))
    return at
  }
  const writeProjection = state => {
    const tx = db.prepare('INSERT INTO runtime_state(fp, key, value) VALUES(?, ?, ?) ON CONFLICT(fp, key) DO UPDATE SET value = excluded.value')
    for (const [k, v] of Object.entries(state)) tx.run(fp, `state.${k}`, JSON.stringify(v))
  }
  const begin = (deadline, stage) => {
    let attempts = 0
    for (;;) {
      const remaining = deadline - clock()
      if (remaining <= 0) throw new KernelError('MEMORY_DB_BUSY', '获取写锁超时', { stage, attempts, elapsedMs: OP_DEADLINE_MS })
      try { db.exec(`PRAGMA busy_timeout = ${Math.max(1, Math.min(BUSY_ATTEMPT_MS, Math.floor(remaining)))}`) } catch { /* 只读库上 pragma 可能失败 */ }
      try { db.exec('BEGIN IMMEDIATE'); return attempts }
      catch (e) {
        if (!/SQLITE_BUSY|database is locked/i.test(String(e?.message))) throw e
        attempts++
        const wait = Math.max(0, Math.min(BACKOFF_MS, deadline - clock()))
        if (wait <= 0) throw new KernelError('MEMORY_DB_BUSY', '获取写锁超时', { stage, attempts, elapsedMs: OP_DEADLINE_MS })
      }
    }
  }
  const rollbackQuiet = () => { try { db.exec('ROLLBACK') } catch { /* 无活动事务 */ } }

  return {
    read: async () => {
      const deadline = clock() + OP_DEADLINE_MS
      const release = await gate.acquire(deadline, 'gate')
      try {
        const cp = readCheckpoint()
        return cp ? cp.state : initial()
      } finally { release() }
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
          db.exec('COMMIT')
          committed = true
          if (hooks.afterCommit) await hooks.afterCommit(state)
          return { state, projectionError }
        })
      } catch (e) {
        if (!committed) rollbackQuiet()
        throw e
      } finally { release() }
    },
    lock: async () => {
      const deadline = clock() + OP_DEADLINE_MS
      const ctx = als.getStore()
      if (ctx && ctx.fp === fp) return { acquired: true, release: async () => {} } // 事务内重入：no-op
      const release = await gate.acquire(deadline)
      try { begin(deadline, 'begin') } catch (e) { release(); throw e }
      let done = false
      return {
        acquired: true,
        release: async () => {
          if (done) return
          done = true
          try { db.exec('COMMIT') } catch { rollbackQuiet() } finally { release() }
        },
      }
    },
    checkpoint: async state => {
      const deadline = clock() + OP_DEADLINE_MS
      const release = await gate.acquire(deadline)
      try {
        db.exec('BEGIN IMMEDIATE')
        writeCheckpoint(state)
        db.exec('COMMIT')
        return state
      } catch (e) { rollbackQuiet(); throw e } finally { release() }
    },
    project: async state => {
      const deadline = clock() + OP_DEADLINE_MS
      const release = await gate.acquire(deadline)
      try { writeProjection(state) } finally { release() }
    },
    archiveWrite: async (name, payload) => {
      const deadline = clock() + OP_DEADLINE_MS
      const release = await gate.acquire(deadline)
      try {
        const file = path.join(archiveDir, `${name}.json`)
        const body = JSON.stringify(payload) + '\n'
        fs.writeFileSync(file, body, { mode: 0o600 })
        const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
        const count = Array.isArray(payload?.events) ? payload.events.length : 0
        stmt('INSERT INTO archives(name, file, digest, count, created_at) VALUES(?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET file = excluded.file, digest = excluded.digest, count = excluded.count')
          .run(name, file, digest, count, Date.now())
        return { file, digest, count }
      } finally { release() }
    },
    archiveRead: async name => {
      const deadline = clock() + OP_DEADLINE_MS
      const release = await gate.acquire(deadline)
      try {
        const row = stmt('SELECT file, digest FROM archives WHERE name = ?').get(name)
        if (!row) throw new KernelError('ARCHIVE_NOT_FOUND', `归档不存在：${name}`)
        const bytes = fs.readFileSync(row.file)
        const digest = crypto.createHash('sha256').update(bytes).digest('hex')
        if (digest !== row.digest) throw new KernelError('ARCHIVE_DIGEST_MISMATCH', `归档摘要不一致：${name}`)
        return JSON.parse(bytes.toString('utf8'))
      } finally { release() }
    },
    meta: () => ({ dir, db: dbPath, archiveDir }),
    close: () => { try { db.close() } catch { /* 已关闭 */ } },
    _raw: db,
  }
}

export { digestOf }
