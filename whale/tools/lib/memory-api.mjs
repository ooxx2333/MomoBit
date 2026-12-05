// 阶段 1：统一的记忆写入 / 读取入口（2026-12-05）
// 阶段 1.1（2026-12-05）：镜像可靠性 + 运行链路收敛。
//
// 写入：memory.remember() —— 事件先落 life（权威），再写可读镜像（owner/diary/tasks/style）；
//   镜像以 eventId 为幂等键（行尾 `<!-- ev:xxx -->`），失败记 failed 并可 `memory repair` 补写。
// 读取：memory.context() —— 统一的运行时记忆读取入口；life.captureContext() 降为内部实现，
//   只由 runtimeContext() 调用，按 scene 真正过滤（身份/状态/任务/档案/经历/表达）。
import crypto from 'node:crypto'
import { lifeStore } from './life-runtime.mjs'
import * as mem from './memory.mjs'
import { personaStatus } from './persona.mjs'
import { beginMirror, applyMirror, completeMirror, failMirror, repair, ledgerStats, mirrorStatus } from './mirror.mjs'

export const MEMORY_KINDS = ['fact', 'inference', 'pending', 'experience', 'important', 'task', 'style', 'correction']

const LIFE_KIND = {
  fact: 'reflection',
  inference: 'reflection',
  pending: 'reflection',
  style: 'reflection',
  correction: 'reflection',
  experience: 'observed',
  important: 'observed',
  task: 'activity-result',
}

const CONFIDENCE = new Set(['low', 'mid', 'high'])

/**
 * 场景可见性（阶段 1.1）：scene 不再只是标签，决定读哪些分区。
 *   · wake / private-reply / feishu / local-management：全部可读
 *   · public-recommendation：公开推荐 → 不注入主人档案与私人日记（避免把私下的事带上公屏）
 *   · public-reply：公开回复 → 只留身份/状态/表达习惯
 * 经历（life 事件）另行由 life.captureContext 按场景做可见性过滤。
 */
export const SCENE_POLICY = {
  wake: { identity: true, state: true, tasks: true, facts: true, diary: true, style: true, experiences: true },
  'private-reply': { identity: true, state: true, tasks: true, facts: true, diary: true, style: true, experiences: true },
  feishu: { identity: true, state: true, tasks: true, facts: true, diary: true, style: true, experiences: true },
  'local-management': { identity: true, state: true, tasks: true, facts: true, diary: true, style: true, experiences: true },
  'public-recommendation': { identity: true, state: true, tasks: true, facts: false, diary: false, style: true, experiences: true },
  'public-reply': { identity: true, state: true, tasks: false, facts: false, diary: false, style: true, experiences: false },
}

export function scenePolicy(scene) {
  const key = String(scene ?? '').trim()
  if (!key) return { ...SCENE_POLICY.wake, scene: 'wake', known: true }
  const found = SCENE_POLICY[key]
  if (found) return { ...found, scene: key, known: true }
  // 阶段 1.1 修复：未知场景「失败关闭」——按最小可见处理，绝不回退到权限更宽的 wake
  return { ...SCENE_POLICY['public-reply'], scene: key, known: false }
}

export class MemoryError extends Error {
  constructor(code, message, extra = {}) {
    super(code + ': ' + message)
    this.name = 'MemoryError'
    this.code = code
    Object.assign(this, extra)
  }
}

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const digest = (s) => crypto.createHash('sha256').update(norm(s)).digest('hex').slice(0, 32)

function resolveStore(deps) {
  if (deps && deps.store) return deps.store
  try { return lifeStore() } catch (e) {
    throw new MemoryError('MEMORY_STORE_UNAVAILABLE', 'life 存储不可用（检查账号/主人配置）：' + e.message)
  }
}

/**
 * 统一写入。
 * @param {object} entry
 *   kind: fact|inference|pending|experience|important|task|style|correction
 *   text: 正文（必填）
 *   source: '对话' | 'bili' | 'feishu' | 'scheduler' …（默认 '对话'）
 *   confidence: low|mid|high（默认 mid；inference 建议 low）
 *   topic: 主题（fact 用）
 *   task: 任务名（task 用，默认 bili-patrol）
 *   scene: 可见场景（默认 ''）
 *   dedupeKey: 自定义去重键（可选）
 *   at: ISO 时间（默认现在）
 *   id / reason: correction 用（修正哪个事实、为什么）
 *   force: true 时即使账本已完成也重放镜像（幂等，不会重复写）
 * @param {object} deps { store } 便于测试注入
 */
export async function remember(entry = {}, deps = {}) {
  const kind = String(entry.kind ?? '')
  if (kind === 'identity') {
    throw new MemoryError('IDENTITY_LOCKED', '核心身份不通过普通记忆写入修改；请人工审阅后改 persona.md / identity.md')
  }
  if (!MEMORY_KINDS.includes(kind)) {
    throw new MemoryError('INVALID_KIND', `kind 必须是 ${MEMORY_KINDS.join(' / ')}`)
  }
  const text = norm(entry.text)
  if (!text) throw new MemoryError('INVALID_TEXT', 'text 不能为空')
  if (text.length > 4000) throw new MemoryError('INVALID_TEXT', 'text 超过 4000 字，请拆成多条')
  if (kind === 'correction' && !entry.id) throw new MemoryError('INVALID_CORRECTION', 'correction 需要 --id（修正哪条）')
  const confidence = CONFIDENCE.has(entry.confidence) ? entry.confidence : (kind === 'inference' ? 'low' : 'mid')
  const dedupeKey = 'mem:' + (entry.dedupeKey ? String(entry.dedupeKey) : kind + ':' + digest(text))
  const store = resolveStore(deps)

  const at = String(entry.at ?? new Date().toISOString())
  let ev
  try {
    ev = await store.record(LIFE_KIND[kind], {
      text,
      origin: 'memory',
      data: {
        memoryKind: kind,
        confidence,
        importance: kind === 'important' ? 'important' : 'normal',
        source: String(entry.source ?? '对话'),
        topic: String(entry.topic ?? ''),
        scene: String(entry.scene ?? ''),
        task: String(entry.task ?? ''),
        id: String(entry.id ?? ''),
        reason: String(entry.reason ?? ''),
        at,
      },
    }, dedupeKey)
  } catch (e) {
    throw new MemoryError('MEMORY_WRITE_FAILED', '记忆写入失败（life 事件未落盘）：' + e.message, { cause: e })
  }
  if (!ev || !ev.id) {
    throw new MemoryError('MEMORY_WRITE_FAILED', 'life 存储没有返回事件 id，视为写入失败')
  }

  const existed = Number(ev.at) < Date.now() - 5000
  const snapshot = {
    eventId: ev.id,
    kind,
    text,
    data: { ...ev.data, confidence, source: String(entry.source ?? '对话'), topic: String(entry.topic ?? ''), task: String(entry.task ?? ''), at, id: String(entry.id ?? ''), reason: String(entry.reason ?? '') },
  }

  // 账本已 completed 且不强制 → 不再镜像（重复写同一句不产生重复内容）
  const known = mirrorStatus(ev.id)
  if (known && known.status === 'completed' && !entry.force) {
    return { ok: true, id: ev.id, kind, dedupeKey, existed, skipped: true, mirror: known, mirrors: known.mirrors || [] }
  }

  beginMirror(snapshot)
  let mirrors
  try {
    mirrors = [applyMirror(snapshot)]
    completeMirror(ev.id, mirrors)
  } catch (e) {
    const failed = failMirror(ev.id, e.message)
    throw new MemoryError('MEMORY_MIRROR_FAILED', '事件已落盘（' + ev.id + '），但可读镜像写入失败：' + e.message + '；可运行 memory repair 补写', { cause: e, eventId: ev.id, mirror: failed })
  }

  mem.rebuildIndex()
  return { ok: true, id: ev.id, kind, dedupeKey, existed, skipped: false, mirrors, mirror: { status: 'completed' } }
}

/**
 * 统一读取（同步，CLI 与测试用）。
 * @param {object} opts
 *   scene: 'wake'（默认）| 'feishu' | 'public-recommendation' | 'public-reply' …
 *   query: 关键词（可选，走 life 检索 + 文件召回）
 *   budget: 字符预算（默认 1200，最小 200）
 *   snapshot: 已由 life.captureContext 生成的经历文本（runtimeContext 传入；CLI 不传）
 *   snapshotWarning: 经历生成失败时的警告
 *   store: 注入用
 */
export function context({ scene = 'wake', query = '', budget = 1200, snapshot = '', snapshotWarning = '', store = null } = {}) {
  const policy = scenePolicy(scene)
  const limit = Math.max(200, Math.min(8000, Number(budget) || 1200))
  const warnings = []
  if (!policy.known) warnings.push('未知记忆场景「' + policy.scene + '」，已按最小可见处理（不会回退到 wake 的宽权限）')
  let life = store
  if (!life && (policy.experiences || policy.tasks)) {
    try { life = lifeStore() } catch (e) { warnings.push('life 存储不可用：' + e.message) }
  }

  // 阶段 1.1 修复：文件读取失败必须给出 warning，不能把「读失败」伪装成「没有记忆」。
  const probe = (label, file, expect = 'file') => {
    const r = mem.probeFile(file, { expect })
    if (r.ok || !r.exists) return r.exists // ENOENT = 确实没有，不警告
    warnings.push(label + '读取失败（' + (r.error || '原因未知') + '），本分区已跳过')
    return false
  }
  const stateOk = probe('当前状态', mem.STATE_JSON) || probe('当前状态', mem.STATE_MD)
  const identityOk = probe('身份', mem.IDENTITY)
  const factsOk = policy.facts ? probe('主人档案', mem.OWNER) : false
  const tasksOk = policy.tasks ? probe('任务进度', mem.TASKS_DIR, 'dir') : false
  const diaryOk = policy.diary ? probe('日记', mem.DIARY_DIR, 'dir') : false
  const styleOk = policy.style ? probe('表达习惯', mem.STYLE_FILE) : false

  const state = stateOk ? mem.readState() : {}
  const stateLines = mem.stateLines(state).filter((l) => !/最近一次重要互动/.test(l))
  if (stateOk && state?._recoveredFrom === 'state.md') warnings.push('state.json 缺失或为空，当前状态是从 state.md 投影反推的')

  const facts = factsOk
    ? mem.effectiveFacts(8).map((l) => l.replace(/^\|\s*\[f\d+\]\s*\|\s*/, '- ').replace(/\s*\|\s*/g, ' · ').replace(/\s·\s有效$/, ''))
    : []

  const tasks = tasksOk ? mem.recentTaskLines(5) : []
  const diary = diaryOk ? mem.recentDiaryText(2, 8) : ''
  const style = styleOk ? mem.readStyle(5) : []

  let hits = []
  if (policy.experiences && query && life?.search) {
    try {
      hits = life.search(String(query), { limit: 6 }).map((e) => ({
        kind: e.data?.memoryKind || e.kind,
        at: new Date(e.at).toISOString().slice(0, 16).replace('T', ' '),
        text: String(e.text || '').slice(0, 160),
        source: e.data?.source || e.origin || 'life',
      }))
    } catch (e) { warnings.push('life 检索失败：' + e.message) }
  }
  const fileHits = policy.experiences && query ? mem.recall(query, 4) : []

  if (snapshotWarning) warnings.push(snapshotWarning)

  const sections = []
  if (policy.identity) sections.push({ title: '【身份】', lines: [identityOk ? mem.identityDigest() : '（身份文件读取失败，已跳过）'] })
  if (policy.state && stateLines.length) sections.push({ title: '【当前状态】', lines: stateLines })
  if (policy.tasks && tasks.length) sections.push({ title: '【任务进度】', lines: tasks })
  if (policy.facts && facts.length) sections.push({ title: '【主人档案·事实】', lines: facts })
  if (policy.experiences && snapshot) sections.push({ title: '【经历·本轮可回忆】', lines: String(snapshot).split('\n').filter(Boolean).slice(0, 20) })
  if (hits.length) sections.push({ title: `【经历·检索「${query}」】`, lines: hits.map((h) => `- [${h.kind} · ${h.at} · ${h.source}] ${h.text}`) })
  if (fileHits.length) sections.push({ title: '【记忆文件命中】', lines: fileHits.map((h) => `- ${h.file}:${h.line} ${h.text}`) })
  if (!hits.length && !fileHits.length && !snapshot && diary) sections.push({ title: '【最近经历】', lines: diary.split('\n').slice(0, 8) })
  if (style.length) sections.push({ title: '【表达习惯】', lines: style })

  const out = []
  let used = 0
  let truncated = false
  for (const s of sections) {
    const block = [s.title, ...s.lines].join('\n') + '\n'
    if (used + block.length > limit) {
      const room = limit - used
      if (room > 80) out.push(block.slice(0, room).trimEnd() + '\n…（预算已满）')
      truncated = true
      break
    }
    out.push(block)
    used += block.length
  }

  const text = (warnings.length ? '（提示：' + warnings.join('；') + '）\n' : '') + out.join('')
  return {
    ok: true,
    scene,
    scenePolicy: policy,
    query,
    budget: limit,
    used: text.length,
    truncated,
    text,
    sections: Object.fromEntries(sections.map((s) => [s.title.replace(/[【】]/g, ''), s.lines])),
    refs: [
      { source: 'memory/state.json', kind: 'state' },
      ...(policy.facts ? [{ source: 'memory/owner.md', kind: 'fact' }] : []),
      ...(policy.tasks ? [{ source: 'memory/tasks/*.md', kind: 'task' }] : []),
      ...(policy.experiences ? [{ source: 'life.captureContext', kind: 'experience' }] : []),
    ],
    warnings,
  }
}

/**
 * 运行时统一读取入口（异步）：新 Conversation 启动 / 飞书与 B站投递都走这里。
 * life.captureContext() 保留为内部实现，只在本函数里调用，外部不再直接绕过 Memory Manager。
 */
export async function runtimeContext({ scene = 'wake', query = '', budget = 1200, requestId = '', sessionId = '', excludeEventIds = [], sessionRole = '', migrateFailedLegacy = false, store = null } = {}) {
  const policy = scenePolicy(scene)
  let life = store
  const warnings = []
  if (!life) {
    try { life = lifeStore() } catch (e) { warnings.push('life 存储不可用：' + e.message) }
  }
  let snapshot = ''
  let snapshotWarning = ''
  if (policy.experiences && life?.captureContext) {
    try {
      const cap = await life.captureContext(requestId, String(query ?? '').slice(0, 2000), scene, sessionId, {
        excludeEventIds, sessionRole, migrateFailedLegacy,
      })
      snapshot = typeof cap === 'string' ? cap : String(cap?.text ?? '')
    } catch (e) {
      snapshotWarning = '经历读取失败：' + e.message
    }
  }
  const result = context({ scene, query, budget, snapshot, snapshotWarning, store: life })
  if (warnings.length) {
    result.warnings = [...warnings, ...(result.warnings || [])]
    result.text = '（提示：' + result.warnings.join('；') + '）\n' + result.text.replace(/^（提示：[^\n]*）\n/, '')
  }
  return result
}

/** 记忆体检：统计各层条数 + 镜像账本。 */
export function memoryStatus(store = null) {
  const life = store ?? (() => { try { return lifeStore() } catch { return null } })()
  let events = null
  try { events = life?.search?.('', { limit: 500 })?.length ?? null } catch { events = null }
  return {
    persona: personaStatus(),
    files: {
      identity: mem.identityDigest() !== '' ? 'present' : 'missing',
      ownerFacts: mem.effectiveFacts(200).length,
      diaryDays: mem.listDiary(60).length,
      styleNotes: mem.readStyle(500).length,
    },
    lifeEvents: events,
    mirror: ledgerStats(),
    kinds: MEMORY_KINDS,
  }
}

/** 补写未完成的镜像（memory repair）。 */
export function repairMemories(opts = {}) {
  return repair(opts)
}

export { mirrorStatus }
