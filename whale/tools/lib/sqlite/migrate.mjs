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
import { createHash, randomUUID } from 'node:crypto';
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

/**
 * 迁移写入：主键不存在就插入；存在则逐列比对，完全一致才视为幂等成功，
 * 不一致抛 MIGRATION_ROW_CONFLICT（--resume 不允许把两次快照混进同一个库）。
 * 这是对 `INSERT OR IGNORE` 的直接替代：后者会把「同主键不同内容」静默吞掉。
 */
function upsertChecked(db, { table, key, values, label = table }) {
  const keyCols = Object.keys(key);
  const row = db.prepare(`SELECT * FROM ${table} WHERE ${keyCols.map((c) => `${c} = ?`).join(' AND ')}`).get(...keyCols.map((c) => key[c]));
  // 类型敏感比较：NULL 只等于 NULL，数字按数值、JSON 按 canonical、其余按原样字符串。
  // 以前把 NULL 和 '' 视为相同，会让「没记录」和「明确记录空值」互相顶掉。
  const same = (a, b) => {
    const aNull = a === null || a === undefined;
    const bNull = b === null || b === undefined;
    if (aNull || bNull) return aNull && bNull;
    if (typeof a === 'number' && typeof b === 'number') return a === b;
    const as = String(a); const bs = String(b);
    if (as === bs) return true;
    if (/^-?\d+(\.\d+)?$/.test(as) && /^-?\d+(\.\d+)?$/.test(bs)) return Number(as) === Number(bs);
    return false;
  };
  if (!row) {
    const all = { ...key, ...values };
    const cols = Object.keys(all);
    db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => all[c]));
    return 'inserted';
  }
  const diff = Object.keys(values).filter((c) => !same(row[c], values[c]));
  if (diff.length) {
    throw new MigrationError('MIGRATION_ROW_CONFLICT', `${label} 主键已存在但内容不同：${JSON.stringify(key)}（列 ${diff.join('/')}）`, { table, key, fields: diff });
  }
  return 'unchanged';
}

/** state.json 已知分区的目标位置：settings 的唯一权威在 meta，其余进 runtime_state。 */
const STATE_FIELDS = {
  threads: 'threads',
  pending: 'pending',
  proposals: 'proposals',
  drafts: 'drafts',
  agenda: 'agenda',
  leases: 'leases',
  archives: 'archives',
  cognition: 'cognition',
  affect: 'affect',
  relations: 'relations',
  dynamic: 'dynamicMemory',
  sessionBoundary: 'sessionBoundary',
};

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
  // 只认两种确切名字：完整 fp 或 fp 前 24 位。以前用 startsWith 匹配，
  // 多个账号的目录同前缀时可能挑到别人的 life 目录。
  let lifeDir = path.join(lifeRoot, shortId);
  if (!fs.existsSync(lifeDir)) {
    const full = path.join(lifeRoot, fp);
    if (fs.existsSync(full)) lifeDir = full;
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
    const r = readJson(memStateFile, { label: 'memory/state.json' });
    if (r.ok) {
      memoryState = r.value;
      pushFile(memStateFile, r.bytes);
    } else {
      // 投影坏了不能默默跳过：它里面有最近任务与情绪，缺了就是迁不全。
      problems.push({ code: 'SOURCE_INVALID', message: `memory/state.json 不可用：${r.error}`, file: memStateFile });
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

  // 阶段 2 设计约定要备份的「记忆视图」文件：它们不参与 SQLite 迁移，但必须在备份里，
  // 否则回滚时 memory/ 下只剩一半文件。
  for (const name of ['identity.md', 'state.md', 'index.md']) {
    const file = path.join(home, 'memory', name);
    if (fs.existsSync(file)) pushFile(file, fs.readFileSync(file));
  }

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
/** 迁移时写进库里的状态分区快照（与 migrate() 的写入规则一一对应）。 */
function stateSnapshotOf(src) {
  const st = src.state || {};
  const runtime = {};
  for (const [srcKey, dstKey] of Object.entries(STATE_FIELDS)) {
    if (st[srcKey] !== undefined) runtime[dstKey] = st[srcKey];
  }
  const knownKeys = new Set([...Object.keys(STATE_FIELDS), 'settings', 'events', 'memories']);
  for (const [k, v] of Object.entries(st)) {
    if (!knownKeys.has(k)) runtime['extras:' + k] = v;
  }
  if (src.checkpoint) runtime.checkpoint = src.checkpoint;
  if (src.docs.memoryState) runtime.memory_state = src.docs.memoryState;
  for (const d of src.docs.lifeDiaries || []) runtime['life-diary:' + d.name] = { body: d.body };
  return { runtime, settings: st.settings === undefined ? null : st.settings };
}

/** 把 events 表的一行重建回事件对象（verify 用它在数据库侧重算 hash）。 */
function eventFromRow(row) {
  let data = null;
  if (row.data != null) data = JSON.parse(row.data);
  return {
    id: row.id,
    fp: row.fp,
    seq: row.seq == null ? null : Number(row.seq),
    at: Number(row.at),
    kind: row.kind,
    text: row.text ?? '',
    title: row.title ?? null,
    dedupeKey: row.dedupe_key ?? null,
    data,
  };
}

/** 从库里读回同一份状态快照，用于摘要比对。 */
function stateSnapshotFromDb(db, fp) {
  const runtime = {};
  for (const r of db.prepare('SELECT key, value FROM runtime_state WHERE fp = ?').all(fp)) {
    try { runtime[r.key] = JSON.parse(r.value); } catch { runtime[r.key] = { __unparsable: r.value }; }
  }
  const row = db.prepare("SELECT value FROM meta WHERE fp = ? AND key = 'settings'").get(fp);
  let settings = null;
  if (row) {
    try { settings = JSON.parse(row.value); } catch { settings = { __unparsable: row.value }; }
  }
  return { runtime, settings };
}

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
  const src = opts.src || loadSources(opts);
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
  const src = opts.src || loadSources(opts);
  if (src.problems.length) {
    // 单独执行 migrate backup 时也必须拒绝：坏的源备份出来只会是坏备份。
    fail('SOURCE_INVALID', '源数据有问题，拒绝备份（先修源，或在 runMigration 里看 preflight 报告）', { problems: src.problems });
  }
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
  const manifest = { version: MIGRATION_VERSION, createdAt: new Date().toISOString(), fp: src.fp, sourceDigest: manifestDigestOf(src), count: entries.length, files: entries };
  // 先写临时文件再原子改名：进程在写 manifest 时被杀，不会留下「看起来完整」的半份清单。
  const tmp = path.join(dir, '.manifest.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2));
  fs.renameSync(tmp, path.join(dir, 'manifest.json'));
  return { dir, manifest };
}

/** 源快照摘要：排序后的 {path,size,sha256} 列表。 */
function manifestDigestOf(src) {
  return sha256(canonicalJson(src.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))));
}

/** 迁移身份表：判断一个库「能不能确认是空的」时，必须把这些表都数一遍。 */
const BUSINESS_TABLES = [
  'events', 'archive_events', 'archive_items', 'archives', 'memories', 'mirrors',
  'runtime_state', 'pool_items', 'ups', 'interest_topics', 'interest_events',
  'diary', 'task_logs', 'style_notes',
];

/**
 * 判断 --resume 指向的库属于哪种情况。四态：
 *   empty-schema —— schema 完整、版本匹配、所有业务表为 0 行（唯一允许自动隔离重建的情况）
 *   has-data     —— 能确认有迁移身份或任何业务数据（走正常续跑）
 *   not-sqlite   —— 文件头不是 SQLite
 *   corrupt      —— 损坏 / 缺表 / 版本不符 / 无法判断（一律拒绝自动改名重建）
 */
function probeCrashedDatabase(file) {
  if (!fs.existsSync(file)) return { state: 'corrupt', reason: '文件不存在' };
  let head;
  try {
    head = fs.readFileSync(file).subarray(0, 16).toString('binary');
  } catch (e) {
    return { state: 'corrupt', reason: '无法读取文件：' + e.message };
  }
  if (!head.startsWith('SQLite format 3')) return { state: 'not-sqlite', reason: '文件头不是 SQLite' };
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  let db = null;
  try {
    // 注意：这里不能 readOnly 打开。强杀会把已提交事务留在 -wal 里，
    // 只读连接没有写权限去重放 WAL，SQLite 会直接报错，于是「刚被杀掉的空库」
    // 会被误判成 corrupt。用读写连接只为让它完成 WAL 恢复，下面全是读操作。
    db = new DatabaseSync(file);
    // 有 migration.id 也先过 schema/版本检查：否则一个「有身份但结构被改坏」的库会被当成正常库。
    const hasId = db.prepare("SELECT value FROM meta WHERE key = 'migration.id'").get();
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    // 缺表本身不判死：强杀可能发生在建表过程中（schema 只建了一半）。
    // 真正判死的是「有任何一行数据」或「有迁移身份但版本对不上」。
    const missing = ['meta', ...BUSINESS_TABLES].filter((t) => !tables.has(t));
    const ver = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    // schema_version 缺失本身不判死：强杀可能发生在建表之后、写版本之前。
    // 但「版本存在且不一致」一定是别的库/旧库，不能碰。
    if (ver && Number(ver.value) !== MIGRATION_VERSION) {
      return { state: 'corrupt', reason: `schema_version=${ver.value} 与迁移工具期望的 ${MIGRATION_VERSION} 不一致` };
    }
    if (hasId) return { state: 'has-data', reason: '已写入 migration.id' };
    // 逐个已存在的业务表检查：有任何一行，就不许自动重建。
    const nonEmpty = BUSINESS_TABLES.filter((t) => tables.has(t)).map((t) => ({ t, n: Number(db.prepare('SELECT COUNT(*) c FROM ' + t).get().c) })).filter((r) => r.n > 0);
    if (nonEmpty.length) return { state: 'has-data', reason: '业务表有数据：' + nonEmpty.map((r) => r.t + '=' + r.n).join(',') };
    // meta 里除了 schema_version 之外的内容都算「写过东西」，不认它是空库。
    if (tables.has('meta')) {
      const metaRows = Number(db.prepare('SELECT COUNT(*) c FROM meta').get().c);
      const allowedMeta = ver ? 1 : 0;
      if (metaRows > allowedMeta) return { state: 'has-data', reason: 'meta 里有 ' + (metaRows - allowedMeta) + ' 条非 schema_version 记录' };
    }
    // 我们 schema 之外的表：有数据就判断不了来历，一律当真数据对待，不许动。
    const known = new Set(['meta', ...BUSINESS_TABLES]);
    // FTS5 的影子表（events_fts_data/_config/_idx/_docsize 等）由索引自己维护，
    // 它们有行不代表有业务数据，直接排除。
    const isFtsInternal = (t) => /_fts(_data|_config|_idx|_docsize|_content)?$/.test(t);
    const unknownWithData = [...tables].filter((t) => !known.has(t) && !isFtsInternal(t) && Number(db.prepare('SELECT COUNT(*) c FROM ' + t).get().c) > 0);
    if (unknownWithData.length) return { state: 'corrupt', reason: '未知表里有数据：' + unknownWithData.join(',') };
    // 强杀可能发生在建表过程中：schema 不完整，但现有表全是空的 → 仍然可证明没有数据。
    if (missing.length) return { state: 'empty-schema', reason: 'schema 不完整（缺 ' + missing.join(',') + '），但现有表全为空' };
    return { state: 'empty-schema', reason: 'schema 完整、版本匹配、全部业务表为空' };
  } catch (e) {
    return { state: 'corrupt', reason: '无法判断（' + e.message + '）' };
  } finally {
    try { db?.close(); } catch {}
  }
}

/** 只隔离「已被证明是空 schema」的库；连同 WAL/SHM 一起改名，别把上次强杀的辅助文件留下。 */
function quarantineCrashedDatabase(file) {
  const stamp = '.broken-' + Date.now();
  const moved = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const from = file + suffix;
    if (!fs.existsSync(from)) continue;
    const to = from + stamp;
    fs.renameSync(from, to);
    moved.push(to);
  }
  return moved;
}

function insertMeta(db, fp, key, value) {
  db.prepare('INSERT INTO meta (fp, key, value) VALUES (?, ?, ?) ON CONFLICT(fp, key) DO UPDATE SET value = excluded.value').run(fp, key, value);
}

/**
 * 迁移：把 JSON 源写进新的 SQLite。重复执行幂等；--resume 允许在已有库上继续。
 */
export function migrate({ home, dshHome, dbPath, archivesDir, resume = false, src: lockedSrc = null, expectDigest = null, hooks = {} }) {
  // 允许上层把「同一个已锁定快照」传进来（runMigration 就是这么做的），
  // 这样备份、迁移、校验用的都是同一份源，而不是各自重新读一遍。
  const src = lockedSrc || loadSources({ home, dshHome });
  if (src.problems.length) {
    const err = new MigrationError('SOURCE_INVALID', '源数据有问题，拒绝迁移', { problems: src.problems });
    throw err;
  }
  if (!dbPath) fail('MIGRATE_NO_TARGET', '没有指定目标 .sqlite 路径');
  // 预警在「目标库探测」之前就要可用：探测本身可能会产生 EMPTY_TARGET_QUARANTINED。
  const warnings = [];
  let exists = fs.existsSync(dbPath);
  if (exists && !resume) {
    fail('MIGRATE_TARGET_EXISTS', `目标已存在：${dbPath}（确认要续跑请加 --resume）`);
  }
  // 进程在第一次事务提交前被强杀，会留下一个空库（schema 已建、meta 没写）。
  // 这种库没有数据可丢，改名归档后重来；有数据的库仍然严格拒绝。
  if (exists && resume) {
    const probe = probeCrashedDatabase(dbPath);
    if (probe.state === 'not-sqlite') fail('MIGRATE_TARGET_INVALID', '目标文件不是 SQLite 数据库：' + dbPath);
    if (probe.state === 'corrupt') {
      // 损坏 / 缺表 / 版本不符 / 判断不了 —— 一律拒绝自动改名重建，交给人。
      fail('MIGRATE_TARGET_CORRUPT', '目标库无法确认为空库，拒绝自动重建；请人工检查后处理：' + dbPath, { reason: probe.reason });
    }
    if (probe.state === 'empty-schema') {
      const moved = quarantineCrashedDatabase(dbPath);
      warnings.push({ code: 'EMPTY_TARGET_QUARANTINED', message: '目标库已确认为空 schema（上次强杀留下的），已连同 WAL/SHM 改名归档', moved });
      exists = false;
    }
  }
  const store = openStore({ file: dbPath, fp: src.fp, archiveRoot: archivesDir });
  const db = store.db;
  const stats = { events: 0, archiveEvents: 0, archives: 0, memories: 0, mirrors: 0, pool: 0, ups: 0, interestTopics: 0, interestEvents: 0, diary: 0, tasks: 0, style: 0 };

  try {
    // 源清单摘要：把「这次迁移读到的所有源文件」钉成一个不可变身份。
    // --resume 时只要有一个字节变了，摘要就对不上，必须拒绝续跑。
    const manifestDigest = manifestDigestOf(src);
    if (expectDigest && expectDigest !== manifestDigest) {
      fail('SOURCE_CHANGED_MID_MIGRATION', '源数据在备份之后、迁移之前发生了变化（摘要不一致），已停止写入', {
        expected: expectDigest,
        actual: manifestDigest,
      });
    }

    if (exists && resume) {
      const kv = Object.fromEntries(
        db.prepare("SELECT key, value FROM meta WHERE fp = ? AND key IN ('migration.id','migration.source_manifest_digest','migration.version')").all(src.fp).map((r) => [r.key, r.value]),
      );
      // 严格模式：三个身份元数据缺一不可。历史库/手工改过的库不能靠「猜」续跑。
      const missing = ['migration.id', 'migration.source_manifest_digest', 'migration.version'].filter((k) => !kv[k]);
      if (missing.length) {
        fail('MIGRATE_RESUME_META_INCOMPLETE', '目标库元数据不完整，拒绝 --resume（请人工确认后迁到新库）', { missing });
      }
      if (kv['migration.source_manifest_digest'] !== manifestDigest) {
        fail('MIGRATE_RESUME_MISMATCH', '源数据在首次迁移后发生了变化（源清单摘要不同），拒绝续跑；请迁到新库', {
          expected: kv['migration.source_manifest_digest'],
          actual: manifestDigest,
        });
      }
      if (kv['migration.version'] !== String(MIGRATION_VERSION)) {
        fail('MIGRATE_VERSION_MISMATCH', '迁移版本与首次迁移不同，拒绝续跑', { expected: kv['migration.version'], actual: String(MIGRATION_VERSION) });
      }
    }

    tx(db, () => {
      insertMeta(db, src.fp, 'fp', src.fp);
      // migration.id 只在第一次迁移时生成，之后不可变（--resume 不能换身份）。
      db.prepare('INSERT INTO meta (fp, key, value) VALUES (?, ?, ?) ON CONFLICT(fp, key) DO NOTHING').run(src.fp, 'migration.id', randomUUID());
      insertMeta(db, src.fp, 'migration.version', String(MIGRATION_VERSION));
      insertMeta(db, src.fp, 'schema_version', String(MIGRATION_VERSION));
      insertMeta(db, src.fp, 'migration.source', src.sourceLabel || '');
      insertMeta(db, src.fp, 'migration.source_manifest_digest', manifestDigest);
      insertMeta(db, src.fp, 'migration.legacy_events_digest', legacyEventsDigest(src.state.events));
    });

    // ---- 热区事件 + 镜像账本（同一事务：要么事件与 mirror 记账都落库，要么整体回滚） ----
    // 迁移是「一次性快照搬运」：所有 mirror 一律以 pending 落库，committed 由后续对账推进；
    // 不把源里的 completed 直接抄进来，否则对账会把「迁移前就标完成」误当成「迁移后已完成」。
    tx(db, () => {
      for (const ev of src.state.events) {
        const norm = normalizeLegacyEvent(ev, src.fp);
        // data 统一走 canonicalJson：与 Adapter 的 insertEvent() 保持同一序列化，迁移后的 hash 才能一致。
        upsertChecked(db, {
          table: 'events',
          key: { id: norm.id, fp: src.fp },
          values: { seq: norm.seq, at: norm.at, kind: norm.kind, text: norm.text, title: norm.title, dedupe_key: norm.dedupeKey, data: norm.data == null ? null : canonicalJson(norm.data), hash: eventHash(norm) },
          label: '事件',
        });
        stats.events += 1;
      }
      const entries = src.mirror?.entries || {};
      for (const [eventId, e] of Object.entries(entries)) {
        upsertChecked(db, {
          table: 'mirrors',
          key: { event_id: eventId },
          values: { fp: src.fp, status: 'pending', attempts: Number(e.attempts || 0), snapshot: e.snapshot == null ? null : canonicalJson(e.snapshot), targets: e.mirrors == null ? null : canonicalJson(e.mirrors), created_at: Number(e.createdAt) || 0, updated_at: Number(e.updatedAt) || 0 },
          label: '镜像账本',
        });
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
        upsertChecked(db, {
          table: 'archives',
          key: { name: arc.name, fp: src.fp },
          values: { status: 'completed', expected_count: arc.events.length, indexed_count: arc.events.length, count: arc.events.length, from_at: fromAt, to_at: toAt, digest: arc.digest, ids_digest: idsDigest(ids), path: arc.name, error: null, created_at: Number(arc.at) || fromAt, updated_at: Number(arc.at) || fromAt, completed_at: Number(arc.at) || fromAt },
          label: '归档任务',
        });
        for (const ev of arc.events) {
          const norm = normalizeLegacyEvent(ev, src.fp);
          const hash = eventHash(norm);
          upsertChecked(db, { table: 'archive_items', key: { archive_name: arc.name, event_id: norm.id }, values: { fp: src.fp, event_hash: hash, active: 1 }, label: '归档清单' });
          upsertChecked(db, {
            table: 'archive_events',
            key: { id: norm.id, fp: src.fp },
            values: { at: norm.at, seq: norm.seq, kind: norm.kind, text: norm.text, title: norm.title, archive_name: arc.name, hash },
            label: '归档事件',
          });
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
        upsertChecked(db, {
          table: 'memories',
          key: { id: String(id || sha256(JSON.stringify(m)).slice(0, 24)), fp: src.fp },
          values: { kind: String(kind || type || 'fact'), text: String(text ?? ''), topic: topic ?? null, confidence: confidence ?? null, source: source ?? null, status: ALLOWED_MEM_STATUS.has(status) ? status : 'active', supersedes: supersedes ?? null, data: Object.keys(payload).length ? JSON.stringify(payload) : null, created_at: Number(createdAt || memAt) || 0, updated_at: Number(updatedAt || memAt) || 0 },
          label: '记忆',
        });
        stats.memories += 1;
      }
      const putState = (key, value) => db.prepare('INSERT INTO runtime_state (fp, key, value, digest, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(fp, key) DO UPDATE SET value = excluded.value, digest = excluded.digest, updated_at = excluded.updated_at').run(src.fp, key, JSON.stringify(value), sha256(JSON.stringify(value)), 0);
      // state.json 的已知分区：按 STATE_FIELDS 显式映射到 runtime_state（不维护易漏的硬编码数组）。
      for (const [srcKey, dstKey] of Object.entries(STATE_FIELDS)) {
        if (src.state[srcKey] !== undefined) putState(dstKey, src.state[srcKey]);
      }
      // settings 的唯一权威在 meta；runtime_state 不再写一份，避免双权威。
      if (src.state.settings !== undefined) insertMeta(db, src.fp, 'settings', canonicalJson(src.state.settings));
      // 未知分区：策略是「原样保留 + 明确警告」，既不静默丢弃，也不假装认识它。
      const knownKeys = new Set([...Object.keys(STATE_FIELDS), 'settings', 'events', 'memories']);
      for (const [k, v] of Object.entries(src.state)) {
        if (knownKeys.has(k)) continue;
        putState('extras:' + k, v);
        warnings.push({ code: 'STATE_EXTRANEOUS_KEY', message: `state.json 里有未识别分区 ${k}，已原样保留到 runtime_state('extras:${k}')` });
      }
      if (src.checkpoint) putState('checkpoint', src.checkpoint);
      if (src.docs.memoryState) putState('memory_state', src.docs.memoryState);
      for (const d of src.docs.lifeDiaries || []) putState('life-diary:' + d.name, { body: d.body });
    });

    // 镜像账本已在上面与事件同一事务写入（见「热区事件 + 镜像账本」）。
    // 仅供「真实强杀」测试：让子进程在这里落一个阶段标记，父进程据此确定
    // 「事件事务已提交、迁移未完成」这个时刻再杀，而不是靠 sleep 猜。
    hooks.afterEventsCommit?.();

    // ---- 三池子 / UP / 兴趣 ----
    tx(db, () => {
      const items = src.pool?.items || {};
      for (const [key, p] of Object.entries(items)) {
        upsertChecked(db, {
          table: 'pool_items',
          key: { bvid: String(p.bvid || key), fp: src.fp },
          values: { tier: String(p.tier || 'fish'), score: p.score ?? null, title: p.title ?? null, up_name: p.up ?? null, up_mid: p.mid == null ? null : String(p.mid), reason: p.reason ?? null, note: p.note ?? null, pushed_at: p.pushedAt ?? null, added_at: Number(p.addedAt) || 0, updated_at: Number(p.updatedAt) || 0 },
          label: '内容池',
        });
        stats.pool += 1;
      }
      const ups = src.ups?.ups || {};
      for (const [mid, u] of Object.entries(ups)) {
        upsertChecked(db, {
          table: 'ups',
          key: { mid: String(mid), fp: src.fp },
          values: { name: u.name ?? null, note: u.note ?? null, good: Number(u.good || 0), bad: Number(u.bad || 0), added_at: Number(u.addedAt) || 0, last_good_at: u.lastGoodAt ?? null, last_checked_at: u.lastCheckedAt ?? null },
          label: 'UP 名单',
        });
        stats.ups += 1;
      }
      const topics = src.interest?.topics || {};
      for (const [topic, t] of Object.entries(topics)) {
        upsertChecked(db, {
          table: 'interest_topics',
          key: { topic: String(topic), fp: src.fp },
          values: { weight: Number(t?.weight ?? 0), updated_at: Number(t?.updatedAt) || 0 },
          label: '兴趣主题',
        });
        stats.interestTopics += 1;
      }
      for (const ev of Array.isArray(src.interest?.events) ? src.interest.events : []) {
        upsertChecked(db, {
          table: 'interest_events',
          key: { id: String(ev.id || sha256(JSON.stringify(ev)).slice(0, 24)), fp: src.fp },
          values: { at: Number(ev.at) || 0, signal: String(ev.signal || ''), topic: ev.topic ?? null, delta: ev.delta ?? null, text: ev.text ?? null, source: ev.source ?? null },
          label: '兴趣事件',
        });
        stats.interestEvents += 1;
      }
    });

    // ---- 文档类 ----
    tx(db, () => {
      for (const d of src.docs.diary) {
        if (!d.date) continue;
        upsertChecked(db, { table: 'diary', key: { date: d.date, fp: src.fp }, values: { body: d.body, updated_at: 0 }, label: '日记' });
        stats.diary += 1;
      }
      for (const t of src.docs.tasks) {
        upsertChecked(db, { table: 'task_logs', key: { id: t.id, fp: src.fp }, values: { at: t.at, task: t.id, body: t.body }, label: '任务日志' });
        stats.tasks += 1;
      }
      if (src.docs.style) {
        upsertChecked(db, { table: 'style_notes', key: { id: src.docs.style.id, fp: src.fp }, values: { at: src.docs.style.at, body: src.docs.style.body }, label: '表达习惯' });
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
export function verify({ home, dshHome, dbPath, archivesDir, src: lockedSrc = null }) {
  const src = lockedSrc || loadSources({ home, dshHome });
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

    // 内容级校验（P1）：数据库里存的 hash 字段本身也可能被改，或者正文被改而 hash 没动。
    // 所以必须「从数据库的实际列重建事件对象、重新算 hash」，再三方比对：
    //   源事件重算 hash === 数据库实际内容 hash === 数据库保存的 hash
    const dbRows = db.prepare('SELECT id, fp, seq, at, kind, text, title, dedupe_key, data, hash FROM events WHERE fp = ?').all(src.fp);
    const dbById = new Map(dbRows.map((r) => [String(r.id), r]));
    for (const ev of src.state.events) {
      const id = String(ev.id);
      const row = dbById.get(id);
      if (!row) {
        problems.push({ code: 'EVENT_MISSING', eventId: id });
        continue;
      }
      const expectHash = eventHash(normalizeLegacyEvent(ev, src.fp));
      let actualHash = null;
      try {
        actualHash = eventHash(eventFromRow(row));
      } catch (e) {
        problems.push({ code: 'EVENT_ROW_INVALID', eventId: id, error: e.message });
        continue;
      }
      if (row.hash && actualHash !== row.hash) {
        problems.push({ code: 'EVENT_STORED_HASH_MISMATCH', eventId: id, stored: row.hash, actual: actualHash });
      } else if (actualHash !== expectHash) {
        problems.push({ code: 'EVENT_HASH_MISMATCH', eventId: id, expect: expectHash, actual: actualHash });
      }
    }

    // 状态分区的内容级校验：迁移写入的是 runtime_state / meta，必须整块对照而不是只比行数。
    const stateSrc = stateSnapshotOf(src);
    const stateDb = stateSnapshotFromDb(db, src.fp);
    const stateSrcDigest = sha256(canonicalJson(stateSrc));
    const stateDbDigest = sha256(canonicalJson(stateDb));
    if (stateSrcDigest !== stateDbDigest) {
      const keys = new Set([...Object.keys(stateSrc.runtime || {}), ...Object.keys(stateDb.runtime || {})]);
      const diff = [...keys].filter((k) => canonicalJson(stateSrc.runtime?.[k] ?? null) !== canonicalJson(stateDb.runtime?.[k] ?? null));
      problems.push({ code: 'STATE_DIGEST_MISMATCH', expect: stateSrcDigest, actual: stateDbDigest, keys: diff.slice(0, 10) });
    }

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
    cmpSet('interest_events', db.prepare('SELECT id FROM interest_events').all().map((r) => r.id), (src.interest?.events || []).map((e) => e.id || sha256(JSON.stringify(e)).slice(0, 24)));
    cmpSet('style_notes', db.prepare('SELECT id FROM style_notes').all().map((r) => r.id), src.docs.style ? [src.docs.style.id] : []);
    if (extraRows.length) problems.push({ code: 'ORPHAN_ROWS', message: '库里有源中不存在的行', tables: extraRows });

    // 归档不能只看数量：文件是否还在、字节 digest 是否一致、内容是否与索引对得上、
    // archive_fts 是否覆盖全部归档事件 —— 任何一项不达标都不算迁移完整。
    for (const a of db.prepare('SELECT name, path, digest, ids_digest, expected_count FROM archives WHERE fp = ?').all(src.fp)) {
      const file = path.join(archivesDir, a.path);
      if (!fs.existsSync(file)) {
        problems.push({ code: 'ARCHIVE_FILE_MISSING', archive: a.name, path: file });
        continue;
      }
      const bytes = fs.readFileSync(file);
      const digest = fileDigest(bytes);
      if (digest !== a.digest) problems.push({ code: 'ARCHIVE_DIGEST_MISMATCH', archive: a.name, expect: a.digest, actual: digest });
      let payload = null;
      try {
        payload = JSON.parse(bytes.toString('utf8'));
      } catch {
        problems.push({ code: 'ARCHIVE_FILE_INVALID', archive: a.name });
        continue;
      }
      const fileIds = (payload.events || []).map((e) => String(e.id));
      if (fileIds.length !== Number(a.expected_count)) {
        problems.push({ code: 'ARCHIVE_COUNT_MISMATCH', archive: a.name, expect: Number(a.expected_count), actual: fileIds.length });
      }
      if (idsDigest(fileIds) !== a.ids_digest) problems.push({ code: 'ARCHIVE_EVENT_SET_MISMATCH', archive: a.name });
      const dbArcRows = db.prepare('SELECT id, at, seq, kind, text, title, hash FROM archive_events WHERE archive_name = ?').all(a.name);
      const dbArcById = new Map(dbArcRows.map((r) => [String(r.id), r]));
      const dbHash = new Map(dbArcRows.map((r) => [String(r.id), r.hash]));
      for (const ev of payload.events || []) {
        const id = String(ev.id);
        const norm = normalizeLegacyEvent(ev, src.fp);
        const expectHash = eventHash(norm);
        const row = dbArcById.get(id);
        if (!row) {
          problems.push({ code: 'ARCHIVE_EVENT_MISSING', archive: a.name, eventId: id });
          continue;
        }
        // 数据库行（不含 data，归档里才存完整事件）必须和文件逐字段一致；
        // 只比 hash 字段的话，改了 text 而没改 hash 是发现不了的。
        const fields = { at: Number(row.at), seq: row.seq == null ? null : Number(row.seq), kind: row.kind, text: row.text, title: row.title };
        const expectFields = { at: Number(norm.at), seq: norm.seq == null ? null : Number(norm.seq), kind: norm.kind, text: norm.text, title: norm.title };
        const diff = Object.keys(fields).filter((k) => fields[k] !== expectFields[k]);
        if (diff.length) problems.push({ code: 'ARCHIVE_EVENT_FIELD_MISMATCH', archive: a.name, eventId: id, fields: diff });
        if (row.hash !== expectHash) problems.push({ code: 'ARCHIVE_HASH_MISMATCH', archive: a.name, eventId: id, expect: expectHash, stored: row.hash });
      }
      // archive_items 是「这份归档由哪些事件组成」的固定清单，恢复要靠它，
      // 所以它也必须逐项校验：归属、成员、hash、active 状态。
      const items = db.prepare('SELECT event_id, event_hash, active FROM archive_items WHERE archive_name = ?').all(a.name);
      const itemMap = new Map(items.map((it) => [String(it.event_id), it]));
      if (items.length !== fileIds.length) {
        problems.push({ code: 'ARCHIVE_ITEMS_COUNT_MISMATCH', archive: a.name, expect: fileIds.length, actual: items.length });
      }
      for (const ev of payload.events || []) {
        const id = String(ev.id);
        const it = itemMap.get(id);
        if (!it) {
          problems.push({ code: 'ARCHIVE_ITEMS_MISSING', archive: a.name, eventId: id });
          continue;
        }
        if (it.event_hash !== eventHash(normalizeLegacyEvent(ev, src.fp))) {
          problems.push({ code: 'ARCHIVE_ITEMS_HASH_MISMATCH', archive: a.name, eventId: id });
        }
        if (Number(it.active) !== 1) problems.push({ code: 'ARCHIVE_ITEMS_INACTIVE', archive: a.name, eventId: id });
      }
      // 清单里不能有文件里没有的成员（归属/残留）。
      for (const id of itemMap.keys()) {
        if (!fileIds.includes(id)) problems.push({ code: 'ARCHIVE_ITEMS_ORPHAN', archive: a.name, eventId: id });
      }
    }
    const archFts = db.prepare('SELECT COUNT(*) c FROM archive_fts').get().c;
    if (archFts !== actual.archiveEvents) problems.push({ code: 'ARCHIVE_FTS_MISMATCH', expect: actual.archiveEvents, actual: archFts });

    return { ok: problems.length === 0, problems, expect, actual, extraRows, eventDigest: dbEventDigest };
  } finally {
    store.close();
  }
}

/** 端到端：预检 → 备份 → 迁移 → 校验，写 JSON + Markdown 报告。 */
export function runMigration({ home, dshHome, dbPath, archivesDir, backupDir, resume = false, reportDir, hooks = {} }) {
  const started = Date.now();
  const report = { version: MIGRATION_VERSION, startedAt: new Date(started).toISOString(), steps: [] };
  let step = 'preflight';
  try {
    // 整次迁移只读一次源：preflight / backup / migrate / verify 全部基于这份内存快照，
    // 中途再比对一次摘要，确保「备份的」和「迁进去的」是同一份数据。
    const snapshot = loadSources({ home, dshHome });
    const pre = preflight({ home, dshHome, src: snapshot });
    report.fp = pre.fp;
    report.preflight = pre;
    report.sourceDigest = manifestDigestOf(snapshot);
    if (!pre.ok) {
      report.ok = false;
      report.steps.push({ step: 'preflight', status: 'blocked', problems: pre.blocked });
      return finishReport(report, reportDir, started);
    }
    report.steps.push({ step: 'preflight', status: 'ok', counts: pre.counts });

    step = 'backup';
    const bak = backup({ home, dshHome, backupDir, src: snapshot });
    if (bak.manifest.sourceDigest !== report.sourceDigest) {
      fail('SOURCE_CHANGED_MID_MIGRATION', '备份清单摘要与本次快照不一致，已停止', { expect: report.sourceDigest, actual: bak.manifest.sourceDigest });
    }
    report.steps.push({ step: 'backup', status: 'ok', dir: bak.dir, files: bak.manifest.count });

    // 测试缝：只在 tests 里用，模拟「备份完成之后、迁移开始之前源被改了」。
    if (typeof hooks.afterBackup === 'function') hooks.afterBackup({ snapshot });
    // 备份之后重新读一遍源：摘要变了就说明备份不是本次要迁的那份数据，必须停。
    const afterBackup = loadSources({ home, dshHome });
    if (manifestDigestOf(afterBackup) !== report.sourceDigest) {
      fail('SOURCE_CHANGED_MID_MIGRATION', '源数据在备份之后发生了变化（备份与迁移不是同一份快照），已停止写入', {
        expect: report.sourceDigest,
        actual: manifestDigestOf(afterBackup),
      });
    }

    step = 'migrate';
    const mig = migrate({ home, dshHome, dbPath, archivesDir, resume, src: snapshot, expectDigest: report.sourceDigest });
    report.steps.push({ step: 'migrate', status: 'ok', stats: mig.stats, warnings: mig.warnings });

    step = 'verify';
    const ver = verify({ home, dshHome, dbPath, archivesDir, src: snapshot });
    report.steps.push({ step: 'verify', status: ver.ok ? 'ok' : 'failed', problems: ver.problems, expect: ver.expect, actual: ver.actual });
    report.ok = ver.ok;
  } catch (e) {
    // 任何一步抛错都要落报告：备份失败、迁移中途失败都不能只留一个堆栈。
    report.ok = false;
    report.steps.push({
      step,
      status: 'failed',
      error: { code: e?.code || 'MIGRATION_FAILED', message: String(e?.message || e), detail: e?.detail ?? null },
    });
  }
  return finishReport(report, reportDir, started);
}

function finishReport(report, reportDir, started) {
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




