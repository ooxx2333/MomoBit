// 唯一共享的数据库初始化契约：PRAGMA、正式 schema、归档清单保护触发器、归档目录/相对路径语义。
// Adapter（sqlite/store.mjs）与 Kernel（storage/sqlite-kernel.mjs）都必须走这里，禁止各自再写一套。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SCHEMA_PATH = fileURLToPath(new URL('../../../docs/phase2/schema.sql', import.meta.url))

export const PRAGMA_CONTRACT = {
  journal_mode: 'wal',
  synchronous: 2,
  foreign_keys: 1,
  busy_timeout: 5000,
}

export const REQUIRED_TABLES = ['events', 'archive_events', 'archives', 'archive_items', 'mirrors', 'memories']

/** archive_items：清单不可改；未完成的归档清单也不许随便删。 */
export const GUARD_TRIGGERS_SQL = `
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
`

export function storeError(code, message, extra = {}) {
  const err = new Error(message)
  err.code = code
  Object.assign(err, extra)
  return err
}

export function readContract(db) {
  return {
    journal_mode: String(db.prepare('PRAGMA journal_mode').get().journal_mode || '').toLowerCase(),
    synchronous: Number(db.prepare('PRAGMA synchronous').get().synchronous),
    foreign_keys: Number(db.prepare('PRAGMA foreign_keys').get().foreign_keys),
    busy_timeout: Number(db.prepare('PRAGMA busy_timeout').get().timeout),
  }
}

export function assertContract(actual, { allowSynchronousMismatch = false } = {}) {
  for (const [key, want] of Object.entries(PRAGMA_CONTRACT)) {
    if (allowSynchronousMismatch && key === 'synchronous') continue
    if (actual[key] !== want) {
      throw storeError('PRAGMA_CONTRACT_FAILED', `PRAGMA ${key} 读回 ${actual[key]}，期望 ${want}`, {
        pragma: key,
        actual: actual[key],
        expected: want,
      })
    }
  }
}

/** 写连接：设置契约 → 读回校验 → 正式 schema → 清单保护触发器。 */
export function applyWritableContract(db) {
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  const actual = readContract(db)
  assertContract(actual)
  ensureSchema(db)
  return actual
}

/** 只读连接：不做任何写初始化，只读回已有配置并校验必须的表都在。 */
export function assertReadableContract(db) {
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  const actual = readContract(db)
  assertContract(actual, { allowSynchronousMismatch: true })
  const missing = missingTables(db)
  if (missing.length) {
    throw storeError('SCHEMA_MISSING', `只读打开失败：缺少表 ${missing.join(',')}`, { missing })
  }
  return actual
}

export function ensureSchema(db) {
  db.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'))
  db.exec(GUARD_TRIGGERS_SQL)
}

export function missingTables(db) {
  const names = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map((r) => r.name),
  )
  return REQUIRED_TABLES.filter((t) => !names.has(t))
}

/** 归档目录：库文件同级的 archive/，或显式指定。 */
export function archiveRootFor(dbFile, archiveRoot) {
  return archiveRoot || path.join(path.dirname(dbFile), 'archive')
}

/** 数据库里存的相对路径 → 绝对路径（与 Adapter 的 archivePathFor 同语义）。 */
export function archiveAbsPath(root, relPath) {
  if (!relPath) return relPath
  return path.isAbsolute(relPath) ? relPath : path.join(root, relPath)
}

/** 归档任务 → 相对路径（存库用），只允许文件名，禁止越界。 */
export function archiveRelPath(name) {
  const safe = String(name)
  if (!/^[A-Za-z0-9._-]+$/.test(safe) || safe.includes('..')) {
    throw storeError('ARCHIVE_NAME_INVALID', `归档名不合法：${name}`, { name })
  }
  return safe.endsWith('.json') ? safe : `${safe}.json`
}
