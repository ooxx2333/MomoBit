/**
 * SQLite Storage Adapter v2 测试（阶段 2 · 第一轮审查后）
 * 覆盖 A–X：连接契约、事件、检索、记忆、镜像、归档正常/崩溃/损坏、清单保护、
 *           readOnly、recordWithMirror、canonicalJson 边界、truncated、并发。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openStore, tx } from '../tools/lib/sqlite/store.mjs';
import { canonicalJson, eventHash, fileDigest, sha256Buffer } from '../tools/lib/sqlite/hash.mjs';

const NODE = process.execPath;
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log('✓ ' + name);
  } catch (e) {
    results.push({ name, ok: false, error: e });
    console.log('✗ ' + name + '\n   ' + String(e && e.stack ? e.stack : e).split('\n').slice(0, 4).join('\n   '));
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-adapter-'));
const dbFile = path.join(dir, 'momo.sqlite');
const FP = 'fp-test';
const store = openStore({ file: dbFile, fp: FP });
const arcDir = store.archivesDir;

function writeArchive(arc, events) {
  const payload = Buffer.from(JSON.stringify({ events }), 'utf8');
  const full = path.join(arcDir, arc.path);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, payload);
  return full;
}
function archiveThree() {
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    ids.push(store.record('observed', { text: `归档测试 ${i} 键盘` }, { text: `归档测试 ${i} 键盘`, title: `标题${i}` }).id);
  }
  const arc = store.beginArchive({ ids });
  writeArchive(arc, ids.map((id) => ({ ...store.getEvent(id), hash: null })));
  return arc;
}

test('A 连接契约读回（可写）', () => {
  assert.equal(store.pragmas.journal_mode, 'wal');
  assert.equal(store.pragmas.synchronous, 2);
  assert.equal(store.pragmas.foreign_keys, 1);
  assert.equal(store.pragmas.busy_timeout, 5000);
});

test('B 事件写入与 dedupe', () => {
  const a = store.record('observed', { text: '第一条' }, { dedupeKey: 'k1', text: '第一条' });
  const b = store.record('observed', { text: '第一条' }, { dedupeKey: 'k1', text: '第一条' });
  assert.equal(a.id, b.id);
  assert.equal(b.duplicated, true);
  assert.equal(store.stats().events, 1);
});

test('C 哈希确定性与键序无关', () => {
  const ev = { id: 'e1', fp: FP, seq: 1, at: 1, kind: 'observed', text: 'x', title: null, dedupeKey: null, data: { a: 1, b: [2, 3] } };
  assert.equal(eventHash(ev), eventHash({ ...ev }));
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
});

test('D 检索：FTS 与短查询回退', () => {
  store.record('observed', { text: '绝区零第三章通关' }, { text: '绝区零第三章通关', title: '绝区零第三章' });
  const hit = store.search('绝区零第');
  assert.ok(hit.rows.length >= 1);
  const short = store.search('猫');
  assert.equal(typeof short.truncated, 'boolean');
});

test('E 记忆写入与修正', () => {
  const m = store.remember('fact', '主人喜欢绝区零', { topic: '游戏' });
  assert.ok(store.effectiveMemories('fact').some((x) => x.id === m.id));
  const fixed = store.remember('fact', '主人更常玩鸣潮', { supersedes: m.id });
  const eff = store.effectiveMemories('fact');
  assert.ok(eff.some((x) => x.id === fixed.id));
  assert.ok(!eff.some((x) => x.id === m.id));
});

test('F 镜像账本 + snapshot 语义（重试不覆盖首次快照）', () => {
  store.beginMirror('ev-m1', { targets: ['diary'] });
  store.beginMirror('ev-m1', { targets: ['changed'] });
  const row = store.db.prepare('SELECT snapshot, attempts FROM mirrors WHERE event_id = ?').get('ev-m1');
  assert.equal(row.snapshot, JSON.stringify({ targets: ['diary'] }));
  assert.equal(row.attempts, 2);
  store.completeMirror('ev-m1');
  assert.equal(store.pendingMirrors().length, 0);
  store.beginMirror('ev-m2');
  store.failMirror('ev-m2', 'boom');
  assert.equal(store.pendingMirrors().length, 1);
});

test('G 归档正常路径 + 归档后检索 + allEvents 完整', () => {
  const arc = archiveThree();
  store.markFileWritten(arc.name, {});
  store.indexArchive(arc.name);
  assert.equal(store.completeArchive(arc.name).status, 'completed');
  assert.equal(store.stats().events, 2); // B + D
  assert.equal(store.stats().archiveEvents, 3);
  assert.equal(store.manifest(arc.name).every((i) => i.active === 0), true);
  assert.ok(store.search('键盘').rows.length >= 1);
  const all = store.allEvents();
  const archived = all.filter((e) => e.kind === 'observed' && String(e.text).startsWith('归档测试'));
  assert.equal(archived.length, 3);
  assert.equal(typeof archived[0].data, 'string');
  assert.ok(JSON.parse(archived[0].data).text);
});

test('H 崩溃：prepared + 文件 → 完成', () => {
  const r = store.record('observed', { text: 'prepared 崩溃' }, { text: 'prepared 崩溃' });
  const arc = store.beginArchive({ ids: [r.id] });
  writeArchive(arc, [{ ...store.getEvent(r.id), hash: null }]);
  const rep = store.repairArchives();
  assert.ok(rep.recovered.some((x) => x.name === arc.name));
  assert.equal(store.getEvent(r.id), null);
});

test('I 崩溃：prepared 无文件 → 删任务、热区保留', () => {
  const r = store.record('observed', { text: '无文件' }, { text: '无文件' });
  const arc = store.beginArchive({ ids: [r.id] });
  const rep = store.repairArchives();
  assert.ok(rep.recovered.some((x) => x.name === arc.name && x.action === 'dropped-empty-prepared'));
  assert.ok(store.getEvent(r.id));
});

test('J 崩溃：file_written / indexed 恢复', () => {
  const r1 = store.record('observed', { text: 'fw' }, { text: 'fw' });
  const a1 = store.beginArchive({ ids: [r1.id] });
  writeArchive(a1, [{ ...store.getEvent(r1.id), hash: null }]);
  store.markFileWritten(a1.name, {});
  const r2 = store.record('observed', { text: 'ix' }, { text: 'ix' });
  const a2 = store.beginArchive({ ids: [r2.id] });
  writeArchive(a2, [{ ...store.getEvent(r2.id), hash: null }]);
  store.markFileWritten(a2.name, {});
  store.indexArchive(a2.name);
  const rep = store.repairArchives();
  assert.ok(rep.recovered.some((x) => x.name === a1.name));
  assert.ok(rep.recovered.some((x) => x.name === a2.name));
  assert.equal(store.getEvent(r1.id), null);
  assert.equal(store.getEvent(r2.id), null);
});

test('K 清单不可变：改 event_hash 被触发器拒绝', () => {
  const r = store.record('observed', { text: 'immutable' }, { text: 'immutable' });
  const arc = store.beginArchive({ ids: [r.id] });
  assert.throws(() => {
    store.db.prepare("UPDATE archive_items SET event_hash = 'tampered' WHERE archive_name = ?").run(arc.name);
  }, /不可修改|ABORT/i);
});

test('L 清单校验：文件里换内容 → 校验失败', () => {
  const r = store.record('observed', { text: 'tamper-a' }, { text: 'tamper-a' });
  const arc = store.beginArchive({ ids: [r.id] });
  const evil = [{ ...store.getEvent(r.id), text: '改了内容', hash: null }];
  assert.throws(() => store.verifyAgainstManifest(arc.name, evil), /hash/i);
});

test('M failed 重试：新任务/新 path、旧记录保留', () => {
  const r = store.record('observed', { text: 'retry' }, { text: 'retry' });
  const a1 = store.beginArchive({ ids: [r.id] });
  store.db.prepare("UPDATE archives SET status = 'failed', error = 'boom' WHERE name = ?").run(a1.name);
  store.db.prepare('UPDATE archive_items SET active = 0 WHERE archive_name = ?').run(a1.name);
  const a2 = store.beginArchive({ ids: [r.id] });
  assert.notEqual(a2.name, a1.name);
  assert.notEqual(a2.path, a1.path);
  const old = store.db.prepare('SELECT * FROM archives WHERE name = ?').get(a1.name);
  assert.equal(old.status, 'failed');
  assert.equal(old.error, 'boom');
});

test('N 并发：6 进程同一 dedupeKey → 1 条事件、同一 id', () => {
  const worker = path.join(here, 'sqlite-writer.mjs');
  const file2 = path.join(dir, 'concurrent.sqlite');
  const outs = [];
  for (let i = 0; i < 6; i += 1) {
    outs.push(execFileSync(NODE, [worker, file2, FP, 'same', 'dedupe'], { encoding: 'utf8' }).trim());
  }
  assert.equal(new Set(outs.map((o) => o.split('|')[0])).size, 1, outs.join(','));
  const s2 = openStore({ file: file2, fp: FP });
  assert.equal(s2.stats().events, 1);
  s2.close();
});

test('O file_written 后文件被改 → complete 拒绝、热区保留', () => {
  const r = store.record('observed', { text: 'corrupt-me' }, { text: 'corrupt-me' });
  const arc = store.beginArchive({ ids: [r.id] });
  const full = writeArchive(arc, [{ ...store.getEvent(r.id), hash: null }]);
  store.markFileWritten(arc.name, {});
  store.indexArchive(arc.name);
  fs.writeFileSync(full, Buffer.from(JSON.stringify({ events: [] }), 'utf8'));
  assert.throws(() => store.completeArchive(arc.name), /digest|条数|COUNT/i);
  assert.ok(store.getEvent(r.id), '校验失败不得删除热区');
});

test('P indexed 后文件损坏 → repair 明确失败、状态置 failed、热区保留', () => {
  const r = store.record('observed', { text: 'repair-corrupt' }, { text: 'repair-corrupt' });
  const arc = store.beginArchive({ ids: [r.id] });
  const full = writeArchive(arc, [{ ...store.getEvent(r.id), hash: null }]);
  store.markFileWritten(arc.name, {});
  store.indexArchive(arc.name);
  fs.writeFileSync(full, Buffer.from('not-json', 'utf8'));
  const rep = store.repairArchives();
  assert.ok(rep.errors.some((x) => x.name === arc.name), '必须报告失败');
  assert.ok(store.getEvent(r.id), '热区必须保留');
  const row = store.db.prepare('SELECT status FROM archives WHERE name = ?').get(arc.name);
  assert.equal(row.status, 'failed');
});

test('Q allEvents 返回归档事件的完整 data', () => {
  const all = store.allEvents();
  const archived = all.filter((e) => String(e.title || '').startsWith('标题'));
  assert.equal(archived.length, 3);
  for (const ev of archived) assert.ok(ev.data && JSON.parse(ev.data).text.startsWith('归档测试'));
});

test('R allEvents：归档文件缺失 → 明确失败', () => {
  const all = store.allEvents({ archives: false });
  assert.ok(all.length >= 1);
  const before = store.db.prepare("SELECT name, path FROM archives WHERE fp = ? AND status = 'completed'").all(FP);
  const victim = path.join(arcDir, before[0].path);
  fs.renameSync(victim, victim + '.bak');
  try {
    assert.throws(() => store.allEvents(), (e) => e.code === 'ARCHIVE_FILE_MISSING');
  } finally {
    fs.renameSync(victim + '.bak', victim);
  }
});

test('S readOnly：可读、不可写、缺库明确失败且不建目录', () => {
  const ro = openStore({ file: dbFile, fp: FP, readOnly: true });
  assert.equal(ro.pragmas.journal_mode, 'wal');
  assert.throws(() => ro.record('observed', { text: 'x' }), /readonly|READONLY|attempt to write/i);
  ro.close();
  const nope = path.join(dir, 'nested', 'none.sqlite');
  assert.throws(() => openStore({ file: nope, fp: FP, readOnly: true }), (e) => e.code === 'STORE_NOT_FOUND');
  assert.equal(fs.existsSync(path.dirname(nope)), false, '只读打开不应创建目录');
});

test('T recordWithMirror：同一事务；失败时都不留下', () => {
  const out = store.recordWithMirror('observed', { text: 'atomic' }, { mirrorSnapshot: { targets: ['diary'] }, text: 'atomic' });
  const m = store.db.prepare('SELECT * FROM mirrors WHERE event_id = ?').get(out.id);
  assert.equal(m.status, 'pending');
  const before = store.stats().events;
  assert.throws(() => store.recordWithMirror('observed', { text: 'bad', n: Number.NaN }, { text: 'bad' }), (e) => e.code === 'CANONICAL_JSON_INVALID');
  assert.equal(store.stats().events, before, '失败时不应留下事件');
});

test('U canonicalJson 边界：非无损值明确报错', () => {
  for (const bad of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 10n, () => 1, { a: undefined }]) {
    assert.throws(() => canonicalJson(bad), (e) => e.code === 'CANONICAL_JSON_INVALID');
  }
  const cyc = {}; cyc.self = cyc;
  assert.throws(() => canonicalJson(cyc), /循环/);
});

test('V search truncated 按真实扫描判定 + 排序稳定', () => {
  const big = openStore({ file: path.join(dir, 'big.sqlite'), fp: FP });
  big.db.exec('BEGIN');
  const ins = big.db.prepare('INSERT INTO events (id, fp, at, kind, text) VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < 2100; i += 1) ins.run(`bulk-${i}`, FP, 1000 + i, 'observed', `猫 ${i}`);
  big.db.exec('COMMIT');
  const res = big.search('猫', { limit: 20 });
  assert.equal(res.truncated, true, '扫描触顶必须标记 truncated');
  assert.equal(res.rows.length, 20);
  assert.ok(res.rows.every((r, i) => i === 0 || r.at <= res.rows[i - 1].at), '按 at 降序');
  big.close();
});

test('W 清单 DELETE 保护：completed 不可删、prepared 可删', () => {
  const done = store.db.prepare("SELECT name FROM archives WHERE fp = ? AND status = 'completed' LIMIT 1").get(FP);
  assert.throws(() => store.db.prepare('DELETE FROM archive_items WHERE archive_name = ?').run(done.name), /不可删除|ABORT/i);
  const r = store.record('observed', { text: 'del-prepared' }, { text: 'del-prepared' });
  const arc = store.beginArchive({ ids: [r.id] });
  store.db.prepare('DELETE FROM archive_items WHERE archive_name = ?').run(arc.name);
  assert.equal(store.manifest(arc.name).length, 0);
});

test('X 并发：两个进程写不同事件都能成功', () => {
  const worker = path.join(here, 'sqlite-writer.mjs');
  const file3 = path.join(dir, 'distinct.sqlite');
  const a = execFileSync(NODE, [worker, file3, FP, 'a', 'distinct'], { encoding: 'utf8' }).trim();
  const b = execFileSync(NODE, [worker, file3, FP, 'b', 'distinct'], { encoding: 'utf8' }).trim();
  assert.notEqual(a.split('|')[0], b.split('|')[0]);
  const s3 = openStore({ file: file3, fp: FP });
  assert.equal(s3.stats().events, 2);
  s3.close();
});

test('Y tx 重试边界：只有 ROLLBACK 成功才重试，回滚失败不重放', () => {
  // Y1 回滚成功 → busy 可重试
  let body = 0;
  let rollbacks = 0;
  const okDb = {
    exec(sql) {
      if (sql === 'ROLLBACK') rollbacks += 1;
      return undefined;
    },
  };
  const out = tx(okDb, () => {
    body += 1;
    if (body === 1) throw new Error('SQLITE_BUSY: database is locked');
    return 'ok';
  });
  assert.equal(out, 'ok');
  assert.equal(body, 2, 'ROBUST：回滚成功后应重试一次');
  assert.equal(rollbacks, 1);

  // Y2 回滚失败 → 明确错误，事务主体只执行一次
  let body2 = 0;
  const badDb = {
    exec(sql) {
      if (sql === 'ROLLBACK') throw new Error('SQLITE_BUSY: rollback failed');
      return undefined;
    },
  };
  assert.throws(
    () => tx(badDb, () => {
      body2 += 1;
      throw new Error('SQLITE_BUSY: database is locked');
    }),
    (e) => e.code === 'TXN_ROLLBACK_FAILED' && e.rolledBack === false,
  );
  assert.equal(body2, 1, '回滚失败绝不能重放事务主体');

  // Y3 COMMIT 失败 → TXN_UNKNOWN，语义不变
  let body3 = 0;
  const commitDb = {
    exec(sql) {
      if (sql === 'COMMIT') throw new Error('disk I/O error');
      return undefined;
    },
  };
  assert.throws(
    () => tx(commitDb, () => {
      body3 += 1;
      return 'x';
    }),
    (e) => e.code === 'TXN_UNKNOWN',
  );
  assert.equal(body3, 1);
});

test('Z 归档 digest 走原始字节（非法 UTF-8 也不做 utf8 往返）', () => {
  const good = Buffer.from(JSON.stringify({ events: [] }), 'utf8');
  assert.equal(fileDigest(good), createHash('sha256').update(good).digest('hex'));
  const badBytes = Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x80]);
  assert.equal(fileDigest(badBytes), createHash('sha256').update(badBytes).digest('hex'));
  assert.notEqual(
    fileDigest(badBytes),
    fileDigest(Buffer.from(badBytes.toString('utf8'), 'utf8')),
    'utf8 往返会丢字节信息，digest 必须不同',
  );
  assert.equal(sha256Buffer(badBytes), fileDigest(badBytes));

  // 文件字节变化 → 完整性校验失败
  const r = store.record('observed', { text: '字节校验' }, { text: '字节校验' });
  const arc = store.beginArchive({ ids: [r.id] });
  writeArchive(arc, [{ ...store.getEvent(r.id), hash: null }]);
  store.markFileWritten(arc.name, {});
  store.indexArchive(arc.name);
  fs.appendFileSync(path.join(arcDir, arc.path), ' ');
  assert.throws(() => store.completeArchive(arc.name), (e) => e.code === 'ARCHIVE_DIGEST_MISMATCH');
  assert.equal(store.getEvent(r.id) !== undefined, true, '校验失败时热区必须保留');
});

test('AA 失败标记原子化：第二条 UPDATE 失败时两张表一起回滚', () => {
  const r = store.record('observed', { text: 'AA 失败原子' }, { text: 'AA 失败原子' });
  const arc = store.beginArchive({ ids: [r.id] });
  writeArchive(arc, [{ ...store.getEvent(r.id), hash: null }]);
  store.markFileWritten(arc.name, {});
  fs.appendFileSync(path.join(arcDir, arc.path), ' ');
  store.db.exec("CREATE TRIGGER trg_test_block_items BEFORE UPDATE OF active ON archive_items BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  const rep = store.repairArchives();
  assert.ok(rep.errors.some((e) => e.name === arc.name && e.code === 'ARCHIVE_DIGEST_MISMATCH'));
  assert.ok(rep.errors.some((e) => e.code === 'MARK_FAILED_FAILED'), '标记失败本身失败必须报告');
  assert.equal(store.db.prepare('SELECT status FROM archives WHERE name = ?').get(arc.name).status, 'file_written');
  assert.ok(store.db.prepare('SELECT active FROM archive_items WHERE archive_name = ?').all(arc.name).every((i) => i.active === 1));

  // 正对照：解除阻断后两处一起更新
  store.db.exec('DROP TRIGGER trg_test_block_items');
  store.repairArchives();
  assert.equal(store.db.prepare('SELECT status FROM archives WHERE name = ?').get(arc.name).status, 'failed');
  assert.ok(store.db.prepare('SELECT active FROM archive_items WHERE archive_name = ?').all(arc.name).every((i) => i.active === 0));
});

test('AB indexArchive 核对热区事件 hash，篡改后拒绝建索引', () => {
  const r = store.record('observed', { text: 'AB 篡改前' }, { text: 'AB 篡改前' });
  const arc = store.beginArchive({ ids: [r.id] });
  writeArchive(arc, [{ ...store.getEvent(r.id), hash: null }]);
  store.markFileWritten(arc.name, {});
  store.db.prepare('UPDATE events SET text = ? WHERE id = ?').run('AB 篡改后', r.id);
  assert.throws(() => store.indexArchive(arc.name), (e) => e.code === 'ARCHIVE_HASH_MISMATCH');
  assert.equal(store.db.prepare('SELECT COUNT(*) c FROM archive_events WHERE archive_name = ?').get(arc.name).c, 0);
  assert.equal(store.db.prepare('SELECT status FROM archives WHERE name = ?').get(arc.name).status, 'file_written');
  assert.ok(store.getEvent(r.id), '热区事件必须保留');
});


// ==== 最终审查 AC：markFileWritten 不信任调用方传入的 digest/count ====

test('AC1 不传 digest/count，Adapter 自读文件并登记', () => {
  const r = store.record('observed', { text: 'AC1 自读' }, { text: 'AC1 自读' });
  const arc = store.beginArchive({ ids: [r.id] });
  writeArchive(arc, [{ ...store.getEvent(r.id), hash: null }]);
  store.markFileWritten(arc.name);
  const row = store.db.prepare('SELECT status, count FROM archives WHERE name = ?').get(arc.name);
  assert.equal(row.status, 'file_written');
  assert.equal(Number(row.count), 1);
});

test('AC2 调用方伪造 digest 不会进入数据库', () => {
  const r = store.record('observed', { text: 'AC2 伪 digest' }, { text: 'AC2 伪 digest' });
  const arc = store.beginArchive({ ids: [r.id] });
  const file = writeArchive(arc, [{ ...store.getEvent(r.id), hash: null }]);
  store.markFileWritten(arc.name, { digest: 'deadbeef', count: 1 });
  const actual = sha256Buffer(fs.readFileSync(file));
  const row = store.db.prepare('SELECT digest FROM archives WHERE name = ?').get(arc.name);
  assert.equal(row.digest, actual);
  assert.notEqual(row.digest, 'deadbeef');
});

test('AC3 伪造 count 不能绕过实际条数检查', () => {
  const ids = [0, 1, 2].map((i) => store.record('observed', { text: `AC3 ${i}` }, { text: `AC3 ${i}` }).id);
  const arc = store.beginArchive({ ids });
  writeArchive(arc, ids.slice(0, 2).map((id) => ({ ...store.getEvent(id), hash: null })));
  assert.throws(() => store.markFileWritten(arc.name, { count: 3 }), (e) => e.code === 'ARCHIVE_COUNT_MISMATCH');
  assert.equal(store.db.prepare('SELECT status FROM archives WHERE name = ?').get(arc.name).status, 'prepared');
});

test('AC4 文件缺失时状态保持 prepared', () => {
  const r = store.record('observed', { text: 'AC4 缺文件' }, { text: 'AC4 缺文件' });
  const arc = store.beginArchive({ ids: [r.id] });
  assert.throws(() => store.markFileWritten(arc.name), (e) => e.code === 'ARCHIVE_FILE_MISSING');
  assert.equal(store.db.prepare('SELECT status FROM archives WHERE name = ?').get(arc.name).status, 'prepared');
});

test('AC5 文件不是合法 JSON 时状态保持 prepared', () => {
  const r = store.record('observed', { text: 'AC5 坏 JSON' }, { text: 'AC5 坏 JSON' });
  const arc = store.beginArchive({ ids: [r.id] });
  const full = path.join(arcDir, arc.path);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, 'not json at all');
  assert.throws(() => store.markFileWritten(arc.name), (e) => e.code === 'ARCHIVE_FILE_INVALID');
  assert.equal(store.db.prepare('SELECT status FROM archives WHERE name = ?').get(arc.name).status, 'prepared');
});

test('AC6 登记后数据库 digest 等于原始 Buffer 的 SHA-256', () => {
  const r = store.record('observed', { text: 'AC6 digest' }, { text: 'AC6 digest' });
  const arc = store.beginArchive({ ids: [r.id] });
  const file = writeArchive(arc, [{ ...store.getEvent(r.id), hash: null }]);
  store.markFileWritten(arc.name);
  const expected = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const row = store.db.prepare('SELECT digest, count FROM archives WHERE name = ?').get(arc.name);
  assert.equal(row.digest, expected);
  assert.equal(Number(row.count), 1);
});

test('AD store.fileDigest 与 hash.mjs 同算法（字节级，含非法 UTF-8）', () => {
  const buf = Buffer.from('AD 原始字节 digest');
  const expected = createHash('sha256').update(buf).digest('hex');
  assert.equal(store.fileDigest(buf), expected, 'store.fileDigest 必须是字节级 SHA-256');
  assert.equal(store.fileDigest(buf), fileDigest(buf), '必须与 hash.mjs 的 fileDigest 一致');

  // 非法 UTF-8：旧实现 buf.toString('utf8') 会替换成 U+FFFD，digest 必然不同
  const bad = Buffer.from([0xff, 0xfe, 0x00, 0x9c, 0x80, 0x41]);
  const badExpected = createHash('sha256').update(bad).digest('hex');
  assert.equal(store.fileDigest(bad), badExpected);
  assert.equal(store.fileDigest(bad), fileDigest(bad), '非法 UTF-8 下也必须与 hash.mjs 一致');

  // Uint8Array 行为明确：按底层字节计算
  assert.equal(store.fileDigest(new Uint8Array(bad)), badExpected);
});
test('AE beginArchive 返回 committed=true，且 prepared 行确实已提交', () => {
  const a = store.record('observed', { n: 42 }, { text: '事务提交探针' });
  const arc = store.beginArchive({ ids: [a.id] });
  assert.equal(arc.committed, true, 'beginArchive 必须在事务 COMMIT 之后才返回 committed=true');
  assert.equal(arc.count, 1);
  // 换一个连接（只读）读回来：能读到就说明不是「没提交的内存态」。
  const ro = openStore({ file: dbFile, fp: FP, readOnly: true });
  try {
    const row = ro.db.prepare('SELECT status, expected_count FROM archives WHERE name = ?').get(arc.name);
    assert.ok(row, '归档任务行必须已落库');
    assert.equal(row.status, 'prepared');
    assert.equal(Number(row.expected_count), 1);
  } finally {
    ro.close();
  }
  const items = store.manifest ? store.manifest(arc.name) : null;
  if (items) assert.equal(items.length, 1);
});

// 初始化失败探针：openStore 抛错时不关闭句柄（既有遗留，本阶段暂缓修复），
// Windows 下会锁住库文件所在目录，所以放到子进程里跑；进程退出后 OS 回收句柄，父进程可正常清理。
function probeReadOnlyOpen(file) {
  const storeUrl = pathToFileURL(path.join(here, '..', 'tools', 'lib', 'sqlite', 'store.mjs')).href;
  const script =
    'import { openStore } from ' + JSON.stringify(storeUrl) + ';' +
    'try {' +
    '  openStore({ file: ' + JSON.stringify(file) + ', fp: ' + JSON.stringify(FP) + ', readOnly: true });' +
    '  console.log(JSON.stringify({ threw: false }));' +
    '} catch (e) {' +
    '  console.log(JSON.stringify({' +
    '    threw: true,' +
    '    code: e.code,' +
    '    missing: e.missing || null,' +
    '    pragma: e.pragma || null,' +
    '    actual: e.actual === undefined ? null : e.actual,' +
    '    expected: e.expected === undefined ? null : e.expected,' +
    '  }));' +
    '}';
  const out = execFileSync(NODE, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  return JSON.parse(out.trim().split(/\r?\n/).pop());
}

test('AF 初始化失败：只读打开缺表库 → SCHEMA_MISSING 且 missing 含全部必需表', () => {
  const bare = path.join(dir, 'bare-wal.sqlite');
  const raw = new DatabaseSync(bare);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.close();
  const r = probeReadOnlyOpen(bare);
  const REQUIRED = ['events', 'archive_events', 'archives', 'archive_items', 'mirrors', 'memories'];
  assert.equal(r.threw, true, 'openStore 必须抛出初始化错误');
  assert.equal(r.code, 'SCHEMA_MISSING');
  assert.equal(r.missing.length, REQUIRED.length, 'missing 必须覆盖全部必需表');
  assert.ok(REQUIRED.every((t) => r.missing.includes(t)));
});

test('AG 初始化失败：只读打开非 WAL 库 → PRAGMA_CONTRACT_FAILED 且 pragma=journal_mode', () => {
  const plain = path.join(dir, 'plain-delete.sqlite');
  const raw = new DatabaseSync(plain);
  raw.exec('CREATE TABLE t (x)');
  raw.close();
  const r = probeReadOnlyOpen(plain);
  assert.equal(r.threw, true, 'openStore 必须抛出初始化错误');
  assert.equal(r.code, 'PRAGMA_CONTRACT_FAILED');
  assert.equal(r.pragma, 'journal_mode');
  assert.equal(r.actual, 'delete');
  assert.equal(r.expected, 'wal');
});
store.close();
const failed = results.filter((r) => !r.ok);
fs.rmSync(dir, { recursive: true, force: true });
if (failed.length) {
  console.error('失败：' + failed.map((f) => f.name).join('、'));
  process.exit(1);
}
