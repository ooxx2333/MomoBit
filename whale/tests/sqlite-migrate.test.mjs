/**
 * 迁移工具测试（阶段 2.1）
 * 全部使用临时目录 + 合成数据；不碰 ~/.bili-ai、不碰 ~/.dsh 的真实数据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { loadSources, preflight, backup, migrate, verify, runMigration } from '../tools/lib/sqlite/migrate.mjs';
import { canonicalJson, eventHash } from '../tools/lib/sqlite/hash.mjs';
import { fingerprint } from '../tools/lib/life-store.mjs';
import { openStore } from '../tools/lib/sqlite/store.mjs';

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log('✓ ' + name);
  } catch (e) {
    results.push({ name, ok: false, error: e });
    console.log('✗ ' + name + '\n   ' + String(e && e.stack ? e.stack : e).split('\n').slice(0, 6).join('\n   '));
  }
}

const sha = (b) => createHash('sha256').update(b).digest('hex');

/** 造一份完整的合成 HOME。 */
function makeHome({ eventCount = 120, archiveCount = 2, perArchive = 30 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-'));
  const home = path.join(root, 'bili-ai');
  const dshHome = path.join(root, 'dsh');
  const fp = fingerprint('1001|2002');
  const lifeDir = path.join(dshHome, 'whale-life', fp);
  fs.mkdirSync(lifeDir, { recursive: true });
  fs.mkdirSync(path.join(home, 'memory', 'diary'), { recursive: true });
  fs.mkdirSync(path.join(home, 'memory', 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(home, 'growth'), { recursive: true });

  const writeJson = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
  };

  writeJson(path.join(dshHome, 'bili-whale.config.json'), { self: { mid: '1001' }, owner: { mid: '2002' } });

  const base = 1_790_000_000_000;
  const events = Array.from({ length: eventCount }, (_, i) => ({
    id: 'e' + i,
    at: base + i,
    kind: 'observed',
    text: '事件 ' + i,
    seq: i,
    data: { n: i },
  }));
  writeJson(path.join(lifeDir, 'state.json'), {
    schema: 2,
    events,
    memories: [0, 1, 2, 3, 4].map((i) => ({ id: 'm' + i, kind: 'fact', text: '记忆 ' + i, at: base + i })),
    checkpoint: { lastSeq: eventCount - 1 },
    settings: { theme: 'dark' },
    relations: { 2002: { name: '主人' } },
    dynamic: { mood: 'ok' },
  });

  fs.writeFileSync(path.join(lifeDir, 'checkpoint.json'), JSON.stringify({ schema: 1, account: '1001', owner: '2002', digest: 'x', state: { events } }));
  fs.writeFileSync(path.join(lifeDir, 'whale-diary.md'), '# 她的日记\n');
  fs.mkdirSync(path.join(lifeDir, 'archive'), { recursive: true });
  for (let a = 0; a < archiveCount; a++) {
    const name = `arc-${a}.json`;
    const evs = Array.from({ length: perArchive }, (_, i) => ({
      id: `a${a}-${i}`,
      at: base - 10_000 + i,
      kind: 'observed',
      text: `归档事件 ${a}-${i}`,
      seq: i,
      data: { a, i },
    }));
    fs.writeFileSync(path.join(lifeDir, 'archive', name), JSON.stringify({ at: base, events: evs }));
  }

  writeJson(path.join(home, 'memory', 'mirror-state.json'), {
    schema: 1,
    entries: {
      e1: { status: 'completed', attempts: 1, createdAt: base, updatedAt: base },
      e2: { status: 'failed', attempts: 2, error: 'disk full', createdAt: base, updatedAt: base },
    },
  });
  writeJson(path.join(home, 'content-pool.json'), {
    version: 1,
    items: { BV1xx: { bvid: 'BV1xx', tier: 'tasty', score: 12, title: '标题', up: 'up', mid: 9, addedAt: base, updatedAt: base } },
  });
  writeJson(path.join(home, 'up-pool.json'), { version: 1, ups: { 9: { name: 'up9', good: 1, addedAt: base } } });
  writeJson(path.join(home, 'interest-profile.json'), {
    topics: { 萌宠: { weight: 1.5, updatedAt: base } },
    events: [{ id: 'ie1', at: base, signal: 'like', topic: '萌宠', delta: 1 }],
  });

  fs.writeFileSync(path.join(home, 'memory', 'owner.md'), '# 主人档案\n\n- 喜欢猫\n');
  fs.writeFileSync(path.join(home, 'memory', 'diary', '2026-12-01.md'), '今天看了猫猫视频。\n');
  fs.writeFileSync(path.join(home, 'memory', 'tasks', 't1.md'), '任务：刷B站\n');
  fs.writeFileSync(path.join(home, 'growth', 'style.md'), '- 说话短\n');
  fs.writeFileSync(path.join(home, 'persona.md'), '# MomoBit\n');

  return { root, home, dshHome, fp, base, archiveCount, perArchive, eventCount };
}

const H = makeHome();
const dbPath = path.join(H.root, 'out', 'momo.sqlite');
const archivesDir = path.join(H.root, 'out', 'archives');

test('A 预检：读取全部源，数量正确', () => {
  const pre = preflight({ home: H.home, dshHome: H.dshHome });
  assert.equal(pre.ok, true, JSON.stringify(pre.blocked));
  assert.equal(pre.fp, H.fp);
  assert.equal(pre.counts.events, H.eventCount);
  assert.equal(pre.counts.archiveEvents, H.archiveCount * H.perArchive);
  assert.equal(pre.counts.archives, H.archiveCount);
  assert.equal(pre.counts.memories, 5);
  assert.equal(pre.counts.mirrors, 2);
  assert.equal(pre.counts.pool, 1);
  assert.equal(pre.counts.ups, 1);
  assert.equal(pre.counts.interestTopics, 1);
  assert.equal(pre.counts.interestEvents, 1);
  assert.equal(pre.counts.diary, 1);
  assert.equal(pre.counts.tasks, 1);
  assert.ok(pre.counts.files >= 9, '文件数 = ' + pre.counts.files);
});

test('B 备份：manifest 完整、每个副本 SHA-256 与源一致', () => {
  const bak = backup({ home: H.home, dshHome: H.dshHome, backupDir: path.join(H.root, 'backup') });
  assert.ok(bak.manifest.count >= 9);
  for (const f of bak.manifest.files) {
    const copy = path.join(bak.dir, 'files', f.path);
    assert.equal(sha(fs.readFileSync(copy)), f.sha256, '副本 hash 不符：' + f.path);
    assert.equal(sha(fs.readFileSync(path.join(H.home, f.path))), f.sha256, '源 hash 不符：' + f.path);
  }
});

test('C 迁移：写库、计数正确、verify 通过', () => {
  const out = migrate({ home: H.home, dshHome: H.dshHome, dbPath, archivesDir });
  assert.equal(out.ok, true);
  assert.equal(out.stats.events, H.eventCount);
  assert.equal(out.stats.archiveEvents, H.archiveCount * H.perArchive);
  const ver = verify({ home: H.home, dshHome: H.dshHome, dbPath, archivesDir });
  assert.equal(ver.ok, true, JSON.stringify(ver.problems));
  assert.equal(ver.actual.events, H.eventCount);
  assert.equal(ver.actual.archiveEvents, H.archiveCount * H.perArchive);
  assert.equal(ver.actual.archives, H.archiveCount);
  assert.equal(ver.actual.memories, 5);
  assert.equal(ver.actual.mirrors, 2);
  assert.equal(ver.actual.pool, 1);
  assert.equal(ver.actual.ups, 1);
  assert.equal(ver.actual.diary, 1);
  assert.equal(ver.actual.tasks, 1);
  assert.equal(ver.actual.style, 1);
});

test('D 幂等：--resume 重跑不产生重复', () => {
  const before = verify({ home: H.home, dshHome: H.dshHome, dbPath, archivesDir }).actual;
  const out = migrate({ home: H.home, dshHome: H.dshHome, dbPath, archivesDir, resume: true });
  assert.equal(out.ok, true);
  const after = verify({ home: H.home, dshHome: H.dshHome, dbPath, archivesDir }).actual;
  assert.deepEqual(after, before);
  assert.equal(after.events, H.eventCount);
});

test('E 源损坏：预检 blocked、迁移拒绝执行', () => {
  const broken = makeHome({ eventCount: 3, archiveCount: 0 });
  fs.writeFileSync(path.join(broken.dshHome, 'whale-life', broken.fp, 'state.json'), '{ not json');
  const pre = preflight({ home: broken.home, dshHome: broken.dshHome });
  assert.equal(pre.ok, false);
  assert.ok(pre.blocked.some((b) => b.code === 'SOURCE_INVALID'));
  assert.throws(
    () => migrate({ home: broken.home, dshHome: broken.dshHome, dbPath: path.join(broken.root, 'x.sqlite'), archivesDir: path.join(broken.root, 'xa') }),
    (e) => e.code === 'SOURCE_INVALID',
  );
});

test('F 目标已存在且没 --resume：拒绝覆盖', () => {
  assert.throws(
    () => migrate({ home: H.home, dshHome: H.dshHome, dbPath, archivesDir }),
    (e) => e.code === 'MIGRATE_TARGET_EXISTS',
  );
});

test('G 校验能发现被篡改：删事件后 verify 失败', () => {
  const tamper = makeHome({ eventCount: 20, archiveCount: 0 });
  const tdb = path.join(tamper.root, 't.sqlite');
  migrate({ home: tamper.home, dshHome: tamper.dshHome, dbPath: tdb, archivesDir: path.join(tamper.root, 'ta') });
  const s = (awaitDb(tdb));
  s.prepare('DELETE FROM events WHERE id = ?').run('e0');
  s.close();
  const ver = verify({ home: tamper.home, dshHome: tamper.dshHome, dbPath: tdb, archivesDir: path.join(tamper.root, 'ta') });
  assert.equal(ver.ok, false);
  assert.ok(ver.problems.some((p) => p.code === 'EVENT_SET_MISMATCH' || p.code === 'COUNT_MISMATCH'));
});

function awaitDb(file) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  return new DatabaseSync(file);
}

test('H 端到端：runMigration 生成 JSON + Markdown 报告', () => {
  const e2e = makeHome({ eventCount: 10, archiveCount: 1, perArchive: 5 });
  const out = runMigration({
    home: e2e.home,
    dshHome: e2e.dshHome,
    dbPath: path.join(e2e.root, 'e2e.sqlite'),
    archivesDir: path.join(e2e.root, 'e2e-archives'),
    backupDir: path.join(e2e.root, 'backup'),
    reportDir: path.join(e2e.root, 'reports'),
  });
  assert.equal(out.ok, true, JSON.stringify(out.steps));
  assert.ok(fs.existsSync(out.jsonFile));
  assert.ok(fs.existsSync(out.mdFile));
  const md = fs.readFileSync(out.mdFile, 'utf8');
  assert.match(md, /结果：\*\*通过\*\*/);
  const parsed = JSON.parse(fs.readFileSync(out.jsonFile, 'utf8'));
  assert.equal(parsed.steps.length, 4);
  assert.equal(parsed.steps[0].step, 'preflight');
  assert.equal(parsed.steps[1].step, 'backup');
});

test('I 镜像账本：迁移后全部 pending，事件 hash 等于 Adapter 契约', () => {
  const h = makeHome({ eventCount: 6, archiveCount: 0 });
  const tdb = path.join(h.root, 'i.sqlite');
  const adir = path.join(h.root, 'ia');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  const s = awaitDb(tdb);
  const rows = s.prepare('SELECT event_id, status FROM mirrors').all();
  assert.equal(rows.length, 2, '合成源里有 2 条镜像账本');
  for (const r of rows) assert.equal(r.status, 'pending', '迁移后镜像必须是 pending，不能抄源里的 completed：' + r.event_id);

  const row = s.prepare('SELECT * FROM events WHERE id = ?').get('e0');
  assert.ok(row, '事件 e0 必须存在');
  const expect = eventHash({ id: 'e0', fp: h.fp, seq: 0, at: 1_790_000_000_000, kind: 'observed', text: '事件 0', title: null, dedupeKey: null, data: { n: 0 } });
  assert.equal(row.hash, expect, '迁移写入的 hash 必须与 Adapter 的 eventHash 契约一致');
  assert.equal(row.data, canonicalJson({ n: 0 }), 'data 必须走 canonicalJson，否则 hash 与 Adapter 不一致');
  s.close();
});

test('J verify 拒绝不完整库，并能发现库里多出来的孤儿行', () => {
  // ① 缺 migration.completed_at（模拟 --resume 中途退出）
  const incomplete = makeHome({ eventCount: 4, archiveCount: 0 });
  const idb = path.join(incomplete.root, 'inc.sqlite');
  const iadir = path.join(incomplete.root, 'inca');
  migrate({ home: incomplete.home, dshHome: incomplete.dshHome, dbPath: idb, archivesDir: iadir });
  const s1 = awaitDb(idb);
  s1.prepare("DELETE FROM meta WHERE key = 'migration.completed_at'").run();
  s1.close();
  const v1 = verify({ home: incomplete.home, dshHome: incomplete.dshHome, dbPath: idb, archivesDir: iadir });
  assert.equal(v1.ok, false);
  assert.ok(v1.problems.some((p) => p.code === 'MIGRATION_INCOMPLETE'), JSON.stringify(v1.problems));

  // ② 库里多出源中不存在的行
  const orphan = makeHome({ eventCount: 3, archiveCount: 0 });
  const odb = path.join(orphan.root, 'orphan.sqlite');
  const oadir = path.join(orphan.root, 'orpha');
  migrate({ home: orphan.home, dshHome: orphan.dshHome, dbPath: odb, archivesDir: oadir });
  const s2 = awaitDb(odb);
  s2.prepare('INSERT INTO events (id, fp, seq, at, kind, text, title, dedupe_key, data, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('ghost', orphan.fp, 99, 1_790_000_000_999, 'observed', '幽灵事件', null, null, null, 'x');
  s2.close();
  const v2 = verify({ home: orphan.home, dshHome: orphan.dshHome, dbPath: odb, archivesDir: oadir });
  assert.equal(v2.ok, false);
  const orphanProblem = v2.problems.find((p) => p.code === 'ORPHAN_ROWS');
  assert.ok(orphanProblem, JSON.stringify(v2.problems));
  assert.ok(orphanProblem.tables.some((t) => t.table === 'events' && t.sample.includes('ghost')));
});

test('K 冲突：同主键不同内容必须显式失败，不能静默覆盖', () => {
  const h = makeHome({ eventCount: 5, archiveCount: 0 });
  const tdb = path.join(h.root, 'k.sqlite');
  const adir = path.join(h.root, 'ka');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  const s = awaitDb(tdb);
  s.prepare("UPDATE events SET text = '被手工改过' WHERE id = 'e0'").run();
  s.close();
  assert.throws(
    () => migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir, resume: true }),
    (e) => e.code === 'MIGRATION_ROW_CONFLICT',
  );
});

test('L 快照锁定：源在首次迁移后变化，--resume 必须拒绝', () => {
  const h = makeHome({ eventCount: 5, archiveCount: 0 });
  const tdb = path.join(h.root, 'l.sqlite');
  const adir = path.join(h.root, 'la');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  const stateFile = path.join(h.dshHome, 'whale-life', h.fp, 'state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.events.push({ id: 'late', at: 1_790_000_001_000, kind: 'observed', text: '后加的事件', seq: 99, data: {} });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  assert.throws(
    () => migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir, resume: true }),
    (e) => e.code === 'MIGRATE_RESUME_MISMATCH',
  );
});

test('M 归档篡改：verify 必须发现文件内容与库不一致', () => {
  const h = makeHome({ eventCount: 3, archiveCount: 1, perArchive: 4 });
  const tdb = path.join(h.root, 'm.sqlite');
  const adir = path.join(h.root, 'ma');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  const file = path.join(adir, 'arc-0.json');
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  payload.events[0].text = '被改过的归档正文';
  fs.writeFileSync(file, JSON.stringify(payload));
  const ver = verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  assert.equal(ver.ok, false);
  assert.ok(
    ver.problems.some((p) => ['ARCHIVE_DIGEST_MISMATCH', 'ARCHIVE_HASH_MISMATCH'].includes(p.code)),
    JSON.stringify(ver.problems),
  );
});

test('N 状态完整性：relations/dynamic/settings/checkpoint 都落到正确位置', () => {
  const h = makeHome({ eventCount: 3, archiveCount: 0 });
  const tdb = path.join(h.root, 'n.sqlite');
  const adir = path.join(h.root, 'na');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  const s = awaitDb(tdb);
  const get = (key) => s.prepare('SELECT value FROM runtime_state WHERE fp = ? AND key = ?').get(h.fp, key);
  assert.ok(get('relations'), 'relations 必须迁进 runtime_state');
  assert.deepEqual(JSON.parse(get('relations').value), { 2002: { name: '主人' } });
  assert.ok(get('dynamicMemory'), 'dynamic 必须迁成 dynamicMemory');
  assert.deepEqual(JSON.parse(get('dynamicMemory').value), { mood: 'ok' });
  assert.ok(get('checkpoint'), 'checkpoint 必须保留');
  const settings = s.prepare("SELECT value FROM meta WHERE fp = ? AND key = 'settings'").get(h.fp);
  assert.ok(settings, 'settings 的唯一权威在 meta');
  assert.equal(s.prepare("SELECT COUNT(*) c FROM runtime_state WHERE key = 'settings'").get().c, 0, 'runtime_state 不允许再有 settings');
  s.close();
});

test('O 失败报告：备份阶段异常也要生成报告，而不是只抛堆栈', () => {
  const h = makeHome({ eventCount: 3, archiveCount: 0 });
  const blocker = path.join(h.root, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const out = runMigration({
    home: h.home,
    dshHome: h.dshHome,
    dbPath: path.join(h.root, 'o.sqlite'),
    archivesDir: path.join(h.root, 'oa'),
    backupDir: blocker,
    reportDir: path.join(h.root, 'oreports'),
  });
  assert.equal(out.ok, false);
  const failedStep = out.steps.find((s) => s.status === 'failed');
  assert.ok(failedStep, '必须有失败阶段记录');
  assert.equal(failedStep.step, 'backup');
  assert.ok(fs.existsSync(out.jsonFile), '失败也要落报告文件');
});

test('P 中途中断：续跑补回缺失事件并重新完成', () => {
  const h = makeHome({ eventCount: 8, archiveCount: 0 });
  const tdb = path.join(h.root, 'p.sqlite');
  const adir = path.join(h.root, 'pa');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  const s = awaitDb(tdb);
  s.prepare("DELETE FROM events WHERE id IN ('e5','e6','e7')").run();
  s.prepare("DELETE FROM meta WHERE key = 'migration.completed_at'").run();
  s.close();
  const out = migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir, resume: true });
  assert.equal(out.ok, true);
  const ver = verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  assert.equal(ver.ok, true, JSON.stringify(ver.problems));
  assert.equal(ver.actual.events, 8);
});

test('Q 备份后源被改：备份与迁移不是同一份数据，必须阻断', () => {
  const h = makeHome({ eventCount: 6, archiveCount: 0 });
  const out = runMigration({
    home: h.home,
    dshHome: h.dshHome,
    dbPath: path.join(h.root, 'q.sqlite'),
    archivesDir: path.join(h.root, 'qa'),
    backupDir: path.join(h.root, 'qbackup'),
    reportDir: path.join(h.root, 'qreports'),
    hooks: {
      afterBackup: () => {
        const stateFile = path.join(h.dshHome, 'whale-life', h.fp, 'state.json');
        const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        state.events.push({ id: 'q-late', at: 1, kind: 'observed', text: '备份之后才出现的', seq: 99, data: {} });
        fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
      },
    },
  });
  assert.equal(out.ok, false);
  const failedStep = out.steps.find((s) => s.status === 'failed');
  assert.ok(failedStep);
  assert.equal(failedStep.error.code, 'SOURCE_CHANGED_MID_MIGRATION');
});

test('R 元数据不完整：删掉 source_manifest_digest 后续跑必须拒绝', () => {
  const h = makeHome({ eventCount: 4, archiveCount: 0 });
  const tdb = path.join(h.root, 'r.sqlite');
  const adir = path.join(h.root, 'ra');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  const s = awaitDb(tdb);
  s.prepare("DELETE FROM meta WHERE key = 'migration.source_manifest_digest'").run();
  s.close();
  assert.throws(
    () => migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir, resume: true }),
    (e) => e.code === 'MIGRATE_RESUME_META_INCOMPLETE' && e.detail.missing.includes('migration.source_manifest_digest'),
  );
});

test('S 类型敏感冲突：NULL 与空字符串不是同一个值', () => {
  const h = makeHome({ eventCount: 3, archiveCount: 0 });
  const stateFile = path.join(h.dshHome, 'whale-life', h.fp, 'state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.events[0].text = '';
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  const tdb = path.join(h.root, 's.sqlite');
  const adir = path.join(h.root, 'sa');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  const s = awaitDb(tdb);
  // title 是可空列：源里是 NULL，库里改成 '' —— 旧实现会把两者当成同一个值。
  s.prepare("UPDATE events SET title = '' WHERE id = 'e0'").run();
  s.close();
  assert.throws(
    () => migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir, resume: true }),
    (e) => e.code === 'MIGRATION_ROW_CONFLICT',
  );
});

test('T 清单被改：verify 必须发现 archive_items 与归档不一致', () => {
  const h = makeHome({ eventCount: 3, archiveCount: 1, perArchive: 3 });
  const tdb = path.join(h.root, 't.sqlite');
  const adir = path.join(h.root, 'ta2');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  const s = awaitDb(tdb);
  // 触发器禁止删除清单，这里改 hash —— 同样能让清单与文件对不上。
  // 清单有不可改触发器（Adapter 故意装的）；测试里先摘掉触发器，再改 hash。
  s.prepare('DROP TRIGGER IF EXISTS trg_archive_items_immutable').run();
  s.prepare("UPDATE archive_items SET event_hash = 'deadbeef' WHERE archive_name = 'arc-0.json' AND event_id = 'a0-0'").run();
  s.close();
  const ver = verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  assert.equal(ver.ok, false);
  assert.ok(
    ver.problems.some((p) => ['ARCHIVE_ITEMS_COUNT_MISMATCH', 'ARCHIVE_ITEMS_MISSING', 'ARCHIVE_ITEMS_HASH_MISMATCH'].includes(p.code)),
    JSON.stringify(ver.problems),
  );
});

test('U 单独备份：源有问题时必须拒绝，不能备份出半份数据', () => {
  const h = makeHome({ eventCount: 3, archiveCount: 0 });
  fs.writeFileSync(path.join(h.dshHome, 'whale-life', h.fp, 'state.json'), '{ broken');
  assert.throws(
    () => backup({ home: h.home, dshHome: h.dshHome, backupDir: path.join(h.root, 'ub') }),
    (e) => e.code === 'SOURCE_INVALID',
  );
});

test('V 真强杀：子进程迁移中途被杀，续跑后仍能完整迁移', async () => {
  const h = makeHome({ eventCount: 2500, archiveCount: 2, perArchive: 150 });
  const tdb = path.join(h.root, 'v.sqlite');
  const adir = path.join(h.root, 'va');
  const phase = path.join(h.root, 'phase.txt');
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const child = spawn(process.execPath, [path.join(here, 'sqlite-migrate-child.mjs'), h.home, h.dshHome, tdb, adir, 'fresh', phase], { stdio: 'ignore' });

  // 等子进程自己报告「事件事务已提交」（确定性时点，不再靠 sleep 猜）。
  const deadline = Date.now() + 60000;
  while (!fs.existsSync(phase) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  assert.ok(fs.existsSync(phase), '子进程没有到达 afterEventsCommit 阶段');
  child.kill('SIGKILL');

  // 必须等它真正退出：它没退出前还握着 WAL 锁，续跑会撞 SQLITE_BUSY。
  const exited = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  assert.equal(exited.signal, 'SIGKILL', '子进程应被 SIGKILL 杀掉：' + JSON.stringify(exited));

  let lastErr = null;
  for (let i = 0; i < 5; i++) {
    try {
      const resume = fs.existsSync(tdb);
      migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir, resume });
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    }
  }
  assert.equal(lastErr, null, lastErr && lastErr.message);
  const ver = verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  assert.equal(ver.ok, true, JSON.stringify(ver.problems));
  assert.equal(ver.actual.events, h.eventCount);
});

test('W 状态摘要：runtime_state 被改，verify 必须发现', () => {
  const h = makeHome({ eventCount: 3 });
  const tdb = path.join(h.root, 'w.sqlite');
  const adir = path.join(h.root, 'wa');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  assert.equal(verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir }).ok, true);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(tdb);
  db.prepare("UPDATE runtime_state SET value = ? WHERE key = 'checkpoint'").run(JSON.stringify({ tampered: true }));
  db.close();
  const ver = verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  assert.equal(ver.ok, false);
  assert.ok(ver.problems.some((p) => p.code === 'STATE_DIGEST_MISMATCH'), JSON.stringify(ver.problems));
});

test('X 损坏库：拒绝自动重建，也不能给它改名', () => {
  const h = makeHome({ eventCount: 2 });
  const tdb = path.join(h.root, 'x.sqlite');
  const adir = path.join(h.root, 'xa');
  // 造一个「有 SQLite 头但没有合法页结构」的文件：探针应判 corrupt，而不是改名重来。
  const junk = Buffer.alloc(4096);
  Buffer.from('SQLite format 3\0', 'binary').copy(junk, 0);
  for (let i = 16; i < junk.length; i++) junk[i] = (i * 37) & 0xff;
  fs.writeFileSync(tdb, junk);
  const before = fs.readFileSync(tdb);
  assert.throws(
    () => migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir, resume: true }),
    (e) => e.code === 'MIGRATE_TARGET_CORRUPT',
  );
  assert.ok(fs.existsSync(tdb), '损坏库必须原地保留');
  assert.deepEqual(fs.readFileSync(tdb), before, '损坏库内容不能被改动');
  assert.equal(fs.readdirSync(h.root).filter((n) => n.includes('x.sqlite.broken-')).length, 0, '不许出现 .broken-* 改名');
});

test('Y 空 schema 库：连同 WAL/SHM 一起隔离，再新建', () => {
  const h = makeHome({ eventCount: 4 });
  const tdb = path.join(h.root, 'y.sqlite');
  const adir = path.join(h.root, 'ya');
  const store = openStore({ file: tdb, fp: h.fp, archiveRoot: adir });
  store.close();
  fs.writeFileSync(tdb + '-wal', 'wal');
  fs.writeFileSync(tdb + '-shm', 'shm');
  const out = migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir, resume: true });
  assert.equal(out.ok, true);
  const moved = fs.readdirSync(h.root).filter((n) => n.includes('y.sqlite.broken-'));
  // 探测时 SQLite 自己会重放并清理这两份文件；这里能验的是「旧库没有被留下」。
  assert.ok(moved.length >= 1, '空库必须被隔离');
  assert.equal(fs.existsSync(tdb + '-wal'), false, '旧 WAL 不许留下');
  assert.equal(fs.existsSync(tdb + '-shm'), false, '旧 SHM 不许留下');
  assert.equal(verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir }).ok, true);
});

test('Z1 热区篡改正文：只改 text 不改 hash，verify 必须失败', () => {
  const h = makeHome({ eventCount: 4 });
  const tdb = path.join(h.root, 'z1.sqlite');
  const adir = path.join(h.root, 'z1a');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  assert.equal(verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir }).ok, true);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(tdb);
  const first = db.prepare('SELECT id FROM events LIMIT 1').get();
  db.prepare("UPDATE events SET text = '被篡改的正文（hash 没动）' WHERE id = ?").run(first.id);
  db.close();
  const ver = verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  assert.equal(ver.ok, false);
  assert.ok(ver.problems.some((p) => p.code === 'EVENT_STORED_HASH_MISMATCH' && p.eventId === first.id), JSON.stringify(ver.problems));
});

test('Z2 归档篡改正文：只改 archive_events.text，verify 必须失败', () => {
  const h = makeHome({ eventCount: 3, archiveCount: 1, perArchive: 2 });
  const tdb = path.join(h.root, 'z2.sqlite');
  const adir = path.join(h.root, 'z2a');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  assert.equal(verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir }).ok, true);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(tdb);
  const first = db.prepare('SELECT id FROM archive_events LIMIT 1').get();
  db.prepare("UPDATE archive_events SET text = '归档行被改了（hash 没动）' WHERE id = ?").run(first.id);
  db.close();
  const ver = verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  assert.equal(ver.ok, false);
  assert.ok(ver.problems.some((p) => p.code === 'ARCHIVE_EVENT_FIELD_MISMATCH' && p.eventId === first.id), JSON.stringify(ver.problems));
});

test('Z3 热区篡改 hash 字段：verify 必须失败', () => {
  const h = makeHome({ eventCount: 3 });
  const tdb = path.join(h.root, 'z3.sqlite');
  const adir = path.join(h.root, 'z3a');
  migrate({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(tdb);
  const first = db.prepare('SELECT id FROM events LIMIT 1').get();
  db.prepare("UPDATE events SET hash = 'deadbeef' WHERE id = ?").run(first.id);
  db.close();
  const ver = verify({ home: h.home, dshHome: h.dshHome, dbPath: tdb, archivesDir: adir });
  assert.equal(ver.ok, false);
  assert.ok(ver.problems.some((p) => p.code === 'EVENT_STORED_HASH_MISMATCH' && p.eventId === first.id), JSON.stringify(ver.problems));
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
fs.rmSync(H.root, { recursive: true, force: true });
if (failed.length) {
  console.error('失败：' + failed.map((f) => f.name).join('、'));
  process.exit(1);
}


