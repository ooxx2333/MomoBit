# A 阶段归档状态机设计（第二轮双审修订）

> 状态：设计修订 R-A3（docs-only）。基线 `0cc0d9c`（双审报告 `whale/docs/phase22/reviews/A_DESIGN_REVIEW_FULL_af62694.md`，审查对象 `af62694` 的本文 532 行）。
> 本轮只改本文件：不改 `.mjs/.sql`、不建库、不实现 A/B/C/D、不跑 TA、不碰 `repairArchives`。`schema.sql` / `init.mjs` 的实现 diff 仍需单独审查。
> 方向不变：`archive_id` 与 `name` 分离；A 只写 `prepared` + 完整清单（单事务）；禁 `INSERT OR REPLACE`；COMMIT 未知禁止盲目重放。
> 上游硬约束：`R5_ACCEPTANCE_RECORD.md` §2（六条）与 `R5_REVIEW_RECORD.md` §6（A 阶段五条）。

## 0. 用户已定死的决定（本文不再作为开放问题）

1. **迁移顺序**：`migrateArchiveId` 放在 **namespace 之后**；既有 KI-4b 的 `stage='namespace'` 保持不变，不改既有测试。正式初始化契约（PRAGMA/schema/guards）先完成。
2. **迁移事务**：`schema.sql` 在事务外执行；然后 `BEGIN IMMEDIATE`；事务内 `PRAGMA table_info` 检查 `archive_id`、必要时 `ALTER`、校验/创建部分唯一索引；COMMIT；失败 ROLLBACK，确定性失败并 best-effort `db.close()`。
3. **Q2（指纹）**：指纹恢复只查 `archive_id IS NOT NULL`；Adapter 旧行不参与。
4. **Q3（failed 重试）**：旧 failed 行保留、不删不覆盖、不抢新 attempt 名称；新 attempt 必须用新 name；未提供 name 时由 Kernel 生成新 name；legacy 同名参与 name 冲突检查。
5. **Q4（completed 幂等）**：只校验 `expected_count`、`ids_digest`、清单行数、event_id 集合；**不**从已删热区重算 `event_hash`。
6. **Q5（legacy）**：`archive_id IS NULL` 的行只读或继续旧接口，不进入 B/C/D。
7. **Q6（repair）**：A 不改 `repairArchives`；A/B 之间受控环境禁止运行现有 repair；B 前必须解决 prepared 无文件行的白名单。
8. **Q7（对账连接）**：COMMIT 对账用只读新连接；缺失数据库、无法打开、缺表一律 `unknown`，不得创建空库。
9. **Q8（deadline）**：不扩大生产 `OP_DEADLINE_MS`；并发测试固定规模、起跑屏障、种子数据，验证现有值下行为。
10. **Q9（A 的 diff）**：§9.3 给出精确文件/函数/行清单：`:97/:267/:276/:304` 全部归 **B**，A 不改 `archiveWrite`/`archiveRead`/`meta()`。
11. **TA-9 移到 B**：A 验收写“R5 约束 6 由 B 的 TB-1 证明，A 不宣称”。
12. **`archiveAbandon` 本轮不实现**：文档标记“未实现功能”，不为补状态机扩范围。
13. **旧 `commitOrUnknown` 签名/行为完全不变**：COMMIT 失败仍抛 `TXN_UNKNOWN`；`commitOrUnknownDetailed` 只给 `archivePrepare`。

## 1. 已核实事实

### 1.1 `archives`（`whale/docs/phase2/schema.sql:118-136`；A 后新增 `archive_id`，见 §2.2）

| 项 | 内容 |
|---|---|
| 主键 | `name TEXT PRIMARY KEY`（`:119`）——**全局**唯一 |
| 状态 | `status` CHECK `prepared/file_written/indexed/completed/failed`（`:121`） |
| 计数 | `expected_count`、`indexed_count`、`count`（`:122-124`） |
| 时间 | `from_at`、`to_at`、`created_at`、`updated_at`、`completed_at`（`:125-133`） |
| 哈希 | `digest`（文件）、`ids_digest`（清单 id 集合，`:127-128`） |
| 路径 | `path TEXT NOT NULL`（`:129`）；`UNIQUE INDEX ux_archives_fp_path(fp,path)`（`:136`） |
| 索引 | `ix_archives_fp_status(fp,status)`（`:135`） |
| 不变式 | 注释：`count = indexed_count = expected_count` 才 completed（`:111-117`） |
| 无 `archive_id` | 当前表没有该列；A 的前置 schema 变更见 §2.2 |

### 1.2 `archive_items`（`schema.sql:141-150`）

`archive_name`（FK CASCADE）、`event_id`、`event_hash`、`active` CHECK(0/1)、`PK(archive_name,event_id)`、**部分唯一** `ux_archive_items_claim(event_id) WHERE active=1`（`:149`）。
注意：D 在 `completed` 同事务把 items 置 `active=0`，所以 completed 幂等校验**不能**加 `active=1` 过滤（§2.4）。

### 1.3 guard 触发器（`whale/tools/lib/sqlite/init.mjs:19-35`）

- `trg_archive_items_immutable`：BEFORE UPDATE OF `archive_name,event_id,event_hash,fp`（WHEN 同 id）→ ABORT。
- `trg_archive_items_no_delete`：BEFORE DELETE WHEN 所属 archives.status ∈ `file_written/indexed/completed` → ABORT；**`prepared` 项可被裸 DELETE**。
- `PRAGMA recursive_triggers` 默认 0；`INSERT OR REPLACE` 在默认下绕过 immutable 静默改 `event_hash`/抢 `archive_name`（R5 实测）；`UPDATE active=0` 放行。

### 1.4 Kernel 现状（`whale/tools/lib/storage/sqlite-kernel.mjs`，A 不改的既有路径）

- `:97` `archiveDir = dir/archives`；`:104` `DatabaseSync`；`:110-140` 初始化（契约 + DDL 重试 + namespace）；`:127` `applyWritableContract(db)`。
- `archiveWrite`（`:261-298`）：写最终文件（`:268`）→ `begin(deadline,'archive')`（`:272`）→ `INSERT archives`（`:274-276`，`path`=绝对路径）→ `file_written` → `INSERT OR REPLACE` 清单（`:282-283`）/`archive_events`（`:284-285`）→ `indexed` → `completed` → COMMIT（`:291`）。
- `archiveRead`（`:299-310`）：`readFileSync(row.path)`（`:304`），绝对/相对都不处理，prepared 行会 `ENOENT`（P2，A 不改，B 处理）。
- `meta().archiveDir`（`:311`）= `dir/archives`。

### 1.5 Adapter 与 repair（`whale/tools/lib/sqlite/store.mjs`）

`beginArchive`（`:397-424`）写 `ids_digest`、`path` 相对、**不写 `archive_id`**（`:414-419`）→ 正是 Q2 要排除的行。`from_at/to_at` 由选中事件 `at` 的 min/max 派生（`:417`），不是调用方参数。`repairArchives`（`:531-584`）的 prepared 分支：文件不存在即删 items + archives（`:537-544`），且 `:537` 用 `path.join(archivesDir, t.path)`，对旧绝对 path 会拼出非法路径。A 不改；A/B 之间禁跑 repair。

### 1.6 哈希契约（`whale/tools/lib/sqlite/hash.mjs:103-119`）

`resolveEventHash(event)` 返回 `{ hash, source }`；stored 与重算不一致抛 `HASH_MISMATCH`。`idsDigest(ids)` = 排序后 join `\n` 再 sha256 → **ids 顺序不影响**。

## 2. `archive_id` 与 schema 迁移

### 2.1 概念

- `archive_id`：**一次逻辑归档操作**的稳定标识，跨 attempt/进程/重启不变。
- **生成方是 Kernel**（用户裁决）：`archivePrepare` 首次执行时生成 `arcid-<uuid>`（`randomUUID`），写库并返回；同操作技术性重试传回该 ID。
- `name`：单次 attempt 的内部主键（文件名/`archive_events.archive_name`），Kernel 依 `(fp, archive_id, attempt)` 生成；失败重试换新 name。
- 二者不得合并。`archive_id IS NULL` 的行是 legacy（Adapter/旧 archiveWrite），不参与 A 的幂等与 B/C/D。

### 2.2 最小 schema 变更（已获 Q1 批准；实现前需单独 diff 审查）

1. `schema.sql` 的 `CREATE TABLE IF NOT EXISTS archives` 增加 `archive_id TEXT`，**放在最后一列**（`error` 之后）。原因：SQLite `ALTER TABLE ADD COLUMN` 只能追加到末尾；新库建表也放末尾 → 新旧列序一致（P2-9）。
2. 索引**不写进 `schema.sql`**（旧库缺列时 `db.exec(schema)` 会因索引引用缺列失败）；由 `migrateArchiveId` 在列存在后创建。
3. 索引定义：
   ```sql
   CREATE UNIQUE INDEX ux_archives_fp_archive_id
     ON archives(fp, archive_id)
     WHERE archive_id IS NOT NULL AND status <> 'failed';
   ```
4. 不改 `archives.name` PK、不改 `UNIQUE(fp,path)`、不加表。
5. **不新增 `attempt` 列**：`attempt` 是派生值（§2.4），只用于 name 后缀、API 返回值与错误信息；SQL 不读写该列。

### 2.3 迁移调用点与事务（用户定死：namespace 之后）

初始化顺序（`createSqliteKernel` 内，`sqlite-kernel.mjs`）：

```text
db = new DatabaseSync(dbPath)                 // stage='open'
initWithRetry():
  1. applyWritableContract(db)                // stage='contract'：事务外 PRAGMA/schema/guards
  2. INSERT OR IGNORE INTO namespace(...)     // stage='namespace'（既有）
  3. migrateArchiveId(db)                     // stage='migration'（新，放最后）
```

- **为什么放 namespace 之后**：既有 `kernel-init-contract.test.mjs:173` 的 KI-4b 断言外部写锁时 `stage==='namespace'`。若迁移在前，初始化先卡在 migration，既有测试必红；A 不改既有测试。
- **为什么在 Kernel 而不是 `applyWritableContract`**：`init.mjs` 的契约是 Adapter/Kernel 共享的；迁移是 Kernel 的 schema 前置，放 Kernel 初始化序列可让 Adapter-only 库保持“无 archive_id 也不报错”的边界（P2-3）。
- `migrateArchiveId` 由 `init.mjs` 导出，Kernel 在 namespace 成功后调用；抛原始错误，由 `initWithRetry` 统一包装。`initWithRetry` 的 catch 必须先判 `e.code==='KERNEL_INIT_FAILED'` 并原样重抛（避免二次包装把 `causeCode` 变成 `KERNEL_INIT_FAILED`，P2-4），其余才 `initFailure(stage, e, ...)`。

```text
migrateArchiveId(db):                        // 调用方保证无打开事务
  try { db.exec('BEGIN IMMEDIATE') }
  catch e: throw e                           // BEGIN busy：无事务可回滚 → 交给 initWithRetry 重试
  try:
    cols = db.prepare('PRAGMA table_info(archives)').all()
    if !cols.some(c => c.name === 'archive_id'):
        db.exec('ALTER TABLE archives ADD COLUMN archive_id TEXT')
    // 索引：先查 sqlite_master；存在则校验，不存在才创建；不用 IF NOT EXISTS 静默接受
    idx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='ux_archives_fp_archive_id'").get()
    if idx:
        assertIndexShape(idx.sql)             // unique + (fp, archive_id) + 两个 WHERE 谓词；不符抛 ARCHIVE_ID_INDEX_CONFLICT
    else:
        db.exec(CREATE_UNIQUE_INDEX_SQL)      // §2.2-3，无 IF NOT EXISTS
    db.exec('COMMIT')
  catch e:
    rollbackQuiet();
    if isBusy(e): throw e                     // busy 族：不 close，预算内重试
    try { db.close() } catch {}               // 确定性失败：best-effort close 后再抛
    throw e                                   // 由 initWithRetry 包成 KERNEL_INIT_FAILED(stage='migration')
```

- `assertIndexShape`：`PRAGMA index_list(archives)` 的该索引 `unique===1`；`PRAGMA index_info(ux_archives_fp_archive_id)` 列依次为 `fp`、`archive_id`；`sqlite_master.sql` 含 `UNIQUE`、`archive_id IS NOT NULL`、`status <> 'failed'`。任一项不符 → 确定性失败 `causeCode='ARCHIVE_ID_INDEX_CONFLICT'`，不静默重建、不覆盖（避免掩盖人工坏库或旧错误索引）。
- `table_info` 必须在 `BEGIN IMMEDIATE` **之内**：8 进程实测事务内 0 竞态、事务外 5 轮 1 次 `duplicate column name`；不允许吞 duplicate 后不复查。
- `schema.sql` 必须在事务外：`schema.sql:12-15` 含 `PRAGMA synchronous = FULL`，事务内报 `Safety level may not be changed inside a transaction`（实测）；`journal_mode` 事务内静默 no-op。
- **busy 时不 close**、按 `INIT_BUDGET_MS` 重试；确定性失败 `db.close()` 后抛，库可立即重开（TA-MIG-4）。
- **stage/causeCode**：namespace 之后的迁移失败 → `stage='migration'`；预算/重试耗尽沿用既有 `INIT_BUDGET_EXCEEDED`/`INIT_RETRY_EXHAUSTED`（`attempts`/`elapsedMs` 可观测）；确定性失败 `causeCode` 为原始码（如 `ERR_SQLITE_ERROR`）。KI-4b 场景在 namespace 处就耗尽，`stage` 仍是 `namespace`。
- 半迁移：失败回滚后库应无新列/无索引（或均已存在），重开成功；TA-MIG-4 覆盖。
- 迁移放最后意味着失败时 namespace 行可能已提交：无害（`INSERT OR IGNORE` 幂等，下次 open 继续迁移）。

### 2.4 查询、幂等与校验集合

所有判定都在 `BEGIN IMMEDIATE` 之后、按下列顺序执行；**ID 命中优先于 name 与指纹**（P1-4）。

**带 ID 的查找**（事务内，`archive_id IS NOT NULL` 隐含）：

```sql
SELECT * FROM archives
WHERE fp=? AND archive_id=?
ORDER BY (status='failed') ASC, created_at DESC, rowid DESC
LIMIT 1
```

- 非 failed 行优先：failed 与非 failed 可同 ID 共存（部分索引排除 failed），无序查询可能取到 failed 旧行再插新行 → 撞 `UNIQUE(fp, archive_id)`。
- 命中判定：
  - `completed`：只比对 `expected_count`、`ids_digest`、`archive_items` **全部行**（不加 active 过滤，D 会置 0）的行数、event_id 集合（Q4）；一致 → 幂等返回 `recovered:true, committed:true, status:row.status`；不一致 → `ARCHIVE_ID_CONFLICT`。**不读 `events`、不重算 hash**。
  - `prepared/file_written/indexed`：比对上一条相同集合（items 取 `active=1`）；不读 `events`（事件可能已被 B/C 处理）；一致 → 返回 `recovered:true, status:row.status`；不一致 → `ARCHIVE_ID_CONFLICT`。
  - 只有 failed 行：进入新 attempt（§3.2）。
- **指纹恢复（无 ID）**：`WHERE fp=? AND ids_digest=? AND expected_count=? AND status<>'failed' AND archive_id IS NOT NULL`（Q2）。0 行 → 生成新 ID；1 行 → 复用（`recovered:true`）；>1 → `ARCHIVE_ID_AMBIGUOUS`，零写入。
- **attempt 派生**：
  - 新 attempt：`attempt = (SELECT count(*) FROM archives WHERE fp=? AND archive_id=?)+1`（含 failed 行）。
  - recovered：从命中行 name 后缀派生 `/^arc-[0-9a-f]{8}-[0-9a-f]{16}-a([1-9]\d*)$/`；不匹配则回退 `count(fp, archive_id)+1`。写死为 `attempt = recovered ? parseNameSuffix(row.name) ?? rowCount+1 : rowCount+1`（P2-2）。
- **name 规则**（Q3）：默认 `arc-<sha256(fp)[:8]>-<sha256(fp+'\0'+archiveId)[:16]>-a<attempt>`。显式 name 仅在**首次**（该 ID 无任何行）生效；已存在 failed 行时**忽略**显式 name，用新生成名（避免撞 `archives.name` PK）。
- **name 冲突检查包含 legacy**：`SELECT 1 FROM archives WHERE name=?`（不限 fp、不加 `archive_id IS NOT NULL`）；命中 → `ARCHIVE_NAME_TAKEN`。legacy 行占全局 PK，必须参与（P1-15）。
- **legacy（`archive_id IS NULL`）**：不进入上述任何分支；A 的 prepare 不按 name 回退命中、不补写 ID。

## 3. A 事务：prepared + 完整清单

### 3.1 接口

```text
archivePrepare({ archiveId?, ids, name? })
  → { archiveId, name, path, status, attempt, expectedCount, idsDigest,
      recovered:boolean, committed:boolean, legacy:false }
```

- `ids` 必填、非空、无重复（否则 `ARCHIVE_EMPTY` / `ARCHIVE_IDS_DUPLICATE`）；`archiveId` 缺省时进入指纹恢复/新生成。
- **不接收 `fromAt/toAt`**：与 Adapter 一致，新建 attempt 时由选中事件 `at` 的 min/max 派生写入；recovered 不改。
- 返回 `status` 为命中行真实状态（completed 幂等时不是 `'prepared'`；P2-6）。
- A 不写文件、不删热区、不写 `archive_events`；`path = archiveRelPath(name)`（相对名）。**A 不建目录**，`dir/archive` 由 B 创建（§9.2）。
- 幂等：`archivePrepare` 自身**不自动重试**；`TXN_UNKNOWN` 的 `absent` 重试由调用方显式发起（§5.3）。

### 3.2 事务步骤（顺序固定）

1. `deadline = clock() + OP_DEADLINE_MS`（不扩大，Q8）；`gate.acquire(deadline)`；`begin(deadline,'archive-prepare')`。
2. **只校验 ids 形状**：空、重复。事件存在性/hash 留到第 8 步（新建 attempt 才做）。
3. 确定 `archiveId`：有 ID 用之；无 ID → 事务内指纹查询（§2.4），0 命中 → 生成新 ID，1 命中 → 复用，>1 → `ARCHIVE_ID_AMBIGUOUS`。
4. 事务内按 ID 二次查询（防并发窗口）；命中非 failed → 按 §2.4 校验集合并返回（committed 的 `committed:true`）。
4b. 有 ID 但 0 行（或刚生成的新 ID）→ 新 attempt，`attempt=1`，继续步骤 6。
5. **failed 重试**：`attempt = count(fp, archive_id)+1`；name 用生成名（忽略显式）；把**所有**旧 failed 行的 items 置 `active=0`（同一 `UPDATE ... WHERE archive_name IN (SELECT name FROM archives WHERE fp=? AND archive_id=? AND status='failed')`），旧行本身不动。
6. **name 校验**（新 attempt/新 ID）：`SELECT 1 FROM archives WHERE name=?`（含 legacy、跨 fp）→ 命中 `ARCHIVE_NAME_TAKEN`。
7. **新建 attempt 专用**：`SELECT * FROM events WHERE id=? AND fp=?` 逐条重新 SELECT（N=20 测试上限，事务内完成）；缺 → `ARCHIVE_EVENT_MISSING`；`event_hash = resolveEventHash(ev).hash`，`HASH_MISMATCH` 译为 `ARCHIVE_HASH_MISMATCH`；预查 claim：`SELECT archive_name FROM archive_items WHERE event_id=? AND active=1` → 命中 `ARCHIVE_EVENT_CLAIMED(eventId)`（零写入，不靠原始 UNIQUE 错误）。
8. `from_at=min(at)`、`to_at=max(at)`（来自第 7 步行；`at` 必须有限数字，否则 `ARCHIVE_EVENT_INVALID`）。
9. `INSERT INTO archives(name, fp, status='prepared', expected_count=N, indexed_count=0, from_at, to_at, ids_digest, path, archive_id, created_at, updated_at)`（不含 `attempt`）；随后 N 条 `INSERT INTO archive_items(archive_name, fp, event_id, event_hash, active=1)`。
10. `commitOrUnknownDetailed()`（§5.1）：`committed:true` → 返回；否则按 §5 对账/抛 `TXN_UNKNOWN`。

- 错误一律在事务内抛出 → 由统一 catch `ROLLBACK`（§6），**不**先 close；失败零残留。
- `published_after_commit` 顺序：COMMIT 成功后才返回 `committed:true`；崩溃发生在返回前，调用方可用指纹恢复。

### 3.3 失败语义（精确错误码，禁止原始 SQLite 错误逃逸）

| 场景 | 错误 |
|---|---|
| ids 空 / 重复 | `ARCHIVE_EMPTY` / `ARCHIVE_IDS_DUPLICATE` |
| 事件不存在或 fp 不符 | `ARCHIVE_EVENT_MISSING` |
| 事件 `at` 非法 | `ARCHIVE_EVENT_INVALID` |
| 热区 hash 与清单不一致 | `ARCHIVE_HASH_MISMATCH` |
| 同事件已被别的 active 清单占用 | `ARCHIVE_EVENT_CLAIMED`（带 eventId） |
| 同 ID 的 ids 集合/计数/清单不一致 | `ARCHIVE_ID_CONFLICT` |
| 指纹 >1 命中 | `ARCHIVE_ID_AMBIGUOUS` |
| 新 attempt 名称冲突（含 legacy/跨 fp） | `ARCHIVE_NAME_TAKEN` |
| name 非法（`/`、空格、非 ASCII、空） | `ARCHIVE_NAME_INVALID` |
| 迁移发现同名索引定义不符 | `KERNEL_INIT_FAILED` + `causeCode='ARCHIVE_ID_INDEX_CONFLICT'` |
| 锁/截止时间 | `MEMORY_DB_BUSY`（`stage='gate'|'begin'|'archive-prepare'`） |
| COMMIT 未知 | `TXN_UNKNOWN`（`info.reconcile`，§5） |
| poisoned 后的任何调用 | `KERNEL_POISONED`（§5.1） |

失败后必须零残留：重开库后 `archives`/`archive_items` 无本次行、无文件、`events`/`archive_events` 不变、别的归档 digest 不变。

**已知边界**：同一 `archive_id` 同 ids 但事件正文变化时，指纹/幂等只比较 ids 集合与计数，A 不检测内容变化（hash 校验只用于新建 attempt）；该变化由 B/C 的 `event_hash` 校验暴露，A 不宣称覆盖。

## 4. 并发与重复请求

### 4.1 判定矩阵

| 输入 | 库内状态 | 结果 |
|---|---|---|
| 同 archiveId、同 ids 集合/计数 | 1 行 prepared/file_written/indexed | 返回同一行，`recovered:true`，不新建 |
| 同 archiveId、ids 集合或计数不同 | 任意非 failed | `ARCHIVE_ID_CONFLICT` |
| 同 archiveId、同集合 | completed（items 可能 active=0） | 幂等返回，`recovered:true, committed:true` |
| 同 archiveId | 仅 failed（可多行） | 新 attempt（新 name，旧 items active=0） |
| 无 ID、指纹 0 命中 | — | 生成新 ID |
| 无 ID、指纹 1 命中 | 非 failed 行 | 复用，按状态幂等 |
| 无 ID、指纹 >1 命中（含 NULL 行不参与） | — | `ARCHIVE_ID_AMBIGUOUS` |
| 不同 archiveId、同事件 | 已有 active 清单（含 legacy） | `ARCHIVE_EVENT_CLAIMED`，失败者零行 |
| 同 name 不同 ID（含 legacy、跨 fp） | 已有 name | `ARCHIVE_NAME_TAKEN` |
| legacy 行（archive_id NULL） | — | A 不命中、不接管（Q5），但占 name PK/claim |

### 4.2 同进程并发

`archivePrepare` 走 `gate.acquire(deadline)` 串行；两个同 ID 的 Promise 第二个在事务内命中 prepared 返回。TA-GATE-1 覆盖无死锁、两结果一致、库 1 行；TA-GATE-2 覆盖 gate 被外部占用时 `stage='gate'` 超时。

### 4.3 拒绝的替代方案

- `INSERT OR REPLACE` 清单：会静默 DELETE 旧 claim/改 hash（prepared 下 guard 拦不住）→ 禁。
- 删除/覆盖旧 failed 行：丢审计、可能抢名 → 禁（Q3）。
- 复用 failed 行的 name：撞 `archives.name` PK → 禁。
- 指纹不排除 NULL：会命中 Adapter 行并返回 `archiveId=null` → 禁（Q2）。
- 对账用读写连接建空库：禁（Q7）。
- name 检查放在 `BEGIN` 外：8 进程同 ID 会偶发 `ARCHIVE_NAME_TAKEN` / 原始 UNIQUE → 禁（P1-4）。

## 5. COMMIT 未知（`TXN_UNKNOWN`）

### 5.1 契约：旧 wrapper 不动，新增 detailed 版本

现有 `sqlite-kernel.mjs:217/239/250/291` 的 `tx`、`lock`、`checkpoint`、`archiveWrite` 都调用 `commitOrUnknown()`，A 不改这四个方法。

- **旧 `commitOrUnknown()` 保持原实现**（不改为共享 helper）：成功返回 `undefined`；`COMMIT` 抛错时尽力 `ROLLBACK` 后**无条件抛 `TXN_UNKNOWN`**。四个调用者行为零变化；`tx`/`archiveWrite` 的 COMMIT 失败绝不被当成成功（P1-2，TA-TXN-OLD-1 证明）。
- **新增 `commitOrUnknownDetailed()`**（只给 `archivePrepare`）返回 `{ committed, rolledBack, poisoned }`，不直接抛 COMMIT 错误：
  - `COMMIT` 成功 → `{committed:true, rolledBack:false, poisoned:false}`。
  - `COMMIT` 抛错 → `rollbackQuiet()`：
    - 真正回滚成功 → `{committed:false, rolledBack:true, poisoned:false}`；
    - 报 “no transaction is active”（COMMIT 实际已成功）→ 视为**干净**：`{committed:false, rolledBack:false, poisoned:false}`，交由对账判 `committed`；
    - 其他错误（磁盘/连接损坏）→ `{committed:false, rolledBack:false, poisoned:true}`。
- **poisoned 的可观测形状**：`TXN_UNKNOWN` 的 `info = { reconcile, rolledBack, poisoned, archiveId, stage:'commit' }`；poisoned 时立即 best-effort `db.close()`，kernel 对象标记 `poisoned`，**后续任何方法调用抛 `KERNEL_POISONED`**（不静默复用脏连接）。调用方必须新建 kernel。
- 旧 wrapper 不共享内部实现，避免“改一处影响四路”的静默丢写风险。旧 `rollbackQuiet()`（`sqlite-kernel.mjs:165`，返回 `undefined`）**保持签名/行为不变**；新增内部 `rollbackOutcome()`：执行 ROLLBACK，返回 `{ok, clean}`（`clean` 仅当错误匹配 `/no transaction is active/i`），供 detailed 判定 poisoned。

### 5.2 对账（只读新连接，Q7）

```text
reconcile(archiveId):
  try db2 = new DatabaseSync(dbPath, { readOnly:true })
  catch (CANTOPEN/不存在) → unknown
  if 缺 archives 表 → unknown
  row = SELECT * WHERE fp=? AND archive_id=? AND status<>'failed'
        ORDER BY created_at DESC, rowid DESC LIMIT 1
  无行 → absent（只有 failed 行也视为 absent：旧 attempt 不是本次结果）
  有行且 items 完整且 status ∈ {prepared,file_written,indexed,completed} → committed
  有行但 items 不完整/状态非法 → corrupt
```

- 四态：**committed**（返回成功与行状态）、**absent**（仅此时允许显式重试一次）、**unknown**（人工处理，禁止自动重放）、**corrupt**（报数据损坏，禁止重放）。
- 不得创建空库；`readOnly:true` 打开失败一律 `unknown`；对账连接用完即关。
- 对账是只读观测，`reconcile` 函数**不导出**（§5.4）。

### 5.3 禁止盲目重放

- 只有 `rolledBack===true && reconcile==='absent' && !poisoned` 才允许调用方重试一次；`rolledBack:false`（COMMIT 可能已生效）一律不重试。
- `unknown` 不重试、不删任何行；返回 `TXN_UNKNOWN` 附 `reconcile:'unknown'`。
- `committed`：`archivePrepare` 返回成功（`committed:true, recovered:true, status:row.status`），不再写。
- `corrupt`：抛 `TXN_UNKNOWN` 附 `reconcile:'corrupt'`，不重试。
- poisoned 后不复用；后续调用 `KERNEL_POISONED`。

### 5.4 故障注入与观测 seam（不新增生产选项）

- **TXN 注入**：测试在拿到 kernel 后 patch 实例 `k._raw.exec`（实例属性遮蔽原型方法），对目标 SQL（`COMMIT`/`ROLLBACK`）注入错误/计数；`finally` 还原。**待验证**：实现轮先自测 `DatabaseSync` 的 `exec` 是否为可写的原型方法、实例赋值能否遮蔽；若不能，改为 patch `DatabaseSync.prototype.exec`（同迁移注入）。
- **迁移注入**：`migrateArchiveId` 在 `_raw` 暴露前运行，测试进程在调用 `createSqliteKernel` 前 patch `DatabaseSync.prototype.exec`，`finally` 还原（TA-MIG-4）。
- **重放观测**：patch 同时计数 `BEGIN IMMEDIATE` 与 `INSERT INTO archives`；断言 unknown/corrupt 恰 1 次、absent 首调 1 次 + 显式重试 1 次（TA-TXN-6）。
- 不导出 `reconcile`、不加 test-only 生产参数；若第三轮审查要求直接单测 `reconcile`，需用户单独批准（§14）。
- 注入只证明应用层分支，不证明真实磁盘故障；真实 COMMIT 失败由 SQLite 保证。

## 6. 回滚与收尾

- **prepare 失败**：事务内任何错误 → `ROLLBACK` → 抛精确错误；零残留（两表、文件、events、archive_events、别的归档）。失败后同一连接必须可再次 `BEGIN IMMEDIATE`（证明无打开事务），再 close+reopen 复核（TA-2/3）。
- **迁移失败**：ROLLBACK（尽力）→ 确定性失败 best-effort `db.close()` → 抛原始错误，由 `initWithRetry` 包成 `KERNEL_INIT_FAILED(stage='migration')`；busy 不 close、预算内重试；重开必须成功（TA-MIG-4）。
- **初始化确定性失败**：抛出前 `db.close()`（best-effort）；busy 不关闭。`INIT_BUDGET_MS=10000` 不变。
- **poisoned**：COMMIT/ROLLBACK 真失败 → close + 标记；不复用。
- **范围**：只处理“初始化/迁移/COMMIT 未知”的失败连接；R5 Q2 的一般句柄泄漏（成功路径/正常 shutdown）仍另开单，不在此扩权。

## 7. SIGKILL 崩溃测试设计（真实子进程）

### 7.1 A-KILL-1：COMMIT 后被杀

1. 父建临时目录、建库、种 events（N=20）、`close()`。
2. 子进程（`whale/tests/archive-a-child.mjs`）：`createSqliteKernel` → `archivePrepare` → `fs.writeSync(1,'PREPARED <id>\n')` → **keepalive**：`setInterval(()=>{},1000)` 且**不** `.unref()`；不能只用 `await new Promise(()=>{})`（实测 TLA 61ms exit 13）。
3. 父等 stdout `PREPARED` → **等 300–500ms** → 断言 `child.exitCode===null` 且未收到 `exit` 事件 → `child.kill()` 返回 `true`。
4. 父在 `'exit'` 后断言：`code===null`（Windows）且 `signal='SIGTERM'`（或 `signal` 非空）；记录原值，不假设 `signal===null`。
5. 子 exit 后父才 `createSqliteKernel` 新连接：`archives` 1 行 prepared、items N、`expected_count/ids_digest/event_hash` 正确、路径相对、无文件。
6. 独立目录连跑 3 轮；父 `finally` 清理 child（超时 kill）。

### 7.2 A-KILL-2：COMMIT 前被杀

同 7.1；子进程在**两条 INSERT 之后、COMMIT 之前**打印 `MID`，随后**阻塞在 COMMIT 前**（`process.stdin.once('data', ...)` 或安装 SIGTERM hook 后 `Atomics.wait`），父确认仍存活后 kill；重开：两表 0 行、无文件。明确标注：**只证明 SQLite 事务原子性 + WAL 未提交回滚**，不证明 `archivePrepare` 代码路径（主证明是 TA-TXN 与 TA-2）。

### 7.3 Windows 差异与防假阳性

- 不用 `status!==0` 作为证据（`status` 可为 null）；必须记录 `exitCode/signal`。
- `kill()` 可能返回 false（已退出）；先断言仍存活再 kill。
- 子进程先经 init/迁移，否则新库无表；父在子 exit 后才开库。

## 8. 同名 `archiveWrite` digest 错配（B 轮）与 legacy 冻结

### 8.1 根因（已核实）

`sqlite-kernel.mjs:268` 先写最终文件，`:272` 才 BEGIN，`:274-276` 插 archives；同名行存在时事务在 `:274` 失败回滚，文件已被覆盖 → 旧 digest + 新字节 → `ARCHIVE_DIGEST_MISMATCH` 永久。

### 8.2 修复不变量（B 轮 TB-1 证明）

1. 任何已存在 path 的最终文件在 COMMIT 前不得被覆盖；2. DB digest 必须等于文件字节；3. 重试失败后旧归档仍可读、digest 不变；4. 幂等返回不写文件；5. 崩溃窗口可恢复。

### 8.3 机制（B）

临时文件（attempt 级 path，含 tmp 后缀）→ 写 → `fsync` → `rename` 到最终名 → 单事务登记 digest/count/file_written。Windows `renameSync` 覆盖已实测可行（附录 A）；杀软占用映射 `ARCHIVE_RENAME_BUSY`（可重试）。临时文件清理放 `finally`。

### 8.4 legacy 冻结（Q5/Q6）

- `archive_id IS NULL` 的行：只能被旧 `archiveWrite` 继续使用，或只读（`archiveRead`）——不进入 B/C/D；A 的 prepare 不命中、不补写 ID，但**参与 name 冲突与 claim 检查**。
- A **不修** `archiveWrite`（file-first/REPLACE）、**不改** `:97/:267/:276/:304`。
- `repairArchives` 在 A/B 之间禁止运行（会把 prepared 无文件行当孤儿删除，`store.mjs:537-544`）；B 前必须加白名单或等价保护。
- TA-9 删除，归 B 的 TB-1；A 验收注明“R5 约束 6 由 B 证明”。

## 9. 路径、根目录与 A 的精确改动清单

### 9.1 旧绝对 path

`archiveRead`（`:304`，A 不改）对绝对 path 原样 `readFileSync`，旧行可读；新 prepare 写相对名（`archiveRelPath`），`UNIQUE(fp,path)` 字符串不互撞。A **不宣称** repair 对旧 path 兼容（已知缺陷 `store.mjs:537`，Q6 冻结）。

### 9.2 根目录共存

- A 的 `archivePrepare` 只存相对 path；根由 `archiveRootFor(dbPath)` 解析（`dirname(db)/archive`），但 **A 不建目录、不写文件**（B 才建/写）。
- 旧 `archiveWrite` 继续用 `dir/archives` + 绝对 path；`meta().archiveDir` 仍返回 `dir/archives`（A 不改）。
- A 期间存在两个候选根：`dir/archive`（新任务）与 `dir/archives`（旧任务）；B 统一改用 `archiveRootFor` 并兼容旧文件。`migrate.mjs:28` 默认 `archives` 与 B 的新根不一致，记 P3（B 处理）。

### 9.3 A 允许改动的精确清单（实现轮）

| 文件 | 改动 | 行号归属 |
|---|---|---|
| `whale/docs/phase2/schema.sql` | `archives` 末尾加 `archive_id TEXT` | 新行；需单独 diff 审查 |
| `whale/tools/lib/sqlite/init.mjs` | 新增导出 `migrateArchiveId(db)`（不改变 `applyWritableContract` 语义） | 新增函数；需单独审查 |
| `whale/tools/lib/storage/sqlite-kernel.mjs` | 初始化序列加 `migrateArchiveId` 调用（namespace 之后）、新增 `archivePrepare`、`commitOrUnknownDetailed`；旧 `commitOrUnknown` 不动；不改 `archiveWrite/archiveRead/meta` | 新增 + 初始化段 |
| `whale/tests/archive-a.test.mjs` | 新增 TA 测试 | 新文件 |
| `whale/tests/archive-a-child.mjs` | 子进程 helper（keepalive/kill/mid/prepare/barrier） | 新文件 |

**B 归属（A 不改）**：`:97`（archiveDir）、`:267-268`（文件名/写文件）、`:272-276`（path 绝对/事务内插行）、`:282-283`（REPLACE）、`:304`（裸读）、`meta().archiveDir`、`repairArchives`。

### 9.4 既有测试影响（A 轮）

- `kernel-init-contract.test.mjs:173`（KI-4b `stage='namespace'`）**不需要改**：迁移在 namespace 之后。
- `kernel-init-contract.test.mjs:312`（`dir/archives/a-lock.json`）**不需要改**：A 不改根目录。
- `kernel-sqlite.test.mjs:65-73`（S2-5）与 KI-5（`:194-203`）**A 轮不改**；B 的 TB-1 才改断言。
- A 新增列对既有 15+11 项应无行为影响（回归验证）。

## 10. A/B/C/D 职责

| 阶段 | 职责 | A 的接口/不变量 |
|---|---|---|
| **A** | `prepared` + 完整清单（单事务）；Kernel 生成 `archive_id`；幂等/指纹恢复；TXN 对账 | 不写文件、不删热区、不写 `archive_events`；path 相对；失败零残留 |
| B | 写文件（tmp+fsync+rename）、登记 digest/count、`file_written`；接管 `archiveWrite` 重写与根统一 | 输入只有 `archiveId`；不得覆盖已完成 path；修复 digest 错配 |
| C | 写 `archive_events`、`indexed` | 逐条 hash 等于清单 |
| D | 校验 → 删热区 → `archive_items.active=0` → `completed` | 删除与 completed 同事务 |

- legacy（`archive_id IS NULL`）不进入 B/C/D（Q5）；B 前必须解决 repair 白名单（Q6）。
- `archiveAbandon` 未实现（Q11）：A 不提供 failed 创建路径；TA-10 用 raw fixture 并标注 forward-compat。

## 11. 测试计划与验收

### 11.1 本轮（设计）验收

只新增本文件；`git status --short` 只有它；无 `.mjs/.sql` diff；不改既有测试；push 按授权。

### 11.2 A 实现轮测试矩阵

统一要求：fixture 用 `hash.mjs` 的 `eventHash` 语义；断言精确 `code`/`info.stage`/`info.reconcile`；失败后**先在原连接**验证无打开事务，再 close+reopen 查零残留；并发用起跑屏障（stdin 行或 ready 文件轮询）；真实子进程：TA-4/5/6/7/TA-MIG-5/TA-BUDGET-1；测试固定 N=20（除非注明）；临时目录/child/注入一律 `finally` 清理。

| ID | 用例（前置 → 执行 → 断言） | 证明 | 子进程 |
|---|---|---|---|
| TA-1 | 空库+种 20 events → prepare → 重开：archives 1 行 prepared、items 恰 20 且集合==ids、`fp` 正确、`active=1`、`event_hash === resolveEventHash(ev).hash`、`expected_count=20`、`ids_digest=idsDigest(ids)`、path 相对、`digest/count/completed_at/error` 为 NULL、返回 `status='prepared'`、`attempt=1`、`recovered=false/committed=true`、ID `arcid-`；events 全行快照不变、`archive_events` 0、两个根目录均无文件 | A 写集正确 | 否 |
| TA-1b | raw 造 prepared 行 name 后缀 `-a7` → 再 prepare 同 ID/同集 → 返回 `attempt=7`（name 后缀派生） | attempt 公式 | 否 |
| TA-2 | 安装测试 trigger：第 2 条 `archive_items` INSERT 时 `RAISE(ABORT)`（事务中段失败）→ 错误映射、原连接 `BEGIN IMMEDIATE` 成功（无打开事务）→ ROLLBACK；再 close+reopen：两表 0 行、events/archive_events 不变、无文件、别的归档 digest 不变、`busy_timeout=5000`、`integrity_check=ok`、`foreign_key_check` 空 | 部分 INSERT 后回滚 | 否 |
| TA-3 | 同 ID：同内容 → recovered、行数/attempt 不变；ids 集合变 → `ARCHIVE_ID_CONFLICT`；乱序 ids → 同 digest、recovered；raw 篡改 `expected_count`/`ids_digest` → `ARCHIVE_ID_CONFLICT`；同 ids 文本变（hash-only）→ recovered（已知边界，文档记录） | 幂等/冲突轴 | 否 |
| TA-4 | 父用 A schema 预建库、种 20 disjoint events → 8 子进程同 ID 同 ids，stdin barrier 同时 prepare → 8 个 name 全等、各 `attempt=1`、库 1 行、items 恰 20（集合==ids）、无 `ARCHIVE_NAME_TAKEN`/原始 UNIQUE | 并发幂等 | 是 |
| TA-5 | 8 子进程不同 ID、同一组 20 events、barrier → 恰 1 成功，7 个 `ARCHIVE_EVENT_CLAIMED`（eventId 正确）、各自两表 0 行、成功者 20 items、失败者未改成功者 active | claim 唯一 | 是 |
| TA-6 | A-KILL-1（§7.1）3 轮独立目录 | COMMIT 后持久性 | 是 |
| TA-7 | A-KILL-2（§7.2）3 轮 | COMMIT 前零残留 | 是 |
| TA-8 | raw 种 Adapter 式旧绝对 path completed 行（`archive_id/ids_digest=NULL`、items active=1）→ `archiveRead` 成功；新 prepare 写相对 path；legacy 行/items 不变 | 旧 path 只读 | 否 |
| ~~TA-9~~ | 移到 B 的 TB-1（不同 payload、旧文件/旧 digest 不变） | R5 约束 6（B 证明） | 是 |
| TA-10 | raw 造 **两个** failed 行（各带 2 items，不同 name/path）→ 同 ID 再 prepare：两旧行仍 failed（name/path 不变）、两组 items 均 `active=0`、返回 `attempt=3`、新 name/path、无文件；再测 prepared+failed 共存（非 failed 优先、不新建） | failed 重试前向兼容/排序 | 否 |
| TA-TXN-1 | patch `COMMIT` 使“实际已提交后抛错” → rollbackQuiet 报 no transaction → 视为干净；reconcile committed → 返回成功、不重放；kernel 仍可用；BEGIN 计数 1 | committed 态/poison 判据 | 否 |
| TA-TXN-2 | COMMIT 抛错且实际未提交 → reconcile absent、`rolledBack:true`、抛 `TXN_UNKNOWN(info.reconcile='absent')`；首调 BEGIN=1；调用方显式重试一次成功；总 BEGIN=2 | absent 才可重试 | 否 |
| TA-TXN-3 | 对账库文件缺失/无表 → `unknown`；不创建空库（文件仍不存在）；不重试（BEGIN 计数 1） | unknown 安全 | 否 |
| TA-TXN-4 | 提交后 raw 删 1 条 item（items 不完整）→ reconcile corrupt、抛 `TXN_UNKNOWN(corrupt)`、不重放 | corrupt | 否 |
| TA-TXN-5 | patch `ROLLBACK` 抛真实 IO 错误（非 no-transaction）→ `poisoned:true`、连接已 close、后续调用 `KERNEL_POISONED`、新 kernel 可打开且数据不重复 | poisoned 收尾 | 否 |
| TA-TXN-6 | 计数断言：unknown/corrupt 恰 1 次 `BEGIN IMMEDIATE`、0 次重放 INSERT；absent 首调 1 次 + 显式重试 1 次；`info.reconcile` 精确匹配 | 禁止盲目重放 | 否 |
| TA-TXN-OLD-1 | patch COMMIT 抛错 → 旧 `k.tx` 与 `k.archiveWrite` 均抛 `TXN_UNKNOWN`（不得静默成功）；`tx` 无行变化；archiveWrite 文件残留记为已知 B 缺陷 | 旧 wrapper 契约 | 否 |
| TA-FP-1 | 无 ID 首次 → 生成 `arcid-` 并写库 | 生成 | 否 |
| TA-FP-2 | 无 ID、同 ids 再次 → 指纹复用同 ID、recovered、行数不变 | 复用 | 否 |
| TA-FP-3 | 无 ID、不同 ids（与第一个归档不相交）→ 新 ID、新行 | 0 命中 | 否 |
| TA-FP-4 | raw 造 **post-D** completed 行（items `active=0`、`events` 已删）→ 无 ID 同 ids 指纹命中 → recovered committed、不读 events | completed 幂等真实场景 | 否 |
| TA-FP-5 | raw 两条**不同 archive_id** 的有 ID 行同指纹（同 ids_digest/expected_count）+ 一条 legacy NULL 同指纹 → 仍 `ARCHIVE_ID_AMBIGUOUS`（证明 NULL 过滤且不与 legacy 混合）；另一组：1 条有 ID + 1 条 legacy NULL → 命中有 ID 行、不 ambiguous | 指纹 NULL 过滤 | 否 |
| TA-FP-6 | ids 乱序 → 同 `ids_digest`、复用 | 顺序无关 | 否 |
| TA-MIG-1 | 用**冻结的 pre-A DDL fixture**（raw DatabaseSync 建库，无 archive_id、有数据/旧行）→ 打开 kernel：`archive_id` 为最后一列、索引 unique 且 `(fp,archive_id)`、guards 在、PRAGMA 四项不变、旧行全等且 `archive_id IS NULL`、不 backfill、全表快照、`integrity_check=ok`、`foreign_key_check` 空 | 旧库迁移 | 否 |
| TA-MIG-2 | 新库打开：列在末尾、索引在、可 prepare | 新库路径 | 否 |
| TA-MIG-3 | (a) 有列无索引 → 打开补索引；(b) 索引存在但非 unique/列不对（`CREATE INDEX ux_archives_fp_archive_id ON archives(fp)`）→ `KERNEL_INIT_FAILED` + `causeCode='ARCHIVE_ID_INDEX_CONFLICT'`、不静默接受；(c) 正确索引 → no-op | 索引校验 | 否 |
| TA-MIG-4 | patch `DatabaseSync.prototype.exec` 使 `CREATE UNIQUE INDEX` 抛错 → ROLLBACK、close、`KERNEL_INIT_FAILED(stage='migration')`；raw 查无列/无索引；目录可 rename/delete（证明句柄已释放）；立即重开成功 | 失败收尾 | 否 |
| TA-MIG-5 | pre-A fixture + 8 子进程（各自 disjoint 20 events、文件 barrier）→ 全部 init 成功且各 prepare 一次；结束后列/索引/triggers 在、无 duplicate 残留、8 行 | 并发迁移 | 是 |
| TA-NAME-1 | legacy 同名（同 fp）→ `ARCHIVE_NAME_TAKEN`、零写入；跨 fp legacy 同名 → 同样 `ARCHIVE_NAME_TAKEN` | name 全局 PK/legacy | 否 |
| TA-NAME-2 | 显式 name 含 `../`、`\`、`/`、空格、非 ASCII、空 → `ARCHIVE_NAME_INVALID`、零残留 | path 校验 | 否 |
| TA-NAME-3 | failed 重试显式带旧 name → 忽略、新 name、不撞 PK | Q3 | 否 |
| TA-NAME-4 | 两进程不同 ID、同一显式 name、barrier → 1 成功、1 `ARCHIVE_NAME_TAKEN`（不是原始 UNIQUE） | 并发同名 | 是 |
| TA-LEGACY-1 | legacy completed 行 items active=1 + 新 ID 同事件 → `ARCHIVE_EVENT_CLAIMED`（带 eventId）；legacy 行/items/文件不变；新归档零行 | legacy claim | 否 |
| TA-BUDGET-1 | 外部进程 `BEGIN IMMEDIATE` 持锁 > `OP_DEADLINE_MS` → `MEMORY_DB_BUSY` 且 `stage='archive-prepare'`（精确）、零残留、`busy_timeout` 恢复 5000、耗时在 `[OP_DEADLINE_MS-500, OP_DEADLINE_MS+1500]` | deadline/busy | 是 |
| TA-GATE-1 | 同进程两 prepare 同 ID 并发 → 无死锁、库 1 行、两结果一致 | Gate 串行 | 否 |
| TA-GATE-2 | 外部租约占住 gate（长 tx）→ prepare `MEMORY_DB_BUSY(stage='gate')`、零行、gate 释放后成功 | Gate 超时 | 否 |

### 11.3 变异测试清单（实现错误必须让测试变红）

| 变异 | 应红用例 |
|---|---|
| M1 删 `begin()` 的 finally 恢复 busy_timeout | TA-BUDGET-1 |
| M2 把 `BEGIN IMMEDIATE` 换成裸 `BEGIN` | TA-5（并发 claim）/TA-BUDGET-1 |
| M3 清单用 `INSERT OR REPLACE` | TA-2（hash 被改/claim 被抢）、TA-5 |
| M4 只 INSERT 不校验 `event_hash` | TA-2（hash 不符仍成功） |
| M5 failed 重试复用旧 name | TA-NAME-3 |
| M6 completed 不查 event_id 集合/ids_digest/expected_count | TA-3（raw 篡改）、TA-FP-4 |
| M7 迁移把 schema exec 放进事务 | TA-MIG-1/2（必挂） |
| M8 迁移失败不 ROLLBACK/close | TA-MIG-4（重开/目录删除失败） |
| M9 指纹 SQL 去掉 `archive_id IS NOT NULL` | TA-FP-5（混合 legacy NULL 会 ambiguous） |
| M10 幂等命中不比较 expected_count | TA-3（raw 篡改） |
| M11 name 检查移到事务外 | TA-4（8 进程偶发 NAME_TAKEN） |
| M12 COMMIT 错误被吞、不抛 `TXN_UNKNOWN` | TA-TXN-OLD-1 |
| M13 completed 分支读 events/重算 hash | TA-FP-4（post-D 无 events） |
| M14 recovered attempt 不用 name 后缀 | TA-1b |

### 11.4 审查问题 → 章节 → 测试追溯

| 审查项 | 设计落点 | 测试 |
|---|---|---|
| 1 迁移顺序 | §0-1/§2.3 | TA-MIG-1/2；KI-4b 不改 |
| 2 旧 commitOrUnknown | §5.1 | TA-TXN-OLD-1 |
| 3 poisoned | §5.1/§5.3 | TA-TXN-1/5 |
| 4 name/attempt 事务内 | §2.4/§3.2 | TA-4/TA-NAME-4/TA-1b |
| 5 completed 幂等 | §2.4/§3.2 | TA-FP-4/TA-3 |
| 6 TA-MIG-3 | §2.3/§11.2 | TA-MIG-3 |
| 7 重放观测 | §5.3/§5.4 | TA-TXN-6 |
| 8 真 kill | §7 | TA-6/TA-7 |
| 9 回滚证明 | §6/§11.2 | TA-2/TA-3 |
| 10 变异 | §11.3 | M6/M9/M10/M13 |
| 11 seam | §5.4/§14 | TA-TXN/TA-MIG-4 |
| 12 旧库 fixture | §11.2 | TA-MIG-1/5 |
| 13 TA-10 | §11.2 | TA-10 |
| 14 legacy name | §2.4/§11.2 | TA-NAME-1/TA-LEGACY-1 |
| P2-2 attempt 公式 | §2.4 | TA-1/TA-1b |
| P2-3 migration 调用点 | §2.3 | TA-MIG-4 |
| P2-4 二次包装 | §2.3/§6 | TA-MIG-4（causeCode 原始码） |
| P2-6 status 返回 | §3.1 | TA-FP-4（completed） |
| P2-7 fromAt/toAt | §3.1/§3.2 | TA-1（派生值） |
| P2-8 索引 index_info | §2.3 | TA-MIG-3b |
| P2-9 列序 | §2.2 | TA-MIG-1 |

### 11.5 命令与判定

```bash
# cwd = whale/（Node v24.21.0）
node --check tools/lib/storage/sqlite-kernel.mjs
node --check tools/lib/sqlite/init.mjs
node tests/archive-a.test.mjs
node tests/kernel-sqlite.test.mjs            # 15 项回归，A 不改断言
node tests/kernel-init-contract.test.mjs     # 11 项回归，A 不改断言
node tests/storage-contract.test.mjs
node tests/kernel-atomic-parity.test.mjs
node tests/kernel-s1-acceptance.test.mjs
node tests/kernel-s1-legacy-parity.test.mjs
node tests/memory-phase1.test.mjs
node --test tests/memory-phase11.test.mjs
node tests/sqlite-migrate.test.mjs
# 仓库根
node whale/tests/sqlite-adapter.test.mjs
```

判定：

1. §11.2 全过；TA-4/5/6/7/TA-MIG-5 连跑 3 轮一致。
2. §11.3 每个变异至少让一个用例变红（实现轮人工/脚本验证并记录）。
3. 既有 15+11 项零回归；A 不改任何既有测试（B 才改）。
4. `git diff --stat` 只含 §9.3 列出的文件；无 `INSERT OR REPLACE` 新增行；`archives.path` 新行相对。
5. A 验收**不**宣称 R5 约束 6；写明“由 B 的 TB-1 证明”。

## 12. 风险清单

| 等级 | 风险 | 证据 | 对策 |
|---|---|---|---|
| P0 | 迁移顺序错误 → 既有 KI-4b 必红 | `kernel-init-contract.test.mjs:173` | §2.3 迁移放 namespace 后 |
| P0 | 旧 wrapper 吞 COMMIT 错误 → 静默丢写 | 双审 §二-2 | §5.1 旧实现不动 + TA-TXN-OLD-1 |
| P0 | name/attempt 事务外 → 8 进程 flaky | 双审 §二-4 | §3.2 全部移入事务 |
| P0 | completed 幂等与事件校验矛盾 | 双审 §二-6 | §2.4 items 判定、不读 events |
| P1 | poisoned 连接复用/持锁 | 双审 §二-3 | §5.1 close + KERNEL_POISONED |
| P1 | 旧 legacy claim 永久占用 | 旧 `archiveWrite` 的 items 语义（`active=1`）；实现轮以 TA-LEGACY-1 固化 | TA-LEGACY-1，B 统一 |
| P1 | repair 删除 prepared 无文件行 | `store.mjs:537-544` | A/B 间禁跑 repair；B 前白名单 |
| P1 | 共享 helper 改四路行为 | 双审 §二-2 | detailed 独立实现 |
| P2 | archiveRead prepared ENOENT | `:304` | B 映射 `ARCHIVE_NOT_WRITTEN` |
| P2 | 双根目录（dir/archive vs dir/archives） | §9.2 | B 统一；migrate.mjs P3 |
| P3 | name 非 ASCII/空格 legacy | `init.mjs:115-121` | `ARCHIVE_NAME_INVALID`，不静默改写 |
| P3 | 测试依赖 10s 预算/4096ms deadline 抖动 | 既有实测 | 固定 N=20 + barrier + 区间断言 |

## 13. 不做清单

- 不实现 A/B/C/D；本轮只写设计。
- 不改 `archiveWrite`/`archiveRead`/`meta`、`:97/:267/:276/:304`（B）。
- 不改 `repairArchives`（Q6）；不迁移旧绝对 path。
- 不修 R5 约束 6 / TB-1（B）。
- 不实现 `archiveAbandon`（Q11）。
- 不改 `archives.name` PK、不建库/不跑 TA、不导出 `reconcile`。
- 不扩大 `OP_DEADLINE_MS`、不改 `INIT_BUDGET_MS`。

## 14. 待裁决 / 实现前门槛

实现前仍需：

1. 用户/ChatGPT 批准 `schema.sql`、`init.mjs`、`sqlite-kernel.mjs` 的最小 diff（§9.3）。
2. **是否允许导出 `reconcile` 或加 test-only seam**：当前设计不导出、用 `_raw.exec`/原型 patch 构造测试；若审查要求直接单测，需单独批准。
3. **是否接受 `KERNEL_POISONED` 作为新错误码**（poisoned 后任何调用的可观测形状）；替代方案是让后续调用抛原始 “database is not open”，但不可观测、不建议。
4. A 实现轮的分支/基线（当前 `impl/archive-state-machine-a`）。

设计层面用户已定死 Q1-Q9、TA-9→B、abandon 不做；本轮不新增状态机语义。

## 附录 A：实测证据（Node v24.21.0 / Windows）

| 实验 | 结果 |
|---|---|
| `BEGIN IMMEDIATE` 内 `db.exec(schema.sql)` | `ERR_SQLITE_ERROR: Safety level may not be changed inside a transaction` |
| 事务内单独 `PRAGMA synchronous=FULL` | 同错（即使已是 FULL） |
| 事务内 ALTER + 部分唯一索引 | 成功；COMMIT 后索引在 |
| 部分唯一索引 | prepared 重复拒；failed+prepared 共存；两 failed 共存 |
| 事务内失败后 | ROLLBACK 可恢复（事务仍打开） |
| `recursive_triggers` / guard | 0；immutable 拦 UPDATE；REPLACE 绕过并改 hash |
| WAL 可见性 | 未提交行对新连接不可见 |
| `new DatabaseSync(缺失文件)` | 父目录存在 → 建 0 表空库 |
| 迁移竞态 8 进程 | **未在本轮复跑**；实现轮由 TA-MIG-5 验证（待验证假设：事务外并发 table_info 可能撞 `duplicate column name`，事务内串行化消除） |
| 父杀子进程 | `code=null, signal='SIGTERM'`（非 null） |
| `await new Promise(()=>{})` 保活 | TLA 61ms exit 13；async main 105ms exit 0 |
| 旧 archiveWrite 行 | `status=completed`、`ids_digest=NULL`、`path` 为绝对路径；`archive_id` 列在 ALTER 后为 NULL（旧行无清单/ID 语义） |
| `path.join(root, 绝对路径)` | 拼出非法路径 |
| `DatabaseSync` 实例 `exec` patch | 可遮蔽原型方法（测试 seam 依据） |

## 附录 B：相对 `af62694` 的修订点

| 审查项 | 修订 |
|---|---|
| 1 迁移顺序 | §0-1/§2.3 改为 namespace 之后；KI-4b 断言不动；busy stage/causeCode 写明 |
| 2 旧 wrapper | §5.1 保持原实现、无条件抛 `TXN_UNKNOWN`；新增 TA-TXN-OLD-1 |
| 3 poisoned | §5.1 区分 no-transaction/脏连接；close + `KERNEL_POISONED`；`rolledBack:false` 不重试；TA-TXN-1/5/6 |
| 4 name/attempt | §3.2 步骤 3-7 全在事务内、ID 优先、legacy 参与 name 检查；attempt 公式写死；TA-4/TA-NAME-4/TA-1b |
| 5 completed | §2.4 items 全行集合判定、不读 events；事件/hash 只在新 attempt（事务内重 SELECT）；TA-FP-4 |
| 6 TA-MIG-3 | 删除“有索引无列”；改为有列无索引/索引定义不符（index_info+sql 校验） |
| 7 重放观测 | §5.4 + TA-TXN-6 计数 `BEGIN IMMEDIATE`/INSERT 与 `info.reconcile` |
| 8 真 kill | §7 等 300–500ms、`exitCode===null`、kill 后断言 exit、TA-7 COMMIT 前阻塞 |
| 9 回滚证明 | §6 + TA-2 中段 trigger 失败、原连接无事务、close+reopen、integrity/FK |
| 10 变异 | §11.3 M6/M9/M10/M13/M14；TA-3 raw 篡改、TA-FP-5 混合 NULL、TA-FP-4 |
| 11 seam | §5.4 patch `_raw.exec`/原型、finally 还原；不导出 reconcile；§14 待裁决 |
| 12 旧库 fixture | §11.2 冻结 pre-A DDL；TA-MIG-1/5 不用 A schema 建库 |
| 13 TA-10 | 两个 failed + prepared/failed 共存排序 |
| 14 legacy name | TA-NAME-1 同 fp/跨 fp legacy 同名；TA-NAME-4 并发同名 |
| P2-2/P2-3/P2-4/P2-6/P2-7/P2-8/P2-9 | §2.4/§2.3/§3.1/§2.2 对应改写 |
| P3 | TA-11 改为 TA-MIG-1…5；子进程清单补 TA-BUDGET-1；N 固定 20；cleanup 写清 |
