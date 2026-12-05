-- MomoBit 记忆数据库设计草案 v2（阶段 2 · 仅设计，不执行）
-- 驱动：node:sqlite（Node 24 内置，零原生依赖）
-- 修订：见 docs/phase2/REVIEW-ROUND1.md
--   · 中文检索改 FTS5 trigram（短查询走 LIKE 回退），不再用 unicode61 作为主方案
--   · synchronous 默认 FULL（长期记忆权威存储，接受写放大换断电安全）
--   · 新增 runtime_state：cognition / affect / dynamicMemory / relations / session boundary
--     等复杂结构以原始 JSON 无损入库（不拆表，避免迁移丢字段）

PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;          -- 权威记忆：断电不丢最近已提交事务；性能代价见 DESIGN §4.6
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

-- ── 元数据与迁移 ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  checksum   TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS namespace (          -- 一个账号+主人组合 = 一个命名空间
  fp         TEXT PRIMARY KEY,                  -- fingerprint(account|owner)，沿用现有
  account    TEXT NOT NULL,
  owner      TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (               -- 小体积单例状态：settings/revision/identity 等
  fp    TEXT NOT NULL,
  key   TEXT NOT NULL,
  value TEXT NOT NULL,                          -- JSON
  PRIMARY KEY (fp, key)
);

-- 复杂运行状态原样保存：cognition / affect / dynamicMemory / relations /
-- sessionBoundary / settings.diary / settings.dmBatches / settings.activityQueue …
-- 迁移时整块写入，导出时整块还原 —— 新 schema 不认识某字段也不会丢。
CREATE TABLE IF NOT EXISTS runtime_state (
  fp         TEXT NOT NULL,
  key        TEXT NOT NULL,                     -- 例如 'cognition' / 'affect' / 'settings'
  value      TEXT NOT NULL,                     -- 原始 JSON（不裁剪、不重排）
  digest     TEXT,                              -- sha256(value)，迁移校验用
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (fp, key)
);

-- ── 事件（append-only，热区） ─────────────────────────────────
CREATE TABLE IF NOT EXISTS events (
  id         TEXT PRIMARY KEY,                  -- 事件 id（全局唯一，幂等键）
  fp         TEXT NOT NULL,
  seq        INTEGER,
  at         INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  text       TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT,
  data       TEXT,
  hash       TEXT,
  archived   INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_events_dedupe
  ON events(fp, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_events_fp_at   ON events(fp, at DESC);
CREATE INDEX IF NOT EXISTS ix_events_fp_kind ON events(fp, kind, at DESC);

-- 中文全文检索：trigram（实测 Node 24.21 可用）
--   · ≥3 字：子串匹配（'区零里' 能命中 '…绝区零里…'）
--   · <3 字：trigram 返回 0 条，必须走 LIKE 回退（见 DESIGN §4.4）
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text, content='events', content_rowid='rowid', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS trg_events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS trg_events_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS trg_events_au AFTER UPDATE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO events_fts(rowid, text) VALUES (new.rowid, new.text);
END;

-- 关键词/标签检索（明确的话题、人名、BV 号等走这里，不依赖分词）
CREATE TABLE IF NOT EXISTS event_keywords (
  event_id TEXT NOT NULL,
  fp       TEXT NOT NULL,
  keyword  TEXT NOT NULL,
  PRIMARY KEY (event_id, keyword)
);
CREATE INDEX IF NOT EXISTS ix_event_keywords_kw ON event_keywords(fp, keyword);

-- ── 归档（元数据入库，载荷仍是文件，保留 digest 链） ────────────
CREATE TABLE IF NOT EXISTS archives (
  name       TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  count      INTEGER NOT NULL,
  from_at    INTEGER,
  to_at      INTEGER,
  digest     TEXT NOT NULL,
  path       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- ── 镜像账本（替代 mirror-state.json；event_id 主键 = 幂等） ────
CREATE TABLE IF NOT EXISTS mirrors (
  event_id   TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('pending','completed','failed')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  snapshot   TEXT,                              -- 仅 pending/failed 保留
  targets    TEXT,                              -- JSON: [{target, marker, writtenAt}]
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

-- ── 派生日志（.md 投影的权威源） ──────────────────────────────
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
