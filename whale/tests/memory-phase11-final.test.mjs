// 阶段 1.1 最终验收：rebuild-ledger 完整性 / persona 缓存隔离 / repair --dry 完整 CLI 链路
// 运行：node --test tests/memory-phase11-final.test.mjs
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
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-p11final-'))
process.env.USERPROFILE = HOME
process.env.HOME = HOME
process.env.DSH_HOME = path.join(HOME, '.dsh')
delete process.env.BILI_WHALE_PERSONA

const MEM = path.join(HOME, '.bili-ai', 'memory')
fs.mkdirSync(path.join(HOME, '.dsh'), { recursive: true })
fs.mkdirSync(MEM, { recursive: true })
fs.mkdirSync(path.join(HOME, '.bili-ai'), { recursive: true })
fs.writeFileSync(path.join(HOME, '.dsh', 'bili-whale.config.json'), JSON.stringify({ self: { mid: '1001', name: 'MomoBit' }, owner: { mid: '2002', name: '主人' } }))
fs.writeFileSync(path.join(HOME, '.bili-ai', 'persona.md'), '# 桃桃\n- 我是 MomoBit，说话轻快。\n')
fs.writeFileSync(path.join(MEM, 'identity.md'), '# 桃桃\n- 我是 MomoBit\n')
fs.writeFileSync(path.join(MEM, 'owner.md'), '# 主人\n- 喜欢绝区零\n')

const load = (rel) => import(pathToFileURL(path.join(WHALE, rel)).href + '?final=' + process.pid)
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
const diaryFile = () => path.join(MEM, 'diary', mem.todayKey() + '.md')
const markersIn = (file, id) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('<!-- ev:' + id + ' -->')).length : 0)

test('S rebuild-ledger：完整/待修复/不可恢复三类事件都被明确统计，重建后账本与事件一致', async () => {
  const store = lifeStore()
  // e1：已镜像的完整事件
  const r1 = await api.remember({ kind: 'experience', text: '昨天在绝区零里打到第三章' })
  // e2：事件在、镜像没写（可恢复）
  const e2 = await store.record('observed', { text: '她喜欢一句话只说一半', data: { memoryKind: 'style', source: 'test' } }, 'final-e2')
  // e3：不是记忆事件（不可恢复）
  const e3 = await store.record('observed', { text: '普通浏览事件' }, 'final-e3')
  // e4：窗口外的记忆事件
  const e4 = { id: 'final-old-1', at: Date.now() - 30 * 86400000, text: '很久以前的记忆', data: { memoryKind: 'experience' } }
  const wrapping = {
    allEvents: () => [...(store.allEvents({ archives: true }) || []), e4],
    search: () => [...(store.search('', { limit: 2000, archives: true }) || []), e4],
  }

  // 破坏账本，触发重建路径
  fs.writeFileSync(mirror.LEDGER_FILE, '{ broken')
  const before = (wrapping.allEvents() || []).length
  const r = api.repairMemories({ store: wrapping, scan: true, sinceDays: 7, rebuildLedger: true })

  assert.ok(r.rebuild, '重建必须返回 report.rebuild')
  const b = r.rebuild
  assert.equal(b.events, before, '重建要看见全部事件（数量与事件库一致）')
  assert.equal(b.memory, 2, '窗口内可恢复的记忆事件 = 2（e1、e2）')
  assert.deepEqual(b.outOfWindow, [e4.id], '窗口外事件必须显式登记，不能静默丢')
  assert.deepEqual(b.ignored, [e3.id], '无 memoryKind 的事件必须显式登记')
  assert.equal(b.alreadyMirrored.length + b.completed.length, 2, 'e1 已镜像、e2 本次补写')
  assert.equal(b.failed.length, 0, JSON.stringify(b.failed))

  // 重建后：账本与事件一一对应，状态 completed
  const stats = mirror.ledgerStats()
  assert.equal(stats.total, 2, '账本条数 = 窗口内记忆事件数')
  assert.equal(stats.completed, 2)
  assert.equal(stats.failed, 0)
  assert.ok(mirror.mirrorStatus(r1.id), 'e1 的 eventId 必须保留在账本里')
  assert.ok(mirror.mirrorStatus(e2.id), 'e2 的 eventId 必须保留在账本里')
  assert.equal(markersIn(diaryFile(), r1.id), 1, 'e1 的镜像不能被重复写')
  assert.equal(markersIn(mem.STYLE_FILE, e2.id), 1, 'e2 的补写必须恰好一行标记')

  // 事件总数不变（重建不删事件）
  assert.equal((wrapping.search() || []).length, before)

  // 再坏一次再重建：幂等，不得产生重复镜像
  fs.writeFileSync(mirror.LEDGER_FILE, '{ broken again')
  const r2 = api.repairMemories({ store: wrapping, scan: true, sinceDays: 7, rebuildLedger: true })
  assert.equal(r2.rebuild.memory, 2)
  assert.equal(r2.rebuild.alreadyMirrored.length, 2, '第二次重建全部由标记判定为「已镜像」')
  assert.equal(r2.rebuild.completed.length, 0, '第二次重建不应再写任何镜像')
  assert.equal(markersIn(diaryFile(), r1.id), 1, '重复重建不得重复写日记')
  assert.equal(markersIn(mem.STYLE_FILE, e2.id), 1, '重复重建不得重复写表达习惯')
  assert.equal(mirror.ledgerStats().total, 2)
})

test('T persona 缓存隔离：不同路径/内容/场景不串味，缺失即失败', () => {
  const core = path.join(HOME, '.bili-ai', 'persona.md')
  const other = path.join(HOME, 'persona-other.md')
  fs.writeFileSync(other, '# 另一个桃桃\n- 这是另一份人格。\n')
  persona.resetPersonaCache()

  const a = persona.loadPersonaCached({ scene: 'bili' })
  assert.ok(a.includes('说话轻快'))
  // 切路径：不能复用上一份缓存
  process.env.BILI_WHALE_PERSONA = other
  const b = persona.loadPersonaCached({ scene: 'bili' })
  assert.ok(b.includes('另一份人格'), '换路径必须重新读，不能复用旧缓存')
  assert.equal(b.includes('说话轻快'), false)
  // 切回来：原路径内容仍然正确
  delete process.env.BILI_WHALE_PERSONA
  const a2 = persona.loadPersonaCached({ scene: 'bili' })
  assert.ok(a2.includes('说话轻快'))

  // 改内容（mtime 变化）必须感知
  fs.writeFileSync(core, '# 桃桃\n- 我是 MomoBit，说话更慢。\n')
  const future = new Date(Date.now() + 5000)
  fs.utimesSync(core, future, future)
  assert.ok(persona.loadPersonaCached({ scene: 'bili' }).includes('更慢'))

  // 场景切片独立：bili 有切片，feishu 不该带上
  fs.mkdirSync(path.join(HOME, '.bili-ai', 'personas'), { recursive: true })
  fs.writeFileSync(path.join(HOME, '.bili-ai', 'personas', 'bili.md'), '## B站补充\n- 只刷 B站。\n')
  const bili = persona.loadPersonaCached({ scene: 'bili' })
  const feishu = persona.loadPersonaCached({ scene: 'feishu' })
  assert.ok(bili.includes('只刷 B站'))
  assert.equal(feishu.includes('只刷 B站'), false)

  // 缓存不无限增长
  assert.ok(persona.personaCacheInfo().size <= 16)

  // 删除核心人格：明确失败，不回退
  fs.rmSync(core)
  assert.throws(() => persona.loadPersonaCached({ scene: 'bili' }), (e) => e.code === 'PERSONA_MISSING')
  fs.writeFileSync(core, '# 桃桃\n- 我是 MomoBit，说话轻快。\n')
  persona.resetPersonaCache()
})

test('U repair --dry 完整 CLI 链路：整棵 HOME 哈希前后一致', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-cli-dry-'))
  const dsh = path.join(dir, '.dsh')
  const bili = path.join(dir, '.bili-ai')
  const memory = path.join(bili, 'memory')
  fs.mkdirSync(dsh, { recursive: true })
  fs.mkdirSync(path.join(memory, 'diary'), { recursive: true })
  fs.mkdirSync(path.join(memory, 'tasks'), { recursive: true })
  fs.writeFileSync(path.join(dsh, 'bili-whale.config.json'), JSON.stringify({ self: { mid: '1001', name: 'MomoBit' }, owner: { mid: '2002', name: '主人' } }))
  fs.writeFileSync(path.join(bili, 'persona.md'), '# 桃桃\n- 说话轻快。\n')
  fs.writeFileSync(path.join(memory, 'identity.md'), '# 桃桃\n')
  fs.writeFileSync(path.join(memory, 'owner.md'), '# 主人\n')
  // 造一条 pending（有快照，dry 时本来会补写）
  fs.writeFileSync(path.join(memory, 'mirror-state.json'), JSON.stringify({
    schema: 1,
    entries: {
      'cli-dry-1': {
        eventId: 'cli-dry-1', kind: 'style', target: 'growth/style.md', status: 'pending', attempts: 1,
        snapshot: { eventId: 'cli-dry-1', kind: 'style', text: '这条不该在 dry 里被写进去', data: {} },
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      },
    },
  }))
  const env = { ...process.env, USERPROFILE: dir, HOME: dir, DSH_HOME: dsh }
  const before = treeHash(dir)
  const run = spawnSync(process.execPath, [path.join(WHALE, 'tools', 'bili.mjs'), 'memory', 'repair', '--dry'], { env, cwd: WHALE, encoding: 'utf8', timeout: 120000 })
  const after = treeHash(dir)
  assert.equal(run.status, 0, run.stderr || run.stdout)
  assert.ok(/dry-run/.test(run.stdout), 'CLI 必须明确报告 dry-run：' + run.stdout)
  assert.ok(/镜像修复：补写 0 条/.test(run.stdout), 'dry 不应补写：' + run.stdout)
  assert.deepEqual(after, before, 'dry 模式不得改动 HOME 下任何文件')
  const styleFile = path.join(bili, 'growth', 'style.md')
  assert.equal(fs.existsSync(styleFile), false, 'dry 不得创建镜像文件')

  // 正对照：去掉 --dry 后同一条应被真正补写（style 镜像落在 ~/.bili-ai/growth/style.md）
  const run2 = spawnSync(process.execPath, [path.join(WHALE, 'tools', 'bili.mjs'), 'memory', 'repair'], { env, cwd: WHALE, encoding: 'utf8', timeout: 120000 })
  assert.equal(run2.status, 0, run2.stderr || run2.stdout)
  assert.equal(fs.existsSync(styleFile), true, '非 dry 时应补写镜像')
  assert.ok(fs.readFileSync(styleFile, 'utf8').includes('<!-- ev:cli-dry-1 -->'))
})
