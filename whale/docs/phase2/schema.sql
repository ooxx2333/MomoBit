-- MomoBit 记忆数据库设计 v6（阶段 2 · 设计已通过，实现见 whale/tools/lib/sqlite/）
-- 驱动：node:sqlite（Node 24 内置，零原生依赖）
-- 修订记录：docs/phase2/REVIEW-ROUND1.md … REVIEW-ROUND5.md
--   v5 → v6（当前）：
--   · archives.path 改 NOT NULL + UNIQUE(fp, path)；新增 ids_digest
--   · 新增 archive_items：prepared 事务内固定事件清单（event_id + event_hash）
--   · 部分唯一索引 ux_archive_items_claim(event_id) WHERE active=1，防止重复认领
--   · 恢复一律以清单为参照；failed 重试新建任务、不覆盖旧文件
--   v4 → v5：prepared 支持「文件已存在」分支；file_written 终点固定 indexed；四项校验
--   v3 → v4：归档状态机；投影单一定义；检索风险纠正；短查询扫描边界

PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;          -- 连接级设置，adapter 每次 open 都要执行并校验
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

-- ── 元数据与迁移 ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  checksum   TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS namespace (
  fp         TEXT PRIMARY KEY,
  account    TEXT NOT NULL,
  owner      TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 小体积单例：settings / revision / identity / account 等（唯一权威位置）
CREATE TABLE IF NOT EXISTS meta (
  fp    TEXT NOT NULL,
  key   TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (fp, key)
);

-- 复杂运行状态原样保存：cognition / affect / dynamicMemory / relations / sessionBoundary
-- 不含 settings（settings 只在 meta，避免双权威）。
CREATE TABLE IF NOT EXISTS runtime_state (
  fp         TEXT NOT NULL,
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,
  digest     TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (fp, key)
);

-- ── 事件（热区，append-only） ─────────────────────────────────
CREATE TABLE IF NOT EXISTS events (
  id         TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  seq        INTEGER,
  at         INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  text       TEXT NOT NULL DEFAULT '',
  title      TEXT,                              -- 可选：从 data 提取的标题，不提也不影响
  dedupe_key TEXT,
  data       TEXT,
  hash       TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_events_dedupe
  ON events(fp, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_events_fp_at   ON events(fp, at DESC);
CREATE INDEX IF NOT EXISTS ix_events_fp_kind ON events(fp, kind, at DESC);

-- 热区检索：text + title，trigram（≥3 字子串；<3 字走 LIKE 回退）
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text, title, content='events', content_rowid='rowid', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS trg_events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, text, title) VALUES (new.rowid, new.text, new.title);
END;
CREATE TRIGGER IF NOT EXISTS trg_events_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, title) VALUES ('delete', old.rowid, old.text, old.title);
END;
CREATE TRIGGER IF NOT EXISTS trg_events_au AFTER UPDATE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, title) VALUES ('delete', old.rowid, old.text, old.title);
  INSERT INTO events_fts(rowid, text, title) VALUES (new.rowid, new.text, new.title);
END;

-- ── 历史归档：检索索引（轻量）+ 原始文件（权威载荷） ──────────
-- 归档动作：把 events 行「迁出」到 archive_events（同时从 events 删除，FTS 触发同步清理），
-- 原始完整事件写 archive/*.json 并登记 digest。检索命中后按 archive_name 读文件校验 digest。
CREATE TABLE IF NOT EXISTS archive_events (
  id           TEXT PRIMARY KEY,
  fp           TEXT NOT NULL,
  at           INTEGER NOT NULL,
  seq          INTEGER,
  kind         TEXT NOT NULL,
  text         TEXT NOT NULL DEFAULT '',
  title        TEXT,
  archive_name TEXT NOT NULL,
  hash         TEXT
);
CREATE INDEX IF NOT EXISTS ix_archive_fp_at ON archive_events(fp, at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(
  text, title, content='archive_events', content_rowid='rowid', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS trg_archive_ai AFTER INSERT ON archive_events BEGIN
  INSERT INTO archive_fts(rowid, text, title) VALUES (new.rowid, new.text, new.title);
END;
CREATE TRIGGER IF NOT EXISTS trg_archive_ad AFTER DELETE ON archive_events BEGIN
  INSERT INTO archive_fts(archive_fts, rowid, text, title) VALUES ('delete', old.rowid, old.text, old.title);
END;

-- ── 归档任务 + 归档元数据（状态机，崩溃可恢复） ──────────────
-- 状态：prepared → file_written → indexed → completed（failed 为终态，可重试）
-- 不变式：
--   1) 只有 completed 才允许「热区事件已删除」；
--   2) 删除热区事件与置 completed 必须在同一个事务里；
--   3) failed 绝不删除任何热区事件；
--   4) prepared 创建时必须在同一事务里固定 archive_items 清单，之后不可修改；
--   5) path 在 prepared 时生成，NOT NULL 且 (fp, path) 唯一，重试不得覆盖旧文件。
CREATE TABLE IF NOT EXISTS archives (
  name           TEXT PRIMARY KEY,
  fp             TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('prepared','file_written','indexed','completed','failed')),
  expected_count INTEGER NOT NULL DEFAULT 0,
  indexed_count  INTEGER NOT NULL DEFAULT 0,
  count          INTEGER,
  from_at        INTEGER,
  to_at          INTEGER,
  digest         TEXT,
  ids_digest     TEXT,             -- sha256(排序后的事件 id 列表)：从 manifest 计算，不全靠事后摘要
  path           TEXT NOT NULL,
  error          TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  completed_at   INTEGER,
  archive_id     TEXT             -- A：Kernel 首次 prepare 生成 arcid-<uuid>；NULL 表示 legacy/Adapter 行
);
CREATE INDEX IF NOT EXISTS ix_archives_fp_status ON archives(fp, status);
CREATE UNIQUE INDEX IF NOT EXISTS ux_archives_fp_path ON archives(fp, path);

-- ── 归档清单：prepared 阶段就固定「这个任务认领了哪些事件」 ──────────
-- 用途：证明磁盘上的归档文件就是当初认领的那批事件，而不是数量相同的一批。
-- active=1 表示「仍被某个未完成归档任务占用」；唯一索引保证同一事件不会被两个未完成任务重复认领。
CREATE TABLE IF NOT EXISTS archive_items (
  archive_name TEXT NOT NULL REFERENCES archives(name) ON DELETE CASCADE,
  fp           TEXT NOT NULL,
  event_id     TEXT NOT NULL,
  event_hash   TEXT NOT NULL,      -- 创建任务时的逐条事件 hash，清单不可变
  active       INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  PRIMARY KEY (archive_name, event_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_archive_items_claim ON archive_items(event_id) WHERE active = 1;
CREATE INDEX IF NOT EXISTS ix_archive_items_archive ON archive_items(archive_name);

-- 明确标签/人名/BV 号（精确匹配，不依赖分词）
CREATE TABLE IF NOT EXISTS event_keywords (
  event_id TEXT NOT NULL,
  fp       TEXT NOT NULL,
  keyword  TEXT NOT NULL,
  PRIMARY KEY (event_id, keyword)
);
CREATE INDEX IF NOT EXISTS ix_event_keywords_kw ON event_keywords(fp, keyword);

-- ── 镜像账本 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS mirrors (
  event_id   TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('pending','completed','failed')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  snapshot   TEXT,
  targets    TEXT,
  error      TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_mirrors_fp_status ON mirrors(fp, status);

-- ── 记忆条目 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS memories (
  id         TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  kind       TEXT NOT NULL,
  text       TEXT NOT NULL,
  topic      TEXT,
  confidence REAL,
  source     TEXT,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','corrected','archived')),
  supersedes TEXT,
  data       TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_memories_fp_kind ON memories(fp, kind, updated_at DESC);

-- ── 派生日志（事件型投影的权威源） ────────────────────────────
CREATE TABLE IF NOT EXISTS diary (
  date       TEXT NOT NULL,
  fp         TEXT NOT NULL,
  body       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (date, fp)
);

CREATE TABLE IF NOT EXISTS task_logs (
  id         TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  at         INTEGER NOT NULL,
  task       TEXT,
  body       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS style_notes (
  id         TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  at         INTEGER NOT NULL,
  body       TEXT NOT NULL
);

-- ── 运营状态 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pending_ops (
  token      TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  channel    TEXT, target TEXT,
  text       TEXT, hash TEXT,
  status     TEXT, phase TEXT,
  policy_rev INTEGER,
  at         INTEGER NOT NULL,
  data       TEXT
);

CREATE TABLE IF NOT EXISTS threads (
  id         TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS proposals (
  id         TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  status     TEXT,
  data       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS drafts (
  id         TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  policy_rev INTEGER,
  data       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agenda (
  id         TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  due_at     INTEGER,
  data       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leases (
  name       TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  expires_at INTEGER,
  holder     TEXT
);

-- ── 养鱼业务 ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pool_items (
  bvid       TEXT NOT NULL,
  fp         TEXT NOT NULL,
  tier       TEXT NOT NULL CHECK (tier IN ('fish','tasty','treasure')),
  score      REAL,
  title      TEXT, up_name TEXT, up_mid TEXT,
  reason     TEXT, note TEXT,
  pushed_at  INTEGER,
  added_at   INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (bvid, fp)
);

CREATE TABLE IF NOT EXISTS ups (
  mid            TEXT NOT NULL,
  fp             TEXT NOT NULL,
  name           TEXT,
  note           TEXT,
  good           INTEGER DEFAULT 0,
  bad            INTEGER DEFAULT 0,
  added_at       INTEGER NOT NULL,
  last_good_at   INTEGER,
  last_checked_at INTEGER,
  PRIMARY KEY (mid, fp)
);

CREATE TABLE IF NOT EXISTS interest_topics (
  topic      TEXT NOT NULL,
  fp         TEXT NOT NULL,
  weight     REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (topic, fp)
);

CREATE TABLE IF NOT EXISTS interest_events (
  id     TEXT PRIMARY KEY,
  fp     TEXT NOT NULL,
  at     INTEGER NOT NULL,
  signal TEXT NOT NULL,
  topic  TEXT,
  delta  REAL,
  text   TEXT,
  source TEXT
);
CREATE INDEX IF NOT EXISTS ix_interest_fp_at ON interest_events(fp, at DESC);
