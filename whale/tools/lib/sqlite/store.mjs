/**
 * SQLite Storage Adapter v2（阶段 2 · 实现第 1 步，第一轮审查后修订）
 *
 * 设计基线：docs/phase2/SQLITE_MIGRATION_DESIGN.md v6 + schema.sql v6。
 * 本文件只做「存储适配器」：连接契约、事件/记忆/镜像账本/归档状态机。
 * 不包含 JSON→SQLite 迁移、不包含业务命令接线、不部署。
 *
 * v2 修订（对应审查 P1/P2）：
 *  P1-1 归档文件完整性：所有恢复/完成路径都由 Adapter 自己读文件字节、重算 SHA-256，
 *       校验 digest/条数/ID 集合/逐条 hash 之后，才允许删除热区。
 *  P1-2 allEvents()：归档事件从归档文件还原完整对象（含 data），不完整就明确失败。
 *  P1-3 readOnly：只读连接不执行任何写初始化、不建目录，只读回校验已有库配置。
 *  P1-4 withRetry 接入事务入口：整段事务级重试；COMMIT 结果不确定时绝不重放。
 *  P1-5 recordWithMirror：事件 + pending 镜像账本同一事务。
 *  P2   snapshot 语义：重试保留首次 snapshot；search 排序/截断；清单 DELETE 保护；
 *       canonicalJson 边界。
 *
 * v3 修订（第三轮源码审查）：
 *  P1-1 回滚失败不重试：ROLLBACK 失败 → TXN_ROLLBACK_FAILED（非 busy，withRetry 不再重放）；
 *       COMMIT 失败仍为 TXN_UNKNOWN。
 *  P1-2 文件 digest 走原始字节：sha256Buffer / fileDigest 直接哈希 Buffer，不做 utf8 往返。
 *  P2-1 失败标记原子化：archives.status='failed' 与 archive_items.active=0 同一事务。
 *  P2-2 indexArchive 从热区重算事件 hash 并与清单比对，不一致拒绝建索引。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { canonicalJson, eventHash, fileDigest, idsDigest, resolveEventHash } from './hash.mjs';

const SCHEMA_PATH = fileURLToPath(new URL('../../../docs/phase2/schema.sql', import.meta.url));

const PRAGMA_CONTRACT = {
  journal_mode: 'wal',
  synchronous: 2,
  foreign_keys: 1,
  busy_timeout: 5000,
};

const REQUIRED_TABLES = ['events', 'archive_events', 'archives', 'archive_items', 'mirrors', 'memories'];

/** archive_items：清单不可改；未完成的归档清单也不许随便删。 */
const GUARD_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS trg_archive_items_immutable
BEFORE UPDATE OF archive_name, event_id, event_hash, fp ON archive_items
BEGIN
  SELECT RAISE(ABORT, 'archive_items 清单不可修改（只允许释放 active）');
END;

CREATE TRIGGER IF NOT EXISTS trg_archive_items_no_delete
BEFORE DELETE ON archive_items
WHEN EXISTS (
  SELECT 1 FROM archives a
   WHERE a.name = old.archive_name AND a.status IN ('file_written','indexed','completed')
)
BEGIN
  SELECT RAISE(ABORT, '已完成/进行中的归档清单不可删除');
END;
`;

function storeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

const isBusy = (e) => /SQLITE_BUSY|database is locked/i.test(String(e && e.message));

function withRetry(fn, attempts = 5) {
  let wait = 20;
  for (let i = 0; ; i += 1) {
    try {
      return fn();
    } catch (e) {
      // 事务状态不确定的错误（TXN_*）即使文案里带 SQLITE_BUSY 也不得重放。
      const noRetry = e && /^TXN_/.test(String(e.code || ''));
      if (noRetry || !isBusy(e) || i >= attempts - 1) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
      wait *= 2;
    }
  }
}

/** 整段事务级重试；只有确认已回滚才重试，COMMIT/ROLLBACK 失败直接抛明确错误。 */
export function tx(db, fn, { retries = 5 } = {}) {
  return withRetry(() => {
    db.exec('BEGIN IMMEDIATE');
    let out;
    try {
      out = fn();
    } catch (e) {
      // 第三轮审查 P1-1：只有确认 ROLLBACK 成功，才允许按 busy 重试。
      // 回滚失败意味着连接仍处在事务里，状态不确定 —— 抛非 busy 错误，绝不重放事务函数。
      let rollbackError = null;
      try {
        db.exec('ROLLBACK');
      } catch (rb) {
        rollbackError = rb;
      }
      if (rollbackError) {
        const err = storeError('TXN_ROLLBACK_FAILED', `事务回滚失败，连接状态不确定，不能重试：${rollbackError.message}`, {
          cause: String(e && e.message),
          rollbackError: String(rollbackError.message),
        });
        err.cause = rollbackError;
        err.rolledBack = false;
        throw err;
      }
      throw e;
    }
    try {
      db.exec('COMMIT');
    } catch (e) {
      const err = storeError('TXN_UNKNOWN', `COMMIT 结果不确定，不能重放：${e.message}`);
      err.cause = e;
      throw err;
    }
    return out;
  }, retries);
}

function setWritableContract(db) {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  return readContract(db);
}

function readContract(db) {
  return {
    journal_mode: String(db.prepare('PRAGMA journal_mode').get().journal_mode || '').toLowerCase(),
    synchronous: Number(db.prepare('PRAGMA synchronous').get().synchronous),
    foreign_keys: Number(db.prepare('PRAGMA foreign_keys').get().foreign_keys),
    busy_timeout: Number(db.prepare('PRAGMA busy_timeout').get().timeout),
  };
}

function assertContract(actual, { allowSynchronousMismatch = false } = {}) {
  for (const [key, want] of Object.entries(PRAGMA_CONTRACT)) {
    if (allowSynchronousMismatch && key === 'synchronous') continue;
    if (actual[key] !== want) {
      throw storeError('PRAGMA_CONTRACT_FAILED', `PRAGMA ${key} 读回 ${actual[key]}，期望 ${want}`, {
        pragma: key,
        actual: actual[key],
        expected: want,
      });
    }
  }
}

function missingTables(db) {
  const names = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map((r) => r.name),
  );
  return REQUIRED_TABLES.filter((t) => !names.has(t));
}

export function archiveFileName(fp, now = Date.now()) {
  const d = new Date(now);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(
    d.getUTCHours(),
  )}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  return `archive-${fp}-${stamp}-${rand}.json`;
}

export function openStore({ file, fp, readOnly = false, archiveRoot } = {}) {
  if (!file) throw storeError('STORE_FILE_REQUIRED', '必须指定数据库文件路径');
  if (!fp) throw storeError('STORE_FP_REQUIRED', '必须指定账号指纹 fp');
  const archivesDir = archiveRoot || path.join(path.dirname(file), 'archive');
  if (!readOnly) fs.mkdirSync(path.dirname(file), { recursive: true });
  if (readOnly && !fs.existsSync(file)) {
    throw storeError('STORE_NOT_FOUND', `只读打开失败：数据库不存在 ${file}`, { file });
  }
  const db = new DatabaseSync(file, readOnly ? { readOnly: true } : {});
  let pragmas;
  if (readOnly) {
    // 只读连接不做任何写初始化：只设置连接级、只读检查已有配置。
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    pragmas = readContract(db);
    assertContract(pragmas, { allowSynchronousMismatch: true });
    const missing = missingTables(db);
    if (missing.length) {
      throw storeError('SCHEMA_MISSING', `只读打开失败：缺少表 ${missing.join(',')}`, { missing });
    }
  } else {
    pragmas = setWritableContract(db);
    assertContract(pragmas);
    db.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));
    db.exec(GUARD_TRIGGERS_SQL);
  }
  const q = (sql, ...args) => db.prepare(sql).all(...args);
  const one = (sql, ...args) => db.prepare(sql).get(...args);

  // ── 归档文件通道（Adapter 自己读字节，不接受调用方传 digest） ──────
  function archivePathFor(name) {
    const row = one('SELECT path FROM archives WHERE name = ? AND fp = ?', name, fp);
    if (!row) throw storeError('ARCHIVE_NOT_FOUND', `归档任务 ${name} 不存在`);
    return path.join(archivesDir, row.path);
  }

  function readArchivePayload(relPath) {
    const full = path.isAbsolute(relPath) ? relPath : path.join(archivesDir, relPath);
    let bytes;
    try {
      bytes = fs.readFileSync(full);
    } catch (e) {
      throw storeError('ARCHIVE_FILE_MISSING', `归档文件读不到：${full}`, { file: full, cause: e.message });
    }
    // 第三轮审查 P1-2：对读到的**字节**直接哈希，不做 utf8 往返。
    const digest = fileDigest(bytes);
    let parsed;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch (e) {
      throw storeError('ARCHIVE_FILE_INVALID', `归档文件不是合法 JSON：${full}`, { file: full });
    }
    if (!parsed || !Array.isArray(parsed.events)) {
      throw storeError('ARCHIVE_FILE_INVALID', `归档文件缺少 events 数组：${full}`, { file: full });
    }
    return { file: full, bytes, digest, events: parsed.events };
  }

  /** 唯一校验入口：文件字节 digest → 条数 → ID 集合 → 逐条 hash → 索引。 */
  function verifyArchive(name, { requireDigest = true } = {}) {
    const row = one('SELECT * FROM archives WHERE name = ? AND fp = ?', name, fp);
    if (!row) throw storeError('ARCHIVE_NOT_FOUND', `归档任务 ${name} 不存在`);
    const payload = readArchivePayload(row.path);
    if (requireDigest) {
      if (!row.digest) throw storeError('ARCHIVE_DIGEST_MISSING', `归档 ${name} 没有记录 digest，拒绝删除热区`);
      if (payload.digest !== row.digest) {
        throw storeError('ARCHIVE_DIGEST_MISMATCH', `归档文件 digest 与记录不符：${row.path}`, {
          expected: row.digest,
          actual: payload.digest,
        });
      }
    }
    const items = manifest(name);
    if (items.length !== Number(row.expected_count)) {
      throw storeError('ARCHIVE_MANIFEST_MISMATCH', `清单 ${items.length} 条 ≠ expected_count ${row.expected_count}`);
    }
    verifyAgainstManifest(name, payload.events);
    if (idsDigest(items.map((i) => i.event_id)) !== row.ids_digest) {
      throw storeError('ARCHIVE_IDS_MISMATCH', '清单 ids_digest 与 archives 记录不符');
    }
    return { ...payload, items, row };
  }

  function rowToEvent(row) {
    return {
      id: row.id,
      fp: row.fp,
      seq: row.seq,
      at: row.at,
      kind: row.kind,
      text: row.text,
      title: row.title,
      dedupeKey: row.dedupe_key,
      data: row.data,
      hash: row.hash,
    };
  }

  // ── 事件 ───────────────────────────────────────────────────
  function insertEvent({ id, kind, data, dedupeKey, at, seq, text, title }) {
    const row = {
      id,
      fp,
      seq,
      at,
      kind,
      text,
      title,
      dedupeKey,
      data: data == null ? null : typeof data === 'string' ? data : canonicalJson(data),
    };
    const { hash } = resolveEventHash(row);
    try {
      db.prepare(
        `INSERT INTO events (id, fp, seq, at, kind, text, title, dedupe_key, data, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      ).run(row.id, row.fp, row.seq, row.at, row.kind, row.text, row.title, row.dedupeKey, row.data, hash);
    } catch (e) {
      if (/UNIQUE|constraint/i.test(String(e.message)) && dedupeKey) {
        const dup = one('SELECT id FROM events WHERE fp = ? AND dedupe_key = ?', fp, dedupeKey);
        if (dup) return { id: dup.id, duplicated: true, hash: null };
      }
      throw e;
    }
    const exists = one('SELECT id FROM events WHERE id = ?', id);
    return { id, duplicated: !exists, hash };
  }

  function record(kind, data, { dedupeKey = null, at = Date.now(), seq = null, text = '', title = null } = {}) {
    const id = data?.id ? String(data.id) : randomUUID();
    return tx(db, () => {
      const existing = one('SELECT id FROM events WHERE id = ?', id);
      if (existing) return { id: existing.id, duplicated: true, hash: null };
      if (dedupeKey) {
        const dup = one('SELECT id FROM events WHERE fp = ? AND dedupe_key = ?', fp, dedupeKey);
        if (dup) return { id: dup.id, duplicated: true, hash: null };
      }
      return insertEvent({ id, kind, data, dedupeKey, at, seq, text, title });
    });
  }

  /** 事件 + pending 镜像账本同一事务（v6 原子性要求）。 */
  function recordWithMirror(kind, data, { mirrorSnapshot = null, dedupeKey = null, at = Date.now(), seq = null, text = '', title = null } = {}) {
    const id = data?.id ? String(data.id) : randomUUID();
    return tx(db, () => {
      const existing = one('SELECT id FROM events WHERE id = ?', id);
      if (existing) {
        beginMirrorRow(existing.id, mirrorSnapshot, { insertOnly: true });
        return { id: existing.id, duplicated: true, hash: null };
      }
      if (dedupeKey) {
        const dup = one('SELECT id FROM events WHERE fp = ? AND dedupe_key = ?', fp, dedupeKey);
        if (dup) {
          beginMirrorRow(dup.id, mirrorSnapshot, { insertOnly: true });
          return { id: dup.id, duplicated: true, hash: null };
        }
      }
      const out = insertEvent({ id, kind, data, dedupeKey, at, seq, text, title });
      beginMirrorRow(out.id, mirrorSnapshot, { insertOnly: true });
      return out;
    });
  }

  function getEvent(id) {
    const row = one('SELECT * FROM events WHERE id = ?', id);
    return row ? rowToEvent(row) : null;
  }

  function search(qtext, { limit = 20, includeArchive = true } = {}) {
    const text = String(qtext || '').trim();
    if (!text) return { rows: [], truncated: false, scanned: 0 };
    if (text.length >= 3) {
      const phrase = '"' + text.replace(/"/g, '""') + '"';
      const hot = q(
        'SELECT e.* FROM events e JOIN events_fts ON events_fts.rowid = e.rowid WHERE events_fts MATCH ? AND e.fp = ? ORDER BY e.at DESC, e.id DESC LIMIT ?',
        phrase, fp, limit,
      ).map(rowToEvent);
      const arch = includeArchive
        ? q(
            'SELECT a.* FROM archive_events a JOIN archive_fts ON archive_fts.rowid = a.rowid WHERE archive_fts MATCH ? AND a.fp = ? ORDER BY a.at DESC, a.id DESC LIMIT ?',
            phrase, fp, limit,
          )
        : [];
      const merged = [...hot, ...arch]
        .sort((a, b) => b.at - a.at || String(b.id).localeCompare(String(a.id)))
        .slice(0, limit);
      return { rows: merged, truncated: false, scanned: hot.length + arch.length };
    }
    const scan = 2000;
    const hotRows = q(
      'SELECT * FROM events WHERE fp = ? AND (text LIKE ? OR title LIKE ?) ORDER BY at DESC, id DESC LIMIT ?',
      fp, `%${text}%`, `%${text}%`, scan,
    );
    const archRows = includeArchive
      ? q(
          'SELECT * FROM archive_events WHERE fp = ? AND (text LIKE ? OR title LIKE ?) ORDER BY at DESC, id DESC LIMIT ?',
          fp, `%${text}%`, `%${text}%`, scan,
        )
      : [];
    const truncated = hotRows.length >= scan || archRows.length >= scan;
    const merged = [...hotRows.map(rowToEvent), ...archRows]
      .sort((a, b) => b.at - a.at || String(b.id).localeCompare(String(a.id)))
      .slice(0, limit);
    return { rows: merged, truncated, scanned: hotRows.length + archRows.length };
  }

  /** 热区 + 全部归档的完整事件（归档从文件还原 data，校验失败即抛错）。 */
  function allEvents({ archives = true } = {}) {
    const hot = q('SELECT * FROM events WHERE fp = ? ORDER BY at ASC', fp).map(rowToEvent);
    if (!archives) return hot;
    const tasks = q("SELECT name FROM archives WHERE fp = ? AND status = 'completed' ORDER BY created_at ASC", fp);
    const out = [...hot];
    for (const t of tasks) {
      const { events } = verifyArchive(t.name, { requireDigest: true });
      for (const ev of events) {
        out.push({
          id: ev.id,
          fp,
          seq: ev.seq ?? null,
          at: ev.at,
          kind: ev.kind,
          text: ev.text ?? '',
          title: ev.title ?? null,
          dedupeKey: ev.dedupeKey ?? ev.dedupe_key ?? null,
          data: typeof ev.data === 'string' ? ev.data : ev.data == null ? null : canonicalJson(ev.data),
          hash: ev.hash ?? null,
        });
      }
    }
    return out.sort((a, b) => a.at - b.at || String(a.id).localeCompare(String(b.id)));
  }

  // ── 记忆 ───────────────────────────────────────────────────
  function remember(kind, text, { topic = null, confidence = null, source = null, data = null, supersedes = null } = {}) {
    const id = randomUUID();
    return tx(db, () => {
      const now = Date.now();
      if (supersedes) {
        db.prepare("UPDATE memories SET status = 'corrected', updated_at = ? WHERE id = ? AND fp = ?").run(now, supersedes, fp);
      }
      db.prepare(
        `INSERT INTO memories (id, fp, kind, text, topic, confidence, source, status, supersedes, data, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      ).run(id, fp, kind, text, topic, confidence, source, supersedes, data == null ? null : canonicalJson(data), now, now);
      return { id, kind, text, supersedes };
    });
  }

  function effectiveMemories(kind) {
    return q("SELECT * FROM memories WHERE fp = ? AND kind = ? AND status = 'active' ORDER BY updated_at DESC", fp, kind);
  }

  // ── 镜像账本（全部走事务；snapshot 语义：首次写入后不再被覆盖） ───
  function beginMirrorRow(eventId, snapshot, { insertOnly = false } = {}) {
    const now = Date.now();
    const snap = snapshot == null ? null : canonicalJson(snapshot);
    if (insertOnly) {
      db.prepare(
        `INSERT INTO mirrors (event_id, fp, status, attempts, snapshot, targets, created_at, updated_at)
         VALUES (?, ?, 'pending', 0, ?, NULL, ?, ?)
         ON CONFLICT(event_id) DO UPDATE SET status = CASE WHEN mirrors.status = 'completed' THEN 'completed' ELSE 'pending' END,
                                            updated_at = excluded.updated_at`,
      ).run(eventId, fp, snap, now, now);
      return;
    }
    db.prepare(
      `INSERT INTO mirrors (event_id, fp, status, attempts, snapshot, targets, created_at, updated_at)
       VALUES (?, ?, 'pending', 1, ?, NULL, ?, ?)
       ON CONFLICT(event_id) DO UPDATE SET status = 'pending',
                                           attempts = mirrors.attempts + 1,
                                           snapshot = COALESCE(mirrors.snapshot, excluded.snapshot),
                                           updated_at = excluded.updated_at`,
    ).run(eventId, fp, snap, now, now);
  }

  function beginMirror(eventId, snapshot = null) {
    return tx(db, () => {
      beginMirrorRow(eventId, snapshot);
      return { eventId, status: 'pending' };
    });
  }

  function completeMirror(eventId) {
    return tx(db, () => {
      db.prepare("UPDATE mirrors SET status = 'completed', updated_at = ? WHERE event_id = ? AND fp = ?").run(Date.now(), eventId, fp);
      return { eventId, status: 'completed' };
    });
  }

  function failMirror(eventId, error) {
    return tx(db, () => {
      db.prepare("UPDATE mirrors SET status = 'failed', error = ?, updated_at = ? WHERE event_id = ? AND fp = ?").run(String(error), Date.now(), eventId, fp);
      return { eventId, status: 'failed' };
    });
  }

  function pendingMirrors() {
    return q("SELECT * FROM mirrors WHERE fp = ? AND status IN ('pending','failed') ORDER BY updated_at ASC", fp);
  }

  // ── 归档状态机 ─────────────────────────────────────────────
  function beginArchive({ ids, now = Date.now() }) {
    if (!Array.isArray(ids) || ids.length === 0) throw storeError('ARCHIVE_EMPTY', '归档清单不能为空');
    return tx(db, () => {
      const rows = [];
      for (const id of ids) {
        const row = one('SELECT * FROM events WHERE id = ? AND fp = ?', id, fp);
        if (!row) throw storeError('ARCHIVE_EVENT_MISSING', `热区里没有事件 ${id}`, { eventId: id });
        const { hash } = resolveEventHash(row);
        rows.push({ ...rowToEvent(row), hash });
      }
      const name = `arc-${now}-${randomUUID().slice(0, 8)}`;
      let file = archiveFileName(fp, now);
      let guard = 0;
      while (one('SELECT name FROM archives WHERE fp = ? AND path = ?', fp, file) && guard < 32) {
        file = archiveFileName(fp, now + (guard += 1));
      }
      const digestIds = idsDigest(rows.map((r) => r.id));
      db.prepare(
        `INSERT INTO archives (name, fp, status, expected_count, indexed_count, from_at, to_at, ids_digest, path, created_at, updated_at)
         VALUES (?, ?, 'prepared', ?, 0, ?, ?, ?, ?, ?, ?)`,
      ).run(name, fp, rows.length, Math.min(...rows.map((r) => r.at)), Math.max(...rows.map((r) => r.at)), digestIds, file, now, now);
      const ins = db.prepare('INSERT INTO archive_items (archive_name, fp, event_id, event_hash, active) VALUES (?, ?, ?, ?, 1)');
      for (const r of rows) ins.run(name, fp, r.id, r.hash);
      // committed 只在事务真正 COMMIT 之后才可能是 true：tx() 返回即代表已提交，
      // 因此调用方可以据此区分「拿到了 prepared 行」与「事务尚未提交」。
      return { name, path: file, count: rows.length, idsDigest: digestIds, committed: true, items: rows.map((r) => ({ id: r.id, hash: r.hash, at: r.at })) };
    });
  }

  /**
   * prepared → file_written（最终审查 P1：调用方参数不得作为可信依据）
   * - 始终由 Adapter 自己读文件、对 Buffer 算 SHA-256、解析 events
   * - 实际条数必须等于 archives.expected_count
   * - 文件缺失 / JSON 非法 / 条数不符时状态保持 prepared
   * - 第二个参数仅为兼容保留，digest/count 一律忽略
   */
  function markFileWritten(name, _ignored = {}) {
    const row = one('SELECT * FROM archives WHERE name = ? AND fp = ?', name, fp);
    if (!row) throw storeError('ARCHIVE_NOT_FOUND', `归档任务 ${name} 不存在`);
    if (!['prepared', 'file_written'].includes(row.status)) {
      throw storeError('ARCHIVE_BAD_STATE', `归档 ${name} 当前状态 ${row.status}，不能登记文件`, { status: row.status });
    }
    const payload = readArchivePayload(row.path);
    if (payload.events.length !== Number(row.expected_count)) {
      throw storeError('ARCHIVE_COUNT_MISMATCH', `文件条数 ${payload.events.length} ≠ 清单 ${row.expected_count}`, { expected: Number(row.expected_count), actual: payload.events.length, archive: name });
    }
    return tx(db, () => {
      db.prepare("UPDATE archives SET status = 'file_written', digest = ?, count = ?, updated_at = ? WHERE name = ?").run(payload.digest, payload.events.length, Date.now(), name);
      return { name, status: 'file_written', digest: payload.digest, count: payload.events.length };
    });
  }

  function manifest(name) {
    return q('SELECT * FROM archive_items WHERE archive_name = ? ORDER BY event_id', name);
  }

  function verifyAgainstManifest(name, events) {
    const items = manifest(name);
    if (!items.length) throw storeError('ARCHIVE_MANIFEST_EMPTY', `归档 ${name} 没有清单`);
    const expected = new Map(items.map((i) => [i.event_id, i.event_hash]));
    if (events.length !== expected.size) {
      throw storeError('ARCHIVE_COUNT_MISMATCH', `文件条数 ${events.length} ≠ 清单 ${expected.size}`, { expected: expected.size, actual: events.length });
    }
    const seen = new Set();
    for (const ev of events) {
      if (!expected.has(ev.id)) throw storeError('ARCHIVE_IDS_MISMATCH', `文件里的事件 ${ev.id} 不在清单中`, { eventId: ev.id });
      if (seen.has(ev.id)) throw storeError('ARCHIVE_IDS_MISMATCH', `文件里的事件 ${ev.id} 重复`, { eventId: ev.id });
      seen.add(ev.id);
      const { hash } = resolveEventHash({ ...ev, hash: null });
      if (hash !== expected.get(ev.id)) {
        throw storeError('ARCHIVE_HASH_MISMATCH', `事件 ${ev.id} 的 hash 与清单不符`, { eventId: ev.id });
      }
    }
    if (seen.size !== expected.size) throw storeError('ARCHIVE_IDS_MISMATCH', '文件事件集合与清单不一致');
    return true;
  }

  function indexArchive(name) {
    const row = one('SELECT * FROM archives WHERE name = ? AND fp = ?', name, fp);
    if (!row) throw storeError('ARCHIVE_NOT_FOUND', `归档任务 ${name} 不存在`);
    if (!['file_written', 'indexed'].includes(row.status)) {
      throw storeError('ARCHIVE_BAD_STATE', `归档 ${name} 当前状态 ${row.status}，不能建索引`, { status: row.status });
    }
    return tx(db, () => {
      const items = manifest(name);
      const ins = db.prepare(
        `INSERT OR IGNORE INTO archive_events (id, fp, at, seq, kind, text, title, archive_name, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const it of items) {
        const ev = one('SELECT * FROM events WHERE id = ? AND fp = ?', it.event_id, fp);
        if (!ev) throw storeError('ARCHIVE_EVENT_MISSING', `热区里没有事件 ${it.event_id}`, { eventId: it.event_id });
        // 第三轮审查 P2-2：从热区重算 hash 并与清单比对。
        // 清单 hash 只能证明「归档那一刻的内容」，不能替当前热区内容背书。
        const { hash: hotHash } = resolveEventHash({ ...rowToEvent(ev), hash: null });
        if (hotHash !== it.event_hash) {
          throw storeError('ARCHIVE_HASH_MISMATCH', `热区事件 ${it.event_id} 内容与归档清单不符，拒绝写入索引`, {
            eventId: it.event_id,
            manifest: it.event_hash,
            actual: hotHash,
          });
        }
        ins.run(ev.id, fp, ev.at, ev.seq, ev.kind, ev.text, ev.title, name, it.event_hash);
      }
      db.prepare("UPDATE archives SET status = 'indexed', indexed_count = ?, updated_at = ? WHERE name = ?").run(items.length, Date.now(), name);
      return { name, status: 'indexed', indexed: items.length };
    });
  }

  /** 完成前必须重新读文件、重算 digest、逐条校验；然后同一事务删热区。 */
  function completeArchive(name) {
    const pre = one('SELECT * FROM archives WHERE name = ? AND fp = ?', name, fp);
    if (!pre) throw storeError('ARCHIVE_NOT_FOUND', `归档任务 ${name} 不存在`);
    if (pre.status === 'completed') return { name, status: 'completed', already: true };
    if (pre.status !== 'indexed') throw storeError('ARCHIVE_BAD_STATE', `归档 ${name} 状态 ${pre.status}，不能完成`, { status: pre.status });
    const { items } = verifyArchive(name, { requireDigest: true });
    return tx(db, () => {
      const idx = q('SELECT id, hash FROM archive_events WHERE archive_name = ?', name);
      if (idx.length !== items.length) throw storeError('ARCHIVE_COUNT_MISMATCH', `索引 ${idx.length} 条 ≠ 清单 ${items.length} 条`);
      const byId = new Map(idx.map((r) => [r.id, r.hash]));
      for (const it of items) {
        if (byId.get(it.event_id) !== it.event_hash) {
          throw storeError('ARCHIVE_HASH_MISMATCH', `索引里事件 ${it.event_id} 的 hash 与清单不符`, { eventId: it.event_id });
        }
      }
      const del = db.prepare('DELETE FROM events WHERE id = ? AND fp = ?');
      for (const it of items) del.run(it.event_id, fp);
      db.prepare('UPDATE archive_items SET active = 0 WHERE archive_name = ?').run(name);
      db.prepare("UPDATE archives SET status = 'completed', completed_at = ?, updated_at = ? WHERE name = ?").run(Date.now(), Date.now(), name);
      return { name, status: 'completed', removed: items.length };
    });
  }

  /** 恢复：任何推进到 completed 的路径都必须先通过 verifyArchive()。 */
  function repairArchives() {
    const tasks = q("SELECT * FROM archives WHERE fp = ? AND status <> 'completed' ORDER BY created_at ASC", fp);
    const report = { recovered: [], stillPending: [], errors: [] };
    for (const t of tasks) {
      try {
        if (t.status === 'prepared') {
          const full = path.join(archivesDir, t.path);
          if (!fs.existsSync(full)) {
            tx(db, () => {
              db.prepare('DELETE FROM archive_items WHERE archive_name = ?').run(t.name);
              db.prepare('DELETE FROM archives WHERE name = ?').run(t.name);
            });
            report.recovered.push({ name: t.name, action: 'dropped-empty-prepared' });
            continue;
          }
          const payload = verifyArchive(t.name, { requireDigest: false });
          markFileWritten(t.name, { digest: payload.digest, count: payload.events.length });
          indexArchive(t.name);
          completeArchive(t.name);
          report.recovered.push({ name: t.name, action: 'prepared+file → completed' });
          continue;
        }
        if (t.status === 'file_written') {
          verifyArchive(t.name, { requireDigest: true });
          indexArchive(t.name);
          completeArchive(t.name);
          report.recovered.push({ name: t.name, action: 'file_written → completed' });
          continue;
        }
        if (t.status === 'indexed') {
          verifyArchive(t.name, { requireDigest: true });
          completeArchive(t.name);
          report.recovered.push({ name: t.name, action: 'indexed → completed' });
          continue;
        }
        if (t.status === 'failed') report.stillPending.push({ name: t.name, status: 'failed', error: t.error || '' });
      } catch (e) {
        report.errors.push({ name: t.name, status: t.status, code: e.code || 'ERROR', message: e.message });
        if (t.status === 'prepared' || t.status === 'file_written' || t.status === 'indexed') {
          // 第三轮审查 P2-1：archives.status 与 archive_items.active 必须同一事务，
          // 任一失败两者一起回滚；标记失败本身失败时，不掩盖原始错误。
          try {
            tx(db, () => {
              db.prepare("UPDATE archives SET status = 'failed', error = ?, updated_at = ? WHERE name = ?").run(`${e.code || 'ERROR'}: ${e.message}`, Date.now(), t.name);
              db.prepare('UPDATE archive_items SET active = 0 WHERE archive_name = ?').run(t.name);
            });
          } catch (markErr) {
            report.errors.push({ name: t.name, code: 'MARK_FAILED_FAILED', message: `标记 failed 失败：${markErr.message}` });
          }
        }
      }
    }
    return report;
  }

  function stats() {
    return {
      events: one('SELECT COUNT(*) c FROM events WHERE fp = ?', fp).c,
      archiveEvents: one('SELECT COUNT(*) c FROM archive_events WHERE fp = ?', fp).c,
      archives: one('SELECT COUNT(*) c FROM archives WHERE fp = ?', fp).c,
      pendingMirrors: one("SELECT COUNT(*) c FROM mirrors WHERE fp = ? AND status <> 'completed'", fp).c,
      memories: one('SELECT COUNT(*) c FROM memories WHERE fp = ?', fp).c,
      pragmas,
    };
  }

  return {
    db, fp, file, archivesDir, pragmas, readOnly,
    record, recordWithMirror, getEvent, search, allEvents,
    remember, effectiveMemories,
    beginMirror, completeMirror, failMirror, pendingMirrors,
    beginArchive, markFileWritten, manifest, verifyAgainstManifest, verifyArchive,
    indexArchive, completeArchive, repairArchives,
    stats,
    // 最终审查：公开接口必须与 hash.mjs 的字节级算法一致，禁止 utf8 往返。
    fileDigest: (buf) => fileDigest(buf),
    close: () => db.close(),
  };
}

export { eventHash, canonicalJson, idsDigest };
