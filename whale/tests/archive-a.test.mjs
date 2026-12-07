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
import { ARCHIVE_ID_INDEX, migrateArchiveId } from '../tools/lib/sqlite/init.mjs'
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

test('A-3b 事件 hash 与 at 校验：坏 hash → ARCHIVE_HASH_MISMATCH；坏 at → ARCHIVE_EVENT_INVALID(EVENT_AT_INVALID)，且零写入', async () => {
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
  await assert.rejects(k2.archivePrepare({ ids: ['e1'] }), e =>
    e.code === 'ARCHIVE_EVENT_INVALID' && e.info.stage === 'event' && e.info.causeCode === 'EVENT_AT_INVALID')
  assert.equal(countArchives(k2), 0)
  assert.equal(rows(k2, 'SELECT count(*) AS n FROM archive_items')[0].n, 0)
  k2.close()
})

test('A-3c 五类输入错误在 BEGIN 之后：stage/causeCode 正确、完整回滚、零行零清单', async () => {
  const dir = tmp('inputs')
  const k = createSqliteKernel({ dir })
  seed(k, ['e1', 'e2'])
  const cases = [
    [{ ids: [] }, 'ARCHIVE_EMPTY', 'archive-prepare', null],
    [{ ids: ['e1', 'e1'] }, 'ARCHIVE_IDS_DUPLICATE', 'archive-prepare', null],
    [{ ids: ['e1'], archiveId: 'bad' }, 'ARCHIVE_ID_INVALID', 'archive-prepare', null],
    [{ ids: ['nope'] }, 'ARCHIVE_EVENT_MISSING', 'event', null],
  ]
  const db = k._raw
  const origExec = db.exec.bind(db)
  let begins = 0
  db.exec = function (sql) {
    if (/^BEGIN/i.test(String(sql).trim())) begins++
    return origExec(sql)
  }
  for (const [args, code, stage, causeCode] of cases) {
    begins = 0
    await assert.rejects(k.archivePrepare(args), e => {
      assert.equal(e.code, code)
      assert.equal(e.info.stage, stage, `${code} stage`)
      if (causeCode === null) assert.ok(e.info.causeCode == null, `${code} causeCode`)
      else assert.equal(e.info.causeCode, causeCode, `${code} causeCode`)
      return true
    }, code)
    assert.equal(begins, 1, `${code} 必须恰好开一次 BEGIN（校验在事务内）`)
    assert.equal(rows(k, 'SELECT count(*) AS n FROM archives')[0].n, 0, `${code} archives`)
    assert.equal(rows(k, 'SELECT count(*) AS n FROM archive_items')[0].n, 0, `${code} items`)
  }
  db.exec = origExec

  const dir2 = tmp('inputs-at')
  const k2 = createSqliteKernel({ dir: dir2 })
  seed(k2, ['e1'])
  k2._raw.prepare("UPDATE events SET at = '1e999' WHERE id = 'e1'").run()
  await assert.rejects(k2.archivePrepare({ ids: ['e1'] }), e => {
    assert.equal(e.code, 'ARCHIVE_EVENT_INVALID')
    assert.equal(e.info.stage, 'event')
    assert.equal(e.info.causeCode, 'EVENT_AT_INVALID')
    return true
  })
  assert.equal(rows(k2, 'SELECT count(*) AS n FROM archives')[0].n, 0)
  assert.equal(rows(k2, 'SELECT count(*) AS n FROM archive_items')[0].n, 0)
  // 回滚后连接仍可正常开启事务。
  const out = await k2.tx(state => { state.ok = 1 })
  assert.equal(out.state.ok, 1)
  k2.close()
  k.close()
})

test('A-3d 输入边界：ids=[1,"1"]、数字 archiveId、events.data 不可规范化；均零残留', async () => {
  const dir = tmp('inputs-edge')
  const k = createSqliteKernel({ dir })
  const db = k._raw
  const origExec = db.exec.bind(db)
  let begins = 0
  db.exec = function (sql) {
    if (/^BEGIN/i.test(String(sql).trim())) begins++
    return origExec(sql)
  }
  const cases = [
    [{ ids: [1, '1'] }, 'ARCHIVE_IDS_DUPLICATE', 'archive-prepare', null],
    [{ ids: [], archiveId: 123 }, 'ARCHIVE_EMPTY', 'archive-prepare', null],
  ]
  for (const [args, code, stage, causeCode] of cases) {
    begins = 0
    await assert.rejects(k.archivePrepare(args), e => {
      assert.equal(e.code, code)
      assert.equal(e.info.stage, stage)
      if (causeCode === null) assert.ok(e.info.causeCode == null)
      else assert.equal(e.info.causeCode, causeCode)
      return true
    })
    assert.equal(begins, 1, `${code} BEGIN 次数`)
    assert.equal(rows(k, 'SELECT count(*) AS n FROM archives')[0].n, 0)
    assert.equal(rows(k, 'SELECT count(*) AS n FROM archive_items')[0].n, 0)
  }
  // 数字 archiveId 必须在校验阶段拒绝，不能进入事件查询。
  begins = 0
  await assert.rejects(k.archivePrepare({ ids: ['e1'], archiveId: 123 }), e => {
    assert.equal(e.code, 'ARCHIVE_ID_INVALID')
    assert.equal(e.info.stage, 'archive-prepare')
    return true
  })
  assert.equal(begins, 1)
  assert.equal(rows(k, 'SELECT count(*) AS n FROM archives')[0].n, 0)

  seed(k, ['e1'])
  k._raw.prepare("UPDATE events SET data = '1e999' WHERE id = 'e1'").run()
  const before = rows(k, 'SELECT * FROM events WHERE id = ?', 'e1')[0]
  begins = 0
  await assert.rejects(k.archivePrepare({ ids: ['e1'] }), e => {
    assert.equal(e.code, 'ARCHIVE_EVENT_INVALID')
    assert.equal(e.info.stage, 'event')
    assert.equal(e.info.causeCode, 'CANONICAL_JSON_INVALID')
    return true
  })
  assert.equal(begins, 1, 'CANONICAL_JSON_INVALID BEGIN 次数')
  assert.equal(rows(k, 'SELECT count(*) AS n FROM archives')[0].n, 0)
  assert.equal(rows(k, 'SELECT count(*) AS n FROM archive_items')[0].n, 0)
  assert.equal(rows(k, 'SELECT count(*) AS n FROM events')[0].n, 1)
  assert.deepEqual(rows(k, 'SELECT * FROM events WHERE id = ?', 'e1')[0], before, 'events 原记录不得被修改')
  for (const sub of ['archive', 'archives']) {
    const p = path.join(dir, sub)
    assert.deepEqual(fs.existsSync(p) ? fs.readdirSync(p) : [], [], `${sub}/ 不得生成归档文件`)
  }
  db.exec = origExec
  k.close()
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

test('A-6b 同 archiveId 并发：8 个真实子进程、同 20 ids，1 行 prepared、20 items、≥7 recovered', async () => {
  const dir = tmp('conc-same')
  const tags = Array.from({ length: 8 }, (_, i) => `s${i}`)
  const archiveId = 'arcid-33333333-3333-3333-3333-333333333333'
  const ids = Array.from({ length: 20 }, (_, i) => `same-${i}`)
  const waitFile = async (file, label) => {
    const deadline = Date.now() + 20000
    while (!fs.existsSync(file)) {
      if (Date.now() > deadline) throw new Error(`等待 ${label} 超时`)
      await new Promise(r => setTimeout(r, 10))
    }
  }
  const runChild = (args) => new Promise((resolve) => {
    const c = spawn(NODE, [CHILD, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''; let err = ''
    c.stdout.on('data', d => { out += d })
    c.stderr.on('data', d => { err += d })
    c.on('exit', code => resolve({ code, out, err }))
  })
  const children = tags.map(tag => runChild(['prepare-same-barrier', dir, tag, archiveId]))
  await Promise.all(tags.map(tag => waitFile(path.join(dir, `started-${tag}`), `started-${tag}`)))
  fs.writeFileSync(path.join(dir, 'go-seed'), '1')
  await Promise.all(tags.map(tag => waitFile(path.join(dir, `seeded-${tag}`), `seeded-${tag}`)))
  fs.writeFileSync(path.join(dir, 'go-prepare'), '1')
  const results = await Promise.all(children)
  for (const [i, r] of results.entries()) assert.equal(r.code, 0, `child ${i} exit ${r.code}: ${r.err}`)
  const all = results.map(r => JSON.parse(r.out.trim()))
  assert.equal(new Set(all.map(r => r.name)).size, 1)
  assert.ok(all.every(r => r.archiveId === archiveId), '所有返回的 archiveId 必须等于指定 ID')
  assert.equal(all.filter(r => r.recovered === false).length, 1)
  assert.ok(all.filter(r => r.recovered === true).length >= 7, `recovered=${all.filter(r => r.recovered).length}`)

  const k = createSqliteKernel({ dir })
  const arch = rows(k, 'SELECT * FROM archives WHERE fp = ? AND archive_id = ?', 'default', archiveId)
  assert.equal(arch.length, 1)
  assert.equal(arch[0].status, 'prepared')
  assert.equal(arch[0].expected_count, 20)
  assert.equal(arch[0].ids_digest, sha256([...ids].sort().join('\n')))
  const got = items(k, arch[0].name)
  assert.equal(got.length, 20)
  assert.deepEqual(got.map(x => x.event_id).sort(), [...ids].sort())
  assert.ok(got.every(x => x.active === 1))
  for (const [i, id] of ids.entries()) {
    assert.equal(got.find(x => x.event_id === id).event_hash,
      eventHash({ id, fp: 'default', at: 1700000000000 + i, kind: 'test', text: id }))
  }
  const fsFiles = fs.existsSync(path.join(dir, 'archive')) ? fs.readdirSync(path.join(dir, 'archive')) : []
  assert.deepEqual(fsFiles, [], 'A 只写库，不应写归档文件')
  k.close()
})

test('A-6c 失败进程显式 name：控制查询可命中；四表/文件零残留；重开后仍为 0', async () => {
  const dir = tmp('conc-fail')
  const controlName = 'arc-fail-explicit'
  const k0 = createSqliteKernel({ dir })
  seed(k0, ['ok-1'])
  // 先证明“按 name 命中”的查询不是恒假：控制行存在时计数必须为 1。
  k0._raw.prepare("INSERT INTO archives(name, fp, status, expected_count, indexed_count, path, archive_id, created_at, updated_at) VALUES(?, 'default', 'failed', 0, 0, ?, NULL, ?, ?)")
    .run(controlName, `${controlName}.json`, 1700000000000, 1700000000000)
  assert.equal(rows(k0, 'SELECT count(*) AS n FROM archives WHERE name = ?', controlName)[0].n, 1)
  k0._raw.prepare('DELETE FROM archives WHERE name = ?').run(controlName)
  assert.equal(rows(k0, 'SELECT count(*) AS n FROM archives WHERE name = ?', controlName)[0].n, 0)
  k0.close()

  const runChild = (args) => new Promise((resolve) => {
    const c = spawn(NODE, [CHILD, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''; let err = ''
    c.stdout.on('data', d => { out += d })
    c.stderr.on('data', d => { err += d })
    c.on('exit', code => resolve({ code, out, err }))
  })
  const failed = await runChild(['prepare-fail', dir, controlName])
  assert.notEqual(failed.code, 0)
  assert.match(failed.err, /ARCHIVE_EVENT_MISSING/)

  const assertClean = (k, label) => {
    assert.equal(rows(k, 'SELECT count(*) AS n FROM archives WHERE name = ?', controlName)[0].n, 0, `${label} archives`)
    assert.equal(rows(k, 'SELECT count(*) AS n FROM archive_items WHERE archive_name = ?', controlName)[0].n, 0, `${label} items`)
    assert.equal(rows(k, 'SELECT count(*) AS n FROM archive_events WHERE archive_name = ?', controlName)[0].n, 0, `${label} archive_events`)
    assert.equal(rows(k, 'SELECT count(*) AS n FROM archive_items WHERE event_id = ?', 'missing-event')[0].n, 0, `${label} missing item`)
    assert.equal(rows(k, 'SELECT count(*) AS n FROM events')[0].n, 1, `${label} events`)
    assert.equal(fs.existsSync(path.join(dir, 'archive', `${controlName}.json`)), false, `${label} archive/ 文件`)
    assert.equal(fs.existsSync(path.join(dir, 'archives', `${controlName}.json`)), false, `${label} archives/ 文件`)
  }
  const k = createSqliteKernel({ dir })
  assertClean(k, '第一次打开')
  k.close()

  const k2 = createSqliteKernel({ dir })
  assertClean(k2, '重开')
  assert.equal(k2._raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  // WAL 的逻辑残留：重开后仍无目标行；不要求 WAL 文件在物理上不存在。
  k2._raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  assertClean(k2, 'WAL checkpoint 后')
  k2.close()
})

test('A-6d TA-5：8 进程不同 archiveId 抢同一组 20 events，1 成功 7 CLAIMED，重开后仍一致', async () => {
  const dir = tmp('conc-claim')
  const tags = Array.from({ length: 8 }, (_, i) => `c${i}`)
  const ids = Array.from({ length: 20 }, (_, i) => `same-${i}`)
  const aids = tags.map(() => `arcid-${crypto.randomUUID()}`)
  const waitFile = async (file, label) => {
    const deadline = Date.now() + 20000
    while (!fs.existsSync(file)) {
      if (Date.now() > deadline) throw new Error(`等待 ${label} 超时`)
      await new Promise(r => setTimeout(r, 10))
    }
  }
  const runChild = (args) => new Promise((resolve) => {
    const c = spawn(NODE, [CHILD, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''; let err = ''
    c.stdout.on('data', d => { out += d })
    c.stderr.on('data', d => { err += d })
    c.on('exit', code => resolve({ code, out, err }))
  })
  const children = tags.map((tag, i) => runChild(['prepare-claim-barrier', dir, tag, aids[i]]))
  await Promise.all(tags.map(tag => waitFile(path.join(dir, `started-${tag}`), `started-${tag}`)))
  fs.writeFileSync(path.join(dir, 'go-seed'), '1')
  await Promise.all(tags.map(tag => waitFile(path.join(dir, `seeded-${tag}`), `seeded-${tag}`)))
  fs.writeFileSync(path.join(dir, 'go-prepare'), '1')
  const results = await Promise.all(children)
  for (const [i, r] of results.entries()) assert.equal(r.code, 0, `child ${i} exit ${r.code}: ${r.err}`)
  const parsed = results.map(r => JSON.parse(r.out.trim()))
  assert.equal(parsed.filter(x => x.ok === true).length, 1, '必须恰好 1 个成功')
  const failed = parsed.filter(x => x.ok === false)
  assert.equal(failed.length, 7)
  for (const f of failed) {
    assert.equal(f.code, 'ARCHIVE_EVENT_CLAIMED')
    assert.ok(ids.includes(f.eventId), `eventId 必须是 20 个之一：${f.eventId}`)
  }
  const win = parsed.find(x => x.ok === true).res
  assert.ok(aids.includes(win.archiveId), '成功者 archiveId 必须是 8 个之一')

  const assertState = (k, label) => {
    for (const aid of aids) {
      if (aid === win.archiveId) continue
      assert.equal(rows(k, 'SELECT count(*) AS n FROM archives WHERE fp = ? AND archive_id = ?', 'default', aid)[0].n, 0, `${label} 失败者 ${aid} 不应有 archives`)
      assert.equal(rows(k, 'SELECT count(*) AS n FROM archive_items WHERE archive_name IN (SELECT name FROM archives WHERE fp = ? AND archive_id = ?)', 'default', aid)[0].n, 0, `${label} 失败者 ${aid} 不应有 items`)
    }
    const arch = rows(k, 'SELECT * FROM archives WHERE fp = ? AND archive_id = ?', 'default', win.archiveId)
    assert.equal(arch.length, 1, `${label} 成功者 1 行`)
    assert.equal(arch[0].status, 'prepared')
    assert.equal(arch[0].expected_count, 20)
    assert.equal(arch[0].ids_digest, sha256([...ids].sort().join('\n')))
    const got = items(k, arch[0].name)
    assert.equal(got.length, 20)
    assert.deepEqual(got.map(x => x.event_id).sort(), [...ids].sort())
    assert.ok(got.every(x => x.active === 1))
    for (const [i, id] of ids.entries()) {
      assert.equal(got.find(x => x.event_id === id).event_hash,
        eventHash({ id, fp: 'default', at: 1700000000000 + i, kind: 'test', text: id }))
    }
    assert.equal(k._raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(k._raw.prepare('PRAGMA foreign_key_check').all(), [])
  }
  const k = createSqliteKernel({ dir })
  assertState(k, '第一次打开')
  k.close()
  const k2 = createSqliteKernel({ dir })
  assertState(k2, '重开')
  k2.close()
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

test('A-9 SIGKILL 三轮：COMMIT 后与 COMMIT 前，独立目录，重开验证原子性', async () => {
  const waitFile = async (file, label) => {
    const deadline = Date.now() + 20000
    while (!fs.existsSync(file)) {
      if (Date.now() > deadline) throw new Error(`等待 ${label} 超时`)
      await new Promise(r => setTimeout(r, 10))
    }
  }
  const killAt = async (child, ready, label) => {
    await waitFile(ready, label)
    assert.equal(child.exitCode, null, `${label}：写 ready 后子进程必须仍存活`)
    const exited = new Promise(r => child.on('exit', (c, s) => r([c, s])))
    assert.equal(child.kill('SIGKILL'), true, `${label}：SIGKILL 应被接受`)
    const [code, signal] = await exited
    if (process.platform === 'win32') assert.notEqual(code, 0, `${label}：Windows 强杀应非 0 退出（code=${code}, signal=${signal}）`)
    else assert.equal(signal, 'SIGKILL', `${label}：必须是真实 SIGKILL`)
  }

  for (let round = 0; round < 3; round++) {
    // 1) COMMIT 已完成后强杀：重开必须看到完整 prepared + 2 条 active 清单。
    const afterDir = tmp(`kill-after-${round}`)
    const afterChild = spawn(NODE, [CHILD, 'prepare-hold', afterDir], { stdio: ['ignore', 'pipe', 'pipe'] })
    await killAt(afterChild, path.join(afterDir, 'ready.json'), `after-${round}`)
    const kAfter = createSqliteKernel({ dir: afterDir })
    const ready = JSON.parse(fs.readFileSync(path.join(afterDir, 'ready.json'), 'utf8'))
    const row = rows(kAfter, "SELECT * FROM archives WHERE name = 'arc-kill'")[0]
    assert.ok(row, `after-${round}：重开必须看到已提交的 prepared 行`)
    assert.equal(row.status, 'prepared')
    assert.equal(row.archive_id, ready.archiveId)
    assert.equal(row.expected_count, 2)
    assert.equal(row.ids_digest, sha256(['kill-a', 'kill-b'].sort().join('\n')))
    assert.equal(row.from_at, 1700000000000)
    assert.equal(row.to_at, 1700000000001)
    assert.equal(items(kAfter, 'arc-kill').length, 2)
    assert.ok(items(kAfter, 'arc-kill').every(i => i.active === 1))
    for (const [j, id] of ['kill-a', 'kill-b'].entries()) {
      assert.equal(items(kAfter, 'arc-kill').find(i => i.event_id === id).event_hash,
        eventHash({ id, fp: 'default', at: 1700000000000 + j, kind: 'test', text: id }))
    }
    assert.equal(kAfter._raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(kAfter._raw.prepare('PRAGMA foreign_key_check').all(), [])
    const inspAfter = await kAfter.archiveInspect('arc-kill')
    assert.equal(inspAfter.status, 'prepared')
    assert.equal(inspAfter.fileExists, false)
    kAfter.close()

    // 2) COMMIT 之前强杀：事务未提交，重开必须是 0 行/0 清单，不能有半份。
    const beforeDir = tmp(`kill-before-${round}`)
    const beforeChild = spawn(NODE, [CHILD, 'prepare-commit-hold', beforeDir], { stdio: ['ignore', 'pipe', 'pipe'] })
    await killAt(beforeChild, path.join(beforeDir, 'ready-commit.json'), `before-${round}`)
    const kBefore = createSqliteKernel({ dir: beforeDir })
    assert.equal(rows(kBefore, 'SELECT count(*) AS n FROM archives')[0].n, 0, `before-${round}：未提交事务不能留下 archives`)
    assert.equal(rows(kBefore, 'SELECT count(*) AS n FROM archive_items')[0].n, 0, `before-${round}：未提交事务不能留下清单`)
    assert.equal(rows(kBefore, 'SELECT count(*) AS n FROM archive_events')[0].n, 0, `before-${round}：未提交事务不能留下 archive_events`)
    assert.equal(rows(kBefore, 'SELECT count(*) AS n FROM events')[0].n, 2, `before-${round}：events 不应被回滚`)
    assert.equal(kBefore._raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    const miss = await kBefore.archiveInspect('arc-kill')
    assert.equal(miss.status, null)
    assert.equal(miss.fileExists, false)
    kBefore.close()
  }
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

test('A-12 archiveInspect 错误边界：未知 name 返回 status:null；目录 → EISDIR', async () => {
  const dir = tmp('edge')
  const k = createSqliteKernel({ dir })
  const miss = await k.archiveInspect('nope')
  assert.equal(miss.status, null)
  assert.equal(miss.archiveId, null)
  assert.equal(miss.fileExists, false)
  assert.equal(miss.legacy, true)
  assert.equal(miss.absPath, path.join(dir, 'archive', 'nope.json'))
  k._raw.prepare(`INSERT INTO archives(name, fp, status, expected_count, indexed_count, path, ids_digest, created_at, updated_at, archive_id)
    VALUES('dirrow', 'default', 'prepared', 0, 0, 'dirrow.json', ?, 1, 1, 'arcid-11111111-1111-1111-1111-111111111111')`).run(sha256(''))
  fs.mkdirSync(path.join(dir, 'archive', 'dirrow.json'), { recursive: true })
  await assert.rejects(k.archiveInspect('dirrow'), e => e.code === 'ARCHIVE_READ_FAILED' && e.info.causeCode === 'EISDIR')
  k.close()
})

test('A-13 JSON Storage 只有 archiveInspect；JSON Kernel 保留 legacy archiveRead', async () => {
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

test('A-18 archiveInspect 未知归档跨后端一致：JSON/SQLite 都返回 status:null + 文件证据', async () => {
  const { createJsonStorage } = await import('../tools/lib/storage/json.mjs')
  const jsonDir = tmp('json-miss')
  fs.mkdirSync(path.join(jsonDir, 'archive'), { recursive: true })
  const store = createJsonStorage({ life: { dir: jsonDir, read: () => ({ archives: [] }) } })
  const jsonMiss = await store.events.archiveInspect('never')

  const sqliteDir = tmp('sqlite-miss')
  const k = createSqliteKernel({ dir: sqliteDir })
  const sqliteMiss = await k.archiveInspect('never')

  for (const [backend, miss] of [['json', jsonMiss], ['sqlite', sqliteMiss]]) {
    assert.equal(miss.status, null, `${backend} status`)
    assert.equal(miss.archiveId, null, `${backend} archiveId`)
    assert.equal(miss.fileExists, false, `${backend} fileExists`)
    assert.equal(miss.legacy, true, `${backend} legacy`)
  }
  // archiveRead 的既有语义不随 inspect 统一而改变：JSON Storage 从未提供；SQLite 未知归档仍是 ARCHIVE_NOT_FOUND。
  assert.equal(typeof store.events.archiveRead, 'undefined')
  await assert.rejects(k.archiveRead('never'), e => e.code === 'ARCHIVE_NOT_FOUND')
  seed(k, ['e1'])
  const prepared = await k.archivePrepare({ ids: ['e1'] })
  await assert.rejects(k.archiveRead(prepared.name), e => e.code === 'ENOENT')
  k.close()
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

test('A-21 archiveInspect 经 ConnectionGate：异步事务暂停期间不读未提交行', async () => {
  const dir = tmp('inspect-gate')
  const k = createSqliteKernel({ dir })
  let entered
  const enteredP = new Promise(r => { entered = r })
  let releasePause
  const pause = new Promise(r => { releasePause = r })
  const txP = k.tx(state => { state.count = 1 }, {
    afterMutate: async () => {
      k._raw.prepare(`INSERT INTO archives(name, fp, status, expected_count, indexed_count, path, created_at, updated_at)
        VALUES('uncommitted', 'default', 'prepared', 0, 0, 'uncommitted.json', 1, 1)`).run()
      entered()
      await pause
    },
  })
  await enteredP
  let settled = false
  const inspP = k.archiveInspect('uncommitted').then(v => { settled = true; return v })
  try {
    await new Promise(r => setTimeout(r, 100))
    assert.equal(settled, false, '事务未提交时 inspect 必须被 gate 挡住')
  } finally {
    releasePause()
  }
  await txP
  const insp = await inspP
  assert.equal(insp.status, 'prepared')
  assert.equal(insp.legacy, true)
  assert.equal(insp.fileExists, false)
  k.close()
})

test('A-22 索引行为探针覆盖四态：prepared/file_written/indexed/completed 任意两条都撞 UNIQUE', () => {
  const dir = tmp('idx-four')
  const file = legacyDbPath(dir)
  const schema = fs.readFileSync(new URL('../docs/phase2/schema.sql', import.meta.url), 'utf8')
  const raw = new DatabaseSync(file)
  raw.exec(schema)
  raw.close()
  const k = createSqliteKernel({ dir })
  const db = k._raw
  const aid = 'arcid-33333333-3333-3333-3333-333333333333'
  const add = (name, status) => db.prepare(`INSERT INTO archives(name, fp, status, expected_count, indexed_count, path, created_at, updated_at, archive_id)
    VALUES(?, 'default', ?, 0, 0, ?, 1, 1, ?)`).run(name, status, `${name}.json`, aid)
  db.exec('SAVEPOINT four_state_probe')
  try {
    add('p0', 'prepared')
    let seen = 0
    for (const status of ['prepared', 'file_written', 'indexed', 'completed']) {
      let err = null
      try { add(`p-${status}`, status) } catch (e) { err = e }
      assert.ok(err, `${status} 必须被 UNIQUE 拒绝`)
      assert.match(String(err.message), /UNIQUE constraint failed: archives\.fp, archives\.archive_id/, `${status} 必须是 archive_id UNIQUE`)
      seen++
    }
    assert.equal(seen, 4)
    add('f0', 'failed')
    for (const status of ['prepared', 'file_written', 'indexed', 'completed']) {
      let err = null
      try { add(`after-failed-${status}`, status) } catch (e) { err = e }
      assert.ok(err, `failed 之后的 ${status} 必须被 UNIQUE 拒绝`)
      assert.match(String(err.message), /UNIQUE constraint failed: archives\.fp, archives\.archive_id/)
    }
  } finally {
    db.exec('ROLLBACK TO four_state_probe')
    db.exec('RELEASE four_state_probe')
    k.close()
  }
})

test('A-23 仅约束 prepared 的错误部分索引：文本形状能过、行为探针必须拒绝', () => {
  const dir = tmp('idx-partial-prepared')
  const file = legacyDbPath(dir)
  const schema = fs.readFileSync(new URL('../docs/phase2/schema.sql', import.meta.url), 'utf8')
  const raw = new DatabaseSync(file)
  raw.exec(schema)
  raw.exec(`CREATE UNIQUE INDEX ${ARCHIVE_ID_INDEX} ON archives(fp, archive_id)
    WHERE archive_id IS NOT NULL AND status <> 'failed' AND status = 'prepared'`)
  raw.close()
  assert.throws(
    () => createSqliteKernel({ dir }),
    e => e.code === 'KERNEL_INIT_FAILED' && e.info.stage === 'migration' &&
      e.info.causeCode === 'ARCHIVE_ID_INDEX_CONFLICT' && /行为不符/.test(e.message),
  )
})

test('A-24 SAVEPOINT 清理失败必须传播：ROLLBACK TO / RELEASE 失败都让迁移失败并回滚', () => {
  const schema = fs.readFileSync(new URL('../docs/phase2/schema.sql', import.meta.url), 'utf8')
  for (const op of ['ROLLBACK TO', 'RELEASE']) {
    const dir = tmp(`cleanup-${op.replace(/\s+/g, '-').toLowerCase()}`)
    const raw = new DatabaseSync(path.join(dir, 'momo.sqlite'))
    raw.exec(schema)
    const orig = raw.exec.bind(raw)
    raw.exec = function (sql) {
      const s = String(sql).trim()
      if (new RegExp(`^${op}`, 'i').test(s)) throw new Error(`forced ${op} failure`)
      return orig(sql)
    }
    assert.throws(
      () => migrateArchiveId(raw),
      e => e.code === 'ARCHIVE_ID_INDEX_CONFLICT' && /清理失败/.test(e.message) && new RegExp(`forced ${op}`).test(e.message),
      `${op} 失败必须传播`,
    )
    raw.exec = orig
    // migrateArchiveId 的外层 catch 已 ROLLBACK；探针行不能留下。
    assert.equal(Number(raw.prepare('SELECT count(*) AS n FROM archives').get().n), 0)
    raw.close()
  }
})

test('A-25 路径协议：新 A 相对 path 解析 dir/archive；旧 archiveWrite 绝对 path 仍可读；meta 仍是 dir/archives', async () => {
  const dir = tmp('paths')
  const k = createSqliteKernel({ dir })
  seed(k, ['e1'])
  const p = await k.archivePrepare({ ids: ['e1'] })
  const insp = await k.archiveInspect(p.name)
  assert.equal(insp.path, `${p.name}.json`)
  assert.equal(insp.absPath, path.join(dir, 'archive', `${p.name}.json`))
  assert.equal(k.meta().archiveDir, path.join(dir, 'archives'))

  const abs = path.join(dir, 'archives', 'legacy.json')
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, '{"legacy":true}\n')
  k._raw.prepare(`INSERT INTO archives(name, fp, status, expected_count, indexed_count, path, digest, created_at, updated_at)
    VALUES('legacy-path', 'default', 'completed', 0, 0, ?, ?, 1, 1)`).run(abs, sha256(fs.readFileSync(abs)))
  const lg = await k.archiveInspect('legacy-path')
  assert.equal(lg.absPath, abs)
  assert.equal(lg.fileExists, true)
  k.close()
})
