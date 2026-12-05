// 阶段 1.1 验收测试（A–J）
// 运行：node --test tests/memory-phase11.test.mjs
//
// 覆盖：
//   A 镜像失败后 repair 能恢复
//   B 同一 eventId 重复 repair 不产生重复镜像
//   C 六进程并发写 → 1 条事件、1 份有效镜像、同一 eventId；锁超时明确失败
//   D 飞书与 B站读同一份核心人格
//   E 核心人格缺失时明确失败、不回退旧文件
//   F 新 Conversation 启动链路走 memory.context()（runtimeContext）
//   G 不同 scene 的过滤真实生效
//   H 任务状态从 state.json（权威）恢复，投影缺失不丢
//   I 记忆读取失败有明确 warning
//   J 原有 life 检索 / 回忆仍可用
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WHALE = path.resolve(HERE, '..')
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-p11-'))
process.env.USERPROFILE = HOME
process.env.HOME = HOME
process.env.DSH_HOME = path.join(HOME, '.dsh')
process.env.BILI_WHALE_CONFIG = path.join(HOME, '.dsh', 'bili-whale.config.json')
fs.mkdirSync(path.join(HOME, '.dsh'), { recursive: true })
fs.mkdirSync(path.join(HOME, '.bili-ai'), { recursive: true })
fs.writeFileSync(process.env.BILI_WHALE_CONFIG, JSON.stringify({
  self: { mid: '10001', name: '测试号' },
  owner: { mid: '10002', name: '主人' },
}, null, 2))
fs.writeFileSync(path.join(HOME, '.bili-ai', 'persona.md'), '# 测试人设\n\n我是测试用的桃桃。\n')

const load = (rel) => import(pathToFileURL(path.join(WHALE, rel)).href + '?t=' + process.pid)
const api = await load('tools/lib/memory-api.mjs')
const mem = await load('tools/lib/memory.mjs')
const mirror = await load('tools/lib/mirror.mjs')
const persona = await load('tools/lib/persona.mjs')

const diaryLines = () => {
  const dir = mem.DIARY_DIR
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n'))
    .filter((l) => l.startsWith('- '))
}

test('A 镜像失败后 repair 能恢复', async () => {
  // 让 mirror 写入前的账本记录成功、但镜像函数失败：直接把 diary 目录换成同名文件
  const diaryDir = mem.DIARY_DIR
  fs.rmSync(diaryDir, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(diaryDir), { recursive: true })
  fs.writeFileSync(diaryDir, 'x')   // 让 mkdir 失败
  let failed = null
  try {
    await api.remember({ kind: 'experience', text: 'A-镜像失败测试-唯一文本' })
  } catch (e) { failed = e }
  assert.ok(failed, '镜像失败应抛错')
  assert.equal(failed.code, 'MEMORY_MIRROR_FAILED')
  assert.ok(failed.eventId, '错误里必须带 eventId')
  assert.equal(failed.mirror.status, 'failed')

  // 恢复目录，repair 补写
  fs.rmSync(diaryDir, { force: true })
  const report = api.repairMemories({ dry: false, scan: false })
  assert.equal(report.failed.length, 0, JSON.stringify(report.failed))
  assert.ok(report.repaired.some((r) => r.eventId === failed.eventId))
  const lines = diaryLines()
  assert.ok(lines.some((l) => l.includes(failed.eventId)), '补写后应有带 eventId 的日记行')
  assert.equal(mirror.mirrorStatus(failed.eventId).status, 'completed')
})

test('B 同一 eventId 重复 repair 不产生重复镜像', async () => {
  const r1 = await api.remember({ kind: 'experience', text: 'B-重复镜像测试-唯一文本' })
  const before = diaryLines().filter((l) => l.includes(r1.id)).length
  assert.equal(before, 1)
  api.repairMemories({ dry: false, scan: true })
  api.repairMemories({ dry: false, scan: true })
  const after = diaryLines().filter((l) => l.includes(r1.id)).length
  assert.equal(after, 1, '同一 eventId 不能重复写镜像')
})

test('C 六进程并发写：一条事件、一份镜像、同一个 eventId', async () => {
  const text = 'C-并发唯一文本-' + Date.now()
  const runs = Array.from({ length: 6 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(WHALE, 'tools', 'bili.mjs'), 'memory', 'remember',
      '--kind', 'experience', '--text', text, '--json'], {
      cwd: WHALE,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    child.on('close', (code) => resolve({ code, out }))
  }))
  const results = await Promise.all(runs)
  for (const r of results) assert.equal(r.code, 0, r.out)
  const ids = new Set(results.map((r) => { try { return JSON.parse(r.out).id } catch { return null } }))
  assert.equal(ids.size, 1, '所有进程应拿到同一个 eventId')
  const id = [...ids][0]
  assert.ok(id)
  const lines = diaryLines().filter((l) => l.includes(id))
  assert.equal(lines.length, 1, '镜像只能有一份有效记录，实际 ' + lines.length)
})

test('C2 镜像账本锁被占用时明确失败（不是静默成功）', async () => {
  const lock = mirror.LEDGER_FILE + '.lock'
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  fs.writeFileSync(lock, '999999')
  const started = Date.now()
  let err = null
  try {
    await api.remember({ kind: 'style', text: 'C2-锁超时-' + Date.now() })
  } catch (e) { err = e }
  const waited = Date.now() - started
  fs.rmSync(lock, { force: true })
  assert.ok(err, '锁超时必须抛错，不能静默成功')
  assert.match(String(err.message), /锁|lock/i)
  assert.ok(waited >= 3800 && waited < 15000, '应等待约 4 秒后失败，实际 ' + waited + 'ms')
})

test('D 飞书与 B站读同一份核心人格', () => {
  const bili = persona.loadPersona({ scene: 'bili' })
  const feishu = persona.loadPersona({ scene: 'feishu' })
  assert.equal(bili.source, 'core:persona.md')
  assert.equal(feishu.source, 'core:persona.md')
  assert.equal(bili.core.sha256, feishu.core.sha256)
  assert.ok(bili.text.includes('测试用的桃桃'))
  // 飞书入口默认指向核心人格，不再指向 feishu/persona.md
  const bridge = fs.readFileSync(path.resolve(WHALE, '..', 'feishu', 'bridge.py'), 'utf8')
  assert.match(bridge, /\.bili-ai.*persona\.md/)
})

test('E 核心人格缺失时明确失败、不回退旧文件', () => {
  const core = path.join(HOME, '.bili-ai', 'persona.md')
  const backup = fs.readFileSync(core)
  fs.rmSync(core)
  let err = null
  try { persona.loadPersona({ scene: 'feishu' }) } catch (e) { err = e }
  assert.ok(err, '核心缺失必须抛错')
  assert.equal(err.code, 'PERSONA_MISSING')
  fs.writeFileSync(core, backup)
  // 显式 allowLegacy 才允许读旧版（且旧版确实存在时）
  const legacy = persona.legacyPersonas().find((p) => p.exists)
  if (legacy) {
    fs.rmSync(core)
    const got = persona.loadPersona({ scene: 'feishu', allowLegacy: true })
    assert.equal(got.legacy, true)
    fs.writeFileSync(core, backup)
  }
})

test('F 启动链路走统一入口（runtimeContext → captureContext）', async () => {
  let called = 0
  const fake = {
    captureContext: async (requestId, query, scene) => { called++; return { text: `快照:${scene}:${requestId}` } },
    search: () => [],
  }
  const r = await api.runtimeContext({ scene: 'wake', query: '', requestId: 'req-1', sessionId: 's-1', store: fake })
  assert.equal(called, 1, 'runtimeContext 必须调用 life.captureContext（内部实现）')
  assert.ok(r.text.includes('快照:wake:req-1'))
  const scheduler = fs.readFileSync(path.join(WHALE, 'lib', 'scheduler.js'), 'utf8')
  assert.match(scheduler, /memoryRuntimeContext/)
  assert.ok(!/captureContext\(request\.requestId/.test(scheduler), ' scheduler 不应再直接调用 captureContext')
})

test('G 不同 scene 的过滤真实生效', async () => {
  await api.remember({ kind: 'fact', text: 'G-主人喜欢猫-唯一事实', topic: '萌宠' })
  await api.remember({ kind: 'experience', text: 'G-私密经历-唯一文本' })
  const wake = api.context({ scene: 'wake', query: 'G-主人喜欢猫' })
  const pubRec = api.context({ scene: 'public-recommendation', query: 'G-主人喜欢猫' })
  const pubReply = api.context({ scene: 'public-reply', query: 'G-主人喜欢猫' })
  assert.ok(wake.sections['主人档案·事实'], 'wake 应有主人档案')
  assert.ok(!pubRec.sections['主人档案·事实'], '公开推荐不应注入主人档案')
  assert.ok(!pubReply.sections['主人档案·事实'], '公开回复不应注入主人档案')
  assert.ok(!pubReply.sections['经历·本轮可回忆'], '公开回复不带经历')
  assert.notDeepEqual(Object.keys(wake.sections), Object.keys(pubReply.sections))
})

test('H 任务状态从权威 state.json 恢复（投影缺失不丢）', () => {
  mem.writeState({ lastTask: 'H-任务', progress: 'H-进度', unfinished: 'H-未完成' })
  fs.rmSync(mem.STATE_MD, { force: true })
  const state = mem.readState()
  assert.equal(state.lastTask, 'H-任务')
  const boot = mem.boot()
  assert.ok(boot.includes('H-任务'), 'boot 必须从 state.json 读到任务')
  assert.ok(boot.includes('H-未完成'))
  // 投影失败不应丢状态：把 state.md 变成目录，writeState 仍应成功写 json
  fs.mkdirSync(mem.STATE_MD, { recursive: true })
  const next = mem.writeState({ progress: 'H-二次' })
  assert.equal(next.projectionError ? next.progress : mem.readState().progress, 'H-二次')
  fs.rmSync(mem.STATE_MD, { recursive: true, force: true })
})

test('I 记忆读取失败时有明确 warning，不伪装成没有历史', async () => {
  const broken = { captureContext: async () => { throw new Error('快照读取炸了') }, search: () => { throw new Error('检索炸了') } }
  const r = await api.runtimeContext({ scene: 'wake', query: '任意', store: broken })
  assert.ok(r.warnings.some((w) => /经历读取失败/.test(w)), JSON.stringify(r.warnings))
  assert.ok(r.text.includes('经历读取失败'), '警告必须出现在返回文本里')
  // 存储整体不可用（检索抛错）
  const r2 = api.context({ scene: 'wake', query: 'x', store: { search: () => { throw new Error('x') } } })
  assert.ok(r2.warnings.length >= 1)
  assert.ok(r2.text.includes('life 检索失败'))
})

test('J 原有 life 检索 / 回忆仍可用', async () => {
  await api.remember({ kind: 'experience', text: 'J-关于猫的旧事-唯一文本' })
  const r = api.context({ scene: 'wake', query: 'J-关于猫' })
  assert.ok(r.sections['经历·检索「J-关于猫」'] || r.sections['最近经历'], '应能检索到刚写的经历')
  const hits = mem.recall('J-关于猫', 5)
  assert.ok(hits.length >= 1, '文件召回仍可用')
  const status = api.memoryStatus()
  assert.ok(status.lifeEvents >= 1)
  assert.ok(status.mirror.completed >= 1)
})
