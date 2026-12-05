// 阶段 2.2 / S1 第二批：Kernel 与旧持久化实现的字节级对照
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-parity-'))
process.env.USERPROFILE = home
process.env.HOME = home
process.env.DSH_HOME = home
process.env.LOCALAPPDATA = path.join(home, 'LocalAppData')

const { createJsonKernel } = await import('../tools/lib/storage/json-kernel.mjs')
const { atomicWriteJson } = await import('../tools/lib/life-persistence.mjs')
const { archiveDigest } = await import('../tools/lib/life-archive.mjs')
const { acquireProcessLock } = await import('../tools/lib/process-lock.mjs')

const dir = path.join(home, 'life')
const file = path.join(dir, 'state.json')
const checkpointFile = path.join(dir, 'checkpoint.json')
fs.mkdirSync(dir, { recursive: true })

const state = { schema: 1, revision: 0, events: [] }
fs.writeFileSync(file, JSON.stringify(state) + '\n')
fs.writeFileSync(checkpointFile, JSON.stringify({ schema: 1, digest: 'x', state }) + '\n')

const kernel = createJsonKernel({
  dir, file, checkpointFile,
  readState: () => {
    // 与 createLifePersistence 一致：以 revision 更高的一方（checkpoint）为权威
    const cp = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'))
    try {
      const st = JSON.parse(fs.readFileSync(file, 'utf8'))
      return (cp.state?.revision ?? -1) >= (st.revision ?? -1) ? cp.state : st
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      return cp.state
    }
  },
  project: () => {},
})

const payload = { name: 'archive-1.json', createdAt: 1, events: [{ id: 'a' }, { id: 'b' }] }

const written = await kernel.archiveWrite('archive-1.json', payload)
const kernelFile = path.join(dir, 'archive', 'archive-1.json')
const kernelRaw = fs.readFileSync(kernelFile, 'utf8')

const legacyFile = path.join(dir, 'legacy-archive.json')
atomicWriteJson(legacyFile, payload)
const legacyRaw = fs.readFileSync(legacyFile, 'utf8')

// 1. 与旧 atomicWriteJson 逐字节一致（含末尾换行）
assert.equal(kernelRaw, legacyRaw, 'KERNEL_ATOMIC_BYTES_DIFF')
// 2. digest 与 life-archive.archiveDigest 一致
assert.equal(written.digest, archiveDigest(kernelRaw), 'KERNEL_DIGEST_DIFF')
// 3. 不残留 tmp；权限 0600
assert.deepEqual(fs.readdirSync(path.join(dir, 'archive')).filter(n => n.endsWith('.tmp')), [])
if (process.platform !== 'win32') assert.equal(fs.statSync(kernelFile).mode & 0o777, 0o600, 'KERNEL_MODE_DIFF')
// 4. archiveRead 回读同一份 payload
const read = await kernel.archiveRead('archive-1.json')
assert.deepEqual(read.payload, payload)
assert.equal(read.digest, written.digest)

// 5. 锁重试：先被占用，释放后仍能在 80×50ms 内成功
const release = await acquireProcessLock(file)
let released = false
setTimeout(() => { released = true; release() }, 120)
const value = await kernel.tx(s => { s.events.push({ id: 'e1' }); return { ok: true } })
assert.ok(released, 'LOCK_RETRY_PATH_NOT_EXERCISED')
assert.deepEqual(value, { ok: true })
const afterTx = JSON.parse(fs.readFileSync(file, 'utf8'))
assert.equal(afterTx.revision, 1)
assert.equal(afterTx.events.length, 1)
const cp = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'))
assert.equal(cp.state.revision, 1, 'CHECKPOINT_NOT_BEFORE_STATE')

// 6. 同步 mutator 约束：返回 thenable 立即 TX_ASYNC_CALLBACK，且不留未处理 rejection
let rejected = false
process.once('unhandledRejection', () => { rejected = true })
await assert.rejects(() => kernel.tx(async s => { s.events.push({ id: 'e2' }) }), /TX_ASYNC_CALLBACK/)
await new Promise(r => setTimeout(r, 50))
assert.equal(rejected, false, 'UNHANDLED_REJECTION')

// 7. checkOperation 抛错立即透传、不再重试
const err = new Error('BUDGET_EXCEEDED')
await assert.rejects(() => kernel.tx(s => s, { checkOperation: () => { throw err } }), /BUDGET_EXCEEDED/)


// 8. 锁后预算校验：等待锁期间预算失效，拿到锁后必须拒绝执行 mutator
{
  const release2 = await acquireProcessLock(file)
  let checks = 0
  let mutatorRuns = 0
  setTimeout(release2, 120)
  await assert.rejects(
    () => kernel.tx(s => { mutatorRuns += 1; s.events.push({ id: 'late' }) }, {
      checkOperation: () => { checks += 1; if (checks === 4) throw new Error('BUDGET_AFTER_LOCK') },
    }),
    /BUDGET_AFTER_LOCK/,
  )
  assert.equal(checks, 4, 'LOCK_POST_CHECK_NOT_REACHED')
  assert.equal(mutatorRuns, 0, 'MUTATOR_RAN_WITH_EXHAUSTED_BUDGET')
  const finalState = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.ok(!finalState.events.some(e => e.id === 'late'), 'LATE_EVENT_PERSISTED')
  // 预算检查失败后锁必须已释放：紧接着一次正常事务应能成功
  const recovered = await kernel.tx(s => { s.events.push({ id: 'after-budget-failure' }); return { ok: true } })
  assert.deepEqual(recovered, { ok: true })
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).events.some(e => e.id === 'after-budget-failure'), 'LOCK_LEAKED_AFTER_BUDGET_FAILURE')
}


// 9. no-op 早退时的投影修复（state.json 丢失 / 落后 / 正常 / projectionOptional）
{
  const noop = async (projectionOptional = false) =>
    kernel.tx(() => undefined, { projectionOptional })

  // 9.1 投影丢失 → 修复
  fs.rmSync(file, { force: true })
  await noop()
  assert.ok(fs.existsSync(file), 'PROJECTION_NOT_RESTORED')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).revision, JSON.parse(fs.readFileSync(checkpointFile, 'utf8')).state.revision)

  // 9.2 投影落后 → 修复
  const authoritative = JSON.parse(fs.readFileSync(checkpointFile, 'utf8')).state.revision
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), revision: authoritative - 1 }) + '\n')
  await noop()
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).revision, authoritative, 'BEHIND_PROJECTION_NOT_REPAIRED')

  // 9.3 投影正常 → 不重写（字节不变）
  const beforeBytes = fs.readFileSync(file, 'utf8')
  await noop()
  assert.equal(fs.readFileSync(file, 'utf8'), beforeBytes, 'HEALTHY_PROJECTION_REWRITTEN')

  // 9.4 修复失败：projectionOptional=false 必须抛，true 放行
  const origRename = fs.renameSync
  fs.renameSync = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) }
  try {
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), revision: authoritative - 1 }) + '\n')
    await assert.rejects(() => noop(false), /EACCES/, 'PROJECTION_FAILURE_NOT_THROWN')
    await assert.doesNotReject(() => noop(true), 'PROJECTION_OPTIONAL_NOT_TOLERATED')
  } finally {
    fs.renameSync = origRename
    await noop()
  }
}

fs.rmSync(home, { recursive: true, force: true })
console.log('kernel 字节级对照通过')
