# A 阶段归档状态机设计（按双审修订）

> 状态：设计修订 R-A2（docs-only）。基线 `d9d8dc3`；目的：把 `whale/docs/phase22/reviews/A_DESIGN_REVIEW_FULL_3f8cc69.md` 的 P0/P1 场景逐条落成约束与可验证测试。整体方向不变：`archive_id` 与 `name` 分离、A 只写 `prepared` + 完整清单、禁 `INSERT OR REPLACE`、COMMIT 未知禁止重放。
> 本轮只改本文件；不改 `.mjs/.sql`、不实现 A/B/C/D、不建库、不运行 TA、不改 `repairArchives`。`schema.sql` / `init.mjs` 的实际 diff 仍需单独审查。
> 上游硬约束：`R5_ACCEPTANCE_RECORD.md` §2（六条）与 `R5_REVIEW_RECORD.md` §6（A 阶段五条）。

## 0. 用户已定死的决定（本文不再作为开放问题）

1. **迁移事务**：`schema.sql` 在事务外执行；然后 `BEGIN IMMEDIATE`；事务内 `PRAGMA table_info` 检查 `archive_id`、必要时 `ALTER`、创建部分唯一索引；COMMIT；任一步失败 ROLLBACK 并关闭失败连接。正式初始化契约先完成。
2. **Q2（指纹）**：指纹恢复只查 `archive_id IS NOT NULL`；Adapter 旧行不参与。
3. **Q3（failed 重试）**：旧 failed 行保留、不删不覆盖、不抢新 attempt 名称；新 attempt 必须用新 name；未提供 name 时由 Kernel 生成新 name。
4. **Q4（completed 幂等）**：只校验 `expected_count`、`ids_digest`、清单行数、event_id 集合；**不**从已删热区重算 `event_hash`。
5. **Q5（legacy）**：`archive_id IS NULL` 的行只读或继续旧接口，不进入 B/C/D。
6. **Q6（repair）**：A 不改 `repairArchives`；A/B 之间受控环境禁止运行现有 repair；B 前必须解决 prepared 无文件行的白名单。
7. **Q7（对账连接）**：COMMIT 对账用只读连接；缺失数据库、无法打开、缺表一律 `unknown`，不得创建空库。
8. **Q8（deadline）**：不扩大生产 `OP_DEADLINE_MS`；并发测试固定规模、起跑屏障、种子数据，验证现有值下行为。
9. **Q9（A 的 diff）**：§9.3 给出精确文件/函数/行清单：`:97/:267/:276/:304` 全部归 **B**，A 不改 `archiveWrite`/`archiveRead`/`meta()`。
10. **TA-9 移到 B**：A 验收写“R5 约束 6 由 B 的 TB-1 证明，A 不宣称”。
11. **`archiveAbandon` 本轮不实现**：文档标记“未实现功能”，不为补状态机扩范围。

## 1. 已核实事实

### 1.1 `archives`（`whale/docs/phase2/schema.sql:118-136`；现已新增 `archive_id`，见 §2.2）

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
| 无 `archive_id` | 当前表**没有**该列（全仓库仅文档出现），A 的前置 schema 变更见 §2.2 |

### 1.2 `archive_items`（`schema.sql:141-150`）

`archive_name`（FK CASCADE）、`event_id`、`event_hash`、`active` CHECK(0/1)、`PK(archive_name,event_id)`、**部分唯一** `ux_archive_items_claim(event_id) WHERE active=1`（`:149`）。

### 1.3 guard 触发器（`whale/tools/lib/sqlite/init.mjs:19-35`）

- `trg_archive_items_immutable`：BEFORE UPDATE OF `archive_name,event_id,event_hash,fp`（WHEN 同 id）→ ABORT。
- `trg_archive_items_no_delete`：BEFORE DELETE WHEN 所属 archives.status ∈ `file_written/indexed/completed` → ABORT；**`prepared` 项可被裸 DELETE**。
- `PRAGMA recursive_triggers` 默认 0；`INSERT OR REPLACE` 在默认下绕过 immutable 静默改 `event_hash`/抢 `archive_name`（R5 实测）；`UPDATE active=0` 放行。

### 1.4 Kernel 现状（`whale/tools/lib/storage/sqlite-kernel.mjs`，A 不改的既有路径）

- `:97` `archiveDir = dir/archives`；`:104` `DatabaseSync`；`:110-140` 初始化（契约 + DDL 重试 + namespace）；`:127` `applyWritableContract(db)`。
- `archiveWrite`（`:261-298`）：写最终文件（`:268`）→ `begin(deadline,'archive')`（`:272`）→ `INSERT archives`（`:274-276`，`path`=绝对路径）→ `file_written` → `INSERT OR REPLACE` 清单（`:282-283`）/`archive_events`（`:284-285`）→ `indexed` → `completed` → COMMIT（`:291`）。
- `archiveRead`（`:299-310`）：`readFileSync(row.path)`（`:304`），绝对/相对都不处理，prepared 行会 `ENOENT`（P2-10，A 不改，B 处理）。
- `meta().archiveDir`（`:311`）= `dir/archives`。

### 1.5 Adapter 与 repair（`whale/tools/lib/sqlite/store.mjs`）

`beginArchive`（`:397-424`）写 `ids_digest`、`path` 相对、**不写 `archive_id`**（`:414-419`）→ 正是 Q2 要排除的行。`repairArchives`（`:531-584`）的 prepared 分支：文件不存在即删 items + archives（`:537-544`），且 `:537` 用 `path.join(archivesDir, t.path)`，对旧绝对 path 会拼出非法路径（R5 P1）。A 不改；A/B 之间禁跑 repair。

### 1.6 哈希契约（`whale/tools/lib/sqlite/hash.mjs:103-119`）

`resolveEventHash(event)`：stored hash 与重算不一致抛 `HASH_MISMATCH`；`idsDigest(ids)` = 排序后 join `\n` 再 sha256 → **ids 顺序不影响**。

## 2. `archive_id` 与 schema 迁移

### 2.1 概念

- `archive_id`：**一次逻辑归档操作**的稳定标识，跨 attempt/进程/重启不变。
- **生成方是 Kernel**（用户裁决）：`archivePrepare` 首次执行时生成 `arcid-<uuid>`（`randomUUID`），写库并返回；同操作技术性重试传回该 ID。
- `name`：单次 attempt 的内部主键（文件名/`archive_events.archive_name`），Kernel 依 `(fp, archive_id, attempt)` 生成（`attempt` 为派生值，见 §2.2-5）；失败重试换新 name。
- 二者不得合并。`archive_id` 为 NULL 的行是 legacy（Adapter/旧 archiveWrite），不参与 A 的幂等与 B/C/D。

### 2.2 最小 schema 变更（已获 Q1 批准；实现前需单独 diff 审查）

1. `schema.sql` 的 `CREATE TABLE IF NOT EXISTS archives` 增加 `archive_id TEXT` 列（只加列，**索引不写进 schema.sql**，否则旧库缺列时 `db.exec(schema)` 立即失败）。
2. 索引由 Kernel 迁移代码在 `ALTER` 之后建：
   ```sql
   CREATE UNIQUE INDEX IF NOT EXISTS ux_archives_fp_archive_id
     ON archives(fp, archive_id)
     WHERE archive_id IS NOT NULL AND status <> 'failed';
   ```
3. 新库：schema 建表已含列 → 迁移只建索引；旧库：schema 对已存在表为 no-op → 迁移补列再建索引。
4. 不改 `archives.name` PK、不改 `UNIQUE(fp,path)`、不加表；`init.mjs` 只增加迁移调用（见 §2.3），不改 `applyWritableContract` 语义。
5. **不新增 `attempt` 列**：`archives` 真实列见 `schema.sql:118-136`，没有 `attempt`。`attempt` 是**派生值** = 同一 `(fp, archive_id)` 已有行数 + 1（含 failed 行），只用于 name 后缀、API 返回值与错误信息；SQL 不读写该列，测试只断言返回值。

### 2.3 迁移事务（用户定死的顺序）

`ensureSchema`/初始化顺序改为：**正式契约 → 迁移 → namespace**。

```text
createSqliteKernel(dbPath):
  db = new DatabaseSync(dbPath)
  initWithRetry():
    1. applyWritableContract(db)          // 事务外：WAL/FULL/FK/busy_timeout + db.exec(schema.sql) + guards
    2. migrateArchiveId(db)               // 新步骤，见下
    3. INSERT OR IGNORE INTO namespace(...)

migrateArchiveId(db):
  try { db.exec('BEGIN IMMEDIATE') }
  catch e: throw e                        // BEGIN 即 busy：无事务可回滚 → 交给 initWithRetry 重试，不 close
  try:
    cols = db.prepare("PRAGMA table_info(archives)").all()
    if !cols.some(c => c.name === 'archive_id'):
        db.exec('ALTER TABLE archives ADD COLUMN archive_id TEXT')
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_archives_fp_archive_id ...')
    db.exec('COMMIT')
  catch e:
    try { db.exec('ROLLBACK') } catch {}  // 尽力回滚
    if isBusy(e): throw e                 // busy 族：不 close，按预算重试
    try { db.close() } catch {}           // 确定性失败：best-effort close 后再抛
    throw KERNEL_INIT_FAILED(stage='migration', causeCode=e.code)
```

强制点：

- `schema.sql` **必须在事务外**执行。原因：`schema.sql:12-15` 含 `PRAGMA synchronous = FULL`，事务内必报 `Safety level may not be changed inside a transaction`（双审实测；`journal_mode` 事务内静默 no-op）。
- `table_info` 放在 `BEGIN IMMEDIATE` **之内**：8 进程实测事务内 0 竞态、事务外 5 轮 1 次 `duplicate column name`。**不允许**吞 duplicate column 后不复查；若 ALTER 后重读仍缺列 → 抛错。
- **确定性与 busy 两条收尾分支**（与上方代码块一致）：
  - **确定性失败**（非 busy 族，例如索引创建/ALTER 报错）：ROLLBACK（尽力）→ `db.close()`（best-effort）→ 抛 `KERNEL_INIT_FAILED`（`stage='migration'`，`causeCode` 为原始码）。失败后连接不得再使用，库必须能立即重开（TA-MIG-4）。
  - **busy 族**（`SQLITE_BUSY`/`SQLITE_LOCKED`/`database is locked`，含 `BEGIN IMMEDIATE` 阶段）：ROLLBACK 尽力、**不 close**、原样抛出，由 `initWithRetry` 在 `INIT_BUDGET_MS` 内重试；预算耗尽才收场。
  - 无论哪支，都不得留下打开的事务；`initWithRetry` 的 `db.close()` 只发生在确定性失败抛出前。
- 半迁移：迁移失败回滚后库应无 `archive_id` 列/无索引（或均已存在），重开必须成功；测试 TA-MIG-4 覆盖。

### 2.4 查询、幂等与校验集合

**带 ID 的查找（3a）**（`archive_id IS NOT NULL` 隐含在 ID 分支）：

```sql
SELECT * FROM archives
WHERE fp=? AND archive_id=?
ORDER BY (status='failed') ASC, created_at DESC, rowid DESC
LIMIT 1
```

- 非 failed 行优先（P1-4）：failed 与非 failed 可同 ID 共存（部分索引排除 failed），无序查询可能取到 failed 旧行再插新行 → 撞 `UNIQUE(fp, archive_id)`。
- **指纹恢复（无 ID）**：`WHERE fp=? AND ids_digest=? AND expected_count=? AND status<>'failed' AND archive_id IS NOT NULL`（Q2）。0 行 → 生成新 ID；1 行 → 复用（`recovered:true`）；>1 → `ARCHIVE_ID_AMBIGUOUS`。
- 同 ID 命中后的判定（按 `status`）：
  - `completed`：比对 `expected_count`、`ids_digest`、`archive_items` 行数、event_id 集合（Q4）；一致 → 幂等返回 `recovered:true, committed:true`；不一致 → `ARCHIVE_ID_CONFLICT`。**不**读 `events` 重算 hash。
  - `prepared`：比对 `expected_count`、`ids_digest`、清单行数与 event_id 集合、`active=1`；热区 `events` 仍存在时逐条用 `resolveEventHash` 校验；一致 → 返回原 attempt（不新建）；不一致 → `ARCHIVE_ID_CONFLICT`。
  - `file_written`/`indexed`：同 prepared 的集合校验；A 不推进这类状态（A 不写文件），返回 `recovered:true` 与当前 status，由 B 续做。
  - `failed`：进入“新 attempt”分支（§3.2）。
- **name 规则**（Q3）：默认 `arc-<sha256(fp)[:8]>-<sha256(fp+archive_id)[:16]>-a<attempt>`；`attempt` 从 1 起算、由已有 `(fp, archive_id)` 行数派生（不落库）。调用方显式 name 仅在**首次**（无同 ID 行）生效；同 ID 已存在 failed 行时**忽略**显式 name，用新生成名，避免撞 `archives.name` PK（P1-5）。
- **legacy（`archive_id IS NULL`）**：不进入上述任何分支；A 的 prepare 不按 name 回退命中 legacy 行（Q5）。旧接口 `archiveWrite` 继续原语义，直到 B 用 TB-1 统一。

## 3. A 事务：prepared + 完整清单

### 3.1 接口

```text
archivePrepare({ archiveId?, ids, name?, fromAt?, toAt? })
  → { archiveId, name, path, status:'prepared', attempt, expectedCount, idsDigest,
      recovered:boolean, committed:boolean }
```

- `ids` 必填、非空、无重复（否则 `ARCHIVE_EMPTY` / `ARCHIVE_IDS_DUPLICATE`）；`archiveId` 缺省时进入指纹恢复/新生成。
- 返回 `name`/`path`/`archiveId`：崩溃在返回之前时，调用方可用 `(ids_digest, expected_count)` 指纹恢复（§2.4）。
- A 不写文件、不删热区、不写 `archive_events`；`path = archiveRelPath(name)`（相对名）。

### 3.2 事务步骤

1. `deadline = clock() + OP_DEADLINE_MS`（不扩大，Q8）；`gate.acquire(deadline)`。
2. 校验 `ids`：空、重复、事件不存在/不属于 fp → 精确错误（§3.3），零写入。
3. 确定 `archiveId` 与命中行：
   - 有 ID → 3a 查询（§2.4 排序）；无 ID → 指纹查询（§2.4）。
4. 命中判定（§2.4）：completed 幂等/冲突；prepared/file_written/indexed 一致性；failed → 5。
5. **failed 重试**：旧行保留（`status='failed'`、name/path 不变），新 attempt 用新 name；`attempt = (SELECT count(*) FROM archives WHERE fp=? AND archive_id=?)+1`（含 failed 行；派生值，不写库）。
6. 名称冲突检查（新 attempt 分支）：`SELECT 1 FROM archives WHERE name=?` → 命中则 `ARCHIVE_NAME_TAKEN`（跨 fp 亦报，因 name 全局 PK）。legacy 行不参与。
7. `BEGIN IMMEDIATE`（`begin(deadline,'archive-prepare')`）。
8. 重新按 §2.4 查询（事务内二次确认，防并发窗口）。
9. 计算 `expected_count=N`、`ids_digest`、逐条 `event_hash = resolveEventHash(ev).hash`（规范 hash，不接受调用方自带；`HASH_MISMATCH` 译为 `ARCHIVE_HASH_MISMATCH`）；若同 ID 存在旧 failed 任务：`UPDATE archive_items SET active=0 WHERE archive_name IN (旧 failed name)`（同事务，guard 放行）。
10. `INSERT INTO archives(name, fp, status='prepared', expected_count=N, indexed_count=0, from_at, to_at, ids_digest, path, archive_id, created_at, updated_at)`（**不含** `attempt`：该列不存在）；随后 N 条 `INSERT INTO archive_items(archive_name,event_id,event_hash,fp,active=1)`。
11. `commitOrUnknownDetailed()`（新 helper，§5.1）；返回 `{committed:true}` 或抛 `TXN_UNKNOWN`（§5）。

### 3.3 失败语义（精确错误码，禁止原始 SQLite 错误逃逸）

| 场景 | 错误 |
|---|---|
| ids 空 / 重复 | `ARCHIVE_EMPTY` / `ARCHIVE_IDS_DUPLICATE` |
| 事件不存在或 fp 不符 | `ARCHIVE_EVENT_MISSING` |
| 热区 hash 与清单不一致 | `ARCHIVE_HASH_MISMATCH` |
| 同事件已被别的 active 清单占用 | `ARCHIVE_EVENT_CLAIMED`（带 eventId） |
| 同 ID 内容不一致 | `ARCHIVE_ID_CONFLICT` |
| 指纹 >1 命中 | `ARCHIVE_ID_AMBIGUOUS` |
| 新 attempt 显式名冲突 | `ARCHIVE_NAME_TAKEN`（failed 重试忽略显式名，不触发） |
| name 非法（`/`、空格、非 ASCII、空） | `ARCHIVE_NAME_INVALID` |
| 锁/截止时间 | `MEMORY_DB_BUSY`（`stage='archive-prepare'|'gate'|'begin'`） |
| COMMIT 未知 | `TXN_UNKNOWN`（§5） |

失败后必须零残留：重开库后 `archives`/`archive_items` 无本次行、无文件、`events`/`archive_events` 不变、别的归档 digest 不变（TA-2/TA-3/TA-10 断言）。

## 4. 并发与重复请求

### 4.1 判定矩阵

| 输入 | 库内状态 | 结果 |
|---|---|---|
| 同 archiveId、同 ids/内容 | 1 行 prepared/file_written/indexed | 返回同一行，`recovered:true`，不新建 |
| 同 archiveId、不同 ids 集合/文本/expected_count | 任意非 failed | `ARCHIVE_ID_CONFLICT` |
| 同 archiveId、同内容 | completed | 幂等返回（Q4 集合校验），`recovered:true, committed:true` |
| 同 archiveId | failed（可 + 非 failed？） | 非 failed 优先；仅 failed → 新 attempt（新 name） |
| 无 ID、指纹 0 命中 | — | 生成新 ID |
| 无 ID、指纹 1 命中 completed | completed | 复用，幂等返回 |
| 无 ID、指纹 >1 命中 | — | `ARCHIVE_ID_AMBIGUOUS` |
| 不同 archiveId、同事件 | 已有 active 清单 | `ARCHIVE_EVENT_CLAIMED`，失败者零行 |
| 同 name 不同 ID | 已有 name | `ARCHIVE_NAME_TAKEN` |
| legacy 行（archive_id NULL） | — | A 不命中、不接管（Q5） |

### 4.2 同进程并发

`archivePrepare` 走 `gate.acquire(deadline)` 串行；两个同 ID 的 Promise 第二个应命中 prepared 返回（不重复插入）。TA-GATE-1 覆盖：无死锁、两结果一致、库 1 行。

### 4.3 拒绝的替代方案

- `INSERT OR REPLACE` 清单：会静默 DELETE 旧 claim/改 hash（guard 在 prepared 下拦不住）→ 禁。
- 删除/覆盖旧 failed 行：丢审计、可能抢名 → 禁（Q3）。
- 复用 failed 行的 name：撞 `archives.name` PK → 禁。
- 指纹不排除 NULL：会命中 Adapter 行并返回 `archiveId=null` → 禁（P1-3）。
- 对账用读写连接建空库：禁（Q7）。

## 5. COMMIT 未知（`TXN_UNKNOWN`）

### 5.1 契约：旧 `commitOrUnknown` 不动，新增 detailed 版本

现有 `sqlite-kernel.mjs:217/239/250/291` 的 `tx`、`lock`、`checkpoint`、`archiveWrite` 都调用 `commitOrUnknown()`，而 A 不改这四个方法。因此：

- **旧 `commitOrUnknown()` 签名与行为完全不变**：成功返回 `undefined`；`COMMIT` 抛错时尽力 `ROLLBACK`，然后抛 `TXN_UNKNOWN`（`info.rolledBack`）。四个调用者本来就忽略返回值，行为零变化。
- **新增 `commitOrUnknownDetailed()`**：只给 `archivePrepare` 用，返回 `{ committed:boolean, rolledBack:boolean }`，不直接抛 `COMMIT` 错误；由 `archivePrepare` 根据结果抛 `TXN_UNKNOWN` 或继续。
  - `COMMIT` 成功 → `{committed:true, rolledBack:false}`。
  - `COMMIT` 抛错 → 先 `ROLLBACK`（记录成败）→ `{committed:false, rolledBack:true|false}`。
  - `rollbackQuiet()` 失败或 `BEGIN`/写入阶段出现“事务可能已提交”的错误 → `{committed:false, rolledBack:false}` 并**标记连接 poisoned**（该连接不再执行任何语句）；不做对账写入。
- 两个函数共享同一 `commit/rollback` 内部实现，只是错误去向不同（抛 vs 返回）；A 不重写 `archiveWrite` 的提交路径。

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

- 四态：**committed**（返回成功与行状态）、**absent**（仅此时允许重试一次）、**unknown**（人工处理，禁止自动重放）、**corrupt**（报数据损坏，禁止重放）。
- 不得创建空库；`readOnly:true` 打开失败一律 `unknown`。
- 对账连接用完即关，不复用原连接。

### 5.3 禁止盲目重放

- `absent` 才可重试；重试用同一 `archiveId`（若已知），否则会被指纹判 >1。
- `unknown` 不自动重试、不删除任何行；返回 `TXN_UNKNOWN` 附 `reconcile:'unknown'`。
- `committed` 直接返回行状态，不再写。
- poisoned 连接不复用；后续操作必须新连接/新 kernel 实例。

### 5.4 故障注入边界

- 测试用**可注入的 driver 包装**：在 `db.exec` 层对特定 SQL（`COMMIT`/`ROLLBACK`）抛指定错误，其余调用走真实 `node:sqlite`；或“COMMIT 前进程退出”由 SIGKILL 用例覆盖。
- 明确标注：注入点是测试替身，不证明真实磁盘故障；真实 COMMIT 失败行为由 SQLite 保证，测试只证明应用层分支（TA-TXN-1…5）。

## 6. 回滚与收尾

- **prepare 失败**：`BEGIN IMMEDIATE` 内任何错误 → ROLLBACK → 抛精确错误；零残留（两表、文件、events、archive_events、别的归档）。
- **迁移失败**：ROLLBACK → `db.close()` → `KERNEL_INIT_FAILED`（`stage='migration'`）；重开必须成功（TA-MIG-4）。
- **初始化确定性失败**：抛出前 `db.close()`（best-effort）；busy 不关闭、在预算内重试（`INIT_BUDGET_MS=10000` 不变）。
- **范围**：只处理“初始化/迁移失败”的失败连接；R5 Q2 的一般句柄泄漏（成功路径/正常 shutdown）仍另开单，不在此扩权。

## 7. SIGKILL 崩溃测试设计（真实子进程）

### 7.1 A-KILL-1：COMMIT 后被杀

1. 父进程建临时目录、建库、种 events、`close()`。
2. 子进程（独立文件 `archive-a-child.mjs`）：`createSqliteKernel` → `archivePrepare` → `fs.writeSync(1,'PREPARED <id>\n')` → **keepalive**：`setInterval(()=>{},1000)`（**不** `.unref()`）；不能只用 `await new Promise(()=>{})`（TLA 实测 61ms exit 13；async main 105ms exit 0）。
3. 父等 stdout 出现 `PREPARED`，断言 `child.exitCode===null`、`child.kill()` 返回 `true`；15s 内收到 `'exit'`，记录 `code/signal` 原值（**不断言 signal===null**，Windows 父杀实测 `signal='SIGTERM'`）。
4. 子 exit 后父才 `createSqliteKernel` 新连接：`archives` 1 行 prepared、items N 行、`expected_count/ids_digest/event_hash` 正确、路径相对、无文件。
5. 每轮独立目录，连跑 3 轮。

### 7.2 A-KILL-2：COMMIT 前被杀

同 7.1 的 keepalive/断言；子进程在**两条 INSERT 之后、COMMIT 之前**打印 `MID`，父杀后重开：两表 0 行、无文件。明确标注：**只证明 SQLite 事务原子性 + WAL 未提交回滚**，不证明 `archivePrepare` 代码路径（主证明是 TA-TXN 与 TA-2）。

### 7.3 Windows 差异与防假阳性

- 不用 `status!==0` 作为唯一证据（`status` 可为 null）。
- 必须记录 `exitCode/signal` 原始值；`kill()` 可能返回 false（已退出）。
- 子进程先经 init/迁移，否则新库无表。
- 父进程在子 exit 后才打开库（避免父自身持有锁）。

## 8. 同名 `archiveWrite` digest 错配（B 轮）与 legacy 冻结

### 8.1 根因（已核实）

`sqlite-kernel.mjs:268` 先写最终文件，`:272` 才 BEGIN，`:274-276` 插 archives；同名行存在时事务在 `:274` 失败回滚，文件已被覆盖 → 旧 digest + 新字节 → `ARCHIVE_DIGEST_MISMATCH` 永久。

### 8.2 修复不变量（B 轮 TB-1 证明）

1. 任何已存在 path 的最终文件在 COMMIT 前不得被覆盖；2. DB digest 必须等于文件字节；3. 重试失败后旧归档仍可读、digest 不变；4. 幂等返回不写文件；5. 崩溃窗口可恢复。

### 8.3 机制（B）

临时文件（attempt 级 path，含 tmp 后缀）→ 写 → `fsync` → `rename` 到最终名 → 单事务登记 digest/count/file_written。Windows `renameSync` 覆盖已实测可行（附录 A）；杀软占用映射 `ARCHIVE_RENAME_BUSY`（可重试）。

### 8.4 legacy 冻结（Q5/Q6）

- `archive_id IS NULL` 的行：只能被旧 `archiveWrite` 继续使用，或只读（`archiveRead`）——**不进入 B/C/D**，A 的 prepare 不命中、不补写 ID。
- A 阶段**不修** `archiveWrite`（file-first/REPLACE）、**不改** `:97/:267/:276/:304`。
- `repairArchives` 在 A/B 之间禁止运行（会把 prepared 无文件行当孤儿删除，`store.mjs:537-544`）；B 前必须加白名单或等价保护。
- TA-9 删除，归 B 的 TB-1；A 验收注明“R5 约束 6 由 B 证明”。

## 9. 路径、根目录与 A 的精确改动清单

### 9.1 旧绝对 path

`archiveRead`（`:304`，A 不改）对绝对 path 原样 `readFileSync`，旧行可读；新 prepare 写相对名（`archiveRelPath`），`UNIQUE(fp,path)` 字符串不互撞。A **不宣称** repair 对旧 path 兼容（已知缺陷 `store.mjs:537`，Q6 冻结）。

### 9.2 根目录共存

- A 的新 `archivePrepare` 只存相对 path；根由 `archiveRootFor(dbPath)` 解析（`dirname(db)/archive`），但 **A 不建目录、不写文件**（B 才写）。
- 旧 `archiveWrite` 继续用 `dir/archives` + 绝对 path；`meta().archiveDir` 仍返回 `dir/archives`（A 不改）。
- 因此 A 期间存在两个候选根：`dir/archive`（新任务）与 `dir/archives`（旧任务）；B 统一改用 `archiveRootFor` 并迁移/兼容旧文件。`migrate.mjs:28` 默认 `archives` 与 B 的新根不一致，记 P3（B 处理）。

### 9.3 A 允许改动的精确清单（实现轮）

| 文件 | 改动 | 行号归属 |
|---|---|---|
| `whale/docs/phase2/schema.sql` | `archives` 加 `archive_id TEXT` 列 | 新行；需单独 diff 审查 |
| `whale/tools/lib/sqlite/init.mjs` | 新增 `migrateArchiveId(db)` 调用/导出（不改变 `applyWritableContract` 语义） | 新增函数；需单独审查 |
| `whale/tools/lib/storage/sqlite-kernel.mjs` | 新增 `archivePrepare`、`migrateArchiveId` 调用、`commitOrUnknownDetailed`；旧 `commitOrUnknown` 签名不变；不改 `archiveWrite/archiveRead/meta` | 新增 + 初始化段 |
| `whale/tests/archive-a.test.mjs` | 新增 TA 测试 | 新文件 |
| `whale/tests/archive-a-child.mjs` | 子进程 helper（keepalive/kill/mid/prepare） | 新文件 |

**B 归属（A 不改）**：`:97`（archiveDir）、`:267-268`（文件名/写文件）、`:272-276`（path 绝对/事务内插行）、`:282-283`（REPLACE）、`:304`（裸读）、`meta().archiveDir`、`repairArchives`。

### 9.4 既有测试影响（A 轮）

A 不改 `archiveWrite/archiveRead/meta`、不改 `dir/archives`，因此：
- `kernel-init-contract.test.mjs:312`（`dir/archives/a-lock.json`）**不需要改**；B 统一根目录时才改。
- `kernel-sqlite.test.mjs:65-73`（S2-5）与 `KI-5`（`:194-203`）**A 轮不改**；B 的 TB-1 才改断言。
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

只新增本文件；`git status --short` 只有它；无 `.mjs/.sql` diff；不改既有测试；不 push 之外的动作（按授权 push）。

### 11.2 A 实现轮测试矩阵

统一要求：fixture 用 `hash.mjs` 的 `eventHash` 语义；断言精确 `code`/`info.stage`；失败后重开 DB 查零残留；并发用起跑屏障；真实子进程仅 TA-4/5/6/7/TA-MIG-5。

| ID | 用例（前置 → 执行 → 断言） | 证明 | 子进程 |
|---|---|---|---|
| TA-1 | 空库+种 events → prepare → 重开：archives 1 行 prepared、items N、`active=1`、`event_hash === resolveEventHash(ev).hash`、`expected_count/ids_digest` 正确、path 相对、`digest/count/completed_at/error` 为 NULL、`返回 attempt=1`（派生值，DB 无该列）、返回 ID `arcid-`；`events` 不变、`archive_events` 0、无文件 | A 写集正确 | 否 |
| TA-2 | 注入：事件缺失、hash 不符、重复 id、claim 冲突、空 ids → 精确错误码 → 重开：两表 0 行、events/archive_events 不变、无文件、别的归档不变、`busy_timeout=5000` | 原子回滚+错误面 | 否 |
| TA-3 | 同 ID 三次：同内容 → 行数/返回 attempt 不变、recovered；ids 集合变 → `ARCHIVE_ID_CONFLICT`；同 ids 文本变（hash-only）→ 冲突；expected_count 变 → 冲突；乱序 ids → 同 digest | 幂等/冲突轴完整 | 否 |
| TA-4 | 父建库种 events → 8 子进程同 ID 同 ids、barrier 同时 prepare → 8 个 name 全等、各返回 attempt=1、库 1 行、items N 且 active=1 | 并发幂等 | 是 |
| TA-5 | 8 子进程不同 ID 同事件、barrier → 恰 1 成功，7 个 `ARCHIVE_EVENT_CLAIMED` 且各自两表 0 行、成功者 N items、失败者未改成功者 active | claim 唯一/失败零残留 | 是 |
| TA-6 | A-KILL-1（§7.1）3 轮独立目录 | COMMIT 后持久性 | 是 |
| TA-7 | A-KILL-2（§7.2）3 轮 | COMMIT 前零残留 | 是 |
| TA-8 | raw 种旧绝对 path completed 行 → `archiveRead` 成功；新 prepare 写相对 path、无 UNIQUE 冲突；**不**宣称 repair 兼容 | 旧 path 只读 | 否 |
| ~~TA-9~~ | 移到 B 的 TB-1（不同 payload、旧文件/旧 digest 不变） | R5 约束 6（B 证明） | 是 |
| TA-10 | raw fixture 造 failed 行 + 旧 items → 同 ID 再 prepare：旧行仍 failed（name/path 不变）、旧 items 仅 `active=0`、返回 attempt=2（派生）、新 name/path、无文件 | failed 重试前向兼容 | 否 |
| TA-TXN-1 | 注入 COMMIT 抛错但实际已提交 → 对账 committed、返回成功、不重放 | committed 态 | 否 |
| TA-TXN-2 | COMMIT 抛错且未提交 → 对账 absent → 重试一次成功 | absent 才可重试 | 否 |
| TA-TXN-3 | 对账库文件缺失/无表 → unknown，不创建空库、不重试 | unknown 安全 | 否 |
| TA-TXN-4 | items 不完整/状态非法 → corrupt，报错不重放 | corrupt | 否 |
| TA-TXN-5 | `rollbackQuiet` 失败 → poisoned 标记、后续操作走新连接 | poisoned | 否 |
| TA-FP-1 | 无 ID 首次 → 生成 `arcid-` 并写库 | 生成 | 否 |
| TA-FP-2 | 无 ID、同 ids 再次 → 指纹复用同 ID、recovered、行数不变 | 复用 | 否 |
| TA-FP-3 | 无 ID、不同 ids → 新 ID、新行 | 0 命中 | 否 |
| TA-FP-4 | raw 1 行 completed 同 ids → 复用幂等 | 1 命中 | 否 |
| TA-FP-5 | raw 2 行同指纹 → `ARCHIVE_ID_AMBIGUOUS`、零写入 | >1 | 否 |
| TA-FP-6 | ids 乱序 → 同 `ids_digest`、复用 | 顺序无关 | 否 |
| TA-MIG-1 | 旧库（WAL、有数据、无 archive_id）打开：列/索引/guards 在、PRAGMA 四项不变、旧数据全等、`integrity_check=ok`、`foreign_key_check` 空 | 迁移正确 | 否 |
| TA-MIG-2 | 新库打开：列在、索引在、可 prepare | 新库路径 | 否 |
| TA-MIG-3 | 半迁移 DB（有列无索引）打开补索引；有索引无列（手工坏库）→ 明确失败可重开 | 半迁移 | 否 |
| TA-MIG-4 | 迁移中注入失败（对 `CREATE UNIQUE INDEX` 用可注入 driver 包装抛错，边界同 §5.4）→ ROLLBACK、close、`KERNEL_INIT_FAILED`；立即重开成功 | 失败收尾/句柄 | 否 |
| TA-MIG-5 | 8 子进程并发首建旧库 → 全部 init 成功且各自 prepare 一次；结束后列/索引/triggers 在、无 duplicate 残留 | 并发迁移 | 是 |
| TA-NAME-1 | 同 name 不同 ID（同 fp）→ `ARCHIVE_NAME_TAKEN`、零写入 | name PK | 否 |
| TA-NAME-2 | 显式 name 含 `../`、`/`、空格、非 ASCII、空 → `ARCHIVE_NAME_INVALID`、零残留 | path 校验 | 否 |
| TA-NAME-3 | failed 重试显式带旧 name → 忽略、新 name、不撞 PK | Q3 | 否 |
| TA-LEGACY-1 | 旧 archiveWrite completed 行 items active=1 + 新 ID 同事件 → `ARCHIVE_EVENT_CLAIMED`（记录为已知行为，B 统一） | legacy claim | 否 |
| TA-BUDGET-1 | 外部进程 `BEGIN IMMEDIATE` 持写锁 > `OP_DEADLINE_MS` → `MEMORY_DB_BUSY`（`stage='archive-prepare'|'begin'`）、零残留、`busy_timeout` 恢复 5000 | deadline/busy | 是 |
| TA-GATE-1 | 同进程两 prepare 同 ID 并发 → 无死锁、库 1 行、两结果一致 | Gate | 否 |

### 11.3 变异测试清单（实现错误必须让测试变红）

| 变异 | 应红用例 |
|---|---|
| M1 删 `begin()` 的 finally 恢复 busy_timeout | TA-BUDGET-1 |
| M2 把 `BEGIN IMMEDIATE` 换成裸 `BEGIN` | TA-5（并发 claim）/TA-BUDGET-1 |
| M3 清单用 `INSERT OR REPLACE` | TA-2（hash 被改/claim 被抢）、TA-5 |
| M4 只 INSERT 不校验 `event_hash` | TA-2（hash 不符仍成功） |
| M5 failed 重试复用旧 name | TA-NAME-3 |
| M6 completed 不查 event_id 集合/ids_digest | TA-3/TA-FP-4 |
| M7 迁移把 schema exec 放进事务 | TA-MIG-1/2（必挂） |
| M8 迁移失败不 ROLLBACK/close | TA-MIG-4（重开失败） |
| M9 指纹 SQL 去掉 `archive_id IS NOT NULL` | TA-FP-5/TA-8（命中 Adapter 行） |
| M10 幂等命中不比较 expected_count | TA-3 |

### 11.4 审查问题 → 章节 → 测试追溯

| 审查项 | 设计落点 | 测试 |
|---|---|---|
| P0-1 迁移事务可执行 | §2.3 | TA-MIG-1/2 |
| P0-2 迁移失败 ROLLBACK+close | §2.3/§6 | TA-MIG-4 |
| P0-3 TXN_UNKNOWN 四态 | §5 | TA-TXN-1…5 |
| P0-4 指纹恢复 | §2.4 | TA-FP-1…6 |
| P0-5 TA-11 断言补全 | §11.2 | TA-MIG-1…5 |
| P1-3 指纹 NULL | §2.4 | TA-FP-5 |
| P1-4 failed 共存排序 | §2.4/§4 | TA-10/TA-FP-4 |
| P1-5 failed 显式 name | §2.4/§3.2 | TA-NAME-3 |
| P1-6 completed 校验集合 | §2.4 | TA-3/TA-TXN-1 |
| P1-7 poisoned | §5.1/5.2 | TA-TXN-5 |
| P1-8 legacy 隔离 | §8.4/§10 | TA-8/TA-LEGACY-1 |
| P2-9 repair 冻结 | §8.4 | TA-MIG-1（不跑 repair）+ 文档声明 |
| P2-10 archiveRead prepared | §9.3（B） | B 轮 |
| P2-11 只读对账 | §5.2 | TA-TXN-3 |
| P2-12 A diff 清单 | §9.3 | 验收检查 diff |
| P2-13 并发 deadline | §11.2 | TA-4/5 固定 8×N≤20 |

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
2. §11.3 每个变异至少让一个用例变红（由实现轮的人工/脚本变异验证并记录）。
3. 既有 15+11 项零回归；A 不改任何既有测试（B 才改）。
4. `git diff --stat` 只含 §9.3 列出的文件；无 `INSERT OR REPLACE` 新增行；`archives.path` 新行相对。
5. A 验收**不**宣称 R5 约束 6；写明“由 B 的 TB-1 证明”。

## 12. 风险清单

| 等级 | 风险 | 证据 | 对策 |
|---|---|---|---|
| P0 | 迁移顺序错误 → 所有 open 失败 | 双审实测 `synchronous` 事务内报错 | §2.3 顺序 + TA-MIG |
| P0 | TA-9 在 A 不可满足 | `:268` 先写文件再事务 | 移到 B，A 不宣称 |
| P0 | TXN/指纹零覆盖 | 双审 B.2 | TA-TXN/TA-FP |
| P1 | failed+非 failed 同 ID 共存 | 部分索引实测 | 排序 + TA-10 |
| P1 | 旧 legacy claim 永久占用 | 旧 items active=1 实测 | 记录 TA-LEGACY-1，B 统一 |
| P1 | repair 删除 prepared 无文件行 | `store.mjs:537-544` | A/B 间禁跑 repair；B 前白名单 |
| P2 | archiveRead prepared ENOENT | `:304` | B 映射 `ARCHIVE_NOT_WRITTEN` |
| P2 | 双根目录（dir/archive vs dir/archives） | §9.2 | B 统一；migrate.mjs P3 |
| P3 | name 非 ASCII/空格 legacy | `init.mjs:115-121` | `ARCHIVE_NAME_INVALID`，不静默改写 |
| P3 | 并发测试 deadline 抖动 | `OP_DEADLINE_MS=4096` | 固定 8×N≤20 + barrier |

## 13. 不做清单

- 不实现 A/B/C/D；本轮只写设计。
- 不改 `archiveWrite`/`archiveRead`/`meta`、`:97/:267/:276/:304`（B）。
- 不改 `repairArchives`（Q6）。
- 不修 R5 约束 6 / TB-1（B）。
- 不实现 `archiveAbandon`（Q11）。
- 不迁移旧绝对 path、不改 `archives.name` PK、不建库/不跑 TA。
- 不扩大 `OP_DEADLINE_MS`、不改 `INIT_BUDGET_MS`。

## 14. 待裁决 / 实现前门槛

设计层面用户已定死 Q1-Q9、Q10（TA-9→B）、Q11（abandon 不做），**无新增设计裁决**。实现前仍需：

1. 用户/ChatGPT 批准 `schema.sql` 与 `init.mjs` 的最小 diff（加列 + `migrateArchiveId` 调用）。
2. 批准 `sqlite-kernel.mjs` 的 §9.3 精确改动。
3. 明确 A 实现轮的分支/基线（当前 `impl/archive-state-machine-a`）。

## 附录 A：双审实测证据（来自 `A_DESIGN_REVIEW_FULL_3f8cc69.md`，Node v24.21.0/Windows）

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
| 迁移竞态 8 进程 | 事务外 table_info 5 轮 1 次 duplicate；事务内 0 次 |
| 父杀子进程 | `code=null, signal='SIGTERM'`（非 null） |
| `await new Promise(()=>{})` 保活 | TLA 61ms exit 13；async main 105ms exit 0 |
| 旧 archiveWrite 行 | `archive_id/ids_digest=NULL`、events 0、items active=1、hash 不等于 `eventHash(ev)` |
| `path.join(root, 绝对路径)` | 拼出非法路径 |

## 附录 B：相对 `d9d8dc3` 的修订点

| 审查 ID | 修订 |
|---|---|
| P0-1/P0-2 | §2.3 重写：schema 事务外；ALTER+索引在 `BEGIN IMMEDIATE`；失败 ROLLBACK+close；§6 明确收尾范围 |
| P0-3 | §5 重写：四态、只读对账、poisoned、禁止重放、注入边界；TA-TXN |
| P0-4 | §2.4 指纹 SQL + 排序；TA-FP |
| P0-5 | §11.2 TA-MIG-1…5（triggers/integrity/FK/PRAGMA/旧数据/半迁移/8 进程 prepare） |
| P1-3 | 指纹加 `archive_id IS NOT NULL`（Q2） |
| P1-4 | 3a 排序 `ORDER BY (status='failed') ASC, created_at DESC, rowid DESC`；对账 `WHERE status<>'failed'` |
| P1-5 | §2.4/§3.2：failed 重试忽略显式 name，必须新 name（Q3） |
| P1-6 | completed 只校验集合（Q4） |
| P1-7 | 旧 `commitOrUnknown` 签名不变；新增 `commitOrUnknownDetailed` 返回 `{committed, rolledBack}`；poisoned 可测 |
| P1-8 | §8.4/§10：legacy 冻结、不进 B/C/D（Q5） |
| P2-9/P2-10 | repair 禁跑；archiveRead prepared 归 B |
| P2-11 | 对账 `readOnly:true`；缺库/无表→unknown（Q7） |
| P2-12 | §9.3 A/B 精确行归属（Q9） |
| P2-13 | 固定 8×N≤20 + barrier，不改 deadline（Q8） |
| Q10 | TA-9 删除，B 的 TB-1；A 验收声明 |
| Q11 | `archiveAbandon` 未实现 |
