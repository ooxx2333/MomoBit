/**
 * SQLite Storage Adapter（阶段 2 · 实现阶段第 1 步）
 *
 * 设计基线：docs/phase2/SQLITE_MIGRATION_DESIGN.md v6 + schema.sql v6。
 * 本文件只做「存储适配器」：打开库、连接契约、事件/记忆/镜像账本/归档状态机。
 * 不包含 JSON→SQLite 迁移、不包含业务命令接线、不部署。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { canonicalJson, eventHash, idsDigest, resolveEventHash, sha256Hex } from './hash.mjs';

const SCHEMA_PATH = fileURLToPath(new URL('../../../docs/phase2/schema.sql', import.meta.url));

/** 连接契约：键 → 读回期望值（PRAGMA 是连接级设置，必须读回验证）。 */
const PRAGMA_CONTRACT = {
  journal_mode: 'wal',
  synchronous: 2,
  foreign_keys: 1,
  busy_timeout: 5000,
};

/** archive_items 清单不可变：只允许改 active。由实现层建触发器兜底。 */
const IMMUTABILITY_SQL = `
CREATE TRIGGER IF NOT EXISTS trg_archive_items_immutable
BEFORE UPDATE OF archive_name, event_id, event_hash, fp ON archive_items
BEGIN
  SELECT RAISE(ABORT, 'archive_items 清单不可修改（只允许释放 active）');
END;
`;

function storeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function withRetry(db, fn, attempts = 5) {
  let wait = 20;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return fn();
    } catch (e) {
      const busy = /SQLITE_BUSY|database is locked/i.test(String(e.message));
      if (!busy || i === attempts - 1) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
      wait *= 2;
    }
  }
  throw storeError('SQLITE_BUSY', '数据库忙且重试耗尽');
}

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 回滚失败不掩盖原始错误 */
    }
    throw e;
  }
}

function applyContract(db) {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  const actual = {
    journal_mode: String(db.prepare('PRAGMA journal_mode').get().journal_mode || '').toLowerCase(),
    synchronous: Number(db.prepare('PRAGMA synchronous').get().synchronous),
    foreign_keys: Number(db.prepare('PRAGMA foreign_keys').get().foreign_keys),
    busy_timeout: Number(db.prepare('PRAGMA busy_timeout').get().timeout),
  };
  for (const [key, want] of Object.entries(PRAGMA_CONTRACT)) {
    if (actual[key] !== want) {
      throw storeError('PRAGMA_CONTRACT_FAILED', `PRAGMA ${key} 读回 ${actual[key]}，期望 ${want}`, {
        pragma: key,
        actual: actual[key],
        expected: want,
      });
    }
  }
  return actual;
}

/** 稳定、可读、几乎不碰撞的归档文件名；碰撞由 (fp,path) 唯一索引兜底。 */
export function archiveFileName(fp, now = Date.now()) {
  const d = new Date(now);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(
    d.getUTCHours(),
  )}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  return `archive-${fp}-${stamp}-${rand}.json`;
}

export function openStore({ file, fp, readOnly = false }) {
  if (!file) throw storeError('STORE_FILE_REQUIRED', '必须指定数据库文件路径');
  if (!fp) throw storeError('STORE_FP_REQUIRED', '必须指定账号指纹 fp');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, readOnly ? { readOnly: true } : {});
  const pragmas = applyContract(db);
  if (!readOnly) {
    db.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));
    try {
      db.exec(IMMUTABILITY_SQL);
    } catch {
      // 老库没有该列也不影响正确性：实现层仍不提供修改清单的入口
    }
  }
  const q = (sql, ...args) => db.prepare(sql).all(...args);
  const one = (sql, ...args) => db.prepare(sql).get(...args);

  // ── 事件 ───────────────────────────────────────────────────
  function record(kind, data, { dedupeKey = null, at = Date.now(), seq = null, text = '', title = null } = {}) {
    const id = data?.id ? String(data.id) : randomUUID();
    return tx(db, () => {
      const existing = one('SELECT id FROM events WHERE id = ?', id);
      if (existing) return { id: existing.id, duplicated: true, hash: null };
      if (dedupeKey) {
        const dup = one('SELECT id FROM events WHERE fp = ? AND dedupe_key = ?', fp, dedupeKey);
        if (dup) return { id: dup.id, duplicated: true, hash: null };
      }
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
        // 并发下另一个进程可能刚好插入了同一个 dedupe_key：唯一索引拦下后回到既有记录
        if (/UNIQUE|constraint/i.test(String(e.message)) && dedupeKey) {
          const dup = one('SELECT id FROM events WHERE fp = ? AND dedupe_key = ?', fp, dedupeKey);
          if (dup) return { id: dup.id, duplicated: true, hash: null };
        }
        throw e;
      }
      const exists = one('SELECT id FROM events WHERE id = ?', id);
      return { id, duplicated: !exists, hash };
    });
  }

  function getEvent(id) {
    const row = one('SELECT * FROM events WHERE id = ?', id);
    return row ? rowToEvent(row) : null;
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

  function likeQuery(qtext, limit) {
    const scan = 2000;
    const hot = q('SELECT * FROM events WHERE fp = ? AND (text LIKE ? OR title LIKE ?) ORDER BY at DESC, id DESC LIMIT ?',
      fp, `%${qtext}%`, `%${qtext}%`, scan).slice(0, limit);
    const arch = q('SELECT * FROM archive_events WHERE fp = ? AND (text LIKE ? OR title LIKE ?) ORDER BY at DESC, id DESC LIMIT ?',
      fp, `%${qtext}%`, `%${qtext}%`, scan).slice(0, limit);
    return { hot, arch };
  }

  /** 检索：≥3 字走 trigram FTS，<3 字走 LIKE（有扫描上限，返回 truncated 标记）。 */
  function search(qtext, { limit = 20, includeArchive = true } = {}) {
    const text = String(qtext || '').trim();
    if (!text) return { rows: [], truncated: false };
    if (text.length >= 3) {
      const phrase = '"' + text.replace(/"/g, '""') + '"';
      const hot = q('SELECT e.* FROM events e JOIN events_fts ON events_fts.rowid = e.rowid WHERE events_fts MATCH ? AND e.fp = ? ORDER BY e.at DESC LIMIT ?', phrase, fp, limit).map(rowToEvent);
      const arch = includeArchive
        ? q('SELECT a.* FROM archive_events a JOIN archive_fts ON archive_fts.rowid = a.rowid WHERE archive_fts MATCH ? AND a.fp = ? ORDER BY a.at DESC LIMIT ?', phrase, fp, limit)
        : [];
      const merged = [...hot, ...arch].sort((a, b) => b.at - a.at || String(b.id).localeCompare(String(a.id))).slice(0, limit);
      return { rows: merged, truncated: false };
    }
    const { hot, arch } = includeArchive ? likeQuery(text, limit) : { hot: likeQuery(text, limit).hot, arch: [] };
    const merged = [...hot, ...arch].map(rowToEvent).sort((a, b) => b.at - a.at || String(b.id).localeCompare(String(a.id)));
    return { rows: merged.slice(0, limit), truncated: hot.length >= limit && arch.length >= limit };
  }

  function allEvents() {
    const hot = q('SELECT * FROM events WHERE fp = ? ORDER BY at ASC', fp).map(rowToEvent);
    const arch = q('SELECT * FROM archive_events WHERE fp = ? ORDER BY at ASC', fp);
    return [...hot, ...arch].sort((a, b) => a.at - b.at);
  }

  // ── 记忆 ───────────────────────────────────────────────────
  function remember(kind, text, { topic = null, confidence = null, source = null, data = null, supersedes = null } = {}) {
    const id = randomUUID();
    const now = Date.now();
    return tx(db, () => {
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

  // ── 镜像账本 ───────────────────────────────────────────────
  function beginMirror(eventId, snapshot = null) {
    const now = Date.now();
    db.prepare(
      `INSERT INTO mirrors (event_id, fp, status, attempts, snapshot, targets, created_at, updated_at)
       VALUES (?, ?, 'pending', 1, ?, NULL, ?, ?)
       ON CONFLICT(event_id) DO UPDATE SET status = 'pending', attempts = attempts + 1, updated_at = excluded.updated_at`,
    ).run(eventId, fp, snapshot == null ? null : canonicalJson(snapshot), now, now);
    return { eventId, status: 'pending' };
  }

  function completeMirror(eventId) {
    db.prepare("UPDATE mirrors SET status = 'completed', updated_at = ? WHERE event_id = ?").run(Date.now(), eventId);
  }

  function failMirror(eventId, error) {
    db.prepare("UPDATE mirrors SET status = 'failed', error = ?, updated_at = ? WHERE event_id = ?").run(String(error), Date.now(), eventId);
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
      db.prepare(
        `INSERT INTO archives (name, fp, status, expected_count, indexed_count, from_at, to_at, ids_digest, path, created_at, updated_at)
         VALUES (?, ?, 'prepared', ?, 0, ?, ?, ?, ?, ?, ?)`,
      ).run(name, fp, rows.length, Math.min(...rows.map((r) => r.at)), Math.max(...rows.map((r) => r.at)), idsDigest(rows.map((r) => r.id)), file, now, now);
      const ins = db.prepare('INSERT INTO archive_items (archive_name, fp, event_id, event_hash, active) VALUES (?, ?, ?, ?, 1)');
      for (const r of rows) ins.run(name, fp, r.id, r.hash);
      return { name, path: file, count: rows.length, idsDigest: idsDigest(rows.map((r) => r.id)), items: rows.map((r) => ({ id: r.id, hash: r.hash, at: r.at })) };
    });
  }

  function markFileWritten(name, { digest, count }) {
    if (!digest) throw storeError('ARCHIVE_DIGEST_REQUIRED', '必须提供文件 digest');
    const row = one('SELECT * FROM archives WHERE name = ? AND fp = ?', name, fp);
    if (!row) throw storeError('ARCHIVE_NOT_FOUND', `归档任务 ${name} 不存在`);
    if (row.status !== 'prepared' && row.status !== 'file_written') {
      throw storeError('ARCHIVE_BAD_STATE', `归档 ${name} 当前状态 ${row.status}，不能登记文件`, { status: row.status });
    }
    if (count != null && Number(count) !== Number(row.expected_count)) {
      throw storeError('ARCHIVE_COUNT_MISMATCH', `文件条数 ${count} ≠ 清单 ${row.expected_count}`, { expected: row.expected_count, actual: count });
    }
    db.prepare("UPDATE archives SET status = 'file_written', digest = ?, count = ?, updated_at = ? WHERE name = ?").run(digest, count ?? row.expected_count, Date.now(), name);
    return { name, status: 'file_written' };
  }

  function manifest(name) {
    const rows = q('SELECT * FROM archive_items WHERE archive_name = ? ORDER BY event_id', name);
    return rows;
  }

  /** 校验：一批事件对象是否与清单一致（条数/ID 集合/逐条 hash）。 */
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

  /** 重建索引（从热区按清单写 archive_events），只推进到 indexed。 */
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
        ins.run(ev.id, fp, ev.at, ev.seq, ev.kind, ev.text, ev.title, name, it.event_hash);
      }
      db.prepare("UPDATE archives SET status = 'indexed', indexed_count = ?, updated_at = ? WHERE name = ?").run(items.length, Date.now(), name);
      return { name, status: 'indexed', indexed: items.length };
    });
  }

  /** 完成：校验索引 ↔ 清单，再在同一事务里删热区 + completed + active=0。 */
  function completeArchive(name) {
    const row = one('SELECT * FROM archives WHERE name = ? AND fp = ?', name, fp);
    if (!row) throw storeError('ARCHIVE_NOT_FOUND', `归档任务 ${name} 不存在`);
    if (row.status === 'completed') return { name, status: 'completed', already: true };
    if (row.status !== 'indexed') throw storeError('ARCHIVE_BAD_STATE', `归档 ${name} 状态 ${row.status}，不能完成`, { status: row.status });
    return tx(db, () => {
      const items = manifest(name);
      const idx = q('SELECT id, hash FROM archive_events WHERE archive_name = ?', name);
      if (idx.length !== items.length) throw storeError('ARCHIVE_COUNT_MISMATCH', `索引 ${idx.length} 条 ≠ 清单 ${items.length} 条`);
      const byId = new Map(idx.map((r) => [r.id, r.hash]));
      for (const it of items) {
        if (byId.get(it.event_id) !== it.event_hash) {
          throw storeError('ARCHIVE_HASH_MISMATCH', `索引里事件 ${it.event_id} 的 hash 与清单不符`, { eventId: it.event_id });
        }
      }
      if (idsDigest(items.map((i) => i.event_id)) !== row.ids_digest) {
        throw storeError('ARCHIVE_IDS_MISMATCH', '清单的 ids_digest 与记录不符');
      }
      const del = db.prepare('DELETE FROM events WHERE id = ? AND fp = ?');
      for (const it of items) del.run(it.event_id, fp);
      db.prepare("UPDATE archive_items SET active = 0 WHERE archive_name = ?").run(name);
      db.prepare("UPDATE archives SET status = 'completed', completed_at = ?, updated_at = ? WHERE name = ?").run(Date.now(), Date.now(), name);
      return { name, status: 'completed', removed: items.length };
    });
  }

  /**
   * 归档恢复：按状态机把每个未完成任务推到可判定状态。
   * readArchive(path) 由调用方提供：返回 { events: [...] } 或抛错（文件缺失/损坏）。
   */
  function repairArchives({ readArchive } = {}) {
    const tasks = q("SELECT * FROM archives WHERE fp = ? AND status <> 'completed' ORDER BY created_at ASC", fp);
    const report = { recovered: [], stillPending: [], errors: [] };
    for (const t of tasks) {
      try {
        if (t.status === 'prepared') {
          const file = readArchive ? readArchive(t.path) : null;
          if (!file) {
            tx(db, () => {
              db.prepare('DELETE FROM archive_items WHERE archive_name = ?').run(t.name);
              db.prepare('DELETE FROM archives WHERE name = ?').run(t.name);
            });
            report.recovered.push({ name: t.name, action: 'dropped-empty-prepared' });
            continue;
          }
          verifyAgainstManifest(t.name, file.events);
          markFileWritten(t.name, { digest: file.digest, count: file.events.length });
          indexArchive(t.name);
          completeArchive(t.name);
          report.recovered.push({ name: t.name, action: 'prepared-with-file → completed' });
          continue;
        }
        if (t.status === 'file_written') {
          indexArchive(t.name);
          completeArchive(t.name);
          report.recovered.push({ name: t.name, action: 'file_written → indexed → completed' });
          continue;
        }
        if (t.status === 'indexed') {
          completeArchive(t.name);
          report.recovered.push({ name: t.name, action: 'indexed → completed' });
          continue;
        }
        if (t.status === 'failed') {
          report.stillPending.push({ name: t.name, status: 'failed', error: t.error || '' });
        }
      } catch (e) {
        report.errors.push({ name: t.name, status: t.status, code: e.code || 'ERROR', message: e.message });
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
    db,
    fp,
    file,
    pragmas,
    record,
    getEvent,
    search,
    allEvents,
    remember,
    effectiveMemories,
    beginMirror,
    completeMirror,
    failMirror,
    pendingMirrors,
    beginArchive,
    markFileWritten,
    manifest,
    verifyAgainstManifest,
    indexArchive,
    completeArchive,
    repairArchives,
    stats,
    fileDigest: (buf) => sha256Hex(buf.toString('utf8')),
    close: () => db.close(),
  };
}

export { eventHash, canonicalJson, idsDigest };
