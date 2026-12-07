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

export const ARCHIVE_ID_INDEX = 'ux_archives_fp_archive_id'

/** 索引谓词必须排除 failed：failed 重试要能和旧 failed 行共用同一个 archive_id。 */
function hasFailedExclusion(sql) {
  return Boolean(sql && /status\s*<>\s*'failed'/i.test(sql))
}

function archiveIdIndexSql(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(ARCHIVE_ID_INDEX)
  return row?.sql ?? null
}

function assertArchiveIdIndexShape(db, entry) {
  if (Number(entry.unique) !== 1 || Number(entry.partial) !== 1) {
    throw storeError('ARCHIVE_ID_INDEX_CONFLICT', 'archive_id 索引形状不符：必须是 UNIQUE + PARTIAL', {
      index: ARCHIVE_ID_INDEX, unique: entry.unique, partial: entry.partial,
    })
  }
  const cols = db.prepare(`PRAGMA index_info(${ARCHIVE_ID_INDEX})`).all().map(c => c.name)
  if (cols.length !== 2 || cols[0] !== 'fp' || cols[1] !== 'archive_id') {
    throw storeError('ARCHIVE_ID_INDEX_CONFLICT', 'archive_id 索引列不符：期望 (fp, archive_id)', {
      index: ARCHIVE_ID_INDEX, columns: cols,
    })
  }
  const sql = archiveIdIndexSql(db)
  if (!hasFailedExclusion(sql)) {
    throw storeError('ARCHIVE_ID_INDEX_CONFLICT', 'archive_id 索引谓词不符：必须排除 status = failed', {
      index: ARCHIVE_ID_INDEX, sql,
    })
  }
  if (!/archive_id\s+IS\s+NOT\s+NULL/i.test(sql)) {
    throw storeError('ARCHIVE_ID_INDEX_CONFLICT', 'archive_id 索引谓词不符：必须排除 archive_id IS NULL', {
      index: ARCHIVE_ID_INDEX, sql,
    })
  }
}

/**
 * 行为探针：文本形状正确不等于 SQLite 真按预期执行。
 * 同一 (fp, archive_id)：四种非 failed 状态两两都必须被 UNIQUE 拒绝；failed 允许共存，
 * 且 failed 之后再插任一非 failed 状态仍必须被拒绝。
 * 只接受具体 `UNIQUE constraint failed: archives.fp, archives.archive_id`，
 * 不能把任意插入失败都算作“约束生效”。
 * 探针在 SAVEPOINT 内完成并回滚；清理失败必须传播，禁止静默提交迁移。
 */
function isUniqueArchiveIdError(e) {
  const message = String(e?.message ?? e ?? '')
  return /UNIQUE constraint failed:\s*archives\.fp,\s*archives\.archive_id/i.test(message)
}

function assertArchiveIdIndexBehavior(db) {
  const tag = `${Date.now()}-${Math.random().toString(16).slice(2)}`
  const aid = `arcid-00000000-0000-0000-0000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`
  let serial = 0
  const insert = status => db.prepare(`INSERT INTO archives
    (name, fp, status, expected_count, indexed_count, path, created_at, updated_at, archive_id)
    VALUES(?, ?, ?, 0, 0, ?, 1, 1, ?)`).run(
    `__probe_${tag}_${serial++}`, '__probe__', status, `__probe_${tag}_${serial}.json`, aid,
  )
  const conflict = why => storeError('ARCHIVE_ID_INDEX_CONFLICT', `archive_id 索引行为不符：${why}`, {
    index: ARCHIVE_ID_INDEX, why,
  })
  const nonFailed = ['prepared', 'file_written', 'indexed', 'completed']
  const expectUnique = status => {
    let error = null
    try { insert(status) } catch (e) { error = e }
    if (!error) throw conflict(`同 (fp, archive_id) 的 ${status} 没有被 UNIQUE 拒绝`)
    if (!isUniqueArchiveIdError(error)) {
      throw conflict(`${status} 的插入失败不是 archive_id UNIQUE 约束：${String(error?.message ?? error)}`)
    }
  }

  let bodyError = null
  db.exec('SAVEPOINT archive_id_index_probe')
  try {
    insert('prepared')
    for (const status of nonFailed) expectUnique(status)
    insert('failed')
    for (const status of nonFailed) expectUnique(status)
  } catch (e) {
    bodyError = e
  } finally {
    const cleanup = []
    try { db.exec('ROLLBACK TO archive_id_index_probe') } catch (e) { cleanup.push(`ROLLBACK TO 失败：${String(e?.message ?? e)}`) }
    try { db.exec('RELEASE archive_id_index_probe') } catch (e) { cleanup.push(`RELEASE 失败：${String(e?.message ?? e)}`) }
    if (cleanup.length > 0) {
      // 清理失败时绝不允许提交迁移；保留 bodyError 信息帮助定位。
      const suffix = bodyError ? `；原探针错误：${String(bodyError?.message ?? bodyError)}` : ''
      throw conflict(`SAVEPOINT 清理失败：${cleanup.join('；')}${suffix}`)
    }
  }
  if (bodyError) {
    if (bodyError?.code === 'ARCHIVE_ID_INDEX_CONFLICT') throw bodyError
    throw conflict(`探针执行失败：${String(bodyError?.message ?? bodyError)}`)
  }
}

/**
 * A：幂等迁移 archives.archive_id。
 * 顺序：BEGIN IMMEDIATE → table_info/ALTER → 部分唯一索引（存在则硬校验形状）→ COMMIT。
 * 索引不写进 schema.sql：旧库（含 Adapter 旧库）走 ensureSchema 时不能引用尚不存在的列。
 * 失败一律 ROLLBACK 后抛出；调用方负责 busy 重试与确定性失败时的 close。
 */
export function migrateArchiveId(db) {
  const hasArchives = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'archives'").get()
  if (!hasArchives) return { applied: false, columnAdded: false, indexCreated: false }
  db.exec('BEGIN IMMEDIATE')
  try {
    const cols = db.prepare('PRAGMA table_info(archives)').all()
    let columnAdded = false
    if (!cols.some(c => c.name === 'archive_id')) {
      db.exec('ALTER TABLE archives ADD COLUMN archive_id TEXT')
      columnAdded = true
    }
    const existing = db.prepare('PRAGMA index_list(archives)').all().find(i => i.name === ARCHIVE_ID_INDEX)
    let indexCreated = false
    if (!existing) {
      db.exec(`CREATE UNIQUE INDEX ${ARCHIVE_ID_INDEX} ON archives(fp, archive_id) WHERE archive_id IS NOT NULL AND status <> 'failed'`)
      indexCreated = true
    } else {
      // 设计 §2.3/TA-MIG-3(d)：已有索引形状不符必须确定性失败，不能静默 DROP/重建。
      assertArchiveIdIndexShape(db, existing)
    }
    assertArchiveIdIndexBehavior(db)
    db.exec('COMMIT')
    return { applied: columnAdded || indexCreated, columnAdded, indexCreated }
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* 已无活动事务 */ }
    throw e
  }
}
