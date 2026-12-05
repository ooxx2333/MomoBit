// 阶段 1：统一的记忆写入 / 读取入口（2026-12-05）
//
// 目标（来自主人的阶段 1 需求）：
//   · 写入：memory.remember() —— 优先复用 life 事件存储，保留时间/来源/类型，
//     区分事实/推测/待确认/经历/任务/表达习惯，支持去重，不丢历史，
//     不允许普通写入覆盖核心身份，写失败必须明确报错。
//   · 读取：memory.context({scene, query, budget}) —— 按场景检索、复用 FTS/检索、
//     控制预算、优先当前状态与任务、区分事实/推测/历史。
//
// 设计取舍：
//   1) 不新建数据库：写入落到现有 life 事件流（`record()` 只接受
//      received/observed/reflection/diary/video-read/activity-result 六类，
//      所以把「记忆类型」放进 data.memoryKind，事件类型做映射，历史阅读方不受影响）。
//   2) 文件视图（owner.md / diary / tasks / growth/style.md）作为可读镜像同步写，
//      镜像失败不回滚 life 事件，但会明确报错（MEMORY_MIRROR_FAILED）。
//   3) 去重键默认 = memoryKind + 规范化正文的 sha256 前缀；重复写入返回 skipped。
//   4) 核心身份（identity）永远不能通过 remember() 写，必须人工改 persona.md。
import crypto from 'node:crypto'
import { lifeStore } from './life-runtime.mjs'
import * as mem from './memory.mjs'
import { loadPersona } from './persona.mjs'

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
        at: String(entry.at ?? new Date().toISOString()),
      },
    }, dedupeKey)
  } catch (e) {
    throw new MemoryError('MEMORY_WRITE_FAILED', '记忆写入失败（life 事件未落盘）：' + e.message, { cause: e })
  }
  if (!ev || !ev.id) {
    throw new MemoryError('MEMORY_WRITE_FAILED', 'life 存储没有返回事件 id，视为写入失败')
  }

  const skipped = Number(ev.at) < Date.now() - 5000
  if (skipped) return { ok: true, id: ev.id, kind, dedupeKey, skipped: true, mirrors: [] }

  const mirrors = []
  try {
    if (kind === 'fact') {
      const r = mem.rememberFact({ fact: text, source: entry.source ?? '对话', confidence, topic: entry.topic ?? '其他' })
      mirrors.push({ target: 'owner.md', id: r.id })
    } else if (kind === 'correction') {
      const r = mem.correctFact({ id: String(entry.id), reason: String(entry.reason ?? '后续证据'), value: text })
      mirrors.push({ target: 'owner.md', id: r.newId, corrected: r.corrected })
    } else if (kind === 'experience' || kind === 'important') {
      const file = mem.appendDiary({ note: text, important: kind === 'important' })
      mirrors.push({ target: 'diary', file })
    } else if (kind === 'task') {
      const file = mem.appendTaskLog({ task: String(entry.task ?? 'bili-patrol'), note: text })
      mirrors.push({ target: 'tasks', file })
    } else if (kind === 'style') {
      const file = mem.appendStyleNote(text)
      mirrors.push({ target: 'growth/style.md', file })
    }
    // inference / pending 只进事件流（它们是「还不该被当成事实」的东西）
  } catch (e) {
    throw new MemoryError('MEMORY_MIRROR_FAILED', '事件已落盘（' + ev.id + '），但可读镜像写入失败：' + e.message, { cause: e, eventId: ev.id })
  }

  mem.rebuildIndex()
  return { ok: true, id: ev.id, kind, dedupeKey, skipped: false, mirrors }
}

/**
 * 统一读取。返回带预算的文本 + 结构化分区。
 * @param {object} opts
 *   scene: 'wake'（默认）| 'feishu' | 'public-recommendation' …（用于事件可见性）
 *   query: 关键词（可选，走 life FTS/检索 + 文件召回）
 *   budget: 字符预算（默认 1200，最小 200）
 *   store: 注入用
 */
export function context({ scene = 'wake', query = '', budget = 1200, store = null } = {}) {
  const limit = Math.max(200, Math.min(8000, Number(budget) || 1200))
  const warnings = []
  let life = store
  if (!life) {
    try { life = lifeStore() } catch (e) { warnings.push('life 存储不可用：' + e.message) }
  }

  const state = mem.readState()
  const stateLines = [
    state.lastWake ? `- 上次苏醒：${state.lastWake}` : '',
    state.lastTask ? `- 上次任务：${state.lastTask}` : '',
    state.progress ? `- 进度：${state.progress}` : '',
    state.unfinished ? `- 未完成：${state.unfinished}` : '',
    state.waiting ? `- 等主人回应：${state.waiting}` : '',
  ].filter(Boolean)

  const facts = mem.effectiveFacts(8).map((l) => l.replace(/^\|\s*\[f\d+\]\s*\|\s*/, '- ').replace(/\s*\|\s*/g, ' · ').replace(/\s·\s有效$/, ''))

  const tasks = mem.recentTaskLines(5)
  const diary = mem.recentDiaryText(2, 8)
  const style = mem.readStyle(5)

  let hits = []
  if (query && life?.search) {
    try {
      // 检索不按场景过滤：记忆是「想起」，不是「当前该不该看见」
      hits = life.search(String(query), { limit: 6 }).map((e) => ({
        kind: e.data?.memoryKind || e.kind,
        at: new Date(e.at).toISOString().slice(0, 16).replace('T', ' '),
        text: String(e.text || '').slice(0, 160),
        source: e.data?.source || e.origin || 'life',
      }))
    } catch (e) { warnings.push('life 检索失败：' + e.message) }
  }
  const fileHits = query ? mem.recall(query, 4) : []

  const sections = []
  sections.push({ title: '【身份】', lines: [mem.identityDigest()] })
  if (stateLines.length) sections.push({ title: '【当前状态】', lines: stateLines })
  if (tasks.length) sections.push({ title: '【任务进度】', lines: tasks })
  if (facts.length) sections.push({ title: '【主人档案·事实】', lines: facts })
  if (hits.length) sections.push({ title: `【经历·检索「${query}」】`, lines: hits.map((h) => `- [${h.kind} · ${h.at} · ${h.source}] ${h.text}`) })
  if (fileHits.length) sections.push({ title: '【记忆文件命中】', lines: fileHits.map((h) => `- ${h.file}:${h.line} ${h.text}`) })
  if (!hits.length && !fileHits.length && diary) sections.push({ title: '【最近经历】', lines: diary.split('\n').slice(0, 8) })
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
    query,
    budget: limit,
    used: text.length,
    truncated,
    text,
    sections: Object.fromEntries(sections.map((s) => [s.title.replace(/[【】]/g, ''), s.lines])),
    refs: [
      { source: 'memory/state.json', kind: 'state' },
      { source: 'memory/owner.md', kind: 'fact' },
      { source: 'memory/tasks/*.md', kind: 'task' },
      ...(query ? [{ source: 'life.events(search)', kind: 'experience' }, { source: 'memory/**/*.md(recall)', kind: 'file-hit' }] : []),
    ],
    warnings,
  }
}

/** 记忆体检：统计各层条数。 */
export function memoryStatus(store = null) {
  const life = store ?? (() => { try { return lifeStore() } catch { return null } })()
  let events = null
  try { events = life?.search?.('', { limit: 500 })?.length ?? null } catch { events = null }
  return {
    persona: loadPersona().source,
    files: {
      identity: mem.identityDigest() !== '' ? 'present' : 'missing',
      ownerFacts: mem.effectiveFacts(200).length,
      diaryDays: mem.listDiary(60).length,
      styleNotes: mem.readStyle(500).length,
    },
    lifeEvents: events,
    kinds: MEMORY_KINDS,
  }
}
