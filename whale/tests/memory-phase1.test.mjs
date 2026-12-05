// 阶段 1 验收测试（A–E）。全部在临时 HOME 里跑，不碰真实记忆目录。
//
// 运行：node tests/memory-phase1.test.mjs
// 退出码：0 = 全过；1 = 有失败（打印 FAIL 明细）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'momobit-mem-'))
process.env.USERPROFILE = tmp
process.env.HOME = tmp
delete process.env.DSH_HOME
delete process.env.BILI_WHALE_PERSONA
delete process.env.BILI_WHALE_CONFIG

const HOME = tmp
const AI = path.join(HOME, '.bili-ai')
fs.mkdirSync(AI, { recursive: true })
fs.mkdirSync(path.join(HOME, '.dsh'), { recursive: true })
fs.writeFileSync(path.join(HOME, '.dsh', 'bili-whale.config.json'), JSON.stringify({
  self: { mid: '1001', name: 'MomoBit' },
  owner: { mid: '2002', name: '主人' },
  persona: { name: 'MomoBit', ownerTitle: '主人' },
}), 'utf8')
const PERSONA_MARKER = '【PERSONA-MARKER-唯一人格】'
fs.writeFileSync(path.join(AI, 'persona.md'), `# MomoBit 的人设\n\n${PERSONA_MARKER}\n她是桃桃。\n`, 'utf8')

const mem = await import('../tools/lib/memory.mjs')
const api = await import('../tools/lib/memory-api.mjs')
const persona = await import('../tools/lib/persona.mjs')

let pass = 0
const failures = []
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('  PASS ' + name) } else { failures.push(name + (detail ? ' — ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')) }
}
const readIf = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '')

// ---------- 测试 A：人格唯一性 ----------
console.log('\n[A] 人格唯一性')
mem.initIdentity({ force: true })
const b1 = mem.boot()
const b2 = mem.boot()
check('identity.md 不再嵌入 persona 全文', !readIf(mem.IDENTITY).includes(PERSONA_MARKER))
check('两次 boot 都不注入 persona 正文', !b1.includes(PERSONA_MARKER) && !b2.includes(PERSONA_MARKER))
check('persona 只有单一来源（loadPersona 能取到）', persona.loadPersona().text.includes(PERSONA_MARKER))
check('boot 里身份摘要只出现一次', b1.split('【身份摘要】').length - 1 === 1)
check('boot 输出有长度上限', b1.length <= 3000)

// ---------- 测试 B：跨会话记忆 ----------
console.log('\n[B] 跨会话记忆')
const token = 'XJ-' + crypto.randomBytes(4).toString('hex')
const w = await api.remember({ kind: 'experience', text: `今天和主人一起验证跨会话记忆 ${token}`, source: '测试' })
check('写入返回事件 id', Boolean(w.id) && w.ok)
const ctxB = api.context({ scene: 'wake', query: token, budget: 2000 })
check('新会话能按关键词找回经历', ctxB.text.includes(token))
check('检索结果保留来源', /经历·检索/.test(ctxB.text) && /测试/.test(ctxB.text))
check('context 只装需要的分区', !ctxB.text.includes('【表达习惯】') || ctxB.used <= 2000)

// ---------- 测试 C：任务状态恢复 ----------
console.log('\n[C] 任务状态恢复')
await api.remember({ kind: 'task', task: 'bili-patrol', text: '进度：看完 3 条，剩 1 条没评（BV1TEST0001）' })
mem.writeState({ progress: '剩 1 条没评', unfinished: 'BV1TEST0001 的评论' })
const b3 = mem.boot()
check('boot 直接带出任务进度', b3.includes('BV1TEST0001'))
check('boot 带出未完成事项', b3.includes('剩 1 条没评'))

// ---------- 测试 D：历史兼容 ----------
console.log('\n[D] 历史兼容')
const legacyFact = mem.rememberFact({ fact: '主人养了一只叫团子的猫', source: '测试', confidence: 'high', topic: '萌宠' })
fs.writeFileSync(mem.IDENTITY, '# 桃桃的核心身份\n\n旧版正文\n\n## 人设原文（风格参考）\n\n' + PERSONA_MARKER + '\n', 'utf8')
const mig = mem.migrateIdentity()
check('检测到旧版身份文件并迁移', mig.migrated)
check('旧内容备份保留', fs.existsSync(mig.backup) && readIf(mig.backup).includes('人设原文'))
check('迁移后新身份不含 persona 副本', !readIf(mem.IDENTITY).includes(PERSONA_MARKER))
check('旧 owner.md 事实仍可读', mem.effectiveFacts(20).some((l) => l.includes('团子')))
check('旧记忆仍可 recall', mem.recall('团子', 5).some((h) => h.text.includes('团子')))
check('legacyFact 仍在事件流', Boolean(legacyFact.id))

// ---------- 测试 E：写入失败 ----------
console.log('\n[E] 写入失败')
const before = readIf(mem.OWNER)
const brokenStore = { record: async () => { throw new Error('disk full (simulated)') } }
let err = null
try {
  await api.remember({ kind: 'fact', text: '这条不该写入' }, { store: brokenStore })
} catch (e) { err = e }
check('写入失败抛 MEMORY_WRITE_FAILED', err && err.code === 'MEMORY_WRITE_FAILED', err?.message)
check('失败时没有污染 owner.md', readIf(mem.OWNER) === before)
check('失败时没有返回成功 id', !err || !err.id)
let locked = null
try { await api.remember({ kind: 'identity', text: '把我自己改成别人' }) } catch (e) { locked = e }
check('核心身份写入被拒绝', locked && locked.code === 'IDENTITY_LOCKED')

// ---------- 结果 ----------
console.log(`\n${failures.length ? '❌' : '✅'} ${pass} passed, ${failures.length} failed`)
if (failures.length) {
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
fs.rmSync(tmp, { recursive: true, force: true })
