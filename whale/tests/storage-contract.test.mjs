// 阶段 2.2 / M1 契约测试（修订 2）：
// 同一组输入分别走「直接调用 life-store / memory-api」与「经由 StoragePort」，
// 断言结果（归一化后）完全一致；另加接口覆盖与 Promise 契约检查。
//
// 关键：必须在 import 之前把 HOME / USERPROFILE / DSH_HOME 指向临时目录。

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

function freshDsh(tag) {
  const dir = path.join(dshHome, tag)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('A 形状：openStorage 返回与 PORT_METHODS 完全一致的命名空间与方法', async () => {
  const s = openStorage({ engine: 'json', cfg, dshHome: freshDsh('a') })
  assert.deepEqual(Object.keys(s).filter(k => !k.startsWith('_') && k !== 'engine').sort(), Object.keys(PORT_METHODS).sort())
  for (const [ns, methods] of Object.entries(PORT_METHODS)) {
    assert.deepEqual(Object.keys(s[ns]).sort(), methods.slice().sort(), `命名空间 ${ns} 方法不一致`)
  }
  assert.equal(s.engine, 'json')
})

test('B 形状缺失：缺少方法必须抛 STORAGE_PORT_INCOMPLETE', () => {
  assert.throws(() => assertPortShape({ events: { record() {} } }, 'stub'), e => e.code === 'STORAGE_PORT_INCOMPLETE')
})

test('C 未知引擎：明确失败', () => {
  assert.throws(() => openStorage({ engine: 'sqlite' }), e => e.code === 'STORAGE_UNKNOWN_ENGINE')
})

test('D 未实现方法：Promise rejection + STORAGE_NOT_IMPLEMENTED', async () => {
  const s = openStorage({ engine: 'json', cfg, dshHome: freshDsh('d') })
  for (const [ns, m] of [['memory', 'repair'], ['ops', 'repair']]) {
    await assert.rejects(() => s[ns][m](), e => e instanceof StorageError && e.code === 'STORAGE_NOT_IMPLEMENTED' && Boolean(e.detail?.method))
  }
})

test('E 零语义变化：同输入下 Port 与直连结果完全一致', async () => {
  // 必须各用独立 HOME 的子进程：memory / life 模块在 import 时就把路径钉死。
  const run = (mode, tag) => {
    const home = path.join(tmpRoot, `e-${tag}-home`)
    const dsh = path.join(tmpRoot, `e-${tag}-dsh`)
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(dsh, { recursive: true })
    const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'storage-contract-child.mjs'), mode, home, dsh], { encoding: 'utf8' })
    assert.equal(r.status, 0, `${mode} 子进程失败：${r.stderr?.slice(0, 400)}`)
    return r.stdout
  }
  assert.equal(run('port', 'port'), run('legacy', 'legacy'))
})

test('F 记忆：Port 的 context 文本与 memory-api 直调一致', async () => {
  const life = createLifeStore({ dshHome: freshDsh('f'), account: String(cfg.self.mid), owner: String(cfg.owner.mid), ownerName: cfg.owner.name, fullConfig: cfg })
  const s = openStorage({ engine: 'json', life, cfg })
  await s.memory.remember({ kind: 'fact', text: '主人偏好绝区零', source: 'test', confidence: 'high' })
  const viaPort = await s.memory.context({ scene: 'wake', query: '绝区零' })
  const viaApi = memoryApi.context({ scene: 'wake', query: '绝区零', store: life })
  assert.equal(viaPort.text, viaApi.text)
  assert.deepEqual(viaPort.sections, viaApi.sections)
})

test('G 接口覆盖：每个公开方法都是 async，且调用返回 Promise', async () => {
  const s = openStorage({ engine: 'json', cfg, dshHome: freshDsh('g') })
  const bad = []
  for (const [ns, methods] of Object.entries(PORT_METHODS)) {
    for (const m of methods) {
      const fn = s[ns][m]
      if (typeof fn !== 'function') { bad.push(`${ns}.${m} 不是函数`); continue }
      if (fn.constructor.name !== 'AsyncFunction') bad.push(`${ns}.${m} 不是 async`)
    }
  }
  assert.deepEqual(bad, [])
  // 真调用：无参数安全的读方法必须返回 Promise 且能 resolve
  const p = s.ops.status()
  assert.ok(p instanceof Promise, 'ops.status 应返回 Promise')
  const st = await p
  assert.equal(typeof st.events, 'number')
})

let failed = 0
for (const t of tests) {
  try { await t.fn(); console.log(`✓ ${t.name}`) } catch (e) { failed++; console.error(`✗ ${t.name}\n  ${e.message}`) }
}
fs.rmSync(tmpRoot, { recursive: true, force: true })
console.log(failed ? `失败 ${failed} 项` : 'storage 契约测试通过')
process.exit(failed ? 1 : 0)
