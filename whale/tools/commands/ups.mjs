#!/usr/bin/env node
// UP 主候选名单：记录 / 回看 / 打分 / 清理。**只读 B 站，不改关注关系。**
//
// 用法：
//   node bili.mjs ups add <mid> --name <昵称> [--note …]
//   node bili.mjs ups list [--json]
//   node bili.mjs ups touch <mid> --good|--bad      # 这条作品好不好（好=回看优先级更高）
//   node bili.mjs ups feed [--max-ups 5] [--per-up 2] [--json]   # 名单里 UP 的最新作品
//   node bili.mjs ups prune [--stale-days 45] [--json]
import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { HOME } from '../lib/paths.mjs'
import { addUp, listUps, loadUps, pruneUps, removeUp, touchUp, upPoolPath } from '../lib/ups.mjs'

const argv = process.argv.slice(2)
const flat = (name) => {
  const i = argv.indexOf(`--${name}`)
  if (i < 0) return undefined
  const v = argv[i + 1]
  return v === undefined || String(v).startsWith('--') ? true : v
}
const flag = (name) => argv.includes(`--${name}`)
const pos = argv.slice(1).filter((x) => !String(x).startsWith('--'))
const cmd = argv[0]

const MIXIN_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]

function headers() {
  let cred = {}
  try { cred = JSON.parse(fs.readFileSync(path.join(HOME, '.bili-ai', 'credentials.json'), 'utf8')) } catch {}
  const cookie = [cred.sessdata && `SESSDATA=${cred.sessdata}`, cred.bili_jct && `bili_jct=${cred.bili_jct}`, cred.buvid3 && `buvid3=${cred.buvid3}`].filter(Boolean).join('; ')
  return {
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    referer: 'https://space.bilibili.com/', ...(cookie ? { cookie } : {}),
  }
}

const keyOf = (u) => u.slice(u.lastIndexOf('/') + 1, u.lastIndexOf('.'))
async function wbiSigner() {
  const nav = await (await fetch('https://api.bilibili.com/x/web-interface/nav', { headers: headers() })).json()
  if (!nav?.data?.wbi_img) throw new Error('拿不到 WBI 签名密钥（登录态可能失效）')
  const mixin = MIXIN_TAB.map((i) => (keyOf(nav.data.wbi_img.img_url) + keyOf(nav.data.wbi_img.sub_url))[i]).join('').slice(0, 32)
  return (p) => {
    const wts = Math.round(Date.now() / 1000)
    const q = Object.keys({ ...p, wts }).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(k === 'wts' ? wts : p[k]).replace(/[!'()*]/g, ''))}`).join('&')
    return `${q}&w_rid=${crypto.createHash('md5').update(q + mixin).digest('hex')}`
  }
}

async function latestOf(mid, perUp) {
  // 2026-12-05 实测：/x/space/*/arc/search 已被风控（-412/-403，返回 HTML 或禁止访问）；
  // 改用 UP 的动态流（公开接口），从中筛「视频投稿」节点 —— 一样能拿到最新作品。
  const url = `https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?host_mid=${mid}&features=itemOpusStyle`
  const r = await (await fetch(url, { headers: headers() })).json()
  if (r.code !== 0) throw new Error(`mid ${mid} 拉动态失败：${r.message} (${r.code})`)
  const out = []
  for (const it of r.data?.items ?? []) {
    const arc = it?.modules?.module_dynamic?.major?.archive
    if (!arc?.bvid) continue
    out.push({
      mid: String(mid), bvid: arc.bvid, title: arc.title ?? '',
      play: Number.isFinite(Number(arc.stat?.play)) ? Number(arc.stat.play) : 0, created: Number(it?.modules?.module_author?.pub_ts ?? 0),
      length: '', author: String(it?.modules?.module_author?.name ?? ''),
    })
    if (out.length >= perUp) break
  }
  return out
}

const usage = () => {
  console.log('用法: ups add <mid> --name <昵称> [--note …] | ups list [--json] | ups touch <mid> --good|--bad')
  console.log('      ups feed [--max-ups 5] [--per-up 2] [--json] | ups prune [--stale-days 45]')
  process.exit(2)
}
if (!cmd || cmd === 'help' || cmd === '--help') usage()

try {
  if (cmd === 'add') {
    const mid = pos[0]
    if (!mid) usage()
    const it = addUp({ mid, name: flat('name'), note: flat('note') })
    console.log(`已加入名单：${it.name || it.mid}（mid ${it.mid}）`)
  } else if (cmd === 'list') {
    const rows = listUps()
    if (flag('json')) { console.log(JSON.stringify({ pool: upPoolPath(), ups: rows }, null, 2)); process.exit(0) }
    if (!rows.length) { console.log('名单是空的'); process.exit(0) }
    console.log(`名单：${rows.length} 个 UP`)
    for (const r of rows) {
      const last = r.lastGoodAt ? new Date(r.lastGoodAt).toLocaleDateString('zh-CN') : '—'
      console.log(`  ${r.name || '(未命名)'}  mid ${r.mid}  好评 ${r.good} / 差评 ${r.bad}  最近好作品 ${last}`)
      if (r.note) console.log(`      ${r.note}`)
    }
  } else if (cmd === 'touch') {
    const mid = pos[0]
    if (!mid) usage()
    const it = touchUp(mid, { good: flag('good') ? 1 : 0 })
    console.log(`${it.name || it.mid} 已记一笔（好评 ${it.good} / 差评 ${it.bad}）`)
  } else if (cmd === 'feed') {
    const maxUps = Number(flat('max-ups') ?? 5)
    const perUp = Number(flat('per-up') ?? 2)
    const ups = listUps()
    if (!ups.length) { console.log('名单是空的：先用 ups add 收几个 UP'); process.exit(0) }
    const out = []
    for (const u of ups.slice(0, maxUps)) {
      try { out.push(...await latestOf(u.mid, perUp)) } catch (e) { console.error(`⚠️ ${u.name || u.mid}: ${e.message}`) }
      await new Promise((r) => setTimeout(r, 900))
    }
    if (flag('json')) { console.log(JSON.stringify(out, null, 2)); process.exit(0) }
    if (!out.length) { console.log('没拉到新作品'); process.exit(0) }
    console.log(`名单 UP 的最新作品：${out.length} 条`)
    for (const v of out) {
      const d = new Date(v.created * 1000).toLocaleDateString('zh-CN')
      console.log(`  ${v.bvid}  ${String(v.play).padStart(7)} 播  ${d}  ${v.author}  ${v.title}`)
    }
  } else if (cmd === 'rm') {
    const mid = pos[0]
    if (!mid) usage()
    console.log(`${removeUp(mid)} 已移出名单`)
  } else if (cmd === 'prune') {
    const r = pruneUps({ staleDays: Number(flat('stale-days') ?? 45) })
    console.log(flag('json') ? JSON.stringify(r) : `清理完成：移出 ${r.removed} 个，名单剩 ${r.total} 个`)
  } else usage()
} catch (e) {
  console.error(`✗ ${e?.message ?? e}`)
  process.exit(1)
}
