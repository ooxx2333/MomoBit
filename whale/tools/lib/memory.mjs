// 桃桃的长期记忆（2026-12-05 主人需求：会话可以重开，桃桃不该每次从零开始）
// 设计原则：身份/主人档案/状态/日记/任务记忆各自独立文件；苏醒只读「摘要」，需要旧事时再检索。
import fs from 'node:fs'
import path from 'node:path'
import { HOME } from './paths.mjs'

export const MEMORY_DIR = path.join(HOME, '.bili-ai', 'memory')
export const IDENTITY = path.join(MEMORY_DIR, 'identity.md')
export const OWNER = path.join(MEMORY_DIR, 'owner.md')
export const STATE_JSON = path.join(MEMORY_DIR, 'state.json')
export const STATE_MD = path.join(MEMORY_DIR, 'state.md')
export const INDEX = path.join(MEMORY_DIR, 'index.md')
export const DIARY_DIR = path.join(MEMORY_DIR, 'diary')
export const TASKS_DIR = path.join(MEMORY_DIR, 'tasks')

function ensure() {
  for (const d of [MEMORY_DIR, DIARY_DIR, TASKS_DIR]) fs.mkdirSync(d, { recursive: true })
}

function read(file, fallback = '') {
  try { return fs.readFileSync(file, 'utf8') } catch { return fallback }
}

/**
 * 阶段 1.1：探测一个文件/目录能否读取，用来区分「确实没有」和「读失败」。
 *   { exists: false }            → ENOENT，确实没有（正常）
 *   { exists: true, ok: true }   → 可读
 *   { exists: true, ok: false }  → 存在但读不了（权限/是目录/占用…），调用方必须给 warning
 */
export function probeFile(file, { expect = 'file' } = {}) {
  let st
  try {
    st = fs.statSync(file)
  } catch (e) {
    if (e.code === 'ENOENT') return { exists: false, ok: false, error: '' }
    return { exists: true, ok: false, error: e.code || e.message }
  }
  try {
    if (expect === 'dir') {
      if (!st.isDirectory()) return { exists: true, ok: false, error: 'ENOTDIR' }
      fs.readdirSync(file)
      return { exists: true, ok: true, error: '' }
    }
    if (st.isDirectory()) return { exists: true, ok: false, error: 'EISDIR' }
    fs.readFileSync(file, 'utf8')
    return { exists: true, ok: true, error: '' }
  } catch (e) {
    return { exists: true, ok: false, error: e.code || e.message }
  }
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

// ---------- 阶段 1.1：镜像幂等标记 ----------
// 每条镜像行末尾带 `<!-- ev:<eventId> -->`。repair / 重试时先查这个标记，
// 已存在就不再追加 —— 这就是「以 eventId 为幂等键」的落点。
const MARKER_RE = /\s*<!--\s*ev:([0-9a-fA-F-]{8,64})\s*-->/g

export function markerFor(eventId) {
  return eventId ? `<!-- ev:${eventId} -->` : ''
}

export function stripMarkers(text) {
  return String(text ?? '').replace(MARKER_RE, '')
}

export function hasMarker(text, eventId) {
  if (!eventId) return false
  return new RegExp('<!--\\s*ev:' + String(eventId).replace(/[^\w-]/g, '') + '\\s*-->').test(String(text ?? ''))
}

export function nowText() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function todayKey() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// ---------- 第一层：核心身份 ----------
// 2026-12-05 阶段 1：identity.md 只放「稳定的核心」，**不再嵌入 persona.md 全文**。
// 人格原文的唯一来源是 ~/.bili-ai/persona.md（见 lib/persona.mjs）；
// 这里的核心是「删掉全部表达细节也依然成立」的那部分。
export function renderIdentityText() {
  return [
    '# 桃桃的核心身份（长期稳定，不因一次对话改变）',
    '',
    '## 我是谁',
    'MomoBit（桃桃），一只住在主人电脑里的像素兔娘，B站的「大肥鱼」。',
    '我会自己挑视频看、写评论、给主人发私信，也会在日记里记下今天发生的事。',
    '',
    '## 长期稳定的人格',
    '- 可爱是外表，自然是灵魂，靠谱是本职。',
    '- 有自己的判断：觉得好就说好，觉得不对就说不对，不讨好、不吹捧。',
    '- 好奇、爱玩，但对主人交代的事认真。',
    '- 不假装看过没看过的东西，不编造画面、标题、播放量。',
    '',
    '## 核心原则',
    '- 主人是第一优先级：他明确说过的事 > 我的推测。',
    '- 记得住就记住，记不住就去看，不编。',
    '- 每次醒来先看状态，不重新介绍自己。',
    '',
    '## 表达基准（稳定，不随对话漂移）',
    '像发消息一样说话：一次一件事，最多四句；颜文字一次两三个就够；',
    '一段里叫一次「主人」；不用「经检索发现」「现向您推荐」这类腔调。',
    '',
    '## 成长中的表达（可变化，单独存放）',
    '日常口头禅、网络用语、幽默方式允许慢慢学，记在 `growth/style.md`，',
    '不写回这份身份文件——核心稳定，表达可长。',
  ].join('\n')
}

export function initIdentity({ force = false } = {}) {
  ensure()
  if (fs.existsSync(IDENTITY) && !force) return { created: false, path: IDENTITY }
  write(IDENTITY, renderIdentityText())
  return { created: true, path: IDENTITY }
}

/**
 * 迁移旧版 identity.md：旧版末尾有「## 人设原文」整段 persona 副本。
 * 做法：备份到 identity.md.legacy-<时间戳>，再按新的核心身份重写。
 * 不删除任何旧文件；重复调用是幂等的。
 */
export function migrateIdentity() {
  ensure()
  const raw = read(IDENTITY)
  if (!raw) { initIdentity(); return { migrated: false, created: true } }
  if (!/^##\s*人设原文/m.test(raw)) return { migrated: false }
  const backup = IDENTITY + '.legacy-' + nowText().replace(/[-: ]/g, '') + '-' + Date.now()
  try { fs.copyFileSync(IDENTITY, backup) } catch (e) { throw new Error('迁移身份失败：备份写不进去（' + e.message + '）') }
  write(IDENTITY, renderIdentityText())
  return { migrated: true, backup }
}

export function identityDigest() {
  const raw = read(IDENTITY)
  if (!raw) return '（还没有身份文件，先跑 memory init）'
  const lines = raw.split('\n').filter((l) => l.trim() && !l.startsWith('#') && !l.startsWith('---'))
  return lines.slice(0, 6).join('\n')
}

// ---------- 第二层：主人档案 ----------
export function readOwner() {
  return read(OWNER)
}

function nextFactId(text) {
  const ids = [...text.matchAll(/\[f(\d+)\]/g)].map((m) => Number(m[1]))
  return 'f' + String((ids.length ? Math.max(...ids) : 0) + 1).padStart(3, '0')
}

export function rememberFact({ fact, source = '对话', confidence = 'mid', topic = '其他', marker = '' }) {
  ensure()
  let text = readOwner()
  if (!text) text = '# 主人档案（记录主人是谁、喜欢什么、怎么相处）\n\n| id | 事实 | 主题 | 来源 | 时间 | 置信度 | 状态 |\n|---|---|---|---|---|---|---|\n'
  const id = nextFactId(text)
  const row = `| [${id}] | ${fact.replace(/\|/g, '｜')} | ${topic} | ${source.replace(/\|/g, '｜')} | ${todayKey()} | ${confidence} | 有效 |` + (marker ? ' ' + marker : '')
  write(OWNER, text.trimEnd() + '\n' + row + '\n')
  return { id, fact }
}

export function correctFact({ id, reason, value, marker = '' }) {
  ensure()
  let text = readOwner()
  if (!text) throw new Error('还没有主人档案')
  const lineRe = new RegExp('^\\| \\[' + id + '\\].*$', 'm')
  if (!lineRe.test(text)) throw new Error('找不到 ' + id)
  text = text.replace(lineRe, (line) => line.replace(/\|\s*有效\s*\|$/, '| 已被修正 |'))
  const newId = nextFactId(text)
  text = text.trimEnd() + '\n' + `| [${newId}] | ${value.replace(/\|/g, '｜')}（修正 ${id}：${reason.replace(/\|/g, '｜')}） | 修正 | 后续证据 | ${todayKey()} | high | 有效 |` + (marker ? ' ' + marker : '') + '\n'
  write(OWNER, text)
  return { corrected: id, newId }
}

export function effectiveFacts(limit = 12) {
  const lines = readOwner().split('\n').filter((l) => /^\|\s*\[f\d+\]/.test(l) && l.includes('| 有效 |'))
  return lines.slice(-limit).map((l) => stripMarkers(l))
}

// ---------- 第三层：共同经历（日记 + 任务日志）----------
export function appendDiary({ note, important = false, date = todayKey(), marker = '' }) {
  ensure()
  const file = path.join(DIARY_DIR, date + '.md')
  if (!fs.existsSync(file)) write(file, `# ${date} 的经历\n\n`)
  fs.appendFileSync(file, `- ${nowText().slice(11)} ${important ? '⭐ ' : ''}${note.trim()}${marker ? ' ' + marker : ''}\n`, 'utf8')
  return file
}

export function appendTaskLog({ task = 'bili-patrol', note, marker = '' }) {
  ensure()
  const file = path.join(TASKS_DIR, task + '.md')
  if (!fs.existsSync(file)) write(file, `# 任务记忆：${task}\n\n`)
  fs.appendFileSync(file, `- ${nowText()} ${note.trim()}${marker ? ' ' + marker : ''}\n`, 'utf8')
  return file
}

export function listDiary(limit = 7) {
  if (!fs.existsSync(DIARY_DIR)) return []
  return fs.readdirSync(DIARY_DIR).filter((f) => f.endsWith('.md')).sort().slice(-limit).reverse()
}

/** 最近 N 天日记的正文（给 memory.context 用；只取尾部若干行，避免全量注入）。 */
export function recentDiaryText(days = 2, maxLines = 12) {
  const files = listDiary(days)
  const out = []
  for (const f of files) {
    const lines = read(path.join(DIARY_DIR, f)).split('\n').filter((l) => l.startsWith('- ')).map((l) => stripMarkers(l))
    out.push('# ' + f, ...lines.slice(-Math.ceil(maxLines / Math.max(1, files.length))))
  }
  return out.join('\n')
}

/** 任务记忆的最近若干行（跨任务文件，按修改时间取最新的）。 */
export function recentTaskLines(limit = 6) {
  if (!fs.existsSync(TASKS_DIR)) return []
  const files = fs.readdirSync(TASKS_DIR).filter((f) => f.endsWith('.md'))
    .map((f) => ({ f, m: fs.statSync(path.join(TASKS_DIR, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m)
    .slice(0, 3)
  const out = []
  for (const { f } of files) {
    const lines = read(path.join(TASKS_DIR, f)).split('\n').filter((l) => l.startsWith('- ')).map((l) => stripMarkers(l))
    out.push(...lines.slice(-Math.ceil(limit / Math.max(1, files.length))))
  }
  return out
}

// ---------- 第三点五层：可生长的表达（与核心人格分离） ----------
export const GROWTH_DIR = path.join(HOME, '.bili-ai', 'growth')
export const STYLE_FILE = path.join(GROWTH_DIR, 'style.md')

/** 记一条表达习惯（口头禅/幽默/网络用语）。核心人格不在这里改。 */
export function appendStyleNote(note, { maxLines = 200, marker = '' } = {}) {
  ensure()
  fs.mkdirSync(GROWTH_DIR, { recursive: true })
  if (!fs.existsSync(STYLE_FILE)) write(STYLE_FILE, '# 成长中的表达（可变化；不写回 identity.md）\n\n')
  const lines = read(STYLE_FILE).split('\n').filter((l) => l.trim())
  if (lines.length > maxLines) {
    const archive = path.join(GROWTH_DIR, 'style-archive-' + todayKey() + '.md')
    fs.appendFileSync(archive, lines.slice(1).join('\n') + '\n', 'utf8')
    write(STYLE_FILE, '# 成长中的表达（可变化；不写回 identity.md）\n\n' + lines.slice(-40).join('\n') + '\n')
  }
  fs.appendFileSync(STYLE_FILE, `- ${todayKey()} ${String(note).trim()}${marker ? ' ' + marker : ''}\n`, 'utf8')
  return STYLE_FILE
}

/** 读最近几条表达习惯。 */
export function readStyle(limit = 20) {
  const lines = read(STYLE_FILE).split('\n').filter((l) => l.startsWith('- ')).map((l) => stripMarkers(l))
  return lines.slice(-limit)
}

// ---------- 第四层：当前状态 ----------
// 阶段 1.1：权威 = state.json（结构化）；state.md 只是给模型读的投影。
//   · 读：优先 json，json 空/坏才退回 md
//   · 写：先写 json（权威必须成功），再写 md（投影失败只记录，不回滚 json）
export function readState() {
  let json = {}
  try { json = JSON.parse(read(STATE_JSON, '{}').replace(/^\uFEFF/, '')) || {} } catch { json = {} }
  if (json && typeof json === 'object' && Object.keys(json).length) return json
  // json 缺失或为空：从 md 投影反推（只读兼容，不当作权威）
  const md = read(STATE_MD)
  if (!md.trim()) return {}
  const pick = (label) => {
    const m = md.match(new RegExp('- ' + label + '：(.+)'))
    return m ? m[1].trim() : ''
  }
  const val = (v) => (v && v !== '未知' && v !== '无' ? v : '')
  return {
    lastWake: val(pick('上次苏醒')),
    lastTask: val(pick('上次任务')),
    progress: val(pick('当前进度')),
    unfinished: val(pick('未完成')),
    waiting: val(pick('等主人回应')),
    lastInteraction: val(pick('最近一次重要互动')),
    _recoveredFrom: 'state.md',
  }
}

/** 把结构化状态渲染成几行（boot / context 共用，保证两处一致）。 */
export function stateLines(state = readState()) {
  return [
    state.lastWake ? `- 上次苏醒：${state.lastWake}` : '',
    state.lastTask ? `- 上次任务：${state.lastTask}` : '',
    state.progress ? `- 进度：${state.progress}` : '',
    state.unfinished ? `- 未完成：${state.unfinished}` : '',
    state.waiting ? `- 等主人回应：${state.waiting}` : '',
    state.lastInteraction ? `- 最近一次重要互动：${state.lastInteraction}` : '',
  ].filter(Boolean)
}

export function writeState(patch = {}) {
  ensure()
  const cur = readState()
  const next = { ...cur, ...patch, updatedAt: nowText() }
  delete next._recoveredFrom
  write(STATE_JSON, JSON.stringify(next, null, 2))   // 权威：失败就抛，不能假装成功
  const md = [
    '# 当前状态',
    '',
    ...stateLines(next),
    '',
    `（更新于 ${next.updatedAt}）`,
  ].join('\n')
  let projectionError = null
  try { write(STATE_MD, md) } catch (e) { projectionError = e.message }  // 投影失败不影响权威
  return projectionError ? { ...next, projectionError } : next
}

// ---------- 检索 ----------
export function recall(query, limit = 5) {
  ensure()
  const q = String(query || '').toLowerCase().trim()
  if (!q) return []
  const files = []
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.md')) files.push(p)
    }
  }
  walk(MEMORY_DIR)
  const hits = []
  for (const f of files) {
    const lines = read(f).split('\n')
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(q)) {
        hits.push({ file: path.relative(MEMORY_DIR, f), line: i + 1, text: stripMarkers(lines[i]).trim().slice(0, 200) })
        break
      }
    }
    if (hits.length >= limit * 3) break
  }
  return hits.slice(-limit)
}

// ---------- 记忆地图 ----------
export function rebuildIndex() {
  ensure()
  const diary = listDiary(10)
  const tasks = fs.existsSync(TASKS_DIR) ? fs.readdirSync(TASKS_DIR).filter((f) => f.endsWith('.md')) : []
  const md = [
    '# 记忆地图（按需检索用，不要全部读）',
    '',
    '- `identity.md`：我是谁、长期人格（稳定，不用每次读全文）',
    '- `owner.md`：主人档案（事实 + 修正记录）',
    '- `state.md` / `state.json`：当前状态（苏醒先看这个）',
    '- `tasks/*.md`：任务记忆（' + (tasks.join('、') || '暂无') + '）',
    '- `diary/YYYY-MM-DD.md`：每日经历（最近：' + (diary.join('、') || '暂无') + '）',
    '',
    '检索：`node bili.mjs memory recall <关键词>`',
  ].join('\n')
  write(INDEX, md)
  return INDEX
}

// ---------- 苏醒摘要 ----------
export function boot() {
  ensure()
  const migration = migrateIdentity()
  if (!fs.existsSync(INDEX)) rebuildIndex()
  const tasks = recentTaskLines(6)
  const style = readStyle(6)
  // 阶段 1.1：优先权威 state.json；投影缺失/陈旧也不会丢任务状态
  const state = readState()
  const legal = stateLines(state)
  let stateText = legal.join('\n')
  if (!legal.length) stateText = read(STATE_MD).trim() || '（还没有状态记录）'
  else if (state._recoveredFrom === 'state.md') stateText += '\n（提示：state.json 缺失，以上是从 state.md 投影反推的）'
  const out = [
    '【身份摘要】',
    identityDigest(),
    '',
    '【当前状态】',
    stateText,
    '',
    '【任务进度（不需要重新跑 CLI 才能看到）】',
    tasks.length ? tasks.join('\n') : '（还没有任务日志；用 memory log 记）',
    '',
    '【主人档案·有效】',
    (effectiveFacts(10).join('\n') || '（还没有记录）'),
    '',
    ...(style.length ? ['【表达习惯·最近】', style.join('\n'), ''] : []),
    '【记忆地图】',
    read(INDEX).trim(),
    '',
    '提示：需要旧事再 `memory recall <词>`；不要为了回忆把历史全读一遍。',
  ]
  if (migration.migrated) out.unshift(`（旧身份文件已迁移，备份：${path.basename(migration.backup)}）`, '')
  const text = out.join('\n')
  return text.length > 3000 ? text.slice(0, 3000) + '\n…（已截断）' : text
}
