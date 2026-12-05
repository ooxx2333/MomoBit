// 阶段 2.2 / M1 契约测试：
// 同一组输入分别走「直接调用 life-store / memory-api」与「经由 StoragePort」，
// 断言结果（归一化后）完全一致 —— 这是 M1「零语义变化」的核心证据。
//
// 关键：必须在 import 之前把 HOME / USERPROFILE / DSH_HOME 指向临时目录，
// 否则 memory 模块会在 import 时按真实主目录解析路径，读到生产数据。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-port-'))
const userHome = path.join(tmpRoot, 'user')
const dshHome = path.join(tmpRoot, 'dsh')
fs.mkdirSync(userHome, { recursive: true })
fs.mkdirSync(dshHome, { recursive: true })
process.env.USERPROFILE = userHome
process.env.HOME = userHome
process.env.DSH_HOME = dshHome

const { createLifeStore } = await import('../tools/lib/life-store.mjs')
const { openStorage, assertPortShape, PORT_METHODS } = await import('../tools/lib/storage/port.mjs')
const { StorageError } = await import('../tools/lib/storage/errors.mjs')
const memoryApi = await import('../tools/lib/memory-api.mjs')

const cfg = { self: { mid: 3707067730758349, name: 'Momobit' }, owner: { mid: 3469668, name: 'Xsxasa' } }
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const norm = v => JSON.stringify(v)
  .replace(UUID, '<id>')
  .replace(/\b1[6-9]\d{11}\b/g, '<ts>')
  .replace(/\b2[0-9]\d{11}\b/g, '<ts>')
  .replace(/"at":\s*\d+/g, '"at":<at>')
  .replace(/(\d{4}-\d{2}-\d{2}) \d{2}:\d{2}/g, '$1 <hh:mm>')

function freshDsh(tag) {
  const dir = path.join(dshHome, tag)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

async function scenario(tag, usePort) {
  const life = createLifeStore({ dshHome: freshDsh(tag), account: String(cfg.self.mid), owner: String(cfg.owner.mid), ownerName: cfg.owner.name, fullConfig: cfg })
  const s = usePort ? openStorage({ engine: 'json', life, cfg }) : null
  const api = usePort
    ? { record: (...a) => s.events.record(...a), remember: e => s.memory.remember(e), context: o => s.memory.context(o), status: () => s.ops.status(), allEvents: o => s.events.allEvents(o), search: (q, o) => s.events.search(q, o), archive: () => s.events.archive() }
    : { record: (...a) => life.record(...a), remember: e => memoryApi.remember(e, { store: life }), context: o => memoryApi.context({ ...o, store: life }), status: () => life.status(), allEvents: o => life.allEvents(o), search: (q, o) => life.search(q, o), archive: () => life.archive() }

  const out = {}
  out.ev1 = await api.record('observed', { text: '契约：第一次观察', source: 'test' }, 'contract-1')
  out.ev2 = await api.record('observed', { text: '契约：第二次观察', source: 'test' }, 'contract-1')
  out.remember = await api.remember({ kind: 'fact', text: '主人喜欢猫', source: 'test', confidence: 'high' })
  out.ctx = api.context({ scene: 'wake', query: '猫' })
  const st = api.status()
  out.counts = { events: st.events, archives: st.archives, memories: (st.memories || []).length }
  out.allEvents = api.allEvents({ archives: true }).length
  out.search = api.search('契约', { limit: 5 }).length
  out.archived = api.archive()
  return norm(out)
}

const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('A 形状：openStorage 返回完整契约', () => {
  const s = openStorage({ engine: 'json', cfg, dshHome: freshDsh('a') })
  assert.deepEqual(Object.keys(s.events).sort(), PORT_METHODS.events.slice().sort())
  assert.deepEqual(Object.keys(s.memory).sort(), PORT_METHODS.memory.slice().sort())
  assert.equal(s.engine, 'json')
})

test('B 形状缺失：缺少方法必须抛 STORAGE_PORT_INCOMPLETE', () => {
  assert.throws(() => assertPortShape({ events: { record() {} } }, 'stub'), e => e.code === 'STORAGE_PORT_INCOMPLETE')
})

test('C 未知引擎：明确失败', () => {
  assert.throws(() => openStorage({ engine: 'sqlite' }), e => e.code === 'STORAGE_UNKNOWN_ENGINE')
})

test('D 未实现方法：显式 STORAGE_NOT_IMPLEMENTED，不静默', () => {
  const s = openStorage({ engine: 'json', cfg, dshHome: freshDsh('d') })
  assert.throws(() => s.memory.repair(), e => e instanceof StorageError && e.code === 'STORAGE_NOT_IMPLEMENTED')
  assert.throws(() => s.ops.repair(), e => e.code === 'STORAGE_NOT_IMPLEMENTED')
})

test('E 零语义变化：同输入下 Port 与直连结果完全一致', async () => {
  // 必须各用独立 HOME 的子进程：memory 模块在 import 时就把路径钉死，进程内切 HOME 无效。
  const run = (mode, tag) => {
    const home = path.join(tmpRoot, `e-${tag}-home`)
    const dsh = path.join(tmpRoot, `e-${tag}-dsh`)
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(dsh, { recursive: true })
    const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'storage-contract-child.mjs'), mode, home, dsh], { encoding: 'utf8' })
    assert.equal(r.status, 0, `${mode} 子进程失败：${r.stderr?.slice(0, 400)}`)
    return r.stdout
  }
  const legacy = run('legacy', 'legacy')
  const port = run('port', 'port')
  assert.equal(port, legacy)
})

test('F 记忆：Port 的 context 文本与 memory-api 直调一致', async () => {
  const life = createLifeStore({ dshHome: freshDsh('f'), account: String(cfg.self.mid), owner: String(cfg.owner.mid), ownerName: cfg.owner.name, fullConfig: cfg })
  const s = openStorage({ engine: 'json', life, cfg })
  await s.memory.remember({ kind: 'fact', text: '主人偏好绝区零', source: 'test', confidence: 'high' })
  const viaPort = s.memory.context({ scene: 'wake', query: '绝区零' })
  const viaApi = memoryApi.context({ scene: 'wake', query: '绝区零', store: life })
  assert.equal(viaPort.text, viaApi.text)
  assert.deepEqual(viaPort.sections, viaApi.sections)
})

let failed = 0
for (const t of tests) {
  try { await t.fn(); console.log(`✓ ${t.name}`) } catch (e) { failed++; console.error(`✗ ${t.name}\n  ${e.message}`) }
}
fs.rmSync(tmpRoot, { recursive: true, force: true })
console.log(failed ? `失败 ${failed} 项` : 'storage 契约测试通过')
process.exit(failed ? 1 : 0)
