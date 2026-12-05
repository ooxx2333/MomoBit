// S1 最终验收：JSON Kernel 接线后的 S1-1…S1-8
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1-acc-'))
process.env.USERPROFILE = home
process.env.HOME = home
process.env.DSH_HOME = home
process.env.LOCALAPPDATA = path.join(home, 'LocalAppData')

const { createJsonKernel } = await import('../tools/lib/storage/json-kernel.mjs')
const { acquireProcessLock } = await import('../tools/lib/process-lock.mjs')

const dir = path.join(home, 'life')
const file = path.join(dir, 'state.json')
const checkpointFile = path.join(dir, 'checkpoint.json')
fs.mkdirSync(dir, { recursive: true })

const readAuthoritative = () => {
  const cp = fs.existsSync(checkpointFile) ? JSON.parse(fs.readFileSync(checkpointFile, 'utf8')) : null
  try {
    const st = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (cp && (cp.state?.revision ?? -1) >= (st.revision ?? -1)) return cp.state
    return st
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    if (!cp) throw e
    return cp.state
  }
}

const projectCalls = []
const kernel = createJsonKernel({
  dir, file, checkpointFile,
  readState: readAuthoritative,
  project: s => projectCalls.push(s.revision),
  checkpointMeta: { account: 'acc', owner: 'own' },
})

const seed = { version: 1, revision: 0, events: [], settings: {} }
fs.writeFileSync(file, JSON.stringify(seed) + '\n')

// S1-1 checkpoint 先于 state 写，且带身份与 digest
{
  const order = []
  const origRename = fs.renameSync
  fs.renameSync = (from, to) => { order.push(to === file ? 'state' : 'checkpoint'); return origRename(from, to) }
  try { await kernel.tx(s => { s.events.push({ id: 'a' }); s.settings.k = 1 }) } finally { fs.renameSync = origRename }
  assert.deepEqual(order, ['checkpoint', 'state'], 'S1-1 WRITE_ORDER')
}
const cp1 = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'))
const st1 = JSON.parse(fs.readFileSync(file, 'utf8'))
assert.equal(cp1.schema, 1)
assert.equal(cp1.account, 'acc')
assert.equal(cp1.owner, 'own')
assert.equal(cp1.digest, crypto.createHash('sha256').update(JSON.stringify(cp1.state)).digest('hex'), 'S1-1 DIGEST')
assert.equal(cp1.state.revision, st1.revision, 'S1-1 REVISION')
assert.equal(st1.revision, 1)

// S1-2 no-op 早退：业务无变化不产生新 revision；投影落后时修复
const cpBytes = fs.readFileSync(checkpointFile, 'utf8')
await kernel.tx(() => undefined)
assert.equal(fs.readFileSync(checkpointFile, 'utf8'), cpBytes, 'S1-2 NOOP_WROTE')
fs.writeFileSync(file, JSON.stringify({ ...st1, revision: 0 }) + '\n')
await kernel.tx(() => undefined)
assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).revision, 1, 'S1-2 PROJECTION_REPAIR')

// S1-3 afterCommit：有变化/无变化都调用，返回值透传
const commitSeen = []
const v1 = await kernel.tx(s => { s.settings.k = 2 }, { afterCommit: v => ({ wrapped: v }) })
assert.deepEqual(v1, { wrapped: undefined })
await kernel.tx(() => undefined, { afterCommit: () => commitSeen.push('noop') })
assert.deepEqual(commitSeen, ['noop'], 'S1-3 NOOP_AFTER_COMMIT')

// S1-4 projectionOptional：投影写失败时的两种语义
const origRename = fs.renameSync
let optionalError = null
try {
  // 只让 state.json 的投影写入失败；checkpoint 仍正常（旧语义里 checkpoint 失败一律抛）
  fs.renameSync = (from, to) => {
    if (to === file) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    return origRename(from, to)
  }
  await assert.rejects(() => kernel.tx(s => { s.settings.k = 3 }), /EACCES/, 'S1-4 MUST_THROW')
  await assert.doesNotReject(() => kernel.tx(s => { s.settings.k = 4 }, { projectionOptional: true }), 'S1-4 MUST_TOLERATE')
} catch (e) { optionalError = e } finally { fs.renameSync = origRename }
assert.equal(optionalError, null, optionalError?.message)

// S1-5 投影写失败不污染权威：checkpoint 里 k 已是 4，state 因失败未写 → 下次读取以 checkpoint 为准
const cpAfter = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'))
assert.equal(cpAfter.state.settings.k, 4, 'S1-5 AUTHORITY_LOST')

// S1-6 多进程锁：独立子进程持锁，父进程事务等待并在释放后提交
{
  const { spawn } = await import('node:child_process')
  // node -e 默认 CommonJS：用 async IIFE 包住顶层 await，并让子进程退出码可判断
  const script = [
    "(async () => {",
    "  const m = await import(process.env.LOCK_MODULE)",
    "  const release = await m.acquireProcessLock(process.env.LOCK_FILE)",
    "  console.log('locked')",
    "  setTimeout(() => { release(); process.exit(0) }, 400)",
    "})().catch(e => { console.error(e); process.exitCode = 1 })",
  ].join('\n')
  const child = spawn(process.execPath, ['-e', script], { env: { ...process.env, LOCK_MODULE: pathToFileURL(path.join(process.cwd(), 'tools/lib/process-lock.mjs')).href, LOCK_FILE: file }, stdio: ['ignore', 'pipe', 'inherit'] })
  // 立即注册退出 Promise，避免子进程在事务返回前退出时错过 exit 事件
  const exitPromise = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code)) })
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { if (String(d).includes('locked')) resolve() })
    child.on('exit', () => reject(new Error('CHILD_EXITED_TOO_EARLY')))
  })
  const started = Date.now()
  await kernel.tx(s => { s.settings.crossProc = 1 })
  const waited = Date.now() - started
  assert.ok(waited >= 250, 'S1-6 DID_NOT_WAIT_FOR_CHILD_LOCK: ' + waited)
  assert.equal(readAuthoritative().settings.crossProc, 1, 'S1-6 CHILD_LOCK_TX_LOST')
  const childExit = await exitPromise
  assert.equal(childExit, 0, 'S1-6 CHILD_EXIT_CODE')

  // 锁后预算检查（同进程，仅验证检查点位置）
  const release2 = await acquireProcessLock(file)
  let checks = 0
  setTimeout(release2, 120)
  await assert.rejects(() => kernel.tx(s => { s.settings.locked = true }, {
    checkOperation: () => { checks += 1; if (checks === 4) throw new Error('BUDGET_AFTER_LOCK') },
  }), /BUDGET_AFTER_LOCK/)
  assert.equal(checks, 4, 'S1-6 POST_LOCK_CHECK')
  assert.notEqual(readAuthoritative().settings.locked, true, 'S1-6 MUTATOR_RAN')
  // 预算检查失败后锁必须已释放：紧接着一次正常事务应当成功
  await kernel.tx(s => { s.settings.after = 1 })
  assert.equal(readAuthoritative().settings.after, 1, 'S1-6 LOCK_LEAK')
}

// S1-7 归档 hook 位置：afterMutate 在 checkpoint 写之前执行（归档失败 → 不提交）
{
  const before = fs.readFileSync(checkpointFile, 'utf8')
  await assert.rejects(() => kernel.tx(s => { s.settings.archive = 1 }, {
    afterMutate: () => { throw new Error('ARCHIVE_FAILED') },
  }), /ARCHIVE_FAILED/)
  assert.equal(fs.readFileSync(checkpointFile, 'utf8'), before, 'S1-7 COMMITTED_AFTER_ARCHIVE_FAILURE')
  assert.notEqual(readAuthoritative().settings.archive, 1, 'S1-7 PARTIAL_WRITE')
}

// S1-8 字节级：两次相同业务事务输出完全一致（状态确定性），checkpoint digest 可复算
{
  const runOnce = async name => {
    const d = path.join(home, name)
    fs.mkdirSync(d, { recursive: true })
    const f = path.join(d, 'state.json'); const c = path.join(d, 'checkpoint.json')
    fs.writeFileSync(f, JSON.stringify(seed) + '\n')
    const k = createJsonKernel({ dir: d, file: f, checkpointFile: c, readState: () => JSON.parse(fs.readFileSync(f, 'utf8')), project: () => {}, checkpointMeta: { account: 'acc', owner: 'own' } })
    await k.tx(s => { s.settings.k = 9 })
    return { bytes: fs.readFileSync(f, 'utf8'), cp: fs.readFileSync(c, 'utf8') }
  }
  const a = await runOnce('run-a'); const b = await runOnce('run-b')
  assert.equal(a.bytes, b.bytes, 'S1-8 STATE_BYTES_DIFF')
  assert.equal(a.cp, b.cp, 'S1-8 CHECKPOINT_BYTES_DIFF')
}

fs.rmSync(home, { recursive: true, force: true })
console.log('S1 验收通过（S1-1…S1-8）')
