// 阶段 1.1 修复的回归测试（K–R）
// 运行：node --test tests/memory-phase11-fixes.test.mjs
//
//   K 账本损坏 → 隔离 + 明确报错 + 可重建
//   L 账本瘦身 → completed 不带 snapshot；prune 只清 completed，pending/failed 不动
//   M 崩溃窗口 → 事件已写、账本没记 → repair --scan 找回；重复扫描不重复写
//   N 扫描窗口 → 超过 sinceDays 的事件不会被扫到（默认 7 天的限制）
//   O repair --dry → 全树文件哈希前后一致（含 MEMORY_INDEX.md）
//   P 未知 scene → 最小可见 + warning，不回退到 wake
//   Q owner/diary/style 读失败 → 明确 warning，不伪装成没有记忆
//   R 人格缓存 → 文件变了能感知；核心缺失抛 PERSONA_MISSING
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WHALE = path.resolve(HERE, '..')
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-p11fix-'))
process.env.USERPROFILE = HOME
process.env.HOME = HOME
process.env.DSH_HOME = path.join(HOME, '.dsh')
process.env.BILI_WHALE_PERSONA = ''

const MEM = path.join(HOME, '.bili-ai', 'memory')
const LEDGER = path.join(MEM, 'mirror-state.json')
fs.mkdirSync(path.join(HOME, '.dsh'), { recursive: true })
fs.mkdirSync(MEM, { recursive: true })
fs.mkdirSync(path.join(HOME, '.bili-ai'), { recursive: true })
fs.writeFileSync(path.join(HOME, '.dsh', 'bili-whale.config.json'), JSON.stringify({ self: { mid: '1001', name: 'MomoBit' }, owner: { mid: '2002', name: '主人' } }))
fs.writeFileSync(path.join(HOME, '.bili-ai', 'persona.md'), '# 桃桃\n- 我是 MomoBit，说话轻快。\n')
fs.writeFileSync(path.join(MEM, 'identity.md'), '# 桃桃\n- 我是 MomoBit\n- 喜欢看视频\n')
fs.writeFileSync(path.join(MEM, 'owner.md'), '# 主人\n- 喜欢绝区零\n- 讨厌剧透\n')

const load = (rel) => import(pathToFileURL(path.join(WHALE, rel)).href + '?fix=' + process.pid)
const mirror = await load('tools/lib/mirror.mjs')
const api = await load('tools/lib/memory-api.mjs')
const mem = await load('tools/lib/memory.mjs')
const persona = await load('tools/lib/persona.mjs')
const { lifeStore } = await load('tools/lib/life-runtime.mjs')

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
function treeHash(root) {
  const out = {}
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      const st = fs.statSync(full)
      if (st.isDirectory()) walk(full)
      else out[path.relative(root, full)] = sha(full)
    }
  }
  walk(root)
  return out
}
const diaryFile = (date) => path.join(MEM, 'diary', (date || mem.todayKey()) + '.md')
const diaryLines = (date) => (fs.existsSync(diaryFile(date)) ? fs.readFileSync(diaryFile(date), 'utf8').split('\n') : [])
const markerCount = (id, date) => diaryLines(date).filter((l) => l.includes('<!-- ev:' + id + ' -->')).length
const readLedger = () => JSON.parse(fs.readFileSync(LEDGER, 'utf8'))
const writeLedger = (json) => fs.writeFileSync(LEDGER, JSON.stringify(json, null, 2))

test('K 账本损坏：隔离坏文件、写操作明确失败、可显式重建', () => {
  fs.mkdirSync(MEM, { recursive: true })
  fs.writeFileSync(LEDGER, '{ 这不是 JSON')
  let err = null
  try { api.repairMemories({ scan: false }) } catch (e) { err = e }
  assert.ok(err, '账本损坏时 repair 必须报错')
  assert.equal(err.code, 'MEMORY_LEDGER_CORRUPT')
  assert.ok(err.path, '错误里要带账本路径')
  const corrupt = fs.readdirSync(MEM).filter((f) => f.startsWith('mirror-state.json.corrupt-'))
  assert.equal(corrupt.length, 1, '坏文件应被隔离保留')
  assert.ok(fs.existsSync(path.join(MEM, 'mirror-state.json.rebuild-needed')), '应留下待重建标记')
  assert.throws(() => mirror.beginMirror({ eventId: 'k1', kind: 'style', text: 'x' }), (e) => e.code === 'MEMORY_LEDGER_CORRUPT')

  // 没有事件库时，重建必须明确失败（不能静默重建为空账本）
  assert.throws(
    () => api.repairMemories({ scan: false, rebuildLedger: true }),
    (e) => e.code === 'MEMORY_REBUILD_NO_STORE',
  )
  const r = api.repairMemories({ scan: false, rebuildLedger: true, store: { allEvents: () => [] } })
  assert.ok(r)
  assert.equal(fs.existsSync(path.join(MEM, 'mirror-state.json.rebuild-needed')), false, '重建后标记应清除')
  const b = mirror.beginMirror({ eventId: 'k2', kind: 'style', text: '重建后可写' })
  assert.equal(b.status, 'pending')
  mirror.failMirror('k2', '测试收尾')
})

test('L 账本瘦身：completed 不存 snapshot；prune 不动 pending/failed', () => {
  const id = 'l-completed-' + Date.now()
  mirror.beginMirror({ eventId: id, kind: 'style', text: '瘦身测试' })
  mirror.completeMirror(id, [{ target: 'growth/style.md' }])
  const entry = readLedger().entries[id]
  assert.equal(entry.status, 'completed')
  assert.equal('snapshot' in entry, false, 'completed 不应再保留 snapshot')

  const pendingId = 'l-pending-' + Date.now()
  const failedId = 'l-failed-' + Date.now()
  mirror.beginMirror({ eventId: pendingId, kind: 'style', text: '待补写' })
  mirror.beginMirror({ eventId: failedId, kind: 'style', text: '写失败' })
  mirror.failMirror(failedId, 'boom')

  // 把一个 completed 记录调旧，验证 prune 只清它
  const json = readLedger()
  const old = 'l-old-' + Date.now()
  json.entries[old] = { eventId: old, kind: 'style', status: 'completed', attempts: 1, mirrors: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
  writeLedger(json)

  const removed = mirror.prune({ keepDays: 14, keepCompleted: 200 })
  assert.ok(removed.includes(old), '过期 completed 应被清掉')
  const after = readLedger().entries
  assert.ok(after[pendingId], 'pending 不能被 prune')
  assert.ok(after[failedId], 'failed 不能被 prune')
})

test('M 崩溃窗口：事件在、账本没记 → scan 找回，重复扫描不重复写', async () => {
  const store = lifeStore()
  const ev = await store.record('observed', { text: '崩溃窗口测试事件', data: { memoryKind: 'experience', source: 'test' } }, 'crash-window-1')
  assert.ok(ev?.id)
  assert.equal(mirror.mirrorStatus(ev.id), null, '此时账本里不该有记录')

  const r1 = api.repairMemories({ store, scan: true, sinceDays: 7 })
  assert.equal(r1.failed.length, 0, JSON.stringify(r1.failed))
  assert.ok(r1.repaired.some((x) => x.eventId === ev.id), '扫描应补写这条事件')
  assert.equal(markerCount(ev.id), 1, '补写后应恰好一行带 eventId 标记')

  const r2 = api.repairMemories({ store, scan: true, sinceDays: 7 })
  assert.equal(r2.repaired.some((x) => x.eventId === ev.id), false, '第二次扫描不应再补写')
  assert.ok(r2.alreadyComplete.includes(ev.id))
  assert.equal(markerCount(ev.id), 1, '重复扫描不得产生重复镜像')
})

test('N 扫描窗口：超过 sinceDays 的事件扫不到（默认 7 天的限制）', () => {
  const recent = Date.now() - 86400000              // 1 天前
  const old = Date.now() - 30 * 86400000 - 3600000  // 30 天零 1 小时前（避开 Date.now 毫秒边界）
  const fake = {
    search: () => ([
      { id: 'n-recent-' + Date.now(), at: recent, text: '昨天的事件', data: { memoryKind: 'experience' } },
      { id: 'n-old-' + Date.now(), at: old, text: '很久以前的事件', data: { memoryKind: 'experience' } },
    ]),
  }
  const r7 = api.repairMemories({ store: fake, scan: true, sinceDays: 7, dry: true })
  assert.equal(r7.scanned, 1, '只应扫到 7 天内那一条')
  const r30 = api.repairMemories({ store: fake, scan: true, sinceDays: 30, dry: true })
  assert.equal(r30.scanned, 1, '30 天窗口同样只扫到「昨天」那条（30 天前那条在边界外）')
  const r31 = api.repairMemories({ store: fake, scan: true, sinceDays: 31, dry: true })
  assert.equal(r31.scanned, 2, '把窗口放宽到 31 天就能扫到两条')
})

test('O repair --dry 只读：全树哈希不变（含 MEMORY_INDEX.md）', () => {
  mirror.beginMirror({ eventId: 'o-pending-' + Date.now(), kind: 'style', text: '待补写' })
  mem.rebuildIndex()
  const fake = { search: () => ([{ id: 'o-event-' + Date.now(), at: Date.now(), text: 'dry 不该写入', data: { memoryKind: 'experience' } }]) }
  const before = treeHash(HOME)
  const r = api.repairMemories({ store: fake, scan: true, dry: true })
  const after = treeHash(HOME)
  assert.equal(r.dry, true)
  assert.deepEqual(after, before, 'dry 模式不应改动任何文件')
})

test('P 未知 scene：最小可见 + warning，不回退 wake', () => {
  const r = api.context({ scene: 'bili-bogus' })
  assert.equal(r.scenePolicy.known, false)
  assert.ok(r.warnings.some((w) => /未知记忆场景/.test(w)), JSON.stringify(r.warnings))
  assert.ok(!r.text.includes('主人档案'), '未知场景不能拿到主人档案')
  assert.ok(!r.sections['经历·本轮可回忆'])
})

test('Q 主人档案读取失败：明确 warning，不伪装成没有记忆', () => {
  const ownerFile = mem.OWNER
  fs.rmSync(ownerFile, { force: true })
  fs.mkdirSync(ownerFile) // 变成目录 → readFileSync 抛 EISDIR
  try {
    const r = api.context({ scene: 'wake' })
    assert.ok(r.warnings.some((w) => /主人档案读取失败/.test(w)), JSON.stringify(r.warnings))
  } finally {
    fs.rmdirSync(ownerFile)
    fs.writeFileSync(ownerFile, '# 主人\n- 喜欢绝区零\n')
  }
  const ok = api.context({ scene: 'wake' })
  assert.equal(ok.warnings.filter((w) => /主人档案读取失败/.test(w)).length, 0)
})

test('R 人格缓存：文件变化能感知；核心缺失抛 PERSONA_MISSING', () => {
  const core = path.join(HOME, '.bili-ai', 'persona.md')
  const v1 = persona.loadPersonaCached({ scene: 'bili' })
  assert.ok(v1.includes('说话轻快'))
  fs.writeFileSync(core, '# 桃桃\n- 我是 MomoBit，说话更慢一点。\n')
  const future = new Date(Date.now() + 3000)
  fs.utimesSync(core, future, future)
  const v2 = persona.loadPersonaCached({ scene: 'bili' })
  assert.ok(v2.includes('更慢'), '文件变了必须重新读')

  fs.rmSync(core)
  assert.throws(() => persona.loadPersonaCached({ scene: 'bili' }), (e) => e.code === 'PERSONA_MISSING')
  fs.writeFileSync(core, '# 桃桃\n- 我是 MomoBit，说话轻快。\n')
  persona.resetPersonaCache()
  assert.ok(persona.loadPersonaCached({ scene: 'bili' }).includes('说话轻快'))
})
