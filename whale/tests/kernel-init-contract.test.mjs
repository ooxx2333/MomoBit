// R5/R6/R7：Kernel 共享初始化接入契约测试（KI-1…KI-10）
// 覆盖：PRAGMA 读回、guard 触发器、并发首建、busy_timeout 恢复、旧库升级/锁冲突、初始化失败错误形状、
// begin/checkpoint/archiveWrite deadline 争用、open 阶段失败。子进程由 kernel-init-child.mjs 提供；
// 不使用自定义小预算绕过 INIT_BUDGET_MS。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createSqliteKernel, INIT_BUDGET_MS, OP_DEADLINE_MS } from '../tools/lib/storage/sqlite-kernel.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const childScript = path.join(here, 'kernel-init-child.mjs')
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix))
const results = []
const test = async (name, fn) => { await fn(); results.push(name); console.log('✓', name) }

const readPragmas = db => ({
  journal_mode: String(db.prepare('PRAGMA journal_mode').get().journal_mode || '').toLowerCase(),
  synchronous: Number(db.prepare('PRAGMA synchronous').get().synchronous),
  foreign_keys: Number(db.prepare('PRAGMA foreign_keys').get().foreign_keys),
  busy_timeout: Number(db.prepare('PRAGMA busy_timeout').get().timeout),
})
const readBusyTimeout = db => Number(db.prepare('PRAGMA busy_timeout').get().timeout)
const guardCount = db => Number(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_archive_items_%'").get().n)
const journalModeOf = file => {
  const db = new DatabaseSync(file)
  try { return String(db.prepare('PRAGMA journal_mode').get().journal_mode || '').toLowerCase() } finally { db.close() }
}
const lastJson = text => {
  const line = String(text).trim().split('\n').filter(Boolean).pop()
  try { return JSON.parse(line) } catch { return null }
}

const runChild = (args, timeoutMs = 30000) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [childScript, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { err += d })
  const timer = setTimeout(() => { child.kill(); reject(new Error(`子进程超时（${timeoutMs}ms）：${args.join(' ')}`)) }, timeoutMs)
  child.once('error', e => { clearTimeout(timer); reject(e) })
  child.once('exit', code => { clearTimeout(timer); resolve({ code, out, err, json: lastJson(out) }) })
})

const startLockHolder = (dir, kind) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [childScript, 'hold-lock', dir, kind], { stdio: ['ignore', 'pipe', 'pipe'] })
  let buf = ''
  const timer = setTimeout(() => { child.kill(); reject(new Error('持锁子进程未就绪')) }, 15000)
  child.stdout.on('data', d => {
    buf += d
    if (buf.includes('"locked":true')) { clearTimeout(timer); resolve(child) }
  })
  child.once('error', e => { clearTimeout(timer); reject(e) })
})

const stopChild = child => new Promise(resolve => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve()
  child.once('exit', resolve)
  child.kill()
})

await test('KI-1 四项 PRAGMA 达标且 guard 触发器存在', async () => {
  const k = createSqliteKernel({ dir: tmp('ki1-') })
  assert.deepEqual(readPragmas(k._raw), { journal_mode: 'wal', synchronous: 2, foreign_keys: 1, busy_timeout: 5000 })
  assert.equal(guardCount(k._raw), 2, 'archive_items 的两个 guard 必须由共享初始化创建')
  k.close()
})

await test('KI-2 begin 结束后 busy_timeout 恢复 5000（成功/租约/归档/checkpoint/超时）', async () => {
  const k = createSqliteKernel({ dir: tmp('ki2-'), initialState: { count: 0 } })
  assert.equal(readBusyTimeout(k._raw), 5000)
  await k.tx(s => { s.count = 1 })
  assert.equal(readBusyTimeout(k._raw), 5000)
  await k.archiveWrite('a1', { events: [{ id: 1 }] })
  assert.equal(readBusyTimeout(k._raw), 5000)
  const lease = await k.lock()
  assert.equal(readBusyTimeout(k._raw), 5000)
  await lease.release()
  assert.equal(readBusyTimeout(k._raw), 5000)
  await k.checkpoint({ count: 2 })
  assert.equal(readBusyTimeout(k._raw), 5000)
  // gate 层面的超时（stage='gate'）：外部租约占住 gate，tx 在 gate 队列里耗尽 deadline。
  // begin 层面的超时由 KI-7 用真实外部进程持锁覆盖，不再用 lock() 冒充。
  // 下界证明是等满 deadline，而不是 gate 立即拒绝。
  const lease2 = await k.lock()
  const tGate = Date.now()
  await assert.rejects(() => k.tx(s => { s.count = 99 }), e => e.code === 'MEMORY_DB_BUSY' && e.info?.stage === 'gate')
  const gateElapsed = Date.now() - tGate
  assert.ok(gateElapsed >= 3000, `gate 应等满 deadline 再拒绝：${gateElapsed}ms`)
  assert.ok(gateElapsed <= OP_DEADLINE_MS + 1500, `gate 超时不应超过 op deadline 太多：${gateElapsed}ms`)
  assert.equal(readBusyTimeout(k._raw), 5000)
  await lease2.release()
  k.close()
})

await test('KI-3 八进程并发首建 × 3 轮（真实子进程）', async () => {
  for (let round = 1; round <= 3; round++) {
    const dir = tmp(`ki3-r${round}-`)
    const runs = await Promise.all(Array.from({ length: 8 }, () => runChild(['init', dir], 60000)))
    runs.forEach((r, i) => {
      assert.equal(r.code, 0, `第 ${round} 轮子进程 ${i} 退出码 ${r.code}：${r.err}`)
      assert.equal(r.json?.ok, true, `第 ${round} 轮子进程 ${i} 未成功：${r.out}`)
    })
    const k = createSqliteKernel({ dir })
    assert.equal((await k.read()).count, 8, `第 ${round} 轮：8 次自增都应落盘`)
    assert.deepEqual(readPragmas(k._raw), { journal_mode: 'wal', synchronous: 2, foreign_keys: 1, busy_timeout: 5000 })
    assert.equal(guardCount(k._raw), 2)
    assert.equal(Number(k._raw.prepare('SELECT COUNT(*) AS n FROM namespace').get().n), 1, 'namespace 只应有一行')
    k.close()
  }
})

await test('KI-4a delete 旧库 + EXCLUSIVE 持锁：WAL 切换冲突在预算内失败，释放后重开成功', async () => {
  const dir = tmp('ki4a-')
  const k0 = createSqliteKernel({ dir, initialState: { count: 0 } })
  await k0.tx(s => { s.count = 42 })
  k0.close()
  const dbFile = path.join(dir, 'momo.sqlite')
  const raw = new DatabaseSync(dbFile)
  assert.equal(String(raw.prepare('PRAGMA journal_mode = delete').get().journal_mode), 'delete')
  raw.close()
  assert.equal(journalModeOf(dbFile), 'delete', '前置：旧库必须是 delete 模式')

  const holder = await startLockHolder(dir, 'exclusive')
  try {
    const t0 = Date.now()
    const r = await runChild(['expect-init-fail', dir], 30000)
    const wall = Date.now() - t0
    assert.equal(r.code, 0, r.err)
    const f = r.json
    assert.equal(f.code, 'KERNEL_INIT_FAILED')
    assert.equal(f.stage, 'contract')
    assert.equal(f.causeCode, 'INIT_RETRY_EXHAUSTED', 'WAL 切换失败应立即重试，40 次后放弃')
    assert.equal(f.attempts, 40)
    assert.ok(f.elapsedMs <= INIT_BUDGET_MS + 1000, `必须在预算内失败：${f.elapsedMs}ms`)
    assert.ok(f.elapsedMs >= 3000, `40×100ms 重试不应是立即失败：${f.elapsedMs}ms`)
    assert.ok(wall <= INIT_BUDGET_MS + 5000, `子进程整体耗时过长：${wall}ms`)
  } finally {
    await stopChild(holder)
  }

  // 释放锁后：切换失败不得改库（仍是 delete），重开成功且数据完整
  assert.equal(journalModeOf(dbFile), 'delete')
  const k = createSqliteKernel({ dir })
  assert.equal((await k.read()).count, 42)
  assert.deepEqual(readPragmas(k._raw), { journal_mode: 'wal', synchronous: 2, foreign_keys: 1, busy_timeout: 5000 })
  assert.equal(guardCount(k._raw), 2, '旧库升级后 guard 必须补齐')
  const cp = k._raw.prepare("SELECT value FROM meta WHERE fp = 'default' AND key = 'kernel.checkpoint'").get()
  assert.ok(cp, 'checkpoint 必须保留')
  assert.ok(JSON.parse(cp.value).digest, 'checkpoint digest 必须保留')
  k.close()
})

await test('KI-4b WAL 库 + IMMEDIATE 持锁：预算耗尽（INIT_BUDGET_EXCEEDED），释放后重开成功', async () => {
  assert.equal(INIT_BUDGET_MS, 10000, '预算常量必须稳定为 10s（软上界由用户接受）')
  const dir = tmp('ki4b-')
  const k0 = createSqliteKernel({ dir, initialState: { count: 0 } })
  await k0.tx(s => { s.count = 7 })
  k0.close()
  const dbFile = path.join(dir, 'momo.sqlite')
  assert.equal(journalModeOf(dbFile), 'wal', '前置：旧库必须是 WAL 模式')

  const holder = await startLockHolder(dir, 'immediate')
  try {
    const t0 = Date.now()
    const r = await runChild(['expect-init-fail', dir], 40000)
    const wall = Date.now() - t0
    assert.equal(r.code, 0, r.err)
    const f = r.json
    assert.equal(f.code, 'KERNEL_INIT_FAILED')
    assert.equal(f.stage, 'namespace', '完整 schema 的 DDL 是 no-op，持锁时阻塞的是 namespace 写入')
    assert.equal(f.causeCode, 'INIT_BUDGET_EXCEEDED', '两轮 busy 等待后必须耗尽共享预算而不是无限等')
    assert.ok(f.attempts >= 2, `应至少两轮尝试：${f.attempts}`)
    // 10s 是决策上界；在途的 sqlite busy 等待（busy_timeout=5000）不可抢占，
    // 故失败观测为「10s + 一次在途 busy 窗口」（典型 11.2s，最坏约 15s）——用户已接受该软上界。
    assert.ok(f.elapsedMs >= 9500 && f.elapsedMs <= 16000, `耗时应在 10s 预算附近（含在飞 busy 等待）：${f.elapsedMs}ms`)
    assert.ok(wall <= 25000, `子进程整体耗时过长：${wall}ms`)
  } finally {
    await stopChild(holder)
  }

  const k = createSqliteKernel({ dir })
  assert.equal((await k.read()).count, 7, '数据必须完整')
  assert.deepEqual(readPragmas(k._raw), { journal_mode: 'wal', synchronous: 2, foreign_keys: 1, busy_timeout: 5000 })
  assert.equal(guardCount(k._raw), 2)
  assert.equal(Number(k._raw.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'hold.tick'").get().n), 0, '持锁进程未提交的写入不得可见')
  k.close()
})

await test('KI-5 guard 与现有 archiveWrite 兼容；同 name 重试在唯一约束失败', async () => {
  const k = createSqliteKernel({ dir: tmp('ki5-') })
  const first = await k.archiveWrite('a1', { events: [{ id: 'e1' }] })
  assert.equal(first.count, 1)
  assert.equal((await k.archiveRead('a1')).events[0].id, 'e1')
  // 同 name 重试：失败点在 archives 的 UNIQUE(fp, path)，不是 guard 触发器
  await assert.rejects(
    () => k.archiveWrite('a1', { events: [{ id: 'e1' }] }),
    e => /UNIQUE constraint failed: archives\.fp, archives\.path/.test(String(e.message)),
  )
  assert.equal(Number(k._raw.prepare("SELECT COUNT(*) AS n FROM archive_items WHERE archive_name = 'a1'").get().n), 1)
  assert.equal(String(k._raw.prepare("SELECT status FROM archives WHERE name = 'a1'").get().status), 'completed')
  // guard 确实生效（不是装饰）：改清单 hash 被拒；删已完成归档的清单被拒
  assert.throws(() => k._raw.exec("UPDATE archive_items SET event_hash = 'tampered' WHERE archive_name = 'a1'"), /清单不可修改/)
  assert.throws(() => k._raw.exec("DELETE FROM archive_items WHERE archive_name = 'a1'"), /归档清单不可删除/)
  // 隐藏依赖：Kernel 的 INSERT OR REPLACE 依赖 recursive_triggers=OFF（R5 不改该 PRAGMA）
  assert.equal(Number(k._raw.prepare('PRAGMA recursive_triggers').get().recursive_triggers), 0)
  k._raw.exec('PRAGMA recursive_triggers = ON')
  try {
    assert.throws(
      () => k._raw.exec("INSERT OR REPLACE INTO archive_items(archive_name, fp, event_id, event_hash, active) VALUES('a1', 'default', 'e1', 'x', 1)"),
      /归档清单不可删除/,
      'recursive_triggers=ON 时 REPLACE 的隐式 DELETE 会被 guard 拦截',
    )
  } finally {
    k._raw.exec('PRAGMA recursive_triggers = OFF')
  }
  assert.equal(Number(k._raw.prepare('PRAGMA recursive_triggers').get().recursive_triggers), 0)
  k.close()
})

await test('KI-6 初始化失败错误形状：KERNEL_INIT_FAILED + stage + causeCode + 原始 cause', async () => {
  const dir = tmp('ki6-')
  const dbFile = path.join(dir, 'momo.sqlite')
  const raw = new DatabaseSync(dbFile)
  raw.exec('CREATE TABLE events(id TEXT PRIMARY KEY)') // 缺 fp/at 等列，schema 建索引时确定性失败
  raw.close()
  const r = await runChild(['expect-init-fail', dir], 20000)
  assert.equal(r.code, 0, r.err)
  const f = r.json
  assert.equal(f.ok, false)
  assert.equal(f.code, 'KERNEL_INIT_FAILED')
  assert.equal(f.stage, 'contract')
  assert.equal(f.attempts, 1, '确定性错误不得重试')
  assert.match(String(f.message), /no such column/)
  assert.equal(f.causeCode, 'ERR_SQLITE_ERROR', 'driver 原始码必须原样透出')
  assert.equal(typeof f.cause, 'string', 'info.cause 必须是可观测的字符串')
  assert.match(f.cause, /no such column/, 'info.cause 保留原始错误文本')
  assert.ok(!f.cause.startsWith('初始化失败'), 'info.cause 不得混入 KERNEL_INIT_FAILED 的包装 message')
  assert.ok(f.elapsedMs < 3000, `确定性失败应立即返回：${f.elapsedMs}ms`)
})

// KI-7…KI-9 用真实外部进程持写锁（BEGIN IMMEDIATE），且 gate 必须空闲：
// 只有 gate 空闲时，失败才会落在 begin/checkpoint/archive 的 deadline 上，而不是 gate 队列。
// 不允许用 k.lock() 冒充 begin 超时（那是 gate 层，见 KI-2）。
await test('KI-7 begin 争用：外部进程持锁时 tx 以 begin stage 超时，恢复 5000，释放后可写', async () => {
  const dir = tmp('ki7-')
  const k = createSqliteKernel({ dir, initialState: { count: 0 } })
  const holder = await startLockHolder(dir, 'immediate')
  try {
    const t0 = Date.now()
    await assert.rejects(() => k.tx(s => { s.count = 99 }), e => {
      assert.equal(e.code, 'MEMORY_DB_BUSY', '写锁争用应得到 MEMORY_DB_BUSY')
      assert.equal(e.info?.stage, 'begin', '失败必须发生在 begin 而不是 gate')
      return true
    })
    const elapsed = Date.now() - t0
    assert.ok(elapsed >= 3500 && elapsed <= 6000, `begin 应在 op deadline(4096ms) 附近超时：${elapsed}ms`)
    assert.equal(readBusyTimeout(k._raw), 5000, 'begin 失败后必须恢复契约 busy_timeout')
  } finally {
    await stopChild(holder)
  }
  await k.tx(s => { s.count = 7 })
  assert.equal((await k.read()).count, 7, '释放锁后写入必须成功')
  k.close()
})

await test('KI-8 checkpoint 争用：外部持锁时以 checkpoint stage 超时，恢复 5000，释放后可 checkpoint', async () => {
  const dir = tmp('ki8-')
  const k = createSqliteKernel({ dir, initialState: { count: 0 } })
  await k.tx(s => { s.count = 1 })
  const holder = await startLockHolder(dir, 'immediate')
  try {
    const t0 = Date.now()
    await assert.rejects(() => k.checkpoint({ count: 2 }), e => {
      assert.equal(e.code, 'MEMORY_DB_BUSY')
      assert.equal(e.info?.stage, 'checkpoint', 'checkpoint 必须走自己的 deadline，而不是裸 BEGIN 立即失败')
      return true
    })
    const elapsed = Date.now() - t0
    assert.ok(elapsed >= 3500 && elapsed <= 6000, `checkpoint 应在 op deadline 附近超时：${elapsed}ms`)
    assert.equal(readBusyTimeout(k._raw), 5000, 'checkpoint 失败后必须恢复契约 busy_timeout')
  } finally {
    await stopChild(holder)
  }
  await k.checkpoint({ count: 9 })
  assert.equal((await k.read()).count, 9, '释放锁后 checkpoint 必须成功')
  k.close()
})

await test('KI-9 archiveWrite 争用：外部持锁时以 archive stage 超时，恢复 5000，释放后可归档', async () => {
  const dir = tmp('ki9-')
  const k = createSqliteKernel({ dir, initialState: { count: 0 } })
  const holder = await startLockHolder(dir, 'immediate')
  try {
    const t0 = Date.now()
    await assert.rejects(() => k.archiveWrite('a-lock', { events: [{ id: 1 }] }), e => {
      assert.equal(e.code, 'MEMORY_DB_BUSY')
      assert.equal(e.info?.stage, 'archive', 'archiveWrite 必须走自己的 deadline')
      return true
    })
    const elapsed = Date.now() - t0
    assert.ok(elapsed >= 3500 && elapsed <= 6000, `archiveWrite 应在 op deadline 附近超时：${elapsed}ms`)
    assert.equal(readBusyTimeout(k._raw), 5000, 'archiveWrite 失败后必须恢复契约 busy_timeout')
    // 已知行为（A 阶段改为临时文件/rename）：archiveWrite 在 begin 之前就写了文件，失败会留下孤儿文件；
    // 但 DB 里不得出现 a-lock 的任何行（archives / archive_items 均为 0）。
    const archRows = k._raw.prepare("SELECT COUNT(*) AS c FROM archives WHERE name = 'a-lock'").get().c
    const itemRows = k._raw.prepare("SELECT COUNT(*) AS c FROM archive_items WHERE archive_name = 'a-lock'").get().c
    assert.equal(archRows, 0, '失败的归档不得留下 archives 行')
    assert.equal(itemRows, 0, '失败的归档不得留下 archive_items 行')
    assert.equal(fs.existsSync(path.join(dir, 'archives', 'a-lock.json')), true, '当前实现会在 begin 前留下孤儿文件（已知风险，A 阶段修）')
  } finally {
    await stopChild(holder)
  }
  const wrote = await k.archiveWrite('a-ok', { events: [{ id: 2 }] })
  assert.equal(wrote.count, 1)
  assert.equal((await k.archiveRead('a-ok')).events[0].id, 2, '释放锁后归档必须成功')
  k.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

await test('KI-10 open 失败：momo.sqlite 为目录时 KERNEL_INIT_FAILED stage=open，cause 可观测', async () => {
  const dir = tmp('ki10-')
  fs.mkdirSync(path.join(dir, 'momo.sqlite'))
  let err = null
  try { createSqliteKernel({ dir }) } catch (e) { err = e }
  assert.ok(err, '打开失败必须抛 KERNEL_INIT_FAILED')
  assert.equal(err.code, 'KERNEL_INIT_FAILED')
  assert.equal(err.info?.stage, 'open')
  assert.equal(err.info?.causeCode, 'ERR_SQLITE_ERROR')
  assert.equal(typeof err.info?.cause, 'string', 'info.cause 必须保留原始错误文本')
  assert.ok(err.info.cause.length > 0, 'info.cause 不得为空')
  assert.match(err.info.cause, /unable to open database file/i)
  fs.rmSync(dir, { recursive: true, force: true })
})

console.log(`\nKernel 初始化契约全部通过：${results.length} 项（KI-1…KI-10）`)
