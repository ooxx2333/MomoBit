// 长期兴趣学习（2026-12-05 加）：把「主人的反馈」变成可衰减的权重，喂给 feed 排序。
//
// 为什么单独一层：`life` 记的是"她经历了什么"，这里记的是"主人对什么有反应"——
// 两者混在一起会让她的自我经历被偏好标签污染。
//
// 文件：<HOME>/.bili-ai/interest-profile.json
//   { version:1,
//     events:[{ts,bvid,signal,topic,mid,up,title,note}],      // 原始反馈，永不丢
//     topics:{[topic]:{score,lastAt}},                        // 主题权重（分数+最近一次时间）
//     ups:{[mid]:{name,score,lastAt,good,bad}},               // UP 优先级
//     weekly:[{week,at,file,summary}] }                        // 周报索引
//
// 衰减：有效权重 = score × 0.5^(天数/30)。一次点赞不会翻盘，持续喜欢才会推高。
import fs from 'node:fs'
import path from 'node:path'
import { HOME } from './paths.mjs'
import { dshPath } from './paths.mjs'

const dir = path.join(HOME, '.bili-ai')
const file = path.join(dir, 'interest-profile.json')
const DECAY_DAYS = 30
const DAY = 86400000

export const SIGNALS = {
  like:      { delta: 1.0, label: '👍 喜欢', kind: 'topic' },
  treasure:  { delta: 2.0, label: '⭐ 宝藏', kind: 'topic' },
  dislike:   { delta: -1.2, label: '👎 不喜欢', kind: 'topic' },
  skip:      { delta: -1.5, label: '🙈 不感兴趣', kind: 'topic' },
  like_up:   { delta: 0.8, label: '❤️ 喜欢这个 UP', kind: 'up' },
}

export function interestPath() { return file }

const empty = () => ({ version: 1, events: [], topics: {}, ups: {}, weekly: [] })

export function loadInterest() {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { ...empty(), ...j, topics: j.topics ?? {}, ups: j.ups ?? {}, events: j.events ?? [], weekly: j.weekly ?? [] }
  } catch { return empty() }
}

export function saveInterest(p) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, JSON.stringify(p, null, 2))
}

function decayed(score, lastAt, now = Date.now()) {
  if (!Number.isFinite(score)) return 0
  if (!lastAt) return score
  const days = Math.max(0, (now - lastAt) / DAY)
  return score * Math.pow(0.5, days / DECAY_DAYS)
}

// 标题里不一定出现「萌宠」两个字，常见的是「猫咪」「狗子」——按近义词扩展一次匹配，
// 否则所有真实候选都会被归到「其他」，偏好学习就等于没做。
const SYNONYMS = {
  萌宠: /猫|狗狗|狗子|汪星|宠物|兔|仓鼠|动物|喵/,
  美食: /美食|吃播|做饭|料理|探店|小吃|食堂/,
  旅行: /旅行|旅游|风景|自驾|露营|徒步/,
  游戏实况: /实况|攻略|试玩|通关|解说/,
  电竞: /电竞|比赛|赛事|LPL|KPL|冠军|联赛/,
  绝区零: /绝区零|ZZZ|代理人/i,
  鸣潮: /鸣潮|Wuthering/i,
  单机游戏: /单机|Steam|主机|PS5|Switch/i,
  独立游戏: /独立游戏|indie|小游戏|独立开发/i,
  鬼畜: /鬼畜|音MAD|调音|鬼畜素材/i,
  整活: /整活|沙雕|搞笑|笑死|离谱|抽象/,
  沙雕: /沙雕|憨憨|搞笑/,
  动漫MAD: /MAD|AMV|手书|静止系|动画剪辑/i,
  虚拟主播: /虚拟主播|VTuber|VUP|皮套|管人/i,
  Cosplay: /cosplay|coser|出cos|cos/i,
  冷知识: /冷知识|小知识|你知道吗/,
  历史科普: /历史|古代|王朝|战争史|考古/,
  科学科普: /科学|物理|化学|宇宙|天文|生物|医学/,
}

/** 从标题里认兴趣主题：先看 config.preferences.like 的字面命中，再按近义词扩展，认不出算「其他」。 */
export function topicOf(title = '') {
  let likes = []
  try {
    const c = JSON.parse(fs.readFileSync(dshPath('bili-whale.config.json'), 'utf8').replace(/^\uFEFF/, ''))
    likes = c?.preferences?.like ?? []
  } catch {}
  const t = String(title)
  const direct = likes.find((k) => k && t.includes(String(k)))
  if (direct) return direct
  const bySyn = likes.find((k) => SYNONYMS[k]?.test(t))
  return bySyn || '其他'
}

export function weightOf(p, topic, now = Date.now()) {
  // 「其他」是兜底桶，不参与加减分（否则一条 👎 会让所有认不出主题的视频一起掉分）
  if (!topic || topic === '其他') return 0
  const e = p.topics[topic]
  return e ? decayed(e.score, e.lastAt, now) : 0
}

export function upWeight(p, mid, now = Date.now()) {
  const e = p.ups[String(mid)]
  return e ? decayed(e.score, e.lastAt, now) : 0
}

/**
 * 记录一次反馈。返回 {signal, topic, boostAfter}。
 * `--up` 语义：这次反馈是针对 UP 主的（❤️），而不是视频内容。
 */
export function recordFeedback({ bvid = '', signal, topic, mid = '', up = '', title = '', note = '', now = Date.now() }) {
  const spec = SIGNALS[signal]
  if (!spec) throw new Error(`未知反馈 ${signal}；可用：${Object.keys(SIGNALS).join(' / ')}`)
  const p = loadInterest()
  const t = topic || topicOf(title)
  if (spec.kind === 'up') {
    if (!mid) throw new Error('❤️ 需要知道 UP 的 mid（--up <mid>）')
    const cur = p.ups[String(mid)] ?? { name: up, score: 0, lastAt: now, good: 0, bad: 0 }
    cur.score = decayed(cur.score, cur.lastAt, now) + spec.delta
    cur.lastAt = now; cur.good += 1; cur.name = up || cur.name
    p.ups[String(mid)] = cur
  } else {
    const cur = p.topics[t] ?? { score: 0, lastAt: now }
    cur.score = decayed(cur.score, cur.lastAt, now) + spec.delta
    cur.lastAt = now
    p.topics[t] = cur
    if (mid) {
      const u = p.ups[String(mid)] ?? { name: up, score: 0, lastAt: now, good: 0, bad: 0 }
      u.lastAt = now
      if (spec.delta > 0) u.good += 1; else u.bad += 1
      if (up) u.name = up
      p.ups[String(mid)] = u
    }
  }
  p.events.push({ ts: now, bvid: String(bvid), signal, topic: t, mid: String(mid), up: String(up), title: String(title).slice(0, 120), note: String(note).slice(0, 200) })
  if (p.events.length > 2000) p.events = p.events.slice(-2000)
  saveInterest(p)
  return { signal, topic: t, boostAfter: spec.kind === 'up' ? upWeight(p, mid, now) : weightOf(p, t, now) }
}

/** feed 用：这条候选在她长期兴趣里值几分（-6…+8）。 */
export function boostFor({ title = '', mid = '', up = '' }, now = Date.now()) {
  const p = loadInterest()
  const t = topicOf(title)
  const tw = weightOf(p, t, now)
  const uw = mid ? upWeight(p, mid, now) : 0
  const raw = tw * 2 + uw * 3
  return Math.max(-6, Math.min(8, raw))
}

export function profileSnapshot(now = Date.now()) {
  const p = loadInterest()
  const topics = Object.entries(p.topics)
    .map(([topic, e]) => ({ topic, weight: Number(decayed(e.score, e.lastAt, now).toFixed(2)), lastAt: e.lastAt }))
    .sort((a, b) => b.weight - a.weight)
  const ups = Object.entries(p.ups)
    .map(([mid, e]) => ({ mid, name: e.name ?? '', weight: Number(decayed(e.score, e.lastAt, now).toFixed(2)), good: e.good ?? 0, bad: e.bad ?? 0, lastAt: e.lastAt }))
    .sort((a, b) => b.weight - a.weight)
  const counts = {}
  for (const e of p.events) counts[e.signal] = (counts[e.signal] ?? 0) + 1
  return { topics, ups, counts, events: p.events.length, weekly: p.weekly.length }
}

/** 每周总结：只汇总数据，不编故事。 */
export function weeklySummary(now = Date.now()) {
  const p = loadInterest()
  const since = now - 7 * DAY
  const week = p.events.filter((e) => e.ts >= since)
  const bySignal = {}
  const topics = {}
  const ups = {}
  for (const e of week) {
    bySignal[e.signal] = (bySignal[e.signal] ?? 0) + 1
    if (e.topic && e.topic !== '其他') topics[e.topic] = (topics[e.topic] ?? 0) + 1
    if (e.mid) ups[e.mid] = ups[e.mid] ?? { mid: e.mid, name: e.up, n: 0 }
    if (e.mid && p.ups[e.mid]) ups[e.mid].n += 1
  }
  const good = week.filter((e) => e.signal === 'like' || e.signal === 'treasure')
  const bad = week.filter((e) => e.signal === 'dislike' || e.signal === 'skip')
  const d = new Date(now)
  const first = new Date(now); first.setDate(d.getDate() - 6)
  const fmt = (x) => `${x.getMonth() + 1}/${x.getDate()}`
  const lines = [
    `# 兴趣周报 ${fmt(first)}–${fmt(d)}`,
    '',
    `反馈 ${week.length} 条：👍 ${bySignal.like ?? 0} · ⭐ ${bySignal.treasure ?? 0} · 👎 ${bySignal.dislike ?? 0} · 🙈 ${bySignal.skip ?? 0} · ❤️ ${bySignal.like_up ?? 0}`,
    '',
    good.length ? `## 被肯定的内容` : '## 被肯定的内容（本周没有）',
    ...good.slice(0, 10).map((e) => `- ${e.title || e.bvid}（${e.topic}）${e.note ? ' — ' + e.note : ''}`),
    '',
    bad.length ? `## 被否定的内容` : '## 被否定的内容（本周没有）',
    ...bad.slice(0, 10).map((e) => `- ${e.title || e.bvid}（${e.topic}）${e.note ? ' — ' + e.note : ''}`),
    '',
    '## 主题计数',
    ...(Object.keys(topics).length ? Object.entries(topics).sort((a, b) => b[1] - a[1]).map(([t, n]) => `- ${t}: ${n}`) : ['- （本周没有可归类的主题）']),
    '',
    '## 下周建议（按数据推导，不是拍脑袋）',
    `- 正反馈主题：${Object.entries(topics).filter(([t]) => good.some((e) => e.topic === t)).map(([t]) => t).join('、') || '暂无'}`,
    `- 负反馈主题：${Object.entries(topics).filter(([t]) => bad.some((e) => e.topic === t)).map(([t]) => t).join('、') || '暂无'}`,
    `- 继续观察的 UP：${Object.values(ups).filter((u) => u.n > 0).slice(0, 5).map((u) => `${u.name || u.mid}（${u.n}）`).join('、') || '暂无'}`,
    '',
  ]
  const text = lines.join('\n')
  return { text, weekStart: since, counts: bySignal, topics, ups, events: week.length }
}

/** 把周报写进 ~/.bili-ai/weekly/ 并记索引；返回文件路径。 */
export function saveWeekly(text, now = Date.now()) {
  const d = new Date(now)
  const onejan = new Date(d.getFullYear(), 0, 1)
  const weekNo = Math.ceil((((d - onejan) / DAY) + onejan.getDay() + 1) / 7)
  const name = `${d.getFullYear()}-W${String(weekNo).padStart(2, '0')}.md`
  const out = path.join(dir, 'weekly')
  fs.mkdirSync(out, { recursive: true })
  const p = path.join(out, name)
  fs.writeFileSync(p, text)
  const prof = loadInterest()
  prof.weekly = [...(prof.weekly ?? []).filter((w) => w.week !== name), { week: name, at: now, file: p }]
  saveInterest(prof)
  return p
}

/** 从主人私信里读反馈：`👍 BV1xx` / `⭐ BV1xx 真的很顶` / `❤️ UP 123456`。 */
export function parseFeedbackText(text) {
  const t = String(text ?? '')
  const map = [['👍', 'like'], ['⭐', 'treasure'], ['👎', 'dislike'], ['🙈', 'skip'], ['❤️', 'like_up'], ['❤', 'like_up']]
  const hit = map.find(([e]) => t.includes(e))
  if (!hit) return null
  const bv = (t.match(/BV[0-9A-Za-z]{10}/) ?? [])[0] ?? ''
  const upMid = (t.match(/(?:UP|up|uid)\s*[:：]?\s*(\d{3,})/) ?? [])[1] ?? ''
  const note = t.replace(/[👍⭐👎🙈❤]/g, '').replace(/BV[0-9A-Za-z]{10}/, '').trim().slice(0, 160)
  return { signal: hit[1], bvid: bv, mid: upMid, note }
}
