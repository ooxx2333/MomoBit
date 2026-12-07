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
import { applyWritableContract, migrateArchiveId, archiveAbsPath, archiveRelPath, archiveRootFor } from '../sqlite/init.mjs'
import { resolveEventHash } from '../sqlite/hash.mjs'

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
        stage = 'migration'
        migrateArchiveId(db)
        return attempts
      } catch (e) {
        lastErr = e
        if (!isRetryableInitError(e)) {
          // 确定性失败：migration 的 §6 承诺是 ROLLBACK + close；contract/namespace 的句柄泄漏是已知遗留（L-A1）。
          if (stage === 'migration') { try { db.close() } catch { /* 已关闭 */ } }
          throw initFailure(stage, e, { attempts, elapsedMs: initElapsedMs(), causeCode: e.code ?? null })
        }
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
  let poisoned = false
  const assertNotPoisoned = () => {
    if (poisoned) throw new KernelError('KERNEL_POISONED', '连接已污染：事务状态不确定，已关闭；请用新 kernel 对账/重试', { poisoned: true })
  }
  // 返回 {ok, clean}：ok 才表示回滚真正成功；clean 只表示 SQLite 明确回答“当前没有活动事务”。
  const rollbackOutcome = () => {
    try { db.exec('ROLLBACK'); return { ok: true, clean: false } }
    catch (e) {
      return { ok: false, clean: /no transaction is active/i.test(String(e?.message ?? e)) }
    }
  }
  /** 只读新连接对账；绝不修复、绝不写。archiveId 缺失或读不了 → unknown。 */
  const reconcileArchive = archiveId => {
    if (!archiveId) return { state: 'unknown', reason: 'no_archive_id' }
    let ro = null
    try {
      ro = new DatabaseSync(dbPath, { readOnly: true })
      const rows = ro.prepare("SELECT name, status, expected_count, ids_digest FROM archives WHERE fp = ? AND archive_id = ? AND status <> 'failed' ORDER BY created_at DESC").all(fp, archiveId)
      if (rows.length === 0) {
        const any = ro.prepare('SELECT count(*) AS n FROM archives WHERE fp = ? AND archive_id = ?').get(fp, archiveId)
        return any.n > 0 ? { state: 'absent', reason: 'failed' } : { state: 'absent', reason: 'no_row' }
      }
      if (rows.length > 1) return { state: 'corrupt', reason: 'multiple_rows' }
      const row = rows[0]
      const ids = ro.prepare('SELECT event_id FROM archive_items WHERE archive_name = ?').all(row.name).map(r => r.event_id)
      const sorted = ids.map(String).sort()
      const digest = crypto.createHash('sha256').update(sorted.join('\n')).digest('hex')
      if (row.expected_count === sorted.length && row.ids_digest === digest) {
        return { state: 'committed', name: row.name, status: row.status }
      }
      return { state: 'corrupt', reason: 'digest_or_count_mismatch' }
    } catch (e) {
      return { state: 'unknown', reason: String(e?.message ?? e) }
    } finally { try { ro?.close() } catch { /* 已关闭 */ } }
  }
  /** 仅 archivePrepare 使用：COMMIT 失败时对账，而不是盲抛 TXN_UNKNOWN。 */
  const commitOrUnknownDetailed = (stage, archiveId) => {
    try { db.exec('COMMIT'); return { committed: true, reconcile: 'committed', rolledBack: false, poisoned: false } }
    catch (e) {
      const rb = rollbackOutcome()
      // 只有“回滚失败且不是 no transaction”才说明连接脏；成功的 ROLLBACK 是干净可重试的。
      const poisonedNow = !rb.ok && !rb.clean
      if (poisonedNow) {
        poisoned = true
        try { db.close() } catch { /* 已关闭 */ }
      }
      // 无论回滚是否成功，都必须只读对账：COMMIT 可能已经落盘。
      const rec = reconcileArchive(archiveId)
      if (rec.state === 'committed') {
        return { committed: true, reconcile: 'committed', rolledBack: rb.ok, poisoned: poisonedNow }
      }
      throw new KernelError('TXN_UNKNOWN', '事务提交结果不确定（prepare）', {
        stage, cause: String(e?.message ?? e), reconcile: rec.state, reason: rec.reason ?? null,
        archiveId, rolledBack: rb.ok, poisoned: poisonedNow,
      })
    }
  }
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

  const inspectFile = absPath => {
    let st
    try { st = fs.statSync(absPath) } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { fileExists: false, fileBytes: null, fileDigest: null }
      return { error: e.code ?? 'STAT_FAILED', message: String(e?.message ?? e) }
    }
    if (st.isDirectory()) return { error: 'EISDIR', message: `是目录而不是归档文件：${absPath}` }
    if (!st.isFile()) return { error: 'ENOTFILE', message: `不是普通文件：${absPath}` }
    try {
      const bytes = fs.readFileSync(absPath)
      return { fileExists: true, fileBytes: bytes.length, fileDigest: crypto.createHash('sha256').update(bytes).digest('hex') }
    } catch (e) { return { error: e.code ?? 'READ_FAILED', message: String(e?.message ?? e) } }
  }
  const idsDigestOf = ids => crypto.createHash('sha256').update([...ids].map(String).sort().join('\n')).digest('hex')
  const archiveRowsFor = archiveId => db.prepare("SELECT * FROM archives WHERE fp = ? AND archive_id = ? ORDER BY CASE status WHEN 'failed' THEN 2 ELSE 1 END, created_at").all(fp, archiveId)
  const itemsOf = name => db.prepare('SELECT event_id, event_hash, active FROM archive_items WHERE archive_name = ?').all(name)
  const attemptOf = archiveId => archiveId
    ? Number(db.prepare('SELECT count(*) AS n FROM archives WHERE fp = ? AND archive_id = ?').get(fp, archiveId).n)
    : 1
  const newArchiveName = () => `arc-${crypto.randomBytes(4).toString('hex')}-${crypto.randomBytes(8).toString('hex')}`
  const takenName = (name, relPath) => Boolean(
    db.prepare('SELECT 1 AS ok FROM archives WHERE name = ?').get(name)
    || db.prepare('SELECT 1 AS ok FROM archives WHERE fp = ? AND path = ?').get(fp, relPath),
  )

  return {
    read: async () => {
      assertNotPoisoned()
      const release = await gate.acquire(clock() + OP_DEADLINE_MS, 'gate')
      try { const cp = readCheckpoint(); return cp ? cp.state : initial() } finally { release() }
    },
    tx: async (mutator, hooks = {}) => {
      assertNotPoisoned()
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
      assertNotPoisoned()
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
      assertNotPoisoned()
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
      assertNotPoisoned()
      const release = await gate.acquire(clock() + OP_DEADLINE_MS)
      try { writeProjection(state) } finally { release() }
    },
    archiveWrite: async (name, payload) => {
      assertNotPoisoned()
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
    archivePrepare: async ({ name, archiveId, ids, now } = {}) => {
      assertNotPoisoned()
      let explicitName = null
      if (name != null) {
        explicitName = String(name).replace(/\.json$/, '')
        try { archiveRelPath(explicitName) } catch (e) { throw new KernelError('ARCHIVE_NAME_INVALID', e.message, { name: String(name) }) }
      }
      const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
      const deadline = clock() + OP_DEADLINE_MS
      const release = await gate.acquire(deadline, 'gate')
      let committed = false
      try {
        begin(deadline, 'archive-prepare')
        // 五类输入校验必须在 BEGIN IMMEDIATE 之后：失败时由下面的统一 catch 完整回滚，
        // 并保留 info.stage/causeCode 作为公共错误契约（设计 §3.3 / TA-INPUT-1…5）。
        if (!Array.isArray(ids) || ids.length === 0) {
          throw new KernelError('ARCHIVE_EMPTY', '归档必须包含至少 1 个事件', { stage: 'archive-prepare' })
        }
        const normIds = ids.map(String)
        if (new Set(normIds).size !== normIds.length) {
          throw new KernelError('ARCHIVE_IDS_DUPLICATE', '归档 ids 有重复', { ids: normIds, stage: 'archive-prepare' })
        }
        if (archiveId != null && !/^arcid-[0-9a-f-]{36}$/.test(String(archiveId))) {
          throw new KernelError('ARCHIVE_ID_INVALID', `archiveId 不合法：${archiveId}`, { archiveId: String(archiveId), stage: 'archive-prepare' })
        }
        const idsDigest = idsDigestOf(normIds)
        let aid = archiveId ? String(archiveId) : null
        let rows = []
        if (!aid) {
          const fpRows = db.prepare("SELECT * FROM archives WHERE fp = ? AND archive_id IS NOT NULL AND status <> 'failed' AND ids_digest = ? AND expected_count = ?")
            .all(fp, idsDigest, normIds.length)
          if (fpRows.length > 1) throw new KernelError('ARCHIVE_ID_AMBIGUOUS', '指纹命中多条未失败归档', { count: fpRows.length })
          if (fpRows.length === 1) { aid = fpRows[0].archive_id; rows = archiveRowsFor(aid) }
        } else rows = archiveRowsFor(aid)
        aid = aid ?? `arcid-${crypto.randomUUID()}`

        const active = rows.filter(r => r.status !== 'failed')
        if (active.length > 0) {
          if (active.length > 1) throw new KernelError('ARCHIVE_ID_AMBIGUOUS', '同一 archiveId 有多条未失败归档', { archiveId: aid, count: active.length })
          const row = active[0]
          if (explicitName !== null && row.name !== explicitName) {
            throw new KernelError('ARCHIVE_ID_CONFLICT', 'archiveId 已属于其它 name', { archiveId: aid, existing: row.name, incoming: explicitName })
          }
          const items = itemsOf(row.name)
          const visible = row.status === 'completed' ? items : items.filter(i => i.active === 1)
          const set = new Set(visible.map(i => String(i.event_id)))
          const same = set.size === normIds.length && normIds.every(id => set.has(id))
          if (!same || row.expected_count !== normIds.length || row.ids_digest !== idsDigest) {
            throw new KernelError('ARCHIVE_ID_CONFLICT', 'archiveId 命中但清单/计数/digest 不一致', { archiveId: aid, name: row.name })
          }
          const recoveredAttempt = attemptOf(aid)
          commitOrUnknownDetailed('prepare-recovered', aid)
          committed = true
          return {
            name: row.name, archiveId: aid, status: row.status, expectedCount: row.expected_count,
            indexedCount: row.indexed_count, path: row.path, idsDigest: row.ids_digest,
            attempt: recoveredAttempt, recovered: true,
          }
        }

        for (const row of rows) {
          if (row.status !== 'failed') continue
          if (row.ids_digest && row.ids_digest !== idsDigest) {
            throw new KernelError('ARCHIVE_ID_CONFLICT', 'failed 旧行 ids_digest 不一致', { archiveId: aid, name: row.name })
          }
          if (row.expected_count !== normIds.length) {
            throw new KernelError('ARCHIVE_ID_CONFLICT', 'failed 旧行 expected_count 不一致', { archiveId: aid, name: row.name })
          }
          // 旧 failed 清单必须让位：否则新 attempt 插入同 event_id 会撞 claim 部分唯一索引。
          db.prepare('UPDATE archive_items SET active = 0 WHERE archive_name = ?').run(row.name)
        }

        // 设计 Q3：同一 archive_id 只要存在 failed 行，显式 name 必须让位给新生成的 name；
        // 否则会撞旧 failed 行的 name，failed 重试永远无法创建新 attempt。
        const failedRows = rows.filter(r => r.status === 'failed')
        let finalName = failedRows.length > 0 ? null : explicitName
        if (!finalName) {
          do { finalName = newArchiveName() } while (takenName(finalName, archiveRelPath(finalName)))
        } else if (takenName(finalName, archiveRelPath(finalName))) {
          throw new KernelError('ARCHIVE_NAME_TAKEN', `归档名已被占用：${finalName}`, { name: finalName })
        }
        const relPath = archiveRelPath(finalName)
        const attempt = rows.length + 1
        // 事件在事务内读取并逐条校验：stored hash 必须与内容一致，at 必须可用，事件不能被其它归档 claim。
        const evStmt = db.prepare('SELECT * FROM events WHERE fp = ? AND id = ?')
        const claimStmt = db.prepare('SELECT archive_name FROM archive_items WHERE event_id = ? AND active = 1 AND archive_name <> ?')
        const events = []
        for (const id of normIds) {
          const ev = evStmt.get(fp, id)
          if (!ev) throw new KernelError('ARCHIVE_EVENT_MISSING', `事件不存在：${id}`, { eventId: id, stage: 'event' })
          const eventAt = Number(ev.at)
          if (ev.at == null || !Number.isFinite(eventAt)) {
            throw new KernelError('ARCHIVE_EVENT_INVALID', `事件时间不合法：${id}`, {
              eventId: id, stage: 'event', causeCode: 'EVENT_AT_INVALID',
            })
          }
          let resolved
          try { resolved = resolveEventHash(ev) }
          catch (err) {
            if (err?.code === 'HASH_MISMATCH') {
              throw new KernelError('ARCHIVE_HASH_MISMATCH', `事件 hash 与内容不一致：${id}`, {
                eventId: id, stage: 'event', causeCode: 'HASH_MISMATCH',
              })
            }
            throw new KernelError('ARCHIVE_EVENT_INVALID', `事件内容无法规范化：${id}`, {
              eventId: id, stage: 'event', causeCode: err?.code ?? null, cause: String(err?.message ?? err),
            })
          }
          const claimed = claimStmt.get(String(id), finalName)
          if (claimed) {
            throw new KernelError('ARCHIVE_EVENT_CLAIMED', `事件已被归档 ${claimed.archive_name} 认领：${id}`, {
              eventId: String(id), archiveName: claimed.archive_name, stage: 'event',
            })
          }
          events.push({ id: String(id), at: eventAt, hash: resolved.hash })
        }
        const fromAt = Math.min(...events.map(e => e.at))
        const toAt = Math.max(...events.map(e => e.at))
        db.prepare(`INSERT INTO archives(name, fp, status, expected_count, indexed_count, path, ids_digest, from_at, to_at, created_at, updated_at, archive_id)
          VALUES(?, ?, 'prepared', ?, 0, ?, ?, ?, ?, ?, ?, ?)`)
          .run(finalName, fp, normIds.length, relPath, idsDigest, fromAt, toAt, at, at, aid)
        const insItem = db.prepare('INSERT INTO archive_items(archive_name, fp, event_id, event_hash, active) VALUES(?, ?, ?, ?, 1)')
        for (const ev of events) insItem.run(finalName, fp, ev.id, ev.hash)
        commitOrUnknownDetailed('prepare', aid)
        committed = true
        return {
          name: finalName, archiveId: aid, status: 'prepared', expectedCount: normIds.length,
          indexedCount: 0, path: relPath, idsDigest, fromAt, toAt, attempt, recovered: false,
        }
      } catch (e) {
        if (!committed && e?.code !== 'TXN_UNKNOWN' && !poisoned) {
          const rb = rollbackOutcome()
          if (!rb.ok && !rb.clean) {
            poisoned = true
            try { db.close() } catch { /* 已关闭 */ }
          }
        }
        if (e instanceof KernelError) throw e
        throw new KernelError('ARCHIVE_TX_FAILED', '归档 prepare 事务失败', {
          stage: 'prepare', causeCode: e?.code ?? null, errcode: e?.errcode ?? null,
          cause: String(e?.message ?? e),
        })
      } finally { release() }
    },
    archiveInspect: async name => {
      // P1-1：观察也必须走 ConnectionGate，不能绕过事务栅栏去读同连接里未提交的行。
      const release = await gate.acquire(clock() + OP_DEADLINE_MS, 'gate')
      try {
        // 获取 gate 后再检查 poison：等待期间连接可能已被其它失败路径关闭。
        assertNotPoisoned()
        const key = String(name ?? '').replace(/\.json$/, '')
        const row = db.prepare('SELECT * FROM archives WHERE name = ? AND fp = ?').get(key, fp)
        // A-18：与 JSON 后端统一——未知归档不是错误，返回 status:null + 文件证据；
        // 非法 name 仍由 archiveRelPath 拒绝。archiveRead 保持原有语义不变。
        const relPath = row?.path ?? archiveRelPath(key)
        const absPath = archiveAbsPath(archiveRootFor(dbPath), relPath)
        const f = inspectFile(absPath)
        if (f.error) {
          throw new KernelError('ARCHIVE_READ_FAILED', `归档文件不可读（${f.error}）：${absPath}`, {
            name: key, absPath, causeCode: f.error, cause: f.message,
          })
        }
        if (!row) {
          return {
            status: null, archiveId: null, name: key, path: key, absPath,
            fileExists: f.fileExists, fileBytes: f.fileBytes, fileDigest: f.fileDigest,
            expectedCount: null, indexedCount: null, attempt: 1, idsDigest: null,
            completed: null, legacy: true,
          }
        }
        return {
          status: row.status,
          archiveId: row.archive_id ?? null,
          name: row.name,
          path: row.path,
          absPath,
          fileExists: f.fileExists,
          fileBytes: f.fileBytes,
          fileDigest: f.fileDigest,
          expectedCount: row.expected_count,
          indexedCount: row.indexed_count,
          attempt: row.archive_id ? attemptOf(row.archive_id) : 1,
          idsDigest: row.ids_digest ?? null,
          completed: row.status === 'completed',
          legacy: row.archive_id === null,
        }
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
    meta: () => { assertNotPoisoned(); return { dir, db: dbPath, archiveDir, fp } },
    close: () => { try { db.close() } catch { /* 已关闭 */ } },
    _raw: db,
  }
}
