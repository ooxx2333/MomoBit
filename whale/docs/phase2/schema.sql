-- MomoBit 记忆数据库设计草案（阶段 2 · 仅设计，不执行）
-- 驱动：node:sqlite（Node 24 内置，零原生依赖）
-- 一个数据库文件承载「长期记忆 + 运行状态 + 派生视图的权威源」；
-- 只读投影（persona/owner/state/diary 的 .md）不在此库中，见 DESIGN.md §7。

PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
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

CREATE TABLE IF NOT EXISTS meta (               -- 单例状态：revision / settings 等
  fp    TEXT NOT NULL,
  key   TEXT NOT NULL,
  value TEXT NOT NULL,                          -- JSON
  PRIMARY KEY (fp, key)
);

-- ── 事件（append-only，热区） ─────────────────────────────────
CREATE TABLE IF NOT EXISTS events (
  id         TEXT PRIMARY KEY,                  -- 事件 id（全局唯一，幂等键）
  fp         TEXT NOT NULL,
  seq        INTEGER,                           -- 认知游标用
  at         INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  text       TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT,                              -- 语义去重键（可空）
  data       TEXT,                              -- JSON
  hash       TEXT,
  archived   INTEGER NOT NULL DEFAULT 0         -- 1 = 已进入归档文件
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_events_dedupe
  ON events(fp, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_events_fp_at   ON events(fp, at DESC);
CREATE INDEX IF NOT EXISTS ix_events_fp_kind ON events(fp, kind, at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text, content='events', content_rowid='rowid', tokenize='unicode61'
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

-- ── 归档（元数据入库，载荷仍是文件，保留 digest 链） ────────────
CREATE TABLE IF NOT EXISTS archives (
  name       TEXT PRIMARY KEY,                  -- 文件名
  fp         TEXT NOT NULL,
  count      INTEGER NOT NULL,
  from_at    INTEGER,
  to_at      INTEGER,
  digest     TEXT NOT NULL,                     -- sha256(文件原始字节)
  path       TEXT NOT NULL,                     -- 相对 state 目录
  created_at INTEGER NOT NULL
);

-- ── 镜像账本（替代 mirror-state.json；event_id 主键 = 幂等） ────
CREATE TABLE IF NOT EXISTS mirrors (
  event_id   TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('pending','completed','failed')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  snapshot   TEXT,                              -- 仅 pending 时保留
  targets    TEXT,                              -- JSON: [{target, marker}]
  error      TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_mirrors_fp_status ON mirrors(fp, status);

-- ── 记忆条目（取代 memories[] 与 owner.md 的事实部分） ─────────
CREATE TABLE IF NOT EXISTS memories (
  id         TEXT PRIMARY KEY,
  fp         TEXT NOT NULL,
  kind       TEXT NOT NULL,                     -- fact/inference/pending/experience/important/task/style/correction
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

-- ── 派生日志：日记 / 任务日志 / 表达习惯 ──────────────────────
CREATE TABLE IF NOT EXISTS diary (
  date       TEXT NOT NULL,                     -- YYYY-MM-DD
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

-- ── 运营状态（低容量，JSON 列足够） ───────────────────────────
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

-- ── 养鱼业务（取代三个 JSON） ────────────────────────────────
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
  signal TEXT NOT NULL,      -- like/treasure/dislike/skip/like_up
  topic  TEXT,
  delta  REAL,
  text   TEXT,
  source TEXT
);
CREATE INDEX IF NOT EXISTS ix_interest_fp_at ON interest_events(fp, at DESC);
