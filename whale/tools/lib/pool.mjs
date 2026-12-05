// 三级养鱼池（2026-12-05 加，主人：普通鱼自己收着、好鱼攒起来、宝藏才跑过来分享）。
//
// 为什么单独成文件：feed 只负责"捞候选"，debrief 只负责"看懂"，而"这条值不值得推、
// 什么时候推"是第三个问题。把它放进配置会随重启丢失，放进日记又不可查询 ——
// 所以单独一个 JSON 状态文件，命令与行为文档共用。
//
// 文件：<HOME>/.bili-ai/content-pool.json
//   { version:1, items:{ [bvid]: {tier,score,title,up,mid,reason,note,addedAt,updatedAt,pushedAt} } }
import fs from 'node:fs'
import path from 'node:path'
import { HOME } from './paths.mjs'

export const TIERS = ['fish', 'tasty', 'treasure']
export const TIER_LABEL = { fish: '🐟 普通鱼', tasty: '🐠 优质鱼', treasure: '💎 宝藏鱼' }

const dir = path.join(HOME, '.bili-ai')
const file = path.join(dir, 'content-pool.json')
const DAY = 24 * 3600 * 1000

export function poolPath() { return file }

export function loadPool() {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { version: 1, items: j.items && typeof j.items === 'object' ? j.items : {} }
  } catch { return { version: 1, items: {} } }
}

export function savePool(p) {
  fs.mkdirSync(dir, { recursive: true })
  const items = Object.fromEntries(Object.entries(p.items ?? {}).slice(-500))
  fs.writeFileSync(file, JSON.stringify({ version: 1, items }, null, 2))
}

/** 加或更新一条鱼。tier 不变时保留原 addedAt（她第一次收进来的时间）。 */
export function upsert(item, now = Date.now()) {
  const bv = String(item.bvid ?? '').trim().toUpperCase()
  if (!/^BV[0-9A-Za-z]{10}$/.test(bv)) throw new Error(`不是合法的 BV 号：${item.bvid}`)
  const tier = String(item.tier ?? 'fish')
  if (!TIERS.includes(tier)) throw new Error(`tier 只能是 ${TIERS.join(' / ')}`)
  const p = loadPool()
  const old = p.items[bv]
  p.items[bv] = {
    bvid: bv,
    tier,
    score: Number.isFinite(Number(item.score)) ? Number(item.score) : old?.score ?? null,
    title: String(item.title ?? old?.title ?? '').slice(0, 200),
    up: String(item.up ?? old?.up ?? '').slice(0, 80),
    mid: item.mid != null && item.mid !== '' ? String(item.mid) : old?.mid ?? '',
    reason: String(item.reason ?? old?.reason ?? '').slice(0, 300),
    note: String(item.note ?? old?.note ?? '').slice(0, 300),
    addedAt: old?.addedAt ?? now,
    updatedAt: now,
    pushedAt: old?.pushedAt ?? null,
  }
  savePool(p)
  return p.items[bv]
}

export function move(bvid, tier, now = Date.now()) {
  const bv = String(bvid ?? '').trim().toUpperCase()
  const p = loadPool()
  const it = p.items[bv]
  if (!it) throw new Error(`池子里没有 ${bv}`)
  if (!TIERS.includes(String(tier))) throw new Error(`tier 只能是 ${TIERS.join(' / ')}`)
  it.tier = String(tier); it.updatedAt = now
  savePool(p)
  return it
}

/** 标记已推给主人（优质鱼汇总/宝藏鱼直发后都调用），避免重复打扰。 */export function markPushed(bvid, now = Date.now()) {
  const bv = String(bvid ?? '').trim().toUpperCase()
  const p = loadPool()
  if (!p.items[bv]) throw new Error(`池子里没有 ${bv}`)
  p.items[bv].pushedAt = now; p.items[bv].updatedAt = now
  savePool(p)
  return p.items[bv]
}

/** 从池子里删掉（清理测试条目/主人明确不要的）。 */
export function remove(bvid) {
  const bv = String(bvid ?? '').trim().toUpperCase()
  const p = loadPool()
  if (!p.items[bv]) throw new Error(`池子里没有 ${bv}`)
  delete p.items[bv]
  savePool(p)
  return bv
}

export function list(tier) {
  const p = loadPool()
  const rows = Object.values(p.items)
  const filtered = tier ? rows.filter((x) => x.tier === tier) : rows
  return filtered.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.updatedAt - a.updatedAt)
}

export function stats(p = loadPool(), now = Date.now()) {
  const rows = Object.values(p.items)
  const by = Object.fromEntries(TIERS.map((t) => [t, rows.filter((x) => x.tier === t).length]))
  return {
    total: rows.length, by,
    pushed: rows.filter((x) => x.pushedAt).length,
    pendingTasty: rows.filter((x) => x.tier === 'tasty' && !x.pushedAt).length,
    untouchedTreasure: rows.filter((x) => x.tier === 'treasure' && !x.pushedAt).length,
    oldestDays: rows.length ? Math.round((now - Math.min(...rows.map((x) => x.addedAt ?? now))) / DAY) : 0,
  }
}

/** 过期清理：普通鱼 7 天没人再想起就丢掉；优质鱼 3 天没推说明不值得，降级回普通鱼。 */
export function prune({ fishDays = 7, tastyDays = 3, now = Date.now(), max = 300 } = {}) {
  const p = loadPool()
  let dropped = 0, demoted = 0
  for (const [bv, it] of Object.entries(p.items)) {
    const age = (now - (it.addedAt ?? now)) / DAY
    if (it.tier === 'fish' && age > fishDays) { delete p.items[bv]; dropped++; continue }
    if (it.tier === 'tasty' && !it.pushedAt && age > tastyDays) { it.tier = 'fish'; it.updatedAt = now; demoted++ }
  }
  const entries = Object.entries(p.items).sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))
  if (entries.length > max) { for (const [bv] of entries.slice(max)) delete p.items[bv] }
  savePool(p)
  return { dropped, demoted, total: Object.keys(p.items).length }
}
