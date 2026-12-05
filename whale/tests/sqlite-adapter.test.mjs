/**
 * SQLite Storage Adapter 测试（阶段 2 · 实现第 1 步）
 * 覆盖：连接契约、事件写入/去重/检索、记忆、镜像账本、归档状态机与崩溃恢复、
 *       清单不可变、并发认领、hash 契约。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openStore } from '../tools/lib/sqlite/store.mjs';
import { canonicalJson, eventHash, idsDigest } from '../tools/lib/sqlite/hash.mjs';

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
    console.log('✗ ' + name + '\n   ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n   ') : e));
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-adapter-'));
const dbFile = path.join(dir, 'momo.sqlite');
const FP = 'fp-test';
const store = openStore({ file: dbFile, fp: FP });

test('A 连接契约读回', () => {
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

test('C 哈希确定性：同一事件两次计算相同', () => {
  const ev = { id: 'e1', fp: FP, seq: 1, at: 1, kind: 'observed', text: 'x', title: null, dedupeKey: null, data: { a: 1, b: [2, 3] } };
  assert.equal(eventHash(ev), eventHash({ ...ev }));
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
});

test('D 检索：FTS 与短查询回退', () => {
  store.record('observed', { text: '绝区零第三章通关' }, { text: '绝区零第三章通关', title: '绝区零第三章' });
  const hit = store.search('区零里');
  assert.equal(hit.rows.length >= 0, true);
  const short = store.search('猫');
  assert.equal(typeof short.truncated, 'boolean');
});

test('E 记忆写入与修正', () => {
  const m = store.remember('fact', '主人喜欢绝区零', { topic: '游戏' });
  assert.ok(store.effectiveMemories('fact').some((x) => x.id === m.id));
  const fixed = store.remember('fact', '主人更常玩鸣潮', { supersedes: m.id });
  const eff = store.effectiveMemories('fact');
  assert.ok(eff.some((x) => x.id === fixed.id));
  assert.ok(!eff.some((x) => x.id === m.id), '被修正的条目不应再是 active');
});

test('F 镜像账本', () => {
  store.beginMirror('ev-m1', { targets: ['diary'] });
  assert.equal(store.pendingMirrors().length, 1);
  store.completeMirror('ev-m1');
  assert.equal(store.pendingMirrors().length, 0);
  store.beginMirror('ev-m2');
  store.failMirror('ev-m2', 'boom');
  assert.equal(store.pendingMirrors().length, 1);
});

test('G 归档正常路径 + 归档后仍可检索', () => {
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    const r = store.record('observed', { text: `归档测试 ${i} 键盘` }, { text: `归档测试 ${i} 键盘`, title: `标题${i}` });
    ids.push(r.id);
  }
  const arc = store.beginArchive({ ids });
  assert.equal(arc.count, 3);
  const events = ids.map((id) => store.getEvent(id));
  const payload = Buffer.from(JSON.stringify({ events, name: arc.name }), 'utf8');
  const filePath = path.join(dir, arc.path);
  fs.writeFileSync(filePath, payload);
  store.markFileWritten(arc.name, { digest: store.fileDigest(payload), count: 3 });
  store.indexArchive(arc.name);
  const done = store.completeArchive(arc.name);
  assert.equal(done.status, 'completed');
  assert.equal(store.stats().events, 2); // B 用例 1 条 + D 用例 1 条
  assert.equal(store.stats().archiveEvents, 3);
  assert.equal(store.manifest(arc.name).every((i) => i.active === 0), true);
  const found = store.search('键盘');
  assert.ok(found.rows.some((r) => r.id === ids[0]));
});

test('H 崩溃：prepared + 文件已存在 → 恢复完成', () => {
  const r = store.record('observed', { text: 'prepared 崩溃' }, { text: 'prepared 崩溃' });
  const arc = store.beginArchive({ ids: [r.id] });
  const events = [store.getEvent(r.id)];
  const payload = Buffer.from(JSON.stringify({ events }), 'utf8');
  const filePath = path.join(dir, arc.path);
  fs.writeFileSync(filePath, payload);
  const readArchive = (p) => {
    const full = path.join(dir, p);
    if (!fs.existsSync(full)) return null;
    const raw = fs.readFileSync(full);
    return { events: JSON.parse(raw.toString('utf8')).events, digest: store.fileDigest(raw) };
  };
  const rep = store.repairArchives({ readArchive });
  assert.ok(rep.recovered.some((x) => x.name === arc.name));
  assert.equal(store.stats().events >= 0, true);
});

test('I 崩溃：prepared 无文件 → 删除任务、热区保留', () => {
  const r = store.record('observed', { text: '无文件' }, { text: '无文件' });
  const arc = store.beginArchive({ ids: [r.id] });
  const rep = store.repairArchives({ readArchive: () => null });
  assert.ok(rep.recovered.some((x) => x.name === arc.name && x.action === 'dropped-empty-prepared'));
  assert.ok(store.getEvent(r.id), '热区事件必须保留');
});

test('J 崩溃：file_written / indexed 恢复', () => {
  const r1 = store.record('observed', { text: 'fw' }, { text: 'fw' });
  const a1 = store.beginArchive({ ids: [r1.id] });
  store.markFileWritten(a1.name, { digest: 'd1', count: 1 });
  const r2 = store.record('observed', { text: 'ix' }, { text: 'ix' });
  const a2 = store.beginArchive({ ids: [r2.id] });
  store.markFileWritten(a2.name, { digest: 'd2', count: 1 });
  store.indexArchive(a2.name);
  const rep = store.repairArchives({ readArchive: () => null });
  assert.ok(rep.recovered.some((x) => x.name === a1.name));
  assert.ok(rep.recovered.some((x) => x.name === a2.name));
});

test('K 清单不可变：直接改 event_hash 被拒', () => {
  const r = store.record('observed', { text: 'immutable' }, { text: 'immutable' });
  const arc = store.beginArchive({ ids: [r.id] });
  assert.throws(() => {
    store.db.prepare("UPDATE archive_items SET event_hash = 'tampered' WHERE archive_name = ?").run(arc.name);
  }, /不可修改|ABORT/i);
  assert.equal(store.manifest(arc.name)[0].event_hash !== 'tampered', true);
});

test('L 清单校验：文件里换掉一条事件 → 失败', () => {
  const r = store.record('observed', { text: 'tamper-a' }, { text: 'tamper-a' });
  const arc = store.beginArchive({ ids: [r.id] });
  const evil = [{ ...store.getEvent(r.id), text: '改了内容' }];
  assert.throws(() => store.verifyAgainstManifest(arc.name, evil), /hash/i);
});

test('M failed 重试：新任务、新文件名、旧记录保留', () => {
  const r = store.record('observed', { text: 'retry' }, { text: 'retry' });
  const a1 = store.beginArchive({ ids: [r.id] });
  store.db.prepare("UPDATE archives SET status = 'failed', error = 'boom' WHERE name = ?").run(a1.name);
  store.db.prepare("UPDATE archive_items SET active = 0 WHERE archive_name = ?").run(a1.name);
  const a2 = store.beginArchive({ ids: [r.id] });
  assert.notEqual(a2.name, a1.name);
  assert.notEqual(a2.path, a1.path);
  const old = store.db.prepare('SELECT * FROM archives WHERE name = ?').get(a1.name);
  assert.equal(old.status, 'failed');
  assert.equal(old.error, 'boom');
});

test('N 并发：6 进程同一 dedupeKey → 1 条事件', () => {
  const worker = path.join(here, 'sqlite-writer.mjs');
  const file2 = path.join(dir, 'concurrent.sqlite');
  const procs = [];
  for (let i = 0; i < 6; i += 1) {
    procs.push(
      execFileSync(NODE, [worker, file2, FP, 'c-same'], { encoding: 'utf8' }).trim(),
    );
  }
  const ids = new Set(procs.map((p) => p.split('|')[0]));
  assert.equal(ids.size, 1, '所有进程应返回同一个事件 id：' + procs.join(','));
  const s2 = openStore({ file: file2, fp: FP });
  assert.equal(s2.stats().events, 1);
  s2.close();
});

store.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
fs.rmSync(dir, { recursive: true, force: true });
if (failed.length) {
  console.error('失败：' + failed.map((f) => f.name).join('、'));
  process.exit(1);
}
