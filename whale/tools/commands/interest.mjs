#!/usr/bin/env node
// 长期兴趣学习：主人的反馈 → 权重 → feed 排序 → 每周总结。
//
// 用法：
//   node bili.mjs interest feedback <BV> --like|--dislike|--treasure|--skip [--up <mid> --up-name <昵称>] [--note …]
//   node bili.mjs interest like-up <mid> --name <昵称>          # ❤️ 喜欢这个 UP
//   node bili.mjs interest from-dm --text "👍 BV1xx 真的很顶"     # 从主人私信里解析反馈
//   node bili.mjs interest profile [--json]                      # 长期画像
//   node bili.mjs interest weekly [--save] [--json]              # 生成周报（--save 落盘）
//   node bili.mjs interest reset                                 # 清空画像（谨慎）
//
// 反馈语义（一次点赞不会翻盘，权重会按 30 天半衰期衰减）：
//   👍 like +1.0 / ⭐ treasure +2.0 / 👎 dislike −1.2 / 🙈 skip −1.5 / ❤️ 喜欢UP +0.8
import fs from 'node:fs'
import { dshPath } from '../lib/paths.mjs'
import { loadInterest, parseFeedbackText, profileSnapshot, recordFeedback, saveInterest, saveWeekly, weeklySummary } from '../lib/interest.mjs'

const argv = process.argv.slice(2)
const flag = (n) => argv.includes(`--${n}`)
const flat = (n) => {
  const i = argv.indexOf(`--${n}`)
  if (i < 0) return undefined
  const v = argv[i + 1]
  return v === undefined || String(v).startsWith('--') ? true : v
}
const pos = argv.slice(1).filter((x) => !String(x).startsWith('--'))
const cmd = argv[0]
const usage = () => {
  console.log('用法: interest feedback <BV> --like|--dislike|--treasure|--skip [--up <mid> --up-name …] [--note …]')
  console.log('      interest like-up <mid> --name … | interest from-dm --text "👍 BV1xx"')
  console.log('      interest profile [--json] | interest weekly [--save] [--json] | interest reset')
  process.exit(2)
}
const titleOf = (bvid) => {
  try {
    const f = dshPath('whale-work', 'cache', 'video-meta.json')
    const j = JSON.parse(fs.readFileSync(f, 'utf8'))
    return j?.[bvid]?.title ?? ''
  } catch { return '' }
}

try {
  if (cmd === 'feedback') {
    const bv = pos[0]
    if (!bv) usage()
    const signal = ['like', 'dislike', 'treasure', 'skip'].find((s) => flag(s))
    if (!signal) throw new Error('必须给 --like / --dislike / --treasure / --skip 之一')
    const r = recordFeedback({
      bvid: bv, signal,
      topic: flat('topic'), mid: flat('up'), up: flat('up-name'),
      title: flat('title') ?? titleOf(bv), note: flat('note'),
    })
    console.log(`已记录 ${signal}（主题「${r.topic}」，该主题当前权重 ${r.boostAfter.toFixed(2)}）`)
  } else if (cmd === 'like-up') {
    const mid = pos[0]
    if (!mid) usage()
    const r = recordFeedback({ signal: 'like_up', mid, up: flat('name'), title: flat('title') })
    console.log(`已记录 ❤️ ${flat('name') ?? mid}（该 UP 当前权重 ${r.boostAfter.toFixed(2)}）`)
  } else if (cmd === 'from-dm') {
    const text = flat('text')
    const hit = parseFeedbackText(text)
    if (!hit) { console.log('这条私信里没认出反馈（需要 👍/⭐/👎/🙈/❤️ 加 BV 号）'); process.exit(0) }
    const r = recordFeedback({ ...hit, title: hit.bvid ? titleOf(hit.bvid) : '' })
    console.log(`已从私信记录 ${hit.signal}${hit.bvid ? ' ' + hit.bvid : ''}（主题「${r.topic}」）`)
  } else if (cmd === 'profile') {
    const s = profileSnapshot()
    if (flag('json')) { console.log(JSON.stringify(s)); process.exit(0) }
    console.log(`累计反馈 ${s.events} 条（👍 ${s.counts.like ?? 0} / ⭐ ${s.counts.treasure ?? 0} / 👎 ${s.counts.dislike ?? 0} / 🙈 ${s.counts.skip ?? 0} / ❤️ ${s.counts.like_up ?? 0}），周报 ${s.weekly} 份`)
    console.log('主题权重：' + (s.topics.length ? s.topics.map((t) => `${t.topic} ${t.weight}`).join(' · ') : '（还没有）'))
    console.log('UP 优先级：' + (s.ups.length ? s.ups.map((u) => `${u.name || u.mid} ${u.weight}`).join(' · ') : '（还没有）'))
  } else if (cmd === 'weekly') {
    const w = weeklySummary()
    if (flag('json')) { console.log(JSON.stringify({ ...w, text: undefined })); process.exit(0) }
    console.log(w.text)
    if (flag('save')) console.log(`已保存：${saveWeekly(w.text)}`)
  } else if (cmd === 'reset') {
    if (!flag('yes')) throw new Error('清空画像需要 --yes')
    saveInterest({ version: 1, events: [], topics: {}, ups: {}, weekly: [] })
    console.log('已清空兴趣画像')
  } else usage()
} catch (e) {
  console.error(`✗ ${e?.message ?? e}`)
  process.exit(1)
}
