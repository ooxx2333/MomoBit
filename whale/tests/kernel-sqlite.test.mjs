// S2：SQLite Kernel 契约测试（S2-1…S2-15）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createSqliteKernel, OP_DEADLINE_MS } from '../tools/lib/storage/sqlite-kernel.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const childScript = path.join(here, 'sqlite-kernel-child.mjs')
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix))
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = []
const test = async (name, fn) => { await fn(); results.push(name); console.log('✓', name) }

await test('S2-1 读写往返', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-'), initialState: { count: 0 } })
  await k.tx(s => { s.count = 7 })
  assert.equal((await k.read()).count, 7)
  k.close()
})

await test('S2-2 mutator 抛错回滚', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-'), initialState: { count: 1 } })
  await assert.rejects(() => k.tx(s => { s.count = 99; throw new Error('boom') }))
  assert.equal((await k.read()).count, 1)
  k.close()
})

await test('S2-3 六进程并发自增', async () => {
  const dir = tmp('s2-mp-')
  const kids = [0, 1, 2, 3, 4, 5].map(() => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [childScript, 'inc', dir], { stdio: 'ignore' })
    c.once('error', reject)
    c.once('exit', code => code === 0 ? resolve() : reject(new Error('child exit ' + code)))
  }))
  await Promise.all(kids)
  const k = createSqliteKernel({ dir })
  assert.equal((await k.read()).count, 6)
  k.close()
})

await test('S2-4 SIGKILL 后不留半截状态', async () => {
  const dir = tmp('s2-kill-')
  const r = spawnSync(process.execPath, [childScript, 'kill', dir], { encoding: 'utf8', timeout: 20000 })
  // 超时不算崩溃
  assert.equal(r.error, undefined, '子进程不应超时而失败')
  // 真的走到了崩溃点
  assert.match(r.stderr, /AFTER_MUTATE_ENTERED/, '必须进入 afterMutate')
  assert.doesNotMatch(r.stderr, /TX_RETURNED/, '不得正常返回')
  assert.doesNotMatch(r.stderr, /CHILD_ERROR/, '不得以普通异常退出')
  if (process.platform === 'win32') {
    // Windows 没有 POSIX 信号：TerminateProcess 表现为 status!==0、signal===null
    assert.notEqual(r.status, 0, 'Windows 上应由 TerminateProcess 以非 0 退出码结束')
    assert.equal(r.signal, null)
  } else {
    assert.equal(r.signal, 'SIGKILL')
  }
  const k = createSqliteKernel({ dir })
  assert.equal((await k.read()).count ?? 0, 0, '未提交状态不得留下')
  k.close()
})

await test('S2-5 归档摘要与篡改检测', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-arc-') })
  const { file, digest } = await k.archiveWrite('a1', { events: [{ id: 1 }] })
  assert.equal((await k.archiveRead('a1')).events[0].id, 1)
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"id":1', '"id":2'))
  await assert.rejects(() => k.archiveRead('a1'), e => e.code === 'ARCHIVE_DIGEST_MISMATCH')
  assert.ok(digest)
  k.close()
})

await test('S2-6 删掉投影仍可从 checkpoint 读', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-cp-'), initialState: { count: 3 } })
  await k.tx(s => { s.count = 4 })
  k._raw.exec('DELETE FROM runtime_state')
  assert.equal((await k.read()).count, 4)
  k.close()
})

await test('S2-7 投影失败仍允许提交', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-proj-'), initialState: { count: 0 } })
  await k.tx(s => { s.count = 5 })
  k._raw.exec('ALTER TABLE runtime_state RENAME TO runtime_state_bak')
  const r = await k.tx(s => { s.count = 6 })
  assert.ok(r.projectionError, '应记录投影错误')
  k._raw.exec('ALTER TABLE runtime_state_bak RENAME TO runtime_state')
  assert.equal((await k.read()).count, 6)
  k.close()
})

await test('S2-8 与 JSON Kernel 逻辑状态一致', async () => {
  const { createJsonKernel } = await import('../tools/lib/storage/json-kernel.mjs')
  const dirs = [tmp('s2-j-'), tmp('s2-s-')]
  const stateJson = { count: 0 }
  const jk = createJsonKernel({ dir: dirs[0], file: path.join(dirs[0], 'state.json'), checkpointFile: path.join(dirs[0], 'checkpoint.json'), readState: () => stateJson, project: s => Object.assign(stateJson, s) })
  const sk = createSqliteKernel({ dir: dirs[1], initialState: { count: 0 } })
  for (const s of [1, 2, 3]) {
    await jk.tx(st => { st.count = s })
    await sk.tx(st => { st.count = s })
  }
  const a = await jk.read(); const b = await sk.read()
  assert.equal(a.count, b.count, 'count 应一致')
  assert.equal(b.count, 3)
  sk.close()
})

await test('S2-9 异步 hook 期间并发读排队', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-iso-'), initialState: { count: 0 } })
  const t0 = Date.now()
  const txP = k.tx(s => { s.count = 1 }, { afterMutate: async () => { await sleep(300) } })
  await sleep(20)
  const readP = k.read()
  const state = await readP
  const elapsed = Date.now() - t0
  assert.equal(state.count, 1, '读应排队到提交之后')
  assert.ok(elapsed >= 250, `读被提前放行：${elapsed}ms`)
  await txP
  k.close()
})

await test('S2-10 持锁不释放时在预算内失败', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-busy-'), initialState: { count: 0 } })
  const lease = await k.lock()
  const t0 = Date.now()
  await assert.rejects(() => k.tx(s => { s.count = 1 }), e => e.code === 'MEMORY_DB_BUSY')
  const elapsed = Date.now() - t0
  assert.ok(elapsed <= OP_DEADLINE_MS + 1200, `超时过长：${elapsed}ms`)
  await lease.release()
  await k.tx(s => { s.count = 2 })
  assert.equal((await k.read()).count, 2)
  k.close()
})

await test('S2-11 租约形状与幂等释放', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-lease-') })
  const lease = await k.lock()
  assert.equal(lease.acquired, true)
  await lease.release(); await lease.release()
  k.close()
})

await test('S2-12 外部租约隔离', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-lease2-'), initialState: { count: 0 } })
  const lease = await k.lock()
  let readDone = false
  const p = k.read().then(v => { readDone = true; return v })
  await sleep(300)
  assert.equal(readDone, false, '租约未释放时读不应完成')
  await lease.release()
  await p
})

await test('S2-13 事务内 lock 重入不死锁', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-re-'), initialState: { count: 0 } })
  await k.tx(s => { s.count = 1 }, { afterMutate: async () => { const l = await k.lock(); await l.release() } })
  assert.equal((await k.read()).count, 1)
  k.close()
})

await test('S2-14 独立异步链不误判重入', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-mis-'), initialState: { count: 0 } })
  const txP = k.tx(s => { s.count = 1 }, { afterMutate: async () => { await sleep(300) } })
  await sleep(20)
  const t0 = Date.now()
  const l = await k.lock()
  const waited = Date.now() - t0
  assert.ok(waited >= 200, `B 不该拿到 no-op 租约：${waited}ms`)
  await l.release()
  await txP
  k.close()
})

await test('S2-15 gate 排队超时不补执行', async () => {
  const k = createSqliteKernel({ dir: tmp('s2-cancel-'), initialState: { count: 0 } })
  const lease = await k.lock()
  let mutatorCalls = 0
  const t0 = Date.now()
  await assert.rejects(() => k.tx(s => { mutatorCalls++; s.count = 99 }), e => e.code === 'MEMORY_DB_BUSY' && ['gate', 'begin'].includes(e.info.stage))
  assert.ok(Date.now() - t0 <= OP_DEADLINE_MS + 1200)
  await lease.release()
  await sleep(300)
  assert.equal(mutatorCalls, 0, '超时任务不得在释放后补执行')
  assert.equal((await k.read()).count, 0)
  k.close()
})

console.log(`\nS2 全部通过：${results.length} 项`)


