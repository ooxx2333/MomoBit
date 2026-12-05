// S2：SQLite Kernel —— 与 JSON Kernel 同一套原语契约（docs/phase22/S2_SQLITE_KERNEL_PLAN.md v4）
// 第二轮修复：复用 docs/phase2/schema.sql 的正式结构（meta/runtime_state/archives 带 fp）、
// COMMIT 失败统一 TXN_UNKNOWN、BEGIN 退避用 Atomics.wait 有界等待。
// R5：初始化改为复用 tools/lib/sqlite/init.mjs 的共享契约（四项 PRAGMA + 正式 schema + guard 触发器），
// 保留 40×100ms 并发首建重试、新增 10s 初始化总预算；BEGIN 结束后恢复契约 busy_timeout=5000。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseSync } from 'node:sqlite'
import { applyWritableContract } from '../sqlite/init.mjs'

export const OP_DEADLINE_MS = 4096
// 初始化（打开 + 契约 + schema + guard + namespace）的总预算：所有重试共享，绝不在每次重试时重置。
export const INIT_BUDGET_MS = 10000
// 并发首建语义（沿用 S2）：最多 40 次尝试、每次间隔 100ms，整体再受 INIT_BUDGET_MS 约束。
const INIT_ATTEMPTS = 40
const INIT_RETRY_MS = 100
const BUSY_ATTEMPT_MS = 100
const BACKOFF_MS = 50
const sleeper = new Int32Array(new SharedArrayBuffer(4))
const sleepSync = ms => { if (ms > 0) Atomics.wait(sleeper, 0, 0, ms) }

export class KernelError extends Error {
  constructor(code, message, info = {}) {
    super(message); this.name = 'KernelError'; this.code = code; this.info = info
  }
}

// 初始化期可重试的错误：SQLite 忙族；或 journal_mode 契约失败（库级持久设置，并发切换可能未生效却没抛忙）。
const isRetryableInitError = e => {
  if (!e) return false
  if (/SQLITE_BUSY|database is locked|SQLITE_LOCKED/i.test(String(e.message ?? e))) return true
  return e.code === 'PRAGMA_CONTRACT_FAILED' && e.pragma === 'journal_mode'
}

const initFailure = (stage, cause, { attempts = 0, elapsedMs = 0, causeCode } = {}) => new KernelError(
  'KERNEL_INIT_FAILED',
  `初始化失败（${stage}）：${String(cause?.message ?? cause ?? '')}`,
  {
    stage,
    attempts,
    elapsedMs: Math.round(elapsedMs),
    causeCode: causeCode ?? cause?.code ?? null,
    cause: String(cause?.message ?? cause ?? ''),
  },
)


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

  // 初始化预算从「打开数据库」开始计时；打开、契约重试、namespace 共享同一份预算。
  const initStartedAt = clock()
  const initElapsedMs = () => Math.max(0, Math.round(clock() - initStartedAt))
  let db
  try { db = new DatabaseSync(dbPath) }
  catch (e) { throw initFailure('open', e, { elapsedMs: initElapsedMs() }) }

  // 唯一初始化权威：共享契约负责四项 PRAGMA + 读回断言 + 正式 schema + guard 触发器。
  // 只对忙族重试（并发首建时 journal_mode=WAL 会立即 SQLITE_BUSY，busy_timeout 对它无效），
  // 确定性错误立即失败，不做无意义等待。namespace 是初始化期的另一次写，也纳入同一预算。
  const initWithRetry = () => {
    let attempts = 0
    let lastErr = null
    let stage = 'contract'
    for (;;) {
      const remaining = INIT_BUDGET_MS - initElapsedMs()
      if (attempts > 0 && (remaining <= 0 || attempts >= INIT_ATTEMPTS)) {
        const budgetExceeded = remaining <= 0
        throw initFailure(stage, lastErr, {
          attempts,
          elapsedMs: initElapsedMs(),
          causeCode: budgetExceeded ? 'INIT_BUDGET_EXCEEDED' : 'INIT_RETRY_EXHAUSTED',
        })
      }
      attempts++
      stage = 'contract'
      try {
        applyWritableContract(db)
        stage = 'namespace'
        db.prepare('INSERT OR IGNORE INTO namespace(fp, account, owner, created_at) VALUES(?, ?, ?, ?)')
          .run(fp, String(opts.account ?? ''), String(opts.owner ?? ''), Date.now())
        return attempts
      } catch (e) {
        lastErr = e
        if (!isRetryableInitError(e)) throw initFailure(stage, e, { attempts, elapsedMs: initElapsedMs() })
        const rem = INIT_BUDGET_MS - initElapsedMs()
        if (rem > 0 && attempts < INIT_ATTEMPTS) sleepSync(Math.max(1, Math.min(INIT_RETRY_MS, Math.floor(rem))))
      }
    }
  }
  initWithRetry()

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
    try {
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
    } finally {
      // 契约要求运行期 busy_timeout 恒为 5000：降级只发生在等锁期间，离开 begin 立即恢复。
      // finally 覆盖成功 / deadline 耗尽 / 抛错三条路径，避免首次事务后连接永久停在 ≤100ms。
      try { db.exec('PRAGMA busy_timeout = 5000') } catch { /* 连接已关闭等场景忽略 */ }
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
      const deadline = clock() + OP_DEADLINE_MS
      const release = await gate.acquire(deadline)
      try {
        begin(deadline, 'checkpoint')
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
      const deadline = clock() + OP_DEADLINE_MS
      const release = await gate.acquire(deadline)
      try {
        const events = Array.isArray(payload?.events) ? payload.events : []
        const at = Date.now()
        const file = path.join(archiveDir, `${name}.json`)
        fs.writeFileSync(file, JSON.stringify(payload) + '\n', { mode: 0o600 })
        const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
        // 与 store.mjs 的正式归档协议对齐（同一组表、同一套状态），并保证崩溃后可 repair
        // 注意：文件写入仍在事务之前（R5 不改该语义）
        begin(deadline, 'archive')
        try {
          db.prepare(`INSERT INTO archives(name, fp, status, expected_count, indexed_count, path, created_at, updated_at)
            VALUES(?, ?, 'prepared', ?, 0, ?, ?, ?)`)
            .run(name, fp, events.length, file, at, at)
          db.prepare("UPDATE archives SET status = 'file_written', digest = ?, updated_at = ? WHERE name = ? AND fp = ?")
            .run(digest, at, name, fp)
          for (const ev of events) {
            const hash = crypto.createHash('sha256').update(JSON.stringify(ev)).digest('hex')
            const eid = String(ev?.id ?? hash.slice(0, 32))
            db.prepare('INSERT OR REPLACE INTO archive_items(archive_name, fp, event_id, event_hash, active) VALUES(?, ?, ?, ?, 1)')
              .run(name, fp, eid, hash)
            db.prepare('INSERT OR REPLACE INTO archive_events(id, fp, at, seq, kind, text, title, archive_name, hash) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .run(eid, fp, Number(ev?.at ?? at), ev?.seq ?? null, String(ev?.kind ?? 'unknown'), String(ev?.text ?? ''), ev?.title ?? null, name, hash)
          }
          db.prepare("UPDATE archives SET status = 'indexed', indexed_count = ?, updated_at = ? WHERE name = ?")
            .run(events.length, at, name)
          db.prepare("UPDATE archives SET status = 'completed', count = ?, completed_at = ?, updated_at = ? WHERE name = ?")
            .run(events.length, at, at, name)
          commitOrUnknown('archive')
        } catch (e) {
          if (e?.code !== 'TXN_UNKNOWN') rollbackQuiet()
          throw e
        }
        return { file, digest, count: events.length }
      } finally { release() }
    },
    archiveRead: async name => {
      const release = await gate.acquire(clock() + OP_DEADLINE_MS)
      try {
        const row = db.prepare('SELECT path, digest, status FROM archives WHERE name = ? AND fp = ?').get(name, fp)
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
