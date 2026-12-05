// UP 主候选名单（2026-12-05 加，主人要的 B+C：先记录、再持续回看，不碰账号关注关系）。
//
// 语义：这是**她自己的推荐名单**，不是 B 站关注列表。
//   · 记录她喜欢的创作者
//   · 持续观察新作品
//   · 定期清掉长期没好东西的
// 文件：<HOME>/.bili-ai/up-pool.json
//   { version:1, ups:{ [mid]: {mid,name,note,addedAt,lastGoodAt,lastCheckedAt,good,bad} } }
import fs from 'node:fs'
import path from 'node:path'
import { HOME } from './paths.mjs'

const dir = path.join(HOME, '.bili-ai')
const file = path.join(dir, 'up-pool.json')
const DAY = 24 * 3600 * 1000

export function upPoolPath() { return file }

export function loadUps() {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { version: 1, ups: j.ups && typeof j.ups === 'object' ? j.ups : {} }
  } catch { return { version: 1, ups: {} } }
}

export function saveUps(p) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ version: 1, ups: p.ups ?? {} }, null, 2))
}

export function addUp({ mid, name = '', note = '', now = Date.now() }) {
  const id = String(mid ?? '').trim()
  if (!/^\d+$/.test(id)) throw new Error('mid 必须是纯数字')
  const p = loadUps()
  const old = p.ups[id]
  p.ups[id] = {
    mid: id, name: String(name || old?.name || '').slice(0, 60), note: String(note || old?.note || '').slice(0, 200),
    addedAt: old?.addedAt ?? now, lastGoodAt: old?.lastGoodAt ?? null, lastCheckedAt: old?.lastCheckedAt ?? null,
    good: old?.good ?? 0, bad: old?.bad ?? 0,
  }
  saveUps(p)
  return p.ups[id]
}

/** 这条视频在她眼里好不好：好 → +1 并刷新 lastGoodAt（决定回看优先级）；差 → +1 烂票。 */
export function touchUp(mid, { good, now = Date.now() }) {
  const p = loadUps()
  const id = String(mid)
  const it = p.ups[id]
  if (!it) throw new Error(`名单里没有 ${id}`)
  it.lastCheckedAt = now
  if (good > 0) { it.good += 1; it.lastGoodAt = now } else it.bad += 1
  saveUps(p)
  return it
}

/** 从名单移出（她判定这个 UP 不行了/误加）。 */
export function removeUp(mid) {
  const p = loadUps()
  const id = String(mid)
  if (!p.ups[id]) throw new Error(`名单里没有 ${id}`)
  delete p.ups[id]
  saveUps(p)
  return id
}

export function listUps() {
  return Object.values(loadUps().ups).sort((a, b) => (b.lastGoodAt ?? 0) - (a.lastGoodAt ?? 0) || b.addedAt - a.addedAt)
}

/** 长期没有好东西（或差评多于好评）的移出名单；名单本身不该无限膨胀。 */
export function pruneUps({ staleDays = 45, max = 60, now = Date.now() } = {}) {
  const p = loadUps()
  let removed = 0
  for (const [id, it] of Object.entries(p.ups)) {
    const ref = it.lastGoodAt ?? it.addedAt ?? now
    const stale = (now - ref) / DAY > staleDays
    if (stale && it.bad > it.good) { delete p.ups[id]; removed++; continue }
    if (stale && it.good === 0) { delete p.ups[id]; removed++ }
  }
  const rows = Object.entries(p.ups).sort((a, b) => (b[1].lastGoodAt ?? 0) - (a[1].lastGoodAt ?? 0))
  if (rows.length > max) for (const [id] of rows.slice(max)) { delete p.ups[id]; removed++ }
  saveUps(p)
  return { removed, total: Object.keys(p.ups).length }
}
