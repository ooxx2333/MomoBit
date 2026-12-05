#!/usr/bin/env node
// 三级养鱼池：她自己的存货清单（不进推送，直到值得推）。
//
// 用法：
//   node bili.mjs pool add <BV> --tier fish|tasty|treasure [--score 0-20] [--title …] [--up …] [--mid …] [--reason …] [--note …]
//   node bili.mjs pool list [--tier fish|tasty|treasure] [--json]
//   node bili.mjs pool move <BV> --to tasty|treasure|fish
//   node bili.mjs pool push <BV>        # 标记已推给主人（推之前调用）
//   node bili.mjs pool prune [--json]   # 普通鱼 7 天清、优质鱼 3 天没推降级
//   node bili.mjs pool stats [--json]
//
// 分级口径（与 behavior/browse.md 一致）：
//   fish     普通鱼：符合基本兴趣，尚可，先收着，不打扰
//   tasty    优质鱼：有明确推荐价值，进待推送池，按现有节奏汇总
//   treasure 宝藏鱼：稀有/特别对味，可越过普通节奏，立刻单独私信
import { TIERS, TIER_LABEL, list, move, markPushed, prune, remove, stats, upsert, poolPath } from '../lib/pool.mjs'

const argv = process.argv.slice(2)
const flat = (name) => {
  const i = argv.indexOf(`--${name}`)
  if (i < 0) return undefined
  const v = argv[i + 1]
  return v === undefined || String(v).startsWith('--') ? true : v
}
const usage = () => {
  console.log('用法: pool add <BV> --tier fish|tasty|treasure [--score N] [--title …] [--up …] [--mid …] [--reason …]')
  console.log('      pool list [--tier …] [--json] | pool move <BV> --to <tier> | pool push <BV> | pool prune | pool stats')
  process.exit(2)
}
const cmd = argv[0]
if (!cmd || cmd === 'help' || cmd === '--help') usage()

const pos = argv.slice(1).filter((x) => !String(x).startsWith('--'))
const tier = typeof flat('tier') === 'string' ? String(flat('tier')) : undefined
const to = typeof flat('to') === 'string' ? String(flat('to')) : undefined

try {
  if (cmd === 'add') {
    const bv = pos[0]
    if (!bv) usage()
    if (!tier || !TIERS.includes(tier)) throw new Error(`--tier 必填，且只能是 ${TIERS.join(' / ')}`)
    const item = upsert({ bvid: bv, tier, score: flat('score'), title: flat('title'), up: flat('up'), mid: flat('mid'), reason: flat('reason'), note: flat('note') })
    console.log(`${TIER_LABEL[item.tier]} ${item.bvid} 已入池（评分 ${item.score ?? '—'}）${item.title ? ' · ' + item.title : ''}`)
  } else if (cmd === 'list') {
    const rows = list(tier)
    if (flat('json')) { console.log(JSON.stringify({ pool: poolPath(), tier: tier ?? null, items: rows }, null, 2)); process.exit(0) }
    if (!rows.length) { console.log(`池子（${tier ? TIER_LABEL[tier] : '全部'}）是空的`) ; process.exit(0) }
    console.log(`池子：${rows.length} 条${tier ? `（${TIER_LABEL[tier]}）` : ''}`)
    for (const r of rows) {
      const mark = r.pushedAt ? '已推' : '待推'
      console.log(`  ${TIER_LABEL[r.tier]} ${r.bvid}  ${r.score ?? '—'}分  ${mark}  ${r.title ?? ''}${r.up ? ' — ' + r.up : ''}`)
      if (r.reason) console.log(`      ${r.reason}`)
    }
  } else if (cmd === 'move') {
    const bv = pos[0]
    if (!bv || !to || !TIERS.includes(to)) usage()
    const it = move(bv, to)
    console.log(`${it.bvid} → ${TIER_LABEL[it.tier]}`)
  } else if (cmd === 'push') {
    const bv = pos[0]
    if (!bv) usage()
    const it = markPushed(bv)
    console.log(`${it.bvid} 标记为已推送`)
  } else if (cmd === 'rm') {
    const bv = pos[0]
    if (!bv) usage()
    console.log(`${remove(bv)} 已从池子里删掉`)
  } else if (cmd === 'prune') {
    const r = prune({ fishDays: Number(flat('fish-days') ?? 7), tastyDays: Number(flat('tasty-days') ?? 3) })
    console.log(flat('json') ? JSON.stringify(r) : `清理完成：丢弃普通鱼 ${r.dropped} 条，优质鱼降级 ${r.demoted} 条，池内 ${r.total} 条`)
  } else if (cmd === 'stats') {
    const s = stats()
    if (flat('json')) { console.log(JSON.stringify(s)); process.exit(0) }
    console.log(`池子共 ${s.total} 条：普通 ${s.by.fish} / 优质 ${s.by.tasty} / 宝藏 ${s.by.treasure}`)
    console.log(`待推优质 ${s.pendingTasty} 条 · 未推宝藏 ${s.untouchedTreasure} 条 · 已推 ${s.pushed} 条 · 最老 ${s.oldestDays} 天`)
  } else usage()
} catch (e) {
  console.error(`✗ ${e?.message ?? e}`)
  process.exit(1)
}
