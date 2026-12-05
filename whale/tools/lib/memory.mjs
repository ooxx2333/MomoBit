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

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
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
export function initIdentity() {
  ensure()
  if (fs.existsSync(IDENTITY)) return { created: false, path: IDENTITY }
  const persona = read(path.join(HOME, '.bili-ai', 'persona.md'), '').trim()
  const text = [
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
    '## 表达基准',
    '像发消息一样说话：一次一件事，最多四句；颜文字一次两三个就够；',
    '一段里叫一次「主人」；不用「经检索发现」「现向您推荐」这类腔调。',
    '',
    '---',
    '## 人设原文（风格参考，启动时不重复注入）',
    persona || '（暂无 persona.md）',
  ].join('\n')
  write(IDENTITY, text)
  return { created: true, path: IDENTITY }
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

export function rememberFact({ fact, source = '对话', confidence = 'mid', topic = '其他' }) {
  ensure()
  let text = readOwner()
  if (!text) text = '# 主人档案（记录主人是谁、喜欢什么、怎么相处）\n\n| id | 事实 | 主题 | 来源 | 时间 | 置信度 | 状态 |\n|---|---|---|---|---|---|---|\n'
  const id = nextFactId(text)
  const row = `| [${id}] | ${fact.replace(/\|/g, '｜')} | ${topic} | ${source.replace(/\|/g, '｜')} | ${todayKey()} | ${confidence} | 有效 |`
  write(OWNER, text.trimEnd() + '\n' + row + '\n')
  return { id, fact }
}

export function correctFact({ id, reason, value }) {
  ensure()
  let text = readOwner()
  if (!text) throw new Error('还没有主人档案')
  const lineRe = new RegExp('^\\| \\[' + id + '\\].*$', 'm')
  if (!lineRe.test(text)) throw new Error('找不到 ' + id)
  text = text.replace(lineRe, (line) => line.replace(/\|\s*有效\s*\|$/, '| 已被修正 |'))
  const newId = nextFactId(text)
  text = text.trimEnd() + '\n' + `| [${newId}] | ${value.replace(/\|/g, '｜')}（修正 ${id}：${reason.replace(/\|/g, '｜')}） | 修正 | 后续证据 | ${todayKey()} | high | 有效 |\n`
  write(OWNER, text)
  return { corrected: id, newId }
}

export function effectiveFacts(limit = 12) {
  const lines = readOwner().split('\n').filter((l) => /^\|\s*\[f\d+\]/.test(l) && l.includes('| 有效 |'))
  return lines.slice(-limit)
}

// ---------- 第三层：共同经历（日记 + 任务日志）----------
export function appendDiary({ note, important = false, date = todayKey() }) {
  ensure()
  const file = path.join(DIARY_DIR, date + '.md')
  if (!fs.existsSync(file)) write(file, `# ${date} 的经历\n\n`)
  fs.appendFileSync(file, `- ${nowText().slice(11)} ${important ? '⭐ ' : ''}${note.trim()}\n`, 'utf8')
  return file
}

export function appendTaskLog({ task = 'bili-patrol', note }) {
  ensure()
  const file = path.join(TASKS_DIR, task + '.md')
  if (!fs.existsSync(file)) write(file, `# 任务记忆：${task}\n\n`)
  fs.appendFileSync(file, `- ${nowText()} ${note.trim()}\n`, 'utf8')
  return file
}

export function listDiary(limit = 7) {
  if (!fs.existsSync(DIARY_DIR)) return []
  return fs.readdirSync(DIARY_DIR).filter((f) => f.endsWith('.md')).sort().slice(-limit).reverse()
}

// ---------- 第四层：当前状态 ----------
export function readState() {
  try { return JSON.parse(read(STATE_JSON, '{}')) } catch { return {} }
}

export function writeState(patch = {}) {
  ensure()
  const cur = readState()
  const next = { ...cur, ...patch, updatedAt: nowText() }
  write(STATE_JSON, JSON.stringify(next, null, 2))
  const md = [
    '# 当前状态',
    '',
    `- 上次苏醒：${next.lastWake || '未知'}`,
    `- 上次任务：${next.lastTask || '无'}`,
    `- 当前进度：${next.progress || '无'}`,
    `- 未完成：${next.unfinished || '无'}`,
    `- 等主人回应：${next.waiting || '无'}`,
    `- 最近一次重要互动：${next.lastInteraction || '无'}`,
    '',
    `（更新于 ${next.updatedAt}）`,
  ].join('\n')
  write(STATE_MD, md)
  return next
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
        hits.push({ file: path.relative(MEMORY_DIR, f), line: i + 1, text: lines[i].trim().slice(0, 200) })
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
  if (!fs.existsSync(IDENTITY)) initIdentity()
  if (!fs.existsSync(INDEX)) rebuildIndex()
  const st = readState()
  const out = [
    '【身份摘要】',
    identityDigest(),
    '',
    '【当前状态】',
    read(STATE_MD).trim() || '（还没有状态记录）',
    '',
    '【主人档案·有效】',
    (effectiveFacts(10).join('\n') || '（还没有记录）'),
    '',
    '【记忆地图】',
    read(INDEX).trim(),
    '',
    '提示：需要旧事再 `memory recall <词>`；不要为了回忆把历史全读一遍。',
  ].join('\n')
  return out.length > 3000 ? out.slice(0, 3000) + '\n…（已截断）' : out
}
