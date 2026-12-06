// A 阶段：归档状态机（prepare + 清单）与只读 archiveInspect 的验收测试。
// 只覆盖 A 的提交范围；B/C/D、repairArchives、旧 archiveWrite 的语义不在本文件。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createSqliteKernel } from '../tools/lib/storage/sqlite-kernel.mjs'
import { ARCHIVE_ID_INDEX } from '../tools/lib/sqlite/init.mjs'
import { eventHash } from '../tools/lib/sqlite/hash.mjs'

const NODE = process.execPath
const here = path.dirname(fileURLToPath(import.meta.url))
const CHILD = path.join(here, 'archive-a-child.mjs')
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex')

function tmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `momo-a-${prefix}-`))
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function seed(k, ids) {
  const at = 1700000000000
  for (const [i, id] of ids.entries()) {
    const ev = { id, fp: 'default', at: at + i, kind: 'test', text: id }
    const h = eventHash(ev)
    k._raw.prepare('INSERT INTO events(id, fp, at, kind, text, hash) VALUES(?,?,?,?,?,?)').run(id, 'default', at + i, 'test', id, h)
  }
}

const rows = (k, sql, ...p) => k._raw.prepare(sql).all(...p)
const countArchives = k => k._raw.prepare('SELECT count(*) AS n FROM archives').get().n
const items = (k, name) => k._raw.prepare('SELECT event_id, event_hash, active FROM archive_items WHERE archive_name = ? ORDER BY event_id').all(name)

function legacyDbPath(dir) {
  return path.join(dir, 'momo.sqlite')
}

test('A-1 全新库迁移：archive_id 列 + 部分唯一索引，二次打开幂等', () => {
  const dir = tmp('mig1')
  const k = createSqliteKernel({ dir })
  const cols = rows(k, 'PRAGMA table_info(archives)').map(c => c.name)
  assert.ok(cols.includes('archive_id'))
  const idx = rows(k, 'PRAGMA index_list(archives)').find(i => i.name === ARCHIVE_ID_INDEX)
  assert.equal(Number(idx.unique), 1)
  assert.equal(Number(idx.partial), 1)
  assert.match(rows(k, "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", ARCHIVE_ID_INDEX)[0].sql, /status\s*<>\s*'failed'/i)
  k.close()
  const k2 = createSqliteKernel({ dir })
  assert.equal(rows(k2, 'PRAGMA index_list(archives)').filter(i => i.name === ARCHIVE_ID_INDEX).length, 1)
  assert.deepEqual(rows(k2, 'PRAGMA index_info(ux_archives_fp_archive_id)').map(c => c.name), ['fp', 'archive_id'])
  k2.close()
})

test('A-2 旧库升级：缺 archive_id 的老库幂等补列补索引，数据不丢', () => {
  const dir = tmp('mig2')
  const file = legacyDbPath(dir)
  const schema = fs.readFileSync(new URL('../docs/phase2/schema.sql', import.meta.url), 'utf8')
  const raw = new DatabaseSync(file)
  raw.exec(schema)
  raw.exec(`DROP INDEX IF EXISTS ${ARCHIVE_ID_INDEX}`)
  raw.exec('ALTER TABLE archives DROP COLUMN archive_id')
  raw.exec("INSERT INTO archives(name, fp, status, expected_count, indexed_count, path, created_at, updated_at) VALUES('old', 'default', 'prepared', 0, 0, 'old.json', 1, 1)")
  raw.close()
  const k = createSqliteKernel({ dir })
  const cols = rows(k, 'PRAGMA table_info(archives)')
  assert.ok(cols.some(c => c.name === 'archive_id'))
  assert.equal(cols.at(-1).name, 'archive_id')
  const old = rows(k, 'SELECT * FROM archives WHERE name = ?', 'old')[0]
  assert.equal(old.archive_id, null)
  assert.equal(rows(k, 'SELECT name FROM archives').length, 1)
  assert.equal(Number(rows(k, 'PRAGMA index_list(archives)').find(i => i.name === ARCHIVE_ID_INDEX).partial), 1)
  assert.match(rows(k, "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", ARCHIVE_ID_INDEX)[0].sql, /status\s*<>\s*'failed'/i)
  k.close()
})

test('A-3 prepare 原子写入：archives + 完整清单同事务，path 相对、ids_digest 正确', async () => {
  const dir = tmp('prep')
  const k = createSqliteKernel({ dir })
  seed(k, ['e1', 'e2'])
  const res = await k.archivePrepare({ ids: ['e1', 'e2'], now: 111 })
  assert.equal(res.status, 'prepared')
  assert.equal(res.recovered, false)
  assert.match(res.archiveId, /^arcid-[0-9a-f-]{36}$/)
  assert.equal(res.path, `${res.name}.json`)
  assert.equal(path.isAbsolute(res.path), false)
  const row = rows(k, 'SELECT * FROM archives WHERE name = ?', res.name)[0]
  assert.equal(row.status, 'prepared')
  assert.equal(row.expected_count, 2)
  assert.equal(row.from_at, 1700000000000)
  assert.equal(row.to_at, 1700000000001)
  assert.equal(row.ids_digest, sha256(['e1', 'e2'].sort().join('\n')))
  const expected = new Map([
    ['e1', eventHash({ id: 'e1', fp: 'default', at: 1700000000000, kind: 'test', text: 'e1' })],
    ['e2', eventHash({ id: 'e2', fp: 'default', at: 1700000000001, kind: 'test', text: 'e2' })],
  ])
  assert.deepEqual(items(k, res.name).map(i => [i.event_id, i.event_hash, i.active]), [
    ['e1', expected.get('e1'), 1],
    ['e2', expected.get('e2'), 1],
  ])
  k.close()
})

test('A-3b 事件 hash 与 at 校验：坏 hash → ARCHIVE_HASH_MISMATCH；坏 at → EVENT_AT_INVALID，且零写入', async () => {
  const dir1 = tmp('badhash')
  const k1 = createSqliteKernel({ dir: dir1 })
  seed(k1, ['e1'])
  k1._raw.prepare("UPDATE events SET hash = ? WHERE id = 'e1'").run('0'.repeat(64))
  await assert.rejects(k1.archivePrepare({ ids: ['e1'] }), e => e.code === 'ARCHIVE_HASH_MISMATCH' && e.info.stage === 'event')
  assert.equal(countArchives(k1), 0)
  k1.close()

  const dir2 = tmp('badat')
  const k2 = createSqliteKernel({ dir: dir2 })
  seed(k2, ['e1'])
  k2._raw.prepare("UPDATE events SET at = 'not-a-number' WHERE id = 'e1'").run()
  await assert.rejects(k2.archivePrepare({ ids: ['e1'] }), e => e.code === 'EVENT_AT_INVALID' && e.info.stage === 'event')
  assert.equal(countArchives(k2), 0)
  k2.close()
})

test('A-4 幂等命中：同 ids 重排 recovered，不新增行/清单；recovered 后连接可再 BEGIN', async () => {
  const dir = tmp('idem')
  const k = createSqliteKernel({ dir, initialState: { count: 0 } })
  seed(k, ['e1', 'e2'])
  const first = await k.archivePrepare({ ids: ['e1', 'e2'] })
  const again = await k.archivePrepare({ archiveId: first.archiveId, ids: ['e2', 'e1'] })
  assert.equal(again.recovered, true)
  assert.equal(again.name, first.name)
  assert.equal(countArchives(k), 1)
  assert.equal(items(k, first.name).length, 2)
  const out = await k.tx(state => { state.count = (state.count ?? 0) + 1 })
  assert.equal(out.state.count, 1)
  k.close()
})

test('A-5 输入/冲突零写入：EMPTY/DUPLICATE/ID_INVALID/NAME_INVALID/NAME_TAKEN/EVENT_MISSING', async () => {
  const dir = tmp('invalid')
  const k = createSqliteKernel({ dir })
  seed(k, ['e1', 'e2'])
  await k.archivePrepare({ ids: ['e1'], name: 'taken' })
  const before = countArchives(k)
  const cases = [
    [{ ids: [] }, 'ARCHIVE_EMPTY'],
    [{ ids: ['e1', 'e1'] }, 'ARCHIVE_IDS_DUPLICATE'],
    [{ ids: ['e1'], archiveId: 'bad' }, 'ARCHIVE_ID_INVALID'],
    [{ ids: ['e1'], name: '../x' }, 'ARCHIVE_NAME_INVALID'],
    [{ ids: ['e2'], name: 'taken' }, 'ARCHIVE_NAME_TAKEN'],
    [{ ids: ['nope'] }, 'ARCHIVE_EVENT_MISSING'],
    [{ ids: ['e1'], archiveId: 'arcid-22222222-2222-2222-2222-222222222222', name: 'other' }, 'ARCHIVE_EVENT_CLAIMED'],
  ]
  for (const [args, code] of cases) {
    await assert.rejects(k.archivePrepare(args), e => e.code === code, `期望 ${code}`)
  }
  assert.equal(countArchives(k), before)
  k.close()
})

test('A-6 并发首建：6 个子进程各 prepare 不同清单，全部成功且清单完整', async () => {
  const dir = tmp('conc')
  const runs = Array.from({ length: 6 }, (_, i) => new Promise((resolve, reject) => {
    const c = spawn(NODE, [CHILD, 'prepare', dir, `c${i}`], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''; let err = ''
    c.stdout.on('data', d => { out += d })
    c.stderr.on('data', d => { err += d })
    c.on('exit', code => code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(`child ${i} exit ${code}: ${err}`)))
  }))
  const all = await Promise.all(runs)
  assert.equal(new Set(all.map(r => r.name)).size, 6)
  const k = createSqliteKernel({ dir })
  assert.equal(rows(k, "SELECT count(*) AS n FROM archives WHERE status = 'prepared'")[0].n, 6)
  assert.equal(rows(k, 'SELECT count(*) AS n FROM archive_items')[0].n, 12)
  k.close()
})

test('A-7 COMMIT 失败 + 回滚脏连接 → TXN_UNKNOWN(absent) + poisoned；9 入口 guard、archiveRead 不 guard', async () => {
  const dir = tmp('poison')
  const k = createSqliteKernel({ dir })
  seed(k, ['e1'])
  const db = k._raw
  const orig = db.exec.bind(db)
  db.exec = function (sql) {
    const s = String(sql).trim()
    if (/^COMMIT/i.test(s)) throw new Error('disk I/O error: commit')
    if (/^ROLLBACK/i.test(s)) throw new Error('disk I/O error: rollback dirty')
    return orig(sql)
  }
  await assert.rejects(k.archivePrepare({ ids: ['e1'] }), e => {
    assert.equal(e.code, 'TXN_UNKNOWN')
    assert.equal(e.info.reconcile, 'absent')
    return true
  })
  const guarded = ['read', 'tx', 'lock', 'checkpoint', 'project', 'archiveWrite', 'archiveInspect', 'meta', 'archivePrepare']
  for (const name of guarded) {
    const call = () => name === 'archivePrepare' ? k[name]({ ids: ['e1'] }) : k[name]({ count: 0 })
    await assert.rejects(Promise.resolve().then(call), e => e.code === 'KERNEL_POISONED', `入口 ${name} 应被 poison 拦截`)
  }
  let readErr = null
  try { await k.archiveRead('arc-missing') } catch (e) { readErr = e }
  assert.notEqual(readErr?.code, 'KERNEL_POISONED')
})

test('A-8 COMMIT 已落盘但抛错：回滚无活动事务 → 视为 committed，不 poison', async () => {
  const dir = tmp('commit-ok')
  const k = createSqliteKernel({ dir, initialState: { count: 0 } })
  seed(k, ['e1'])
  const db = k._raw
  const orig = db.exec.bind(db)
  let thrown = false
  db.exec = function (sql) {
    const s = String(sql).trim()
    if (/^COMMIT/i.test(s) && !thrown) { thrown = true; orig(sql); throw new Error('commit flushed but reported error') }
    return orig(sql)
  }
  const res = await k.archivePrepare({ ids: ['e1'] })
  assert.equal(res.status, 'prepared')
  assert.equal(rows(k, 'SELECT count(*) AS n FROM archives')[0].n, 1)
  db.exec = orig
  const after = await k.tx(state => { state.count = 1 })
  assert.equal(after.state.count, 1)
  k.close()
})

test('A-9 SIGKILL：prepare 后强杀，重开只能看到 0 行或完整 prepared（2 条清单）', async () => {
  const dir = tmp('kill')
  const child = spawn(NODE, [CHILD, 'prepare-hold', dir], { stdio: ['ignore', 'pipe', 'pipe'] })
  const ready = path.join(dir, 'ready.json')
  const deadline = Date.now() + 20000
  while (!fs.existsSync(ready)) {
    if (Date.now() > deadline) throw new Error('child 未就绪')
    await new Promise(r => setTimeout(r, 50))
  }
  assert.equal(child.exitCode, null, '写 ready 后子进程必须仍存活')
  assert.equal(child.kill('SIGKILL'), true, 'SIGKILL 应被接受')
  const [code, signal] = await new Promise(r => child.on('exit', (c, s) => r([c, s])))
  if (process.platform === 'win32') assert.notEqual(code, 0, `Windows 强杀应非 0 退出（code=${code}, signal=${signal}）`)
  else assert.equal(signal, 'SIGKILL')
  const k = createSqliteKernel({ dir })
  const row = rows(k, "SELECT * FROM archives WHERE name = 'arc-kill'")[0]
  assert.ok(row, 'prepare 已 COMMIT 并写 ready，重开必须看到 prepared 行')
  assert.equal(row.status, 'prepared')
  assert.equal(items(k, 'arc-kill').length, 2)
  assert.ok(items(k, 'arc-kill').every(i => i.active === 1))
  const insp = await k.archiveInspect('arc-kill')
  assert.equal(insp.status, 'prepared')
  assert.equal(insp.fileExists, false)
  k.close()
})

test('A-10 archiveInspect 四态 + legacy 绝对 path：文件证据真实，不伪造状态', async () => {
  const dir = tmp('inspect')
  const k = createSqliteKernel({ dir })
  seed(k, ['e1', 'e2'])
  const p = await k.archivePrepare({ ids: ['e1', 'e2'] })
  const root = path.join(dir, 'archive')
  fs.mkdirSync(root, { recursive: true })
  const file = path.join(root, `${p.name}.json`)
  fs.writeFileSync(file, JSON.stringify({ ok: 1 }) + '\n')
  const dg = sha256(fs.readFileSync(file))
  const prepared = await k.archiveInspect(p.name)
  assert.equal(prepared.fileExists, true)
  assert.equal(prepared.fileBytes, fs.statSync(file).size)
  assert.equal(prepared.fileDigest, dg)
  const db = k._raw
  for (const st of ['file_written', 'indexed', 'completed']) {
    db.prepare('UPDATE archives SET status = ?, digest = ? WHERE name = ?').run(st, dg, p.name)
    const insp = await k.archiveInspect(p.name)
    assert.equal(insp.status, st)
    assert.equal(insp.fileDigest, dg)
    assert.equal(insp.completed, st === 'completed')
  }
  const abs = path.join(dir, 'legacy-abs.json')
  fs.writeFileSync(abs, '{"legacy":true}\n')
  db.prepare(`INSERT INTO archives(name, fp, status, expected_count, indexed_count, path, digest, created_at, updated_at)
    VALUES('legacy', 'default', 'completed', 0, 0, ?, ?, 1, 1)`).run(abs, sha256(fs.readFileSync(abs)))
  const lg = await k.archiveInspect('legacy')
  assert.equal(lg.legacy, true)
  assert.equal(lg.status, 'completed')
  assert.equal(lg.absPath, abs)
  assert.equal(lg.fileExists, true)
  k.close()
})

test('A-11 archiveRead 完全不变：legacy 绝对 path + digest 匹配返回 payload，不匹配 ARCHIVE_DIGEST_MISMATCH', async () => {
  const dir = tmp('read')
  const k = createSqliteKernel({ dir })
  const abs = path.join(dir, 'legacy-read.json')
  const body = '{"events":[{"id":"x"}]}\n'
  fs.writeFileSync(abs, body)
  k._raw.prepare(`INSERT INTO archives(name, fp, status, expected_count, indexed_count, path, digest, created_at, updated_at)
    VALUES('r1', 'default', 'file_written', 1, 0, ?, ?, 1, 1)`).run(abs, sha256(Buffer.from(body)))
  const payload = await k.archiveRead('r1')
  assert.equal(payload.events[0].id, 'x')
  k._raw.prepare('UPDATE archives SET digest = ? WHERE name = ?').run('0'.repeat(64), 'r1')
  await assert.rejects(k.archiveRead('r1'), e => e.code === 'ARCHIVE_DIGEST_MISMATCH')
  k.close()
})

test('A-12 archiveInspect 错误边界：未知 name；目录 → EISDIR；fileBytes/digest 为 null 时不抛', async () => {
  const dir = tmp('edge')
  const k = createSqliteKernel({ dir })
  await assert.rejects(k.archiveInspect('nope'), e => e.code === 'ARCHIVE_NOT_FOUND')
  k._raw.prepare(`INSERT INTO archives(name, fp, status, expected_count, indexed_count, path, ids_digest, created_at, updated_at, archive_id)
    VALUES('dirrow', 'default', 'prepared', 0, 0, 'dirrow.json', ?, 1, 1, 'arcid-11111111-1111-1111-1111-111111111111')`).run(sha256(''))
  fs.mkdirSync(path.join(dir, 'archive', 'dirrow.json'), { recursive: true })
  await assert.rejects(k.archiveInspect('dirrow'), e => e.code === 'ARCHIVE_READ_FAILED' && e.info.causeCode === 'EISDIR')
  k.close()
})

test('A-13 JSON：只有 archiveInspect，没有 archiveRead；status:null，文件证据真实', async () => {
  const { createJsonStorage } = await import('../tools/lib/storage/json.mjs')
  const { createJsonKernel } = await import('../tools/lib/storage/json-kernel.mjs')
  const dir = tmp('json')
  fs.mkdirSync(path.join(dir, 'archive'), { recursive: true })
  const fake = { dir, read: () => ({ archives: [{ name: 'x' }] }) }
  const store = createJsonStorage({ life: fake })
  assert.equal(typeof store.events.archiveRead, 'undefined')
  assert.equal(typeof store.events.archiveInspect, 'function')
  const miss = await store.events.archiveInspect('x')
  assert.equal(miss.status, null)
  assert.equal(miss.fileExists, false)
  fs.writeFileSync(path.join(dir, 'archive', 'x.json'), '{"a":1}\n')
  const hit = await store.events.archiveInspect('x')
  assert.equal(hit.fileExists, true)
  assert.equal(hit.fileDigest, sha256(fs.readFileSync(path.join(dir, 'archive', 'x.json'))))
  const jk = createJsonKernel({ dir, file: path.join(dir, 'state.json'), checkpointFile: path.join(dir, 'checkpoint.json'), readState: () => ({}) })
  assert.equal(typeof jk.archiveRead, 'function')
  const j = await jk.archiveInspect('x')
  assert.equal(j.status, null)
  assert.equal(j.fileExists, true)
})

test('A-14 failed 重试：同 archiveId 插新 attempt 成功，旧 failed 行保留、清单完整、索引排除 failed', async () => {
  const dir = tmp('failed')
  const k = createSqliteKernel({ dir })
  seed(k, ['e1', 'e2'])
  const first = await k.archivePrepare({ ids: ['e1', 'e2'] })
  k._raw.prepare("UPDATE archives SET status = 'failed' WHERE archive_id = ?").run(first.archiveId)
  const second = await k.archivePrepare({ archiveId: first.archiveId, ids: ['e2', 'e1'] })
  assert.equal(second.recovered, false)
  assert.equal(second.attempt, 2)
  assert.notEqual(second.name, first.name)
  const all = rows(k, 'SELECT name, status, archive_id FROM archives WHERE archive_id = ? ORDER BY created_at', first.archiveId)
  assert.equal(all.length, 2)
  assert.equal(all[0].status, 'failed')
  assert.equal(all[1].status, 'prepared')
  assert.deepEqual(items(k, first.name).map(i => i.active), [0, 0])
  assert.equal(items(k, second.name).length, 2)
  assert.ok(items(k, second.name).every(i => i.active === 1))

  // 两个 failed 后第三次必须是 attempt=3；显式 name 必须让位，不能撞旧 failed 行。
  k._raw.prepare("UPDATE archives SET status = 'failed' WHERE archive_id = ?").run(first.archiveId)
  const third = await k.archivePrepare({ archiveId: first.archiveId, ids: ['e1', 'e2'], name: first.name })
  assert.equal(third.recovered, false)
  assert.equal(third.attempt, 3)
  assert.notEqual(third.name, first.name)
  assert.notEqual(third.name, second.name)
  const all3 = rows(k, 'SELECT name, status, archive_id FROM archives WHERE archive_id = ? ORDER BY created_at', first.archiveId)
  assert.deepEqual(all3.map(r => r.status), ['failed', 'failed', 'prepared'])
  assert.deepEqual(all3.map(r => r.name), [first.name, second.name, third.name])
  assert.match(rows(k, "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", ARCHIVE_ID_INDEX)[0].sql, /status\s*<>\s*'failed'/i)
  k.close()
})

test('A-15 recovered 的 COMMIT 走 commitOrUnknownDetailed：不抛原始错误，按对账返回或 TXN_UNKNOWN', async () => {
  const dir = tmp('rec-commit')
  const k = createSqliteKernel({ dir })
  seed(k, ['e1'])
  const first = await k.archivePrepare({ ids: ['e1'] })
  const db = k._raw
  const orig = db.exec.bind(db)
  db.exec = function (sql) {
    const s = String(sql).trim()
    if (/^COMMIT/i.test(s)) throw new Error('disk I/O error: recovered commit')
    if (/^ROLLBACK/i.test(s)) throw new Error('disk I/O error: rollback dirty')
    return orig(sql)
  }
  let res = null; let err = null
  try { res = await k.archivePrepare({ archiveId: first.archiveId, ids: ['e1'] }) } catch (e) { err = e }
  if (err) assert.equal(err.code, 'TXN_UNKNOWN', 'recovered COMMIT 失败只能是对账后的 TXN_UNKNOWN')
  else { assert.equal(res.recovered, true); assert.equal(res.archiveId, first.archiveId) }
  db.exec = orig
})

test('A-16 提交未知三态：clean+committed 不 poison；clean+absent TXN_UNKNOWN；脏回滚 TXN_UNKNOWN', async () => {
  // a) COMMIT 已落盘后抛错：回滚无活动事务 → 对账 committed，返回成功、连接不 poison
  {
    const dir = tmp('u-a')
    const k = createSqliteKernel({ dir, initialState: { count: 0 } })
    seed(k, ['e1'])
    const db = k._raw
    const orig = db.exec.bind(db)
    let thrown = false
    db.exec = function (sql) {
      const s = String(sql).trim()
      if (/^COMMIT/i.test(s) && !thrown) { thrown = true; orig(sql); throw new Error('commit flushed but reported error') }
      return orig(sql)
    }
    const res = await k.archivePrepare({ ids: ['e1'] })
    assert.equal(res.status, 'prepared')
    db.exec = orig
    const after = await k.tx(state => { state.count = 1 })
    assert.equal(after.state.count, 1)
    k.close()
  }
  // b) COMMIT 未执行 + 回滚干净（无活动事务）→ 对账 absent → TXN_UNKNOWN，不能误报 committed
  {
    const dir = tmp('u-b')
    const k = createSqliteKernel({ dir })
    seed(k, ['e1'])
    const db = k._raw
    const orig = db.exec.bind(db)
    db.exec = function (sql) {
      const s = String(sql).trim()
      if (/^COMMIT/i.test(s)) throw new Error('commit never happened')
      return orig(sql)
    }
    await assert.rejects(k.archivePrepare({ ids: ['e1'] }), e => {
      assert.equal(e.code, 'TXN_UNKNOWN')
      assert.equal(e.info.reconcile, 'absent')
      assert.equal(e.info.poisoned, false)
      return true
    })
    db.exec = orig
    await k.tx(state => { state.count = 1 })
    k.close()
  }
  // c) 旧 failed + 新 prepared 同 archiveId：对账必须看到新行 committed，不能被 failed 遮挡
  {
    const dir = tmp('u-c')
    const k = createSqliteKernel({ dir })
    seed(k, ['e1', 'e2'])
    const first = await k.archivePrepare({ ids: ['e1'] })
    k._raw.prepare("UPDATE archives SET status = 'failed' WHERE archive_id = ?").run(first.archiveId)
    const second = await k.archivePrepare({ archiveId: first.archiveId, ids: ['e1'] })
    assert.equal(second.recovered, false)
    const db = k._raw
    const orig = db.exec.bind(db)
    db.exec = function (sql) {
      const s = String(sql).trim()
      if (/^COMMIT/i.test(s)) throw new Error('recovered commit failed')
      if (/^ROLLBACK/i.test(s)) throw new Error('disk I/O error: rollback dirty')
      return orig(sql)
    }
    const third = await k.archivePrepare({ archiveId: first.archiveId, ids: ['e1'] })
    assert.equal(third.recovered, true)
    assert.equal(third.name, second.name)
    db.exec = orig
    // 回滚脏连接必须 poison；成功对账不等于连接仍可写。
    await assert.rejects(k.tx(state => { state.count = 1 }), e => e.code === 'KERNEL_POISONED')
    k.close()
  }
})

test('A-17 file_written/indexed 文件缺失：inspect 返回元数据 + fileExists:false，不误判错误', async () => {
  const dir = tmp('missing-file')
  const k = createSqliteKernel({ dir })
  seed(k, ['e1'])
  const p = await k.archivePrepare({ ids: ['e1'] })
  k._raw.prepare("UPDATE archives SET status = 'file_written' WHERE name = ?").run(p.name)
  const insp = await k.archiveInspect(p.name)
  assert.equal(insp.status, 'file_written')
  assert.equal(insp.fileExists, false)
  assert.equal(insp.fileBytes, null)
  assert.equal(insp.fileDigest, null)
  k.close()
})

test('A-18 JSON 无状态记录：archiveInspect 返回 status:null + 文件证据，不抛 ARCHIVE_NOT_FOUND', async () => {
  const { createJsonStorage } = await import('../tools/lib/storage/json.mjs')
  const dir = tmp('json-miss')
  fs.mkdirSync(path.join(dir, 'archive'), { recursive: true })
  const store = createJsonStorage({ life: { dir, read: () => ({ archives: [] }) } })
  const miss = await store.events.archiveInspect('never')
  assert.equal(miss.status, null)
  assert.equal(miss.fileExists, false)
})

test('A-19 旧错误索引（缺 failed 谓词）：迁移确定性失败 ARCHIVE_ID_INDEX_CONFLICT，不静默重建', () => {
  const dir = tmp('idx-old')
  const file = legacyDbPath(dir)
  const schema = fs.readFileSync(new URL('../docs/phase2/schema.sql', import.meta.url), 'utf8')
  const raw = new DatabaseSync(file)
  raw.exec(schema)
  raw.exec(`CREATE UNIQUE INDEX ${ARCHIVE_ID_INDEX} ON archives(fp, archive_id) WHERE archive_id IS NOT NULL`)
  raw.close()
  assert.throws(
    () => createSqliteKernel({ dir }),
    e => e.code === 'KERNEL_INIT_FAILED' && e.info.stage === 'migration' && e.info.causeCode === 'ARCHIVE_ID_INDEX_CONFLICT',
  )
})

test('A-20 索引文本正确但行为错误（AND 1=0）：行为探针确定性失败，不静默接受', () => {
  const dir = tmp('idx-behavior')
  const file = legacyDbPath(dir)
  const schema = fs.readFileSync(new URL('../docs/phase2/schema.sql', import.meta.url), 'utf8')
  const raw = new DatabaseSync(file)
  raw.exec(schema)
  raw.exec(`CREATE UNIQUE INDEX ${ARCHIVE_ID_INDEX} ON archives(fp, archive_id)
    WHERE archive_id IS NOT NULL AND status <> 'failed' AND 1 = 0`)
  raw.close()
  assert.throws(
    () => createSqliteKernel({ dir }),
    e => e.code === 'KERNEL_INIT_FAILED' && e.info.stage === 'migration' && e.info.causeCode === 'ARCHIVE_ID_INDEX_CONFLICT',
  )
})
