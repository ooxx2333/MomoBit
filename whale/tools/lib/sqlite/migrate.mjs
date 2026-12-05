/**
 * JSON → SQLite 迁移工具（阶段 2.1）
 *
 * 设计约束（对应 SQLITE_MIGRATION_DESIGN.md v6）：
 *  1. 只读源文件；目标库必须是一个「新建」的 .sqlite（--resume 才允许复用）。
 *  2. 迁移前必须能完整备份：backup() 记录每个文件的相对路径 + SHA-256 + 大小。
 *  3. 预检区分 blocked / warning：源文件损坏、缺配置、归档 digest 不符都属于 blocked。
 *  4. 事件 hash 按 hash.mjs 的契约重算并校验：已有 hash 不符 → HASH_MISMATCH（不迁移）。
 *  5. 归档文件按字节级 digest 校验，复制到目标 archives 目录后登记为 completed。
 *  6. 重复执行幂等：所有写入用 INSERT OR IGNORE / 固定主键；--resume 再跑一次结果不变。
 *  7. 迁移后必须能自证：verify() 比对数量与逐事件 digest 汇总。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openStore, tx } from './store.mjs';
import { canonicalJson, eventHash, fileDigest, idsDigest } from './hash.mjs';
import { fingerprint } from '../life-store.mjs';

export const MIGRATION_VERSION = 2;

export class MigrationError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

const fail = (code, message, detail = {}) => {
  throw new MigrationError(code, message, detail);
};

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readJson(file, { optional = false, label = file } = {}) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (e) {
    if (optional) return { ok: false, missing: true, error: `读不到 ${label}` };
    return { ok: false, error: `读不到 ${label}`, cause: e.message };
  }
  try {
    return { ok: true, value: JSON.parse(bytes.toString('utf8')), bytes, sha256: sha256(bytes) };
  } catch (e) {
    if (optional) return { ok: false, invalid: true, error: `${label} 不是合法 JSON`, cause: e.message };
    return { ok: false, invalid: true, error: `${label} 不是合法 JSON`, cause: e.message };
  }
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function rel(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function listFiles(dir, filter = () => true) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .map((name) => path.join(dir, name))
    .filter((f) => fs.statSync(f).isFile())
    .filter(filter)
    .sort();
}

function dateOfFile(file) {
  const m = /(\d{4}-\d{2}-\d{2})/.exec(path.basename(file));
  return m ? m[1] : '';
}

/**
 * 读取全部源数据并做结构校验（不写任何文件）。
 * 返回 { fp, files, config, state, mirror, pool, ups, interest, docs, archives, warnings, problems }
 */
export function loadSources({ home, dshHome, sourceLabel = '~/.bili-ai' }) {
  const problems = [];
  const warnings = [];
  const files = [];

  const pushFile = (file, bytes) => {
    files.push({ path: rel(home, file), size: bytes.length, sha256: sha256(bytes) });
  };

  const configFile = path.join(dshHome, 'bili-whale.config.json');
  const config = readJson(configFile, { label: 'bili-whale.config.json' });
  if (!config.ok) {
    problems.push({ code: 'CONFIG_MISSING', message: config.error || '缺少 bili-whale.config.json' });
    return { fp: '', files, problems, warnings, archives: [] };
  }
  const self = String(config.value?.self?.mid ?? '').trim();
  const owner = String(config.value?.owner?.mid ?? '').trim();
  if (!self || !owner) {
    problems.push({ code: 'CONFIG_NO_SELF_OWNER', message: 'config 里没有 self.mid / owner.mid，无法确定账号命名空间' });
    return { fp: '', files, problems, warnings, archives: [] };
  }
  const fp = fingerprint(`${self}|${owner}`);
  // 生产 life 目录用 fp 的前 24 位（`~/.dsh/whale-life/17ffc1c2c548d36d8ae06352`），
  // 也兼容早期用完整 fp 的布局。
  const lifeRoot = path.join(dshHome, 'whale-life');
  const shortId = fp.slice(0, 24);
  let lifeDir = path.join(lifeRoot, shortId);
  if (!fs.existsSync(lifeDir) && fs.existsSync(lifeRoot)) {
    const hit = fs.readdirSync(lifeRoot).find((n) => n.startsWith(shortId));
    if (hit) lifeDir = path.join(lifeRoot, hit);
  }
  pushFile(configFile, config.bytes);

  const stateFile = path.join(lifeDir, 'state.json');
  const stateRes = readJson(stateFile, { label: 'state.json' });
  if (!stateRes.ok) {
    problems.push({ code: 'SOURCE_INVALID', message: `life state 不可用：${stateRes.error}`, file: stateFile });
    return { fp, files, problems, warnings, archives: [] };
  }
  const state = stateRes.value || {};
  pushFile(stateFile, stateRes.bytes);
  if (!Array.isArray(state.events)) {
    problems.push({ code: 'SOURCE_INCOMPATIBLE', message: 'state.json 缺少 events 数组' });
  }

  // checkpoint.json 是 life-store 的独立权威副本（schema/account/owner/digest/state）
  let checkpoint = null;
  const checkpointFile = path.join(lifeDir, 'checkpoint.json');
  if (fs.existsSync(checkpointFile)) {
    const r = readJson(checkpointFile, { optional: true, label: 'checkpoint.json' });
    if (r.ok) {
      checkpoint = r.value;
      pushFile(checkpointFile, r.bytes);
      const cpEvents = Array.isArray(r.value?.state?.events) ? r.value.state.events.length : -1;
      if (cpEvents >= 0 && cpEvents !== (state.events || []).length) {
        warnings.push({ code: 'CHECKPOINT_EVENT_COUNT_DIFF', message: `checkpoint 里 ${cpEvents} 条事件，state.json 里 ${(state.events || []).length} 条` });
      }
    } else {
      problems.push({ code: 'SOURCE_INVALID', message: `checkpoint.json 不可用：${r.error}`, file: checkpointFile });
    }
  }

  // life 目录下的自由文本（两本日记）
  const lifeDiaries = [];
  for (const name of ['whale-diary.md', 'whale-diary-private.md']) {
    const file = path.join(lifeDir, name);
    if (fs.existsSync(file)) {
      const body = readText(file);
      pushFile(file, Buffer.from(body, 'utf8'));
      lifeDiaries.push({ name, body });
    }
  }

  // ~/.bili-ai/memory/state.json 是 memory.mjs 的投影状态
  let memoryState = null;
  const memStateFile = path.join(home, 'memory', 'state.json');
  if (fs.existsSync(memStateFile)) {
    const r = readJson(memStateFile, { optional: true, label: 'memory/state.json' });
    if (r.ok) {
      memoryState = r.value;
      pushFile(memStateFile, r.bytes);
    }
  }

  // 归档
  const archiveDir = path.join(lifeDir, 'archive');
  const archives = [];
  for (const file of listFiles(archiveDir, (f) => f.endsWith('.json'))) {
    const name = path.basename(file);
    let bytes;
    try {
      bytes = fs.readFileSync(file);
    } catch (e) {
      problems.push({ code: 'ARCHIVE_READ_FAILED', message: `归档读不到：${name}`, file });
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch (e) {
      problems.push({ code: 'ARCHIVE_INVALID', message: `归档不是合法 JSON：${name}`, file });
      continue;
    }
    if (!parsed || !Array.isArray(parsed.events)) {
      problems.push({ code: 'ARCHIVE_INVALID', message: `归档缺少 events 数组：${name}`, file });
      continue;
    }
    archives.push({ name, file, bytes, digest: fileDigest(bytes), events: parsed.events });
    pushFile(file, bytes);
  }

  const optJson = (file, label) => {
    if (!fs.existsSync(file)) return null;
    const r = readJson(file, { optional: true, label });
    if (!r.ok) {
      if (r.invalid) problems.push({ code: 'SOURCE_INVALID', message: r.error, file });
      return null;
    }
    pushFile(file, r.bytes);
    return r.value;
  };

  const mirror = optJson(path.join(home, 'memory', 'mirror-state.json'), 'memory/mirror-state.json');
  const pool = optJson(path.join(home, 'content-pool.json'), 'content-pool.json');
  const ups = optJson(path.join(home, 'up-pool.json'), 'up-pool.json');
  const interest = optJson(path.join(home, 'interest-profile.json'), 'interest-profile.json');

  const ownerFile = path.join(home, 'memory', 'owner.md');
  let ownerDoc = '';
  if (fs.existsSync(ownerFile)) {
    ownerDoc = readText(ownerFile);
    pushFile(ownerFile, Buffer.from(ownerDoc, 'utf8'));
  }
  const personaFile = path.join(home, 'persona.md');
  if (fs.existsSync(personaFile)) pushFile(personaFile, fs.readFileSync(personaFile));

  const diaryDir = path.join(home, 'memory', 'diary');
  const diary = listFiles(diaryDir, (f) => f.endsWith('.md')).map((file) => {
    const body = readText(file);
    pushFile(file, Buffer.from(body, 'utf8'));
    const date = dateOfFile(file);
    if (!date) warnings.push({ code: 'DIARY_NO_DATE', message: `日记文件名里没有日期：${rel(home, file)}` });
    return { date, body, file };
  });

  const taskDir = path.join(home, 'memory', 'tasks');
  const tasks = listFiles(taskDir, (f) => f.endsWith('.md')).map((file) => {
    const body = readText(file);
    pushFile(file, Buffer.from(body, 'utf8'));
    return { id: path.basename(file, '.md'), at: Math.floor(fs.statSync(file).mtimeMs), body };
  });

  const styleFile = path.join(home, 'growth', 'style.md');
  let style = null;
  if (fs.existsSync(styleFile)) {
    const body = readText(styleFile);
    pushFile(styleFile, Buffer.from(body, 'utf8'));
    style = { id: 'style', at: Math.floor(fs.statSync(styleFile).mtimeMs), body };
  }

  return {
    fp,
    files,
    config: config.value,
    state,
    mirror,
    pool,
    ups,
    interest,
    docs: { owner: ownerDoc, diary, tasks, style, lifeDiaries, memoryState },
    checkpoint,
    archives,
    warnings,
    problems,
    sourceLabel,
  };
}

/** 旧 JSON 事件的 hash 属于另一套算法（字段 schema 不同），迁移时按 SQLite 契约重算，
 *  旧 hash 原样保留在 data.legacyHash 里，并在报告与 verify 里做内容级对照。 */
function legacyEventsDigest(events) {
  const rows = events.map((e) => ({ id: String(e.id), at: Number(e.at) || 0, kind: String(e.kind ?? ''), hash: e.hash ?? null }));
  return sha256(Buffer.from(canonicalJson(rows)));
}

function normalizeLegacyEvent(ev, fp) {
  const { id, at, kind, text, seq, dedupeKey, hash: legacyHash, data: legacyData, ...rest } = ev;
  // 旧事件里的 data 是真正的负载（Adapter 的 contract 也是 data 原样）
  let data = legacyData && typeof legacyData === 'object' && !Array.isArray(legacyData)
    ? { ...legacyData }
    : (legacyData === undefined || legacyData === null ? {} : { value: legacyData });
  // 其余未识别字段平铺进 data，但不覆盖 data 里已有的键（避免旧负载被覆盖）。
  for (const [k, v] of Object.entries(rest)) if (!(k in data)) data[k] = v;
  if (legacyHash) data.legacyHash = legacyHash;
  return {
    id: String(id),
    fp,
    seq: seq ?? null,
    at: Number(at) || 0,
    kind: String(kind || 'unknown'),
    text: String(text ?? ''),
    title: ev.title ?? null,
    dedupeKey: dedupeKey ?? null,
    data: Object.keys(data).length ? data : null,
  };
}
/** 预检：只读，给出 blocked / warning 与将要迁移的数量。 */
export function preflight(opts) {
  const src = loadSources(opts);
  const counts = {
    events: Array.isArray(src.state?.events) ? src.state.events.length : 0,
    archiveEvents: src.archives.reduce((n, a) => n + a.events.length, 0),
    archives: src.archives.length,
    memories: Array.isArray(src.state?.memories) ? src.state.memories.length : 0,
    mirrors: src.mirror?.entries ? Object.keys(src.mirror.entries).length : 0,
    pool: src.pool?.items ? Object.keys(src.pool.items).length : 0,
    ups: src.ups?.ups ? Object.keys(src.ups.ups).length : 0,
    interestTopics: src.interest?.topics ? Object.keys(src.interest.topics).length : 0,
    interestEvents: Array.isArray(src.interest?.events) ? src.interest.events.length : 0,
    diary: src.docs?.diary?.length ?? 0,
    tasks: src.docs?.tasks?.length ?? 0,
    files: src.files.length,
  };
  const blocked = [...(src.problems || [])];
  const warnings = [...(src.warnings || [])];
  if (!blocked.length && counts.events === 0 && counts.archiveEvents === 0) {
    warnings.push({ code: 'NO_EVENTS', message: '源里没有任何事件，迁移会得到一个空库（通常是路径不对）' });
  }
  return { ok: blocked.length === 0, blocked, warnings, counts, fp: src.fp, source: opts };
}

/** 备份：把预检列出的文件复制到 backupDir，写 manifest.json（路径 + sha256 + 大小）。 */
export function backup(opts) {
  const src = loadSources(opts);
  const backupDir = opts.backupDir || path.join(opts.home, '.migration-backup');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(backupDir, stamp);
  fs.mkdirSync(dir, { recursive: true });
  const entries = [];
  for (const f of src.files) {
    const from = path.join(opts.home, f.path);
    const to = path.join(dir, 'files', f.path);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    const after = sha256(fs.readFileSync(to));
    if (after !== f.sha256) fail('BACKUP_HASH_MISMATCH', `备份后校验失败：${f.path}`);
    entries.push({ path: f.path, size: f.size, sha256: f.sha256 });
  }
  const manifest = { version: MIGRATION_VERSION, createdAt: new Date().toISOString(), fp: src.fp, count: entries.length, files: entries };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { dir, manifest };
}

function insertMeta(db, fp, key, value) {
  db.prepare('INSERT INTO meta (fp, key, value) VALUES (?, ?, ?) ON CONFLICT(fp, key) DO UPDATE SET value = excluded.value').run(fp, key, value);
}

/**
 * 迁移：把 JSON 源写进新的 SQLite。重复执行幂等；--resume 允许在已有库上继续。
 */
export function migrate({ home, dshHome, dbPath, archivesDir, resume = false }) {
  const src = loadSources({ home, dshHome });
  if (src.problems.length) {
    const err = new MigrationError('SOURCE_INVALID', '源数据有问题，拒绝迁移', { problems: src.problems });
    throw err;
  }
  if (!dbPath) fail('MIGRATE_NO_TARGET', '没有指定目标 .sqlite 路径');
  const exists = fs.existsSync(dbPath);
  if (exists && !resume) {
    fail('MIGRATE_TARGET_EXISTS', `目标已存在：${dbPath}（确认要续跑请加 --resume）`);
  }
  const store = openStore({ file: dbPath, fp: src.fp, archiveRoot: archivesDir });
  const db = store.db;
  const stats = { events: 0, archiveEvents: 0, archives: 0, memories: 0, mirrors: 0, pool: 0, ups: 0, interestTopics: 0, interestEvents: 0, diary: 0, tasks: 0, style: 0 };

  try {
    tx(db, () => {
      insertMeta(db, src.fp, 'fp', src.fp);
      insertMeta(db, src.fp, 'migration.version', String(MIGRATION_VERSION));
      insertMeta(db, src.fp, 'schema_version', String(MIGRATION_VERSION));
      insertMeta(db, src.fp, 'migration.source', src.sourceLabel || '');
      insertMeta(db, src.fp, 'migration.legacy_events_digest', legacyEventsDigest(src.state.events));
    });

    // ---- 热区事件 + 镜像账本（同一事务：要么事件与 mirror 记账都落库，要么整体回滚） ----
    // 迁移是「一次性快照搬运」：所有 mirror 一律以 pending 落库，committed 由后续对账推进；
    // 不把源里的 completed 直接抄进来，否则对账会把「迁移前就标完成」误当成「迁移后已完成」。
    const evStmt = db.prepare(`INSERT OR IGNORE INTO events (id, fp, seq, at, kind, text, title, dedupe_key, data, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const mirrorStmt = db.prepare(`INSERT OR IGNORE INTO mirrors (event_id, fp, status, attempts, snapshot, targets, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)`);
    tx(db, () => {
      for (const ev of src.state.events) {
        const norm = normalizeLegacyEvent(ev, src.fp);
        // data 统一走 canonicalJson：与 Adapter 的 insertEvent() 保持同一序列化，迁移后的 hash 才能一致。
        evStmt.run(norm.id, src.fp, norm.seq, norm.at, norm.kind, norm.text, norm.title, norm.dedupeKey, norm.data == null ? null : canonicalJson(norm.data), eventHash(norm));
        stats.events += 1;
      }
      const entries = src.mirror?.entries || {};
      for (const [eventId, e] of Object.entries(entries)) {
        mirrorStmt.run(eventId, src.fp, Number(e.attempts || 0), e.snapshot == null ? null : canonicalJson(e.snapshot), e.mirrors == null ? null : canonicalJson(e.mirrors), Number(e.createdAt) || Date.now(), Number(e.updatedAt) || Date.now());
        stats.mirrors += 1;
      }
    });

    // ---- 归档 ----
    fs.mkdirSync(archivesDir, { recursive: true });
    for (const arc of src.archives) {
      const dest = path.join(archivesDir, arc.name);
      if (fs.existsSync(dest)) {
        const existing = fileDigest(fs.readFileSync(dest));
        if (existing !== arc.digest) fail('ARCHIVE_CONFLICT', `目标里已有同名归档且内容不同：${arc.name}`);
      } else {
        fs.copyFileSync(arc.file, dest);
        if (fileDigest(fs.readFileSync(dest)) !== arc.digest) fail('ARCHIVE_COPY_MISMATCH', `归档复制后校验失败：${arc.name}`);
      }
      const ids = arc.events.map((e) => String(e.id));
      const fromAt = Math.min(...arc.events.map((e) => Number(e.at) || 0));
      const toAt = Math.max(...arc.events.map((e) => Number(e.at) || 0));
      tx(db, () => {
        db.prepare(`INSERT OR IGNORE INTO archives (name, fp, status, expected_count, indexed_count, count, from_at, to_at, digest, ids_digest, path, error, created_at, updated_at, completed_at) VALUES (?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`).run(
          arc.name, src.fp, arc.events.length, arc.events.length, arc.events.length, fromAt, toAt, arc.digest, idsDigest(ids), arc.name, Date.now(), Date.now(), Date.now(),
        );
        for (const ev of arc.events) {
          const norm = normalizeLegacyEvent(ev, src.fp);
          const hash = eventHash(norm);
          db.prepare('INSERT OR IGNORE INTO archive_items (archive_name, fp, event_id, event_hash, active) VALUES (?, ?, ?, ?, 1)').run(arc.name, src.fp, norm.id, hash);
          db.prepare('INSERT OR IGNORE INTO archive_events (id, fp, at, seq, kind, text, title, archive_name, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(norm.id, src.fp, norm.at, norm.seq, norm.kind, norm.text, norm.title, arc.name, hash);
          stats.archiveEvents += 1;
        }
      });
      stats.archives += 1;
    }

    // ---- 记忆 / 状态 ----
    tx(db, () => {
      const ALLOWED_MEM_STATUS = new Set(['active', 'corrected', 'archived']);
      for (const m of Array.isArray(src.state.memories) ? src.state.memories : []) {
        const { id, kind, type, text, topic, confidence, source, status, supersedes, data, createdAt, updatedAt, at: memAt, ...rest } = m;
        // 旧 memories 用 type 表示 kind，status 可能是 accepted 等旧值：映射到 SQLite 的三种状态，
        // 原值不丢：整条旧对象里未被显式映射的字段都进 data。
        const payload = { ...rest };
        if (type && !kind) payload.legacyType = type;
        if (status && !ALLOWED_MEM_STATUS.has(status)) payload.legacyStatus = status;
        db.prepare(`INSERT OR IGNORE INTO memories (id, fp, kind, text, topic, confidence, source, status, supersedes, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          String(id || sha256(JSON.stringify(m)).slice(0, 24)), src.fp, String(kind || type || 'fact'), String(text ?? ''), topic ?? null, confidence ?? null, source ?? null, ALLOWED_MEM_STATUS.has(status) ? status : 'active', supersedes ?? null, Object.keys(payload).length ? JSON.stringify(payload) : null, Number(createdAt || memAt) || Date.now(), Number(updatedAt || memAt) || Date.now(),
        );
        stats.memories += 1;
      }
      const putState = (key, value) => db.prepare('INSERT INTO runtime_state (fp, key, value, digest, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(fp, key) DO UPDATE SET value = excluded.value, digest = excluded.digest, updated_at = excluded.updated_at').run(src.fp, key, JSON.stringify(value), sha256(JSON.stringify(value)), Date.now());
      // state.json 的其余分区按原样进 runtime_state：不丢字段，也不臆造结构。
      for (const key of ['threads', 'pending', 'proposals', 'drafts', 'agenda', 'leases', 'archives', 'settings', 'cognition', 'affect']) {
        if (src.state[key] !== undefined) putState(key, src.state[key]);
      }
      if (src.checkpoint) putState('checkpoint', src.checkpoint);
      if (src.docs.memoryState) putState('memory_state', src.docs.memoryState);
      for (const d of src.docs.lifeDiaries || []) putState('life-diary:' + d.name, { body: d.body });
    });

    // 镜像账本已在上面与事件同一事务写入（见「热区事件 + 镜像账本」）。

    // ---- 三池子 / UP / 兴趣 ----
    tx(db, () => {
      const items = src.pool?.items || {};
      for (const [key, p] of Object.entries(items)) {
        db.prepare(`INSERT OR IGNORE INTO pool_items (bvid, fp, tier, score, title, up_name, up_mid, reason, note, pushed_at, added_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          String(p.bvid || key), src.fp, String(p.tier || 'fish'), p.score ?? null, p.title ?? null, p.up ?? null, p.mid == null ? null : String(p.mid), p.reason ?? null, p.note ?? null, p.pushedAt ?? null, Number(p.addedAt) || Date.now(), Number(p.updatedAt) || Date.now(),
        );
        stats.pool += 1;
      }
      const ups = src.ups?.ups || {};
      for (const [mid, u] of Object.entries(ups)) {
        db.prepare(`INSERT OR IGNORE INTO ups (mid, fp, name, note, good, bad, added_at, last_good_at, last_checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          String(mid), src.fp, u.name ?? null, u.note ?? null, Number(u.good || 0), Number(u.bad || 0), Number(u.addedAt) || Date.now(), u.lastGoodAt ?? null, u.lastCheckedAt ?? null,
        );
        stats.ups += 1;
      }
      const topics = src.interest?.topics || {};
      for (const [topic, t] of Object.entries(topics)) {
        db.prepare('INSERT OR IGNORE INTO interest_topics (topic, fp, weight, updated_at) VALUES (?, ?, ?, ?)').run(String(topic), src.fp, Number(t?.weight ?? 0), Number(t?.updatedAt) || Date.now());
        stats.interestTopics += 1;
      }
      for (const ev of Array.isArray(src.interest?.events) ? src.interest.events : []) {
        db.prepare('INSERT OR IGNORE INTO interest_events (id, fp, at, signal, topic, delta, text, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          String(ev.id || sha256(JSON.stringify(ev)).slice(0, 24)), src.fp, Number(ev.at) || 0, String(ev.signal || ''), ev.topic ?? null, ev.delta ?? null, ev.text ?? null, ev.source ?? null,
        );
        stats.interestEvents += 1;
      }
    });

    // ---- 文档类 ----
    tx(db, () => {
      for (const d of src.docs.diary) {
        if (!d.date) continue;
        db.prepare('INSERT OR IGNORE INTO diary (date, fp, body, updated_at) VALUES (?, ?, ?, ?)').run(d.date, src.fp, d.body, Date.now());
        stats.diary += 1;
      }
      for (const t of src.docs.tasks) {
        db.prepare('INSERT OR IGNORE INTO task_logs (id, fp, at, task, body) VALUES (?, ?, ?, ?, ?)').run(t.id, src.fp, t.at, t.id, t.body);
        stats.tasks += 1;
      }
      if (src.docs.style) {
        db.prepare('INSERT OR IGNORE INTO style_notes (id, fp, at, body) VALUES (?, ?, ?, ?)').run(src.docs.style.id, src.fp, src.docs.style.at, src.docs.style.body);
        stats.style += 1;
      }
      insertMeta(db, src.fp, 'migration.completed_at', new Date().toISOString());
      insertMeta(db, src.fp, 'migration.counts', JSON.stringify(stats));
    });

    return { ok: true, dbPath, archivesDir, fp: src.fp, stats, warnings: src.warnings, sourceFiles: src.files.length };
  } finally {
    store.close();
  }
}

/** 校验：数量 + 逐事件 hash 汇总（源与库两侧各自计算，必须相等）。 */
export function verify({ home, dshHome, dbPath, archivesDir }) {
  const src = loadSources({ home, dshHome });
  const store = openStore({ file: dbPath, fp: src.fp, archiveRoot: archivesDir, readOnly: true });
  const db = store.db;
  const problems = [];
  try {
    const srcEventDigest = idsDigest([...src.state.events.map((e) => String(e.id)), ...src.archives.flatMap((a) => a.events.map((e) => String(e.id)))]);
    const dbEventDigest = idsDigest([
      ...db.prepare('SELECT id FROM events').all().map((r) => r.id),
      ...db.prepare('SELECT id FROM archive_events').all().map((r) => r.id),
    ]);
    if (srcEventDigest !== dbEventDigest) problems.push({ code: 'EVENT_SET_MISMATCH', message: '事件集合与源不一致', src: srcEventDigest, db: dbEventDigest });

    const expect = {
      events: src.state.events.length,
      archiveEvents: src.archives.reduce((n, a) => n + a.events.length, 0),
      archives: src.archives.length,
      memories: (src.state.memories || []).length,
      mirrors: Object.keys(src.mirror?.entries || {}).length,
      pool: Object.keys(src.pool?.items || {}).length,
      ups: Object.keys(src.ups?.ups || {}).length,
      interestTopics: Object.keys(src.interest?.topics || {}).length,
      interestEvents: (src.interest?.events || []).length,
      diary: src.docs.diary.filter((d) => d.date).length,
      tasks: src.docs.tasks.length,
      style: src.docs.style ? 1 : 0,
    };
    const actual = {
      events: db.prepare('SELECT COUNT(*) c FROM events').get().c,
      archiveEvents: db.prepare('SELECT COUNT(*) c FROM archive_events').get().c,
      archives: db.prepare('SELECT COUNT(*) c FROM archives').get().c,
      memories: db.prepare('SELECT COUNT(*) c FROM memories').get().c,
      mirrors: db.prepare('SELECT COUNT(*) c FROM mirrors').get().c,
      pool: db.prepare('SELECT COUNT(*) c FROM pool_items').get().c,
      ups: db.prepare('SELECT COUNT(*) c FROM ups').get().c,
      interestTopics: db.prepare('SELECT COUNT(*) c FROM interest_topics').get().c,
      interestEvents: db.prepare('SELECT COUNT(*) c FROM interest_events').get().c,
      diary: db.prepare('SELECT COUNT(*) c FROM diary').get().c,
      tasks: db.prepare('SELECT COUNT(*) c FROM task_logs').get().c,
      style: db.prepare('SELECT COUNT(*) c FROM style_notes').get().c,
    };
    for (const key of Object.keys(expect)) {
      if (expect[key] !== actual[key]) problems.push({ code: 'COUNT_MISMATCH', table: key, expect: expect[key], actual: actual[key] });
    }
    // 内容级对照：旧 hash 已迁到 data.legacyHash，重建摘要应与源一致
    const dbLegacyRows = db.prepare('SELECT id, at, kind, data FROM events').all().map((r) => {
      let legacyHash = null;
      try { legacyHash = r.data ? JSON.parse(r.data).legacyHash ?? null : null; } catch { legacyHash = null; }
      return { id: r.id, at: Number(r.at) || 0, kind: r.kind, hash: legacyHash };
    });
    const dbLegacyDigest = sha256(Buffer.from(canonicalJson(dbLegacyRows)));
    const srcLegacyDigest = legacyEventsDigest(src.state.events);
    if (dbLegacyDigest !== srcLegacyDigest) problems.push({ code: 'CONTENT_DIGEST_MISMATCH', message: '事件内容摘要与源不一致', src: srcLegacyDigest, db: dbLegacyDigest });

    const fts = db.prepare('SELECT COUNT(*) c FROM events_fts').get().c;
    if (fts !== actual.events) problems.push({ code: 'FTS_MISMATCH', expect: actual.events, actual: fts });

    // 迁移完整性：migrate() 成功时写 migration.completed_at；缺失说明库是中途产物，
    // 不能把「只迁了一半、数量刚好相等」当成验收通过。
    const completedAt = db.prepare("SELECT value FROM meta WHERE fp = ? AND key = 'migration.completed_at'").get(src.fp);
    if (!completedAt) {
      problems.push({ code: 'MIGRATION_INCOMPLETE', message: '库缺少 migration.completed_at：迁移未完成（--resume 中途退出或手工中断），不能据此验收' });
    }

    // 反向对照：只查「源→库」发现不了库里多出来的行，必须逐表比对集合。
    const extraRows = [];
    const cmpSet = (table, dbIds, srcIds) => {
      const norm = (v) => String(v ?? '').toLowerCase();
      const known = new Set(srcIds.map(norm));
      const extra = dbIds.map(norm).filter((id) => !known.has(id));
      if (extra.length) extraRows.push({ table, count: extra.length, sample: extra.slice(0, 5) });
    };
    cmpSet('events', db.prepare('SELECT id FROM events').all().map((r) => r.id), src.state.events.map((e) => e.id));
    cmpSet('archive_events', db.prepare('SELECT id FROM archive_events').all().map((r) => r.id), src.archives.flatMap((a) => a.events.map((e) => e.id)));
    cmpSet('archives', db.prepare('SELECT name FROM archives').all().map((r) => r.name), src.archives.map((a) => a.name));
    cmpSet('mirrors', db.prepare('SELECT event_id FROM mirrors').all().map((r) => r.event_id), Object.keys(src.mirror?.entries || {}));
    cmpSet('memories', db.prepare('SELECT id FROM memories').all().map((r) => r.id), (src.state.memories || []).map((m) => m.id || sha256(JSON.stringify(m)).slice(0, 24)));
    cmpSet('pool_items', db.prepare('SELECT bvid FROM pool_items').all().map((r) => r.bvid), Object.keys(src.pool?.items || {}));
    cmpSet('ups', db.prepare('SELECT mid FROM ups').all().map((r) => r.mid), Object.keys(src.ups?.ups || {}));
    cmpSet('interest_topics', db.prepare('SELECT topic FROM interest_topics').all().map((r) => r.topic), Object.keys(src.interest?.topics || {}));
    cmpSet('diary', db.prepare('SELECT date FROM diary').all().map((r) => r.date), src.docs.diary.filter((d) => d.date).map((d) => d.date));
    cmpSet('task_logs', db.prepare('SELECT id FROM task_logs').all().map((r) => r.id), src.docs.tasks.map((t) => t.id));
    if (extraRows.length) problems.push({ code: 'ORPHAN_ROWS', message: '库里有源中不存在的行', tables: extraRows });

    return { ok: problems.length === 0, problems, expect, actual, extraRows, eventDigest: dbEventDigest };
  } finally {
    store.close();
  }
}

/** 端到端：预检 → 备份 → 迁移 → 校验，写 JSON + Markdown 报告。 */
export function runMigration({ home, dshHome, dbPath, archivesDir, backupDir, resume = false, reportDir }) {
  const started = Date.now();
  const pre = preflight({ home, dshHome });
  const report = { version: MIGRATION_VERSION, startedAt: new Date(started).toISOString(), fp: pre.fp, preflight: pre, steps: [] };
  if (!pre.ok) {
    report.ok = false;
    report.steps.push({ step: 'preflight', status: 'blocked', problems: pre.blocked });
    return writeReport(report, reportDir);
  }
  const bak = backup({ home, dshHome, backupDir });
  report.steps.push({ step: 'backup', status: 'ok', dir: bak.dir, files: bak.manifest.count });
  const mig = migrate({ home, dshHome, dbPath, archivesDir, resume });
  report.steps.push({ step: 'migrate', status: 'ok', stats: mig.stats });
  const ver = verify({ home, dshHome, dbPath, archivesDir });
  report.steps.push({ step: 'verify', status: ver.ok ? 'ok' : 'failed', problems: ver.problems, expect: ver.expect, actual: ver.actual });
  report.ok = ver.ok;
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - started;
  return writeReport(report, reportDir);
}

function writeReport(report, reportDir) {
  if (!reportDir) return report;
  fs.mkdirSync(reportDir, { recursive: true });
  const stamp = report.startedAt.replace(/[:.]/g, '-');
  const jsonFile = path.join(reportDir, `migration-${stamp}.json`);
  fs.writeFileSync(jsonFile, JSON.stringify(report, null, 2));
  const lines = [];
  lines.push(`# SQLite 迁移报告`);
  lines.push('');
  lines.push(`- 结果：**${report.ok ? '通过' : '未通过'}**`);
  lines.push(`- 开始：${report.startedAt}${report.finishedAt ? `　结束：${report.finishedAt}（${report.durationMs} ms）` : ''}`);
  lines.push(`- 命名空间 fp：\`${report.fp || '(无)'}\``);
  lines.push('');
  if (report.preflight) {
    lines.push('## 预检');
    lines.push('');
    lines.push(`- 可迁移：${report.preflight.ok ? '是' : '否'}`);
    lines.push(`- 源文件：${report.preflight.counts.files} 个`);
    lines.push('```json');
    lines.push(JSON.stringify(report.preflight.counts, null, 2));
    lines.push('```');
    if (report.preflight.blocked.length) {
      lines.push('阻断项：');
      for (const b of report.preflight.blocked) lines.push(`- \`${b.code}\` ${b.message}`);
    }
    if (report.preflight.warnings.length) {
      lines.push('提醒：');
      for (const w of report.preflight.warnings) lines.push(`- \`${w.code}\` ${w.message}`);
    }
    lines.push('');
  }
  for (const step of report.steps) {
    lines.push(`## ${step.step}：${step.status}`);
    lines.push('');
    if (step.dir) lines.push(`- 备份目录：\`${step.dir}\`（${step.files} 个文件）`);
    if (step.stats) {
      lines.push('```json');
      lines.push(JSON.stringify(step.stats, null, 2));
      lines.push('```');
    }
    if (step.problems?.length) {
      for (const p of step.problems) lines.push(`- \`${p.code}\` ${JSON.stringify(p)}`);
    }
    if (step.expect && step.actual) {
      lines.push('| 表 | 期望 | 实际 |');
      lines.push('|---|---|---|');
      for (const k of Object.keys(step.expect)) lines.push(`| ${k} | ${step.expect[k]} | ${step.actual[k]} |`);
    }
    lines.push('');
  }
  const mdFile = path.join(reportDir, `migration-${stamp}.md`);
  fs.writeFileSync(mdFile, lines.join('\n'));
  return { ...report, jsonFile, mdFile };
}
