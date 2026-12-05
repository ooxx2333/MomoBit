// 阶段 1.1 追加修复：rebuild-ledger 全量读取（>100 事件 + 归档）/ repair --dry 损坏账本只读
// 运行：node --test tests/memory-phase11-rebuild.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WHALE = path.resolve(HERE, '..')
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-p11rebuild-'))
process.env.USERPROFILE = HOME
process.env.HOME = HOME
process.env.DSH_HOME = path.join(HOME, '.dsh')
delete process.env.BILI_WHALE_PERSONA

fs.mkdirSync(path.join(HOME, '.dsh'), { recursive: true })
fs.mkdirSync(path.join(HOME, '.bili-ai', 'memory'), { recursive: true })
fs.writeFileSync(path.join(HOME, '.dsh', 'bili-whale.config.json'), JSON.stringify({
  self: { mid: '1001', name: 'MomoBit' },
  owner: { mid: '2002', name: '主人' },
  life: { maxEvents: 100 }, // 逼出归档
}))

const load = (rel) => import(pathToFileURL(path.join(WHALE, rel)).href)
const mirror = await load('tools/lib/mirror.mjs')
const { lifeStore } = await load('tools/lib/life-runtime.mjs')

const LEDGER = path.join(HOME, '.bili-ai', 'memory', 'mirror-state.json')
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

function findFile(root, name) {
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name === name) return full
    }
  }
  return null
}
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
const corruptLedger = () => fs.writeFileSync(LEDGER, '{ 这不是 JSON')

// —— 造数：140 条（触发第一次归档）再 20 条（触发第二次归档）——
const store = lifeStore()
for (let i = 0; i < 140; i++) {
  await store.record('reflection', { text: '重建事件 ' + i, data: { memoryKind: 'experience', source: 'test' } }, 'rebuild-evt-' + i)
}
const stateFile = findFile(path.join(HOME, '.dsh'), 'state.json')
assert.ok(stateFile, '应该有 life 状态文件')
const archivedCount = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).archives.length
const archiveDir = path.join(path.dirname(stateFile), 'archive')
const archiveFiles = () => fs.readdirSync(archiveDir)

test('造数：超过 100 条事件后开始归档', () => {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(state.events.length, 100, '当前事件应被裁到 100 条')
  assert.ok(state.archives.length >= 1, '应该至少有 1 个归档')
  assert.ok(archiveFiles().length >= 1)
})

test('重建必须读到 100 条上限之外的历史归档', async () => {
  for (let i = 140; i < 160; i++) {
    await store.record('reflection', { text: '重建事件 ' + i, data: { memoryKind: 'experience', source: 'test' } }, 'rebuild-evt-' + i)
  }
  assert.ok(archivedCount() >= 2, '应该至少有 2 个归档')

  // 归档里确实有 memoryKind 事件
  const archivedMemory = archiveFiles()
    .map((f) => JSON.parse(fs.readFileSync(path.join(archiveDir, f), 'utf8')))
    .flatMap((a) => a.events)
    .filter((e) => e?.data?.memoryKind)
  assert.ok(archivedMemory.length > 0, '归档里应包含记忆事件')

  const all = store.allEvents({ archives: true })
  assert.ok(all.length > 100, 'allEvents 必须突破 search 的 100 条上限，实际 ' + all.length)
  assert.ok(all.length === store.allEvents().length, '结果应稳定')

  corruptLedger()
  const r = mirror.repair({ store, sinceDays: 36500, rebuildLedger: true, scan: false })
  const memoryEvents = all.filter((e) => e?.data?.memoryKind).length
  assert.ok(r.rebuild, '应有重建报告')
  assert.equal(r.rebuild.events, all.length)
  assert.equal(r.rebuild.completed.length, memoryEvents, '窗口内所有记忆事件都应补写')
  assert.equal(Object.keys(mirror.loadLedger().entries).length, memoryEvents, '账本必须记录全部记忆事件，而不是只记 100 条')
})

test('重复重建幂等：已有 ev 标记不再写入', () => {
  const all = store.allEvents({ archives: true })
  const memoryEvents = all.filter((e) => e?.data?.memoryKind).length
  corruptLedger()
  const r = mirror.repair({ store, sinceDays: 36500, rebuildLedger: true, scan: false })
  assert.equal(r.rebuild.completed.length, 0, '第二次重建不应再补写')
  assert.equal(r.rebuild.alreadyMirrored.length, memoryEvents, '第二次重建应全部识别为已有镜像')
})

test('归档损坏：重建明确失败，不报告成功', () => {
  const bad = archiveFiles()[0]
  const file = path.join(archiveDir, bad)
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8') + ' ') // digest 对不上
  corruptLedger()
  assert.throws(
    () => mirror.repair({ store, sinceDays: 36500, rebuildLedger: true, scan: false }),
    (e) => {
      assert.equal(e.code, 'MEMORY_REBUILD_READ_FAILED')
      assert.equal(e.cause, 'ARCHIVE_DIGEST_MISMATCH')
      assert.match(e.message, /拒绝把账本重建为空/)
      return true
    },
  )
  assert.ok(!fs.existsSync(LEDGER), '失败时不能留下一个“看起来成功”的账本')
})

test('repair --dry 遇到损坏账本：只报告，整棵 HOME 不变', () => {
  const H2 = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-p11dry-'))
  fs.mkdirSync(path.join(H2, '.dsh'), { recursive: true })
  fs.mkdirSync(path.join(H2, '.bili-ai', 'memory'), { recursive: true })
  fs.writeFileSync(path.join(H2, '.dsh', 'bili-whale.config.json'), JSON.stringify({ self: { mid: '1001', name: 'A' }, owner: { mid: '2002', name: 'B' } }))
  const ledger2 = path.join(H2, '.bili-ai', 'memory', 'mirror-state.json')
  fs.writeFileSync(ledger2, '{ 坏账本 dry 测试')
  const env = { ...process.env, USERPROFILE: H2, HOME: H2, DSH_HOME: path.join(H2, '.dsh') }
  const before = treeHash(H2)
  const run = spawnSync(process.execPath, [path.join(WHALE, 'tools', 'bili.mjs'), 'memory', 'repair', '--dry', '--no-scan'], { env, encoding: 'utf8' })
  assert.equal(run.status, 0, 'dry 应正常返回：' + (run.stderr || ''))
  assert.match(run.stdout, /dry-run 只报告/)
  const after = treeHash(H2)
  assert.deepEqual(after, before, 'dry 不得改动任何文件')
  assert.equal(fs.readFileSync(ledger2, 'utf8'), '{ 坏账本 dry 测试', '原损坏账本必须原样保留')
  assert.ok(!fs.readdirSync(path.join(H2, '.bili-ai', 'memory')).some((n) => n.includes('.corrupt-')), '不得创建 .corrupt-*')
  assert.ok(!fs.existsSync(path.join(H2, '.bili-ai', 'memory', 'mirror-state.json.rebuild-needed')), '不得创建 .rebuild-needed')

  // 正对照：非 dry 仍会隔离坏账本
  const run2 = spawnSync(process.execPath, [path.join(WHALE, 'tools', 'bili.mjs'), 'memory', 'repair', '--no-scan'], { env, encoding: 'utf8' })
  assert.notEqual(run2.status, 0, '非 dry 且未 --rebuild-ledger 时应明确报错')
  assert.match(run2.stdout + run2.stderr, /账本损坏/)
  assert.ok(fs.readdirSync(path.join(H2, '.bili-ai', 'memory')).some((n) => n.includes('.corrupt-')), '非 dry 应隔离坏账本')
})
