// 阶段 1.1：记忆镜像的可靠性层（2026-12-05）
//
// 背景（阶段 1 遗留）：
//   · life 事件落盘成功、镜像失败时，只抛一次 MEMORY_MIRROR_FAILED，事后无法识别哪条没镜像；
//   · 5 秒内重试会重试镜像，超过 5 秒重试直接 skipped，镜像永远补不上；
//   · 同一条记忆被多进程重复写入时，事件只有一条，但镜像会写多份。
//
// 本模块解决三件事：
//   1) 账本：mirror-state.json，按 eventId 记 pending / completed / failed（含目标、时间、错误）；
//   2) 幂等：每条镜像行末尾写 `<!-- ev:<eventId> -->`，写入前先查标记，重复执行不产生重复内容；
//   3) 修复：repair() 扫描账本里 pending/failed 的条目，按快照重放，不需要事件还在内存里。
//
// 权威与镜像的关系：life 事件是权威，文件（owner.md / diary / tasks / style.md）是镜像。
// 镜像失败不删除事件，也不把「部分成功」说成成功——调用方拿到 MEMORY_MIRROR_FAILED + eventId 后可 repair。
import fs from 'node:fs'
import path from 'node:path'
import * as mem from './memory.mjs'

export const LEDGER_FILE = path.join(mem.MEMORY_DIR, 'mirror-state.json')
const LOCK_FILE = LEDGER_FILE + '.lock'
const STATUS = new Set(['pending', 'completed', 'failed'])

function nowIso() { return new Date().toISOString() }

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}

/** 跨进程小锁：O_EXCL 建锁文件；超过 10 秒视为僵死锁。 */
function withLedgerLock(fn) {
  const deadline = Date.now() + 4000
  let acquired = false
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true })
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: 'wx' })
      acquired = true
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      try {
        const st = fs.statSync(LOCK_FILE)
        if (Date.now() - st.mtimeMs > 10000) { fs.rmSync(LOCK_FILE, { force: true }); continue }
      } catch { /* 锁刚被释放 */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  if (!acquired) {
    const err = new Error('镜像账本锁不可用（可能有进程卡住）：' + LOCK_FILE)
    err.code = 'MEMORY_MIRROR_LOCK_TIMEOUT'
    throw err
  }
  try { return fn() } finally { try { fs.rmSync(LOCK_FILE, { force: true }) } catch { /* ignore */ } }
}

const EMPTY_LEDGER = () => ({ schema: 1, entries: {}, corrupt: null })
const REBUILD_MARKER = LEDGER_FILE + '.rebuild-needed'

function quarantineCorrupt(file, error) {
  const target = file + '.corrupt-' + Date.now()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.renameSync(file, target)
    fs.writeFileSync(REBUILD_MARKER, JSON.stringify({ at: new Date().toISOString(), error: String(error || ''), quarantinedTo: target }) + '\n', 'utf8')
  } catch (e) {
    // 隔离失败也不能把损坏文件当成空账本用掉
    throw ledgerCorrupt(file, '账本损坏且隔离失败：' + e.message)
  }
  return { file, error, quarantinedTo: target }
}

function ledgerCorrupt(file, detail) {
  const err = new Error('镜像账本损坏，已停止写入以免覆盖证据：' + (detail || file))
  err.code = 'MEMORY_LEDGER_CORRUPT'
  err.path = file
  return err
}

/**
 * 读账本。
 *   · 文件不存在且无重建标记 → 空账本（正常首次启动）
 *   · 解析失败 → 把坏文件改名隔离（.corrupt-<ts>）并留 .rebuild-needed 标记；
 *     之后任何写操作都抛 MEMORY_LEDGER_CORRUPT，必须显式 rebuildLedger 才能继续。
 */
/**
 * 读账本。
 * readOnly=true（repair --dry 用）时：损坏账本只返回 corrupt 状态，
 * 不做隔离、不改名、不写 marker、不碰任何文件。
 * readOnly=false 时保持原有隔离行为（quarantineCorrupt）。
 */
export function loadLedger({ readOnly = false } = {}) {
  if (fs.existsSync(REBUILD_MARKER)) {
    let info = {}
    try { info = JSON.parse(fs.readFileSync(REBUILD_MARKER, 'utf8')) } catch { info = {} }
    return { ...EMPTY_LEDGER(), corrupt: { file: LEDGER_FILE, error: info.error || '账本损坏待重建', quarantinedTo: info.quarantinedTo || '' } }
  }
  let raw
  try {
    raw = fs.readFileSync(LEDGER_FILE, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return EMPTY_LEDGER()
    return { ...EMPTY_LEDGER(), corrupt: { file: LEDGER_FILE, error: '读取失败：' + e.message, quarantinedTo: '' } }
  }
  try {
    const json = JSON.parse(String(raw).replace(/^\uFEFF/, ''))
    if (!json || typeof json !== 'object' || typeof json.entries !== 'object' || json.entries === null) {
      throw new Error('结构不是 { entries: {} }')
    }
    return { schema: 1, entries: json.entries, corrupt: null }
  } catch (e) {
    if (readOnly) {
      return { ...EMPTY_LEDGER(), corrupt: { file: LEDGER_FILE, error: String(e.message || e), quarantinedTo: '' } }
    }
    return { ...EMPTY_LEDGER(), corrupt: quarantineCorrupt(LEDGER_FILE, String(e.message || e)) }
  }
}

function saveLedger(ledger) {
  atomicWrite(LEDGER_FILE, JSON.stringify({ schema: 1, entries: ledger.entries }, null, 2) + '\n')
  // 写成功即说明账本可用：清掉「待重建」标记
  try { fs.rmSync(REBUILD_MARKER, { force: true }) } catch { /* ignore */ }
}

function mutate(fn) {
  return withLedgerLock(() => {
    const ledger = loadLedger()
    if (ledger.corrupt) throw ledgerCorrupt(ledger.corrupt.file, ledger.corrupt.error)
    const result = fn(ledger)
    saveLedger(ledger)
    return result
  })
}

/**
 * 账本瘦身（阶段 1.1 修复）：
 *   · completed 不再保存 snapshot（只留 eventId/kind/target/status/attempts/mirrors/时间）；
 *   · prune 只清 completed：超过 keepDays 天的、或超出 keepCompleted 条以外的；
 *   · pending / failed 永远不动（否则会丢掉待补写的快照）。
 */
export const LEDGER_KEEP_DAYS = 14
export const LEDGER_KEEP_COMPLETED = 200

function pruneEntries(ledger, { keepDays = LEDGER_KEEP_DAYS, keepCompleted = LEDGER_KEEP_COMPLETED } = {}) {
  const nowMs = Date.now()
  const maxAge = Math.max(1, Number(keepDays) || LEDGER_KEEP_DAYS) * 86400000
  const completed = Object.values(ledger.entries)
    .filter((e) => e.status === 'completed')
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  const removed = []
  completed.forEach((e, index) => {
    const age = nowMs - Date.parse(e.updatedAt || e.createdAt || 0)
    if (index >= keepCompleted || (Number.isFinite(age) && age > maxAge)) {
      delete ledger.entries[e.eventId]
      removed.push(e.eventId)
    }
  })
  return removed
}

/** 手动瘦身（memory repair --prune）；默认也会在 completeMirror 后自动跑一次。 */
export function prune(opts = {}) {
  return mutate((ledger) => pruneEntries(ledger, opts))
}

/** 开始镜像：先记 pending（哪怕进程随后崩了，repair 也能找到它）。 */
export function beginMirror(snapshot) {
  const { eventId } = snapshot
  if (!eventId) throw new Error('beginMirror 需要 eventId')
  return mutate((ledger) => {
    const cur = ledger.entries[eventId]
    if (cur && cur.status === 'completed') return { ...cur, already: true }
    ledger.entries[eventId] = {
      eventId,
      kind: snapshot.kind,
      target: snapshot.target || targetOf(snapshot.kind),
      status: 'pending',
      attempts: (cur?.attempts || 0) + 1,
      snapshot,
      createdAt: cur?.createdAt || nowIso(),
      updatedAt: nowIso(),
    }
    return ledger.entries[eventId]
  })
}

export function completeMirror(eventId, mirrors = []) {
  return mutate((ledger) => {
    const cur = ledger.entries[eventId] || { eventId, status: 'pending', attempts: 0, createdAt: nowIso() }
    // completed 后不再需要快照：镜像已落盘，快照只是占空间
    const { snapshot, ...rest } = cur
    ledger.entries[eventId] = { ...rest, status: 'completed', mirrors, error: '', updatedAt: nowIso() }
    pruneEntries(ledger)
    return ledger.entries[eventId]
  })
}

export function failMirror(eventId, error) {
  return mutate((ledger) => {
    const cur = ledger.entries[eventId] || { eventId, status: 'pending', attempts: 0, createdAt: nowIso() }
    ledger.entries[eventId] = { ...cur, status: 'failed', error: String(error || '').slice(0, 400), updatedAt: nowIso() }
    return ledger.entries[eventId]
  })
}

export function mirrorStatus(eventId) {
  return loadLedger().entries[eventId] || null
}

export function pendingEntries({ readOnly = false } = {}) {
  return Object.values(loadLedger({ readOnly }).entries).filter((e) => e.status === 'pending' || e.status === 'failed')
}

export function ledgerStats() {
  const ledger = loadLedger()
  const entries = Object.values(ledger.entries)
  const by = { pending: 0, completed: 0, failed: 0 }
  for (const e of entries) if (STATUS.has(e.status)) by[e.status]++
  return { total: entries.length, ...by, corrupt: ledger.corrupt || null }
}

export function targetOf(kind) {
  if (kind === 'fact' || kind === 'correction') return 'owner.md'
  if (kind === 'experience' || kind === 'important') return 'diary'
  if (kind === 'task') return 'tasks'
  if (kind === 'style') return 'growth/style.md'
  return 'event-only'
}

function dateOf(iso) {
  const d = iso ? new Date(iso) : new Date()
  if (Number.isNaN(d.getTime())) return mem.todayKey()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 写一条快照对应的镜像（幂等）。
 * 返回 { target, skipped, id? }；跳过表示该 eventId 已经镜像过。
 */
export function applyMirror(snapshot) {
  const kind = String(snapshot.kind || '')
  const text = String(snapshot.text || '')
  const data = snapshot.data || {}
  const eventId = snapshot.eventId
  const marker = mem.markerFor(eventId)

  if (kind === 'fact') {
    if (mem.hasMarker(mem.readOwner(), eventId)) return { target: 'owner.md', skipped: true }
    const r = mem.rememberFact({ fact: text, source: data.source || '对话', confidence: data.confidence || 'mid', topic: data.topic || '其他', marker })
    return { target: 'owner.md', id: r.id }
  }
  if (kind === 'correction') {
    if (mem.hasMarker(mem.readOwner(), eventId)) return { target: 'owner.md', skipped: true }
    const r = mem.correctFact({ id: String(data.id || snapshot.id || ''), reason: String(data.reason || '后续证据'), value: text, marker })
    return { target: 'owner.md', id: r.newId, corrected: r.corrected }
  }
  if (kind === 'experience' || kind === 'important') {
    const date = dateOf(data.at)
    const file = path.join(mem.DIARY_DIR, date + '.md')
    if (fs.existsSync(file) && mem.hasMarker(fs.readFileSync(file, 'utf8'), eventId)) return { target: 'diary', file, skipped: true }
    const out = mem.appendDiary({ note: text, important: kind === 'important', date, marker })
    return { target: 'diary', file: out }
  }
  if (kind === 'task') {
    const task = String(data.task || 'bili-patrol')
    const file = path.join(mem.TASKS_DIR, task + '.md')
    if (fs.existsSync(file) && mem.hasMarker(fs.readFileSync(file, 'utf8'), eventId)) return { target: 'tasks', file, skipped: true }
    const out = mem.appendTaskLog({ task, note: text, marker })
    return { target: 'tasks', file: out }
  }
  if (kind === 'style') {
    if (fs.existsSync(mem.STYLE_FILE) && mem.hasMarker(fs.readFileSync(mem.STYLE_FILE, 'utf8'), eventId)) return { target: 'growth/style.md', skipped: true }
    const out = mem.appendStyleNote(text, { marker })
    return { target: 'growth/style.md', file: out }
  }
  return { target: 'event-only', skipped: true }
}

/**
 * 从事件库重建账本条目（不直接落盘；调用方决定写不写）。
 * 分类必须完整：可恢复 / 已镜像 / 失败 / 无记忆类型（不可恢复）/ 窗口外，一样都不能静默丢。
 */
function rebuildFromEvents(store, sinceDays, dry) {
  const days = Math.max(1, Number(sinceDays) || 7)
  const since = Date.now() - days * 86400000
  let events = []
  if (!store || typeof store.allEvents !== 'function') {
    const err = new Error('重建账本失败：事件库不支持完整读取（allEvents）——拒绝只按前 100 条重建')
    err.code = 'MEMORY_REBUILD_NO_STORE'
    throw err
  }
  try {
    events = store.allEvents({ archives: true }) || []
  } catch (e) {
    const err = new Error('重建账本失败：事件或归档不可读（' + e.message + '）——拒绝把账本重建为空')
    err.code = 'MEMORY_REBUILD_READ_FAILED'
    err.cause = e.code || 'UNKNOWN'
    err.archive = e.archive || null
    throw err
  }
  const out = {
    events: events.length, memory: 0, completed: [], alreadyMirrored: [], failed: [],
    ignored: [], outOfWindow: [], entries: {}, windowDays: days, dry: !!dry,
  }
  for (const ev of events) {
    const kind = ev?.data?.memoryKind
    if (!ev?.id || !kind) { out.ignored.push(ev?.id || '(no-id)'); continue }
    if (Number(ev.at) < since) { out.outOfWindow.push(ev.id); continue }
    out.memory++
    const snap = { eventId: ev.id, kind, text: String(ev.text || ''), data: ev.data || {}, target: targetOf(kind) }
    if (dry) { out.completed.push(ev.id); continue }
    try {
      const mirror = applyMirror(snap)
      out.entries[ev.id] = {
        eventId: ev.id, kind, target: mirror.target, status: 'completed', attempts: 1,
        mirrors: [mirror], error: '', createdAt: nowIso(), updatedAt: nowIso(),
      }
      if (mirror.skipped) out.alreadyMirrored.push(ev.id)
      else out.completed.push(ev.id)
    } catch (e) {
      out.entries[ev.id] = {
        eventId: ev.id, kind, target: targetOf(kind), status: 'failed', attempts: 1,
        mirrors: [], error: String(e.message || e).slice(0, 400),
        snapshot: snap, createdAt: nowIso(), updatedAt: nowIso(),
      }
      out.failed.push({ eventId: ev.id, error: String(e.message || e).slice(0, 200) })
    }
  }
  return out
}

/**
 * 补写未完成的镜像。
 * @param {object} opts
 *   store:  life store（用于扫描没有被账本记录的历史事件）
 *   scan:   是否顺带扫描最近事件（默认 true）
 *   sinceDays: 扫描窗口（默认 7 天；**更早的事件不会被扫到**，这是已知限制）
 *   dry:    只报告不写（连 MEMORY_INDEX.md 也不碰）
 *   rebuildLedger: 账本损坏时依据事件库重建（隔离坏文件 → 逐条幂等补镜像 → 写回状态；
 *                  无 data.memoryKind 的事件与窗口外的事件都会在 report.rebuild 里显式登记）
 */
export function repair({ store = null, scan = true, sinceDays = 7, dry = false, rebuildLedger = false } = {}) {
  const report = { repaired: [], alreadyComplete: [], failed: [], scanned: 0, dry, corrupt: null, pruned: [], rebuild: null }
  const initial = loadLedger({ readOnly: dry })
  if (initial.corrupt) {
    report.corrupt = initial.corrupt
    // dry：只报告，不隔离、不重建、不写任何文件
    if (dry) return report
    if (!rebuildLedger) {
      const err = ledgerCorrupt(initial.corrupt.file, initial.corrupt.error)
      err.corrupt = initial.corrupt
      err.hint = '确认坏文件已隔离后，运行 memory repair --rebuild-ledger 依据事件重建账本'
      throw err
    }
    if (!store || typeof store.allEvents !== 'function') {
      const err = new Error('账本已损坏，但重建需要事件库（store 不支持 allEvents）——拒绝静默重建为空账本')
      err.code = 'MEMORY_REBUILD_NO_STORE'
      throw err
    }
    const rebuilt = rebuildFromEvents(store, sinceDays, dry)
    if (!dry) saveLedger({ schema: 1, entries: rebuilt.entries, corrupt: null })
    report.rebuild = { ...rebuilt, entries: undefined }
  }

  if (!dry) report.pruned = prune({})
  const todo = pendingEntries({ readOnly: dry })
  for (const entry of todo) {
    // 没有快照的条目不能凭空补写（手滑补一条空行比不补更糟）：明确报告，等人工或重建
    if (!entry.snapshot && !entry.text) {
      report.failed.push({ eventId: entry.eventId, error: '缺少快照与正文，无法补写（可用 --rebuild-ledger 依据事件重建）' })
      continue
    }
    const snap = entry.snapshot || { eventId: entry.eventId, kind: entry.kind, text: String(entry.text || ''), data: entry.data || {}, target: entry.target || targetOf(entry.kind) }
    if (dry) { report.scanned++; continue }
    beginMirror({ ...snap, eventId: entry.eventId })
    try {
      const mirrors = [applyMirror({ ...snap, eventId: entry.eventId })]
      completeMirror(entry.eventId, mirrors)
      report.repaired.push({ eventId: entry.eventId, kind: entry.kind, target: mirrors[0]?.target })
    } catch (e) {
      failMirror(entry.eventId, e.message)
      report.failed.push({ eventId: entry.eventId, error: e.message })
    }
  }
  // 重建已经覆盖了事件扫描，不再重复扫一遍（否则 alreadyComplete 会被灌一遍噪音）
  if (!report.rebuild && scan && store?.search) {
    const since = Date.now() - Math.max(1, Number(sinceDays) || 7) * 86400000
    let events = []
    try { events = store.search('', { limit: 2000, archives: true }) || [] } catch { events = [] }
    const ledger = loadLedger({ readOnly: dry })
    for (const ev of events) {
      const kind = ev?.data?.memoryKind
      if (!kind || !ev.id || Number(ev.at) < since) continue
      report.scanned++
      const known = ledger.entries[ev.id]
      if (known && known.status === 'completed') { report.alreadyComplete.push(ev.id); continue }
      if (dry) continue
      const snap = { eventId: ev.id, kind, text: String(ev.text || ''), data: ev.data || {}, target: targetOf(kind) }
      beginMirror(snap)
      try {
        const mirrors = [applyMirror(snap)]
        completeMirror(ev.id, mirrors)
        report.repaired.push({ eventId: ev.id, kind, target: mirrors[0]?.target })
      } catch (e) {
        failMirror(ev.id, e.message)
        report.failed.push({ eventId: ev.id, error: e.message })
      }
    }
  }
  // dry 必须真的只读：MEMORY_INDEX.md 也不动
  if (!dry) mem.rebuildIndex()
  return report
}
