# A 阶段归档状态机设计（A-05 裁决：archiveInspect）

> 状态：设计修订 R-A12（A-6b/A-6c 与 `archivePrepare` 事务内输入校验的实现同步）。基线 `4854504`；R-A11 记录 `bf1a0d2` 的 P1-1/A-18 实现。本轮按用户 2026-12-07 裁决：五类输入校验必须在 `BEGIN IMMEDIATE` 之后，统一 `ARCHIVE_EVENT_INVALID(causeCode)` + `info.stage`；A-6b 用 8 进程同 ID/同 20 ids，A-6c 用显式 name 证明四表/文件零残留。`archiveRead` 路径问题归 B，A 不改。
> 本修订只同步：`sqlite-kernel.mjs` 的输入校验位置/错误码、A 测试与子进程；不改 `.mjs` 的其它行为、不建库、不实现 B/C/D。`schema.sql` / `init.mjs` 的迁移 diff 不变。
> 方向不变：`archive_id` 与 `name` 分离；A 只写 `prepared` + 完整清单（单事务）；禁 `INSERT OR REPLACE`；COMMIT 未知禁止盲目重放。
> 上游硬约束：`R5_ACCEPTANCE_RECORD.md` §2（六条）与 `R5_REVIEW_RECORD.md` §6（A 阶段五条）。
> 证据分级：附录 A 标注“实测/静态推理/未复跑”。第八轮（A-05 裁决）未新增探针；TA 测试仍以实现轮真实执行为准。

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
10. **Q9（A 的 diff）**：§9.3 给出精确文件/函数/行清单：`:97/:267/:276` 归 **B**，A 不改 `archiveWrite`/`meta()`；`archiveRead` **保持原实现不变**（含非 completed/缺文件 ENOENT）；A 新增 **`archiveInspect`**（用户已批准的设计与实现），并同步 StoragePort/JsonStorage/Kernel 接口（§3.1.1/§9.3）。
11. **TA-9 移到 B**：A 验收写“R5 约束 6 由 B 的 TB-1 证明，A 不宣称”。
12. **`archiveAbandon` 本轮不实现**：文档标记“未实现功能”，不为补状态机扩范围。
13. **旧 `commitOrUnknown` 签名/行为完全不变**：COMMIT 失败仍抛 `TXN_UNKNOWN`；`commitOrUnknownDetailed` 只给 `archivePrepare`。
14. **不导出 `reconcile`**（用户 R-A4 裁决）：TA-TXN-4 用“patch COMMIT 先真提交、再删 1 条 item、再抛错”让同一 `commitOrUnknownDetailed` 路径对账到 `corrupt`；不加生产导出/test-only seam。
15. **`KERNEL_POISONED` 覆盖 9 个入口（`archiveInspect` 新增 guard；`archiveRead` 保持不变、不加 guard）**：`read/tx/lock/checkpoint/project/archiveWrite/archiveInspect/meta/archivePrepare` 首行各加 `assertNotPoisoned()`；`close/_raw` 不算公开业务入口，`_raw` 是逃生口（调用方自担风险）。
16. **`causeCode` 形状（T02 定死）**：`info.causeCode` 保留 SQLite 原始 `code` 字符串，并新增 `info.errcode`（原始数字）与 `info.errstr`。trigger `RAISE(ABORT)` 实测 `code='ERR_SQLITE_ERROR'`、`errcode=1811`、`errstr='constraint failed'`、`message=<RAISE 文案>`；TA-2/TA-10 一律断言 `causeCode==='ERR_SQLITE_ERROR'` 且 `errcode===1811`，**不再写 `SQLITE_CONSTRAINT*`**。
17. **absent 的重放计数（T01/A-01 定死）**：用 patch `_raw.exec` 数 `BEGIN IMMEDIATE`（首调 + 显式重试 = 2）；`AFTER INSERT ON archives` trigger 计数**只用于 unknown/corrupt**（已真提交，=1）；absent 场景 trigger 计数会随首调 ROLLBACK 消失（实测事务内 1、回滚后 0），不得用它断言 2。最终断言 `archives` 1 行、`attempt=1`。
18. **`assertIndexShape` 必须硬校验 `PRAGMA index_list.partial===1`**（A-02）：否则全量 `UNIQUE(fp,archive_id)` 索引也能通过“两 prepared 被拒”探针，却会让 failed 重试永久撞约束。行为探针必须同时证明“两条 prepared 同键 → UNIQUE 拒”与“failed + prepared 同键 → 成功”。
19. **recovered 路径必须收尾事务**（第六轮定稿）：命中 prepared/file_written/indexed/completed 后，返回前必须 `commitOrUnknownDetailed()`（只读事务也走同一对账 helper，不得裸 `db.exec('COMMIT')`、不得被统一 catch 包成 `ARCHIVE_TX_FAILED`）；顺序写死 `校验 → commitOrUnknownDetailed() → return`。断言 recovered 返回后原连接可再次 `BEGIN IMMEDIATE`。
20. **name 冲突用原始名 + 归一化 path 分别查**（第五轮 P1-2）：`archives.name` 绑定**原始输入 name**（跨 fp、含 legacy）；`(fp,path)` 绑定 `archiveRelPath(name)` 归一化后的 path。禁止用归一化后的 name 查 `archives.name`。
21. **A-05 裁决：`archiveRead` 不变，新增 `archiveInspect`**（用户已批准设计与实现）：`archiveRead` 保持“只读文件 + digest 校验，不按 status 分支”的真实行为（prepared 无文件 → ENOENT；file_written/indexed 文件+digest 匹配也会返回 payload）；`archiveInspect(name)` 只读观察，返回 DB 记录 + 文件系统证据（`path` 为 DB 原值、`absPath` 为解析后绝对路径，`fileExists/fileBytes/fileDigest` 按 `absPath` 实测），文件不存在是正常结果，不修复、不推进状态、不创建文件、不改库。详细字段/错误/只读约束见 §3.1.1。
22. **对账必须比对 ids**（第五轮 T08）：`committed` 不能只看行存在/数量/status，必须比对 `ids_digest` 与 `event_id` 集合，否则数量对但 ID 错位会误判。
23. **prepared/file_written/indexed 也校验 `expected_count`/`ids_digest`**（第六轮 P1-1，二选一取“更严格”）：命中这些状态时三者都查；TA-3b 的 prepared `ids_digest`/`expected_count` 子用例因此可红。不得只比对 items 集合后 recovered。
24. **completed 的校验不加 `active` 过滤；TA-3b(c) 删行必须在 guards 之前**（第六轮 P1-2）：completed 的 items 本就 `active=0`（TA-FP-4）；`trg_archive_items_no_delete` 会拦 completed 行的 DELETE，所以 fixture 必须先 raw 建 completed 行/items、删 1 条，再 `applyWritableContract`/开 kernel（不采用 DROP TRIGGER）。
25. **A-05 已批准（`archiveInspect` 扩展）**：用户已批准该 API 的设计与实现；`archiveRead` 不改。A 实现仍以最终双审 SHA 为准；这是公共 API 扩展，不是重构其他接口的授权。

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

### 1.4 Kernel 现状（`whale/tools/lib/storage/sqlite-kernel.mjs`，A 新增 `archiveInspect`、其余为既有路径）

- `:97` `archiveDir = dir/archives`；`:104` `DatabaseSync`；`:110-140` 初始化（契约 + DDL 重试 + namespace）；`:127` `applyWritableContract(db)`。
- `archiveWrite`（`:261-298`）：写最终文件（`:268`）→ `begin(deadline,'archive')`（`:272`）→ `INSERT archives`（`:274-276`，`path`=绝对路径）→ `file_written` → `INSERT OR REPLACE` 清单（`:282-283`）/`archive_events`（`:284-285`）→ `indexed` → `completed` → COMMIT（`:291`）。
- `archiveRead`（`:299-310`；**A 保持原样不改**）：现状 `readFileSync(row.path)`（`:304`）不处理相对/绝对，prepared 行 `ENOENT`。A 新增只读观察方法 `archiveInspect`（§3.1.1），**不改 `archiveRead` 的返回结构/ENOENT 语义**，避免现有调用方兼容性问题。B 仍负责文件写入/写入后 payload 的完整语义（§3.1.1/§9.3）。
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

1. `schema.sql` 的 `CREATE TABLE IF NOT EXISTS archives` 增加 `archive_id TEXT`，**追加在 `completed_at` 之后**（`schema.sql:133` 之后；当前表末列确实是 `completed_at`）。原因：SQLite `ALTER TABLE ADD COLUMN` 只能追加到末尾；新库建表也放末尾 → 新旧列序一致（P2-H，替代上轮“`error` 之后”的错误表述）。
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
        assertIndexShape(db, idx.sql)         // unique + partial + 列 + 两个 WHERE 谓词 + 行为探针；不符抛 ARCHIVE_ID_INDEX_CONFLICT
    else:
        db.exec(CREATE_UNIQUE_INDEX_SQL)      // §2.2-3，无 IF NOT EXISTS
        assertIndexShape(db, CREATE_UNIQUE_INDEX_SQL)  // 新建分支同样过行为探针（T23）
    db.exec('COMMIT')
  catch e:
    rollbackQuiet();
    if isBusy(e): throw e                     // busy 族：不 close，预算内重试
    try { db.close() } catch {}               // 确定性失败：best-effort close 后再抛
    throw e                                   // 由 initWithRetry 包成 KERNEL_INIT_FAILED(stage='migration')
```

- `assertIndexShape`：`PRAGMA index_list(archives)` 的该索引 `unique===1` **且 `partial===1`**（A-02；缺 `partial` 检查时，全量 `UNIQUE(fp,archive_id)` 也能通过“两 prepared 被拒”的探针，但会让 failed 重试永久撞约束）；`PRAGMA index_info(ux_archives_fp_archive_id)` 列依次为 `fp`、`archive_id`；`sqlite_master.sql` 含 `UNIQUE`、`archive_id IS NOT NULL`、`status <> 'failed'`（文本匹配只作辅助）。随后做**行为探针**（`SAVEPOINT idx_probe`；探测名/path 加随机后缀；行填满所有 NOT NULL：`name/path/fp/archive_id/status='prepared'/expected_count=1/created_at/updated_at`）：
  1. 插 prepared 行 #1 → 再插 prepared 行 #2（只换 `name`/`path`，同 `(fp,archive_id)`）→ **必须被 UNIQUE 拒绝**（错误含 `UNIQUE constraint failed`）。
  2. 插 **failed 行 #3**（同 `(fp,archive_id)`，不同 name/path，`status='failed'`）→ **必须成功**（证明 `status <> 'failed'` 谓词生效）；再插 prepared 行 #4（同键、再换 name/path）→ **必须被 UNIQUE 拒绝**（证明 failed 被排除、prepared 仍受限）。
  3. `ROLLBACK TO SAVEPOINT idx_probe; RELEASE`（不落库）。
  若任一探针不符合预期（全量索引时 #3 失败；或索引含 `... AND 1=0` 时 #2/#4 成功）→ 确定性失败 `causeCode='ARCHIVE_ID_INDEX_CONFLICT'`，不静默重建、不覆盖。若 #1/#2 先因 NOT NULL/CHECK 失败，视为测试自身错误（不允许把“插不进去”当索引有效）。
- `table_info` 必须在 `BEGIN IMMEDIATE` **之内**：`BEGIN IMMEDIATE` 把 8 进程迁移串行化，消除“先查后改”窗口；事务外并发 `table_info` 后再 `ALTER` 存在 `duplicate column name` 窗口（本轮不复跑，由 TA-MIG-5 验证；结论不依赖事务外竞态观测）。不允许吞 duplicate 后不复查。
- `schema.sql` 必须在事务外：`schema.sql:12-15` 含 `PRAGMA synchronous = FULL`，事务内报 `Safety level may not be changed inside a transaction`（实测）；`journal_mode` 事务内静默 no-op。
- **busy 时不 close**、按 `INIT_BUDGET_MS` 重试；确定性失败 `db.close()` 后抛，库可立即重开（TA-MIG-4）。
- **stage/causeCode**：namespace 之后的迁移失败 → `stage='migration'`；预算/重试耗尽沿用既有 `INIT_BUDGET_EXCEEDED`/`INIT_RETRY_EXHAUSTED`（`attempts`/`elapsedMs` 可观测）；确定性失败 `causeCode` 为原始码（如 `ERR_SQLITE_ERROR`）。`assertIndexShape` 抛出的 `ARCHIVE_ID_INDEX_CONFLICT` 由 `initWithRetry` 包成顶层 `KERNEL_INIT_FAILED`，`info.causeCode='ARCHIVE_ID_INDEX_CONFLICT'`（T19：不得原样逃逸成顶层 `ARCHIVE_ID_INDEX_CONFLICT`）；`KERNEL_INIT_FAILED` 原样重抛、不二次包装。KI-4b 场景在 namespace 处就耗尽，`stage` 仍是 `namespace`。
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
  - `prepared/file_written/indexed`：比对 `expected_count`、`ids_digest` 与 `active=1` items 的 event_id 集合（三者都查；第六轮裁决把后两者纳入更严格校验）；不读 `events`（事件可能已被 B/C 处理）；一致 → 返回 `recovered:true, status:row.status`；任一不等/缺失 → `ARCHIVE_ID_CONFLICT`。
  - 只有 failed 行：先校验**全部** failed 行的 `ids_digest`/`expected_count` 与本次一致；不一致 → `ARCHIVE_ID_CONFLICT`（A-06，零写入，**不得换 ids 复用同一 ID**；A 当前无 failed 创建路径，但设计写死）。一致 → 进入新 attempt（§3.2）。
- **指纹恢复（无 ID）**：`WHERE fp=? AND ids_digest=? AND expected_count=? AND status<>'failed' AND archive_id IS NOT NULL`（Q2）。0 行 → 生成新 ID；1 行 → 复用（`recovered:true`）；>1 → `ARCHIVE_ID_AMBIGUOUS`，零写入。
- **recovered 返回值（T17）**：命中行直接返回 `name/status/path/attempt`（attempt 由 name 后缀派生），**不重新生成 name、不改 path**；`archiveId` 仍是入参/命中行的 ID。
- **attempt 派生**：
  - 新 attempt：`attempt = (SELECT count(*) FROM archives WHERE fp=? AND archive_id=?)+1`（含 failed 行）。
  - recovered：从命中行 name 后缀派生 `/^arc-[0-9a-f]{8}-[0-9a-f]{16}-a([1-9]\d*)$/`；不匹配则回退 `count(fp, archive_id)+1`。写死为 `attempt = recovered ? parseNameSuffix(row.name) ?? rowCount+1 : rowCount+1`（P2-2）。
- **name 规则**（Q3）：默认 `arc-<sha256(fp)[:8]>-<sha256(fp+'\0'+archiveId)[:16]>-a<attempt>`。显式 name 仅在**首次**（该 ID 无任何行）生效；已存在 failed 行时**忽略**显式 name，用新生成名（避免撞 `archives.name` PK）。
- **name 冲突检查（含 legacy 与派生 path，A-03/第五轮 P1-2）**：`nameRaw` = 显式 name 或本次生成名（**原始字符串，不做归一化**）。先 `path = archiveRelPath(nameRaw)`（自动补 `.json`）；再查 `SELECT 1 FROM archives WHERE name=?` 绑定 **`nameRaw`**（不限 fp、含 `archive_id IS NULL` 的 legacy），以及 `SELECT 1 FROM archives WHERE fp=? AND path=?` 绑定归一化 `path`。任一命中 → `ARCHIVE_NAME_TAKEN`（零写入；不得落到原始 `UNIQUE(fp,path)` 或 `archives.name` PK 再被包成 `ARCHIVE_TX_FAILED`）。**禁止用归一化后的 name 查 `archives.name`**：legacy 行 `name='foo'` 与输入 `foo.json` 归一化后 path 相同、原始 name 不同，只查 PK 会在 INSERT 时才失败。写死顺序：归一化 path → 查原始 name → 查 path。
- **legacy（`archive_id IS NULL`）**：不进入上述任何分支；A 的 prepare 不按 name 回退命中、不补写 ID。

## 3. A 事务：prepared + 完整清单

### 3.1 接口

```text
archivePrepare({ archiveId?, ids, name? })
  → { archiveId, name, path, status, attempt, expectedCount, idsDigest,
      recovered:boolean, committed:boolean, legacy:false }

archiveRead(name)                            // 不变：读归档文件；非 completed/缺文件仍 ENOENT
  → 现有返回结构（completed payload）

archiveInspect(name)                         // 新增（用户已批准，A 实现）：只读观察
  → { status, archiveId, legacy, name, path, expectedCount, indexedCount,
      attempt, idsDigest, fileExists, fileBytes, fileDigest }
      // fileBytes/fileDigest 为实际文件证据；不存在时 null
```

- `ids` 必填、非空、无重复（否则 `ARCHIVE_EMPTY` / `ARCHIVE_IDS_DUPLICATE`）；`archiveId` 缺省时进入指纹恢复/新生成。
- `archiveId` 入口先 `String(value)` 规范化（拒绝 number/对象误判为新 ID），必须匹配 `^arcid-[0-9a-f-]{36}$`；不匹配 → `ARCHIVE_ID_INVALID`（零写入，P3）。
- **不接收 `fromAt/toAt`**：与 Adapter 一致，新建 attempt 时由选中事件 `at` 的 min/max 派生写入；recovered 不改。
- 返回 `status` 为命中行真实状态（completed 幂等时不是 `'prepared'`；P2-6）。
- A 不写文件、不删热区、不写 `archive_events`；`path = archiveRelPath(name)`（相对名）。**A 不建目录**，`dir/archive` 由 B 创建（§9.2）。
- 幂等：`archivePrepare` 自身**不自动重试**；`TXN_UNKNOWN` 的 `absent` 重试由调用方显式发起（§5.3）。

### 3.1.1 `archiveRead`（不变）与 `archiveInspect`（新增，用户已批准）

```text
archiveRead(name):                            // 保持不变：只读文件 + 校验 digest，不按 status 分支
  row = SELECT path, digest, status FROM archives WHERE name=? AND fp=?
  if !row → ARCHIVE_NOT_FOUND
  raw = readFileSync(row.path)                // 缺文件 → ENOENT（现状，A 不吞）
  if sha256(raw) !== row.digest → ARCHIVE_DIGEST_MISMATCH
  return JSON.parse(raw)                      // 现状：file_written/indexed 若文件+digest 对也返回 payload

archiveInspect(name):                         // 新增，只读观察，不要求文件存在
  deadline = clock() + OP_DEADLINE_MS
  release  = await gate.acquire(deadline, 'gate')  // P1-1：观察也必须串行化
  try:
      assertNotPoisoned()                    // 拿到 gate 后再检查 poison
      row = SELECT * FROM archives WHERE name=? AND fp=?
      key = 去掉尾部 .json 的 name
      rel = row ? row.path : archiveRelPath(key)
      abs = isAbsolute(rel) ? rel : join(archiveRootFor(dbPath), rel)
      fileExists = false; fileBytes = null; fileDigest = null
      try:
          st = statSync(abs)
          if st.isDirectory() → ARCHIVE_READ_FAILED(causeCode='EISDIR')   // 目录占位必须显式报错
          if !st.isFile()     → ARCHIVE_READ_FAILED(causeCode='ENOTFILE')
          raw = readFileSync(abs)             // 读失败 → ARCHIVE_READ_FAILED，不得当不存在
          fileExists = true
          fileBytes  = raw.length             // 实际字节数
          fileDigest = sha256(raw)            // 实际文件字节，不是 row.digest
      catch ENOENT | ENOTDIR:
          fileExists = false                  // 正常观察结果，不抛
      catch other:
          throw ARCHIVE_READ_FAILED(causeCode=e.code, cause=e)
      if !row:                                // A-18：未知归档不是错误
          return { status:null, archiveId:null, legacy:true, name:key, path:key,
                   absPath:abs, expectedCount:null, indexedCount:null, attempt:1,
                   idsDigest:null, fileExists, fileBytes, fileDigest }
      return { status: row.status, archiveId: row.archive_id ?? null,
               legacy: row.archive_id === null, name: row.name, path: row.path, absPath:abs,
               expectedCount: row.expected_count, indexedCount: row.indexed_count,
               attempt: row.archive_id ? attemptOf(row.archive_id) : 1,
               idsDigest: row.ids_digest ?? null,
               fileExists, fileBytes, fileDigest }
  finally:
      release()
```

- **`archiveRead` 不变，且必须按真实行为描述**：`sqlite-kernel.mjs:299-310` 只做「查行 → `readFileSync` → 比对 digest → `JSON.parse`」，**不看 `status`**。因此：prepared 无文件 → `ENOENT`；prepared/file_written/indexed 文件存在且 `digest` 匹配 → **返回 payload**；文件存在但 digest 不符 → `ARCHIVE_DIGEST_MISMATCH`；completed 文件存在 → payload。A 一行不改 `archiveRead`；TA-INSPECT-2 按这些分支断言。
- **`archiveInspect` 字段**：必需 `status`（真实 DB 值，含 failed）、`archiveId`（legacy 行为 `null`）、`fileExists`、`fileBytes`、`fileDigest`；同时返回 `name`、`path`（DB 原值，相对或绝对）、`absPath`（解析后的绝对路径，文件证据用它对 `stat/readFile`）、`expectedCount`、`indexedCount`、`attempt`（派生，legacy 行 = 1）、`idsDigest`、`legacy`（`archive_id === null`）。
- **`fileDigest` 语义**：实际文件字节的 SHA-256，**不是** `archives.digest`；与 DB 记录不一致时如实返回不同值，不做校验、不抛错（校验是 B/C 的职责）。文件不存在 → 三个字段 `false/null/null`，**不抛 ENOENT**。
- **不可读边界**：文件存在但 `readFileSync` 失败（EACCES/EPERM/EBUSY/EISDIR/ENOTFILE）→ `ARCHIVE_READ_FAILED`，`info.causeCode` 保留原始码、`cause` 保留原始错误；**不得**退化成 `fileExists:false`。DB 查询本身异常 → `ARCHIVE_INSPECT_FAILED`（`causeCode` 保留原始码），不伪装成“无记录”。
- **只读 + gate 约束**：先 `gate.acquire(clock()+OP_DEADLINE_MS,'gate')`，拿到 gate 后 `assertNotPoisoned()`，`SELECT` 与 `stat/readFile` 均在 gate 内完成，`finally` 释放 gate。不 `BEGIN`/不 checkpoint/不 `mkdir`/不修复/不推进状态/不改任何行或文件 mtime。gate 与同一 kernel 的 `tx`/`lock` 串行，因此**同一连接不会看到未提交状态**；跨连接仍由 WAL 只读快照隔离。gate 等待受 `OP_DEADLINE_MS=4096` 约束，超时报 `MEMORY_DB_BUSY(stage='gate')`（P1-1/A-21）。
- **name 解析**：只接受精确 `archives.name`（`fp` 必填，与 `archivePrepare` 同源）；`archiveRelPath` 归一化**只在建/查 `(fp,path)` 时使用**，不拿归一化结果查 `name`（避免 §2.4 的 legacy 漏检）。非法 name → `ARCHIVE_NAME_INVALID`。
- **接口归属**：`archiveInspect` 是 StoragePort `events` 命名空间的新方法；JsonStorage/JsonKernel 无 DB 状态，未知归档同样返回 `status:null / archiveId:null / legacy:true / expectedCount:null / indexedCount:null / attempt:null / idsDigest:null`，并给出真实文件证据；**不得**静默返回 `{}` 或伪造 `status`；**不得**把未知归档抛成 `ARCHIVE_NOT_FOUND`。SQLite Kernel 按上面伪代码实现，未知归档返回 `status:null`；`archiveRead` 保持原实现与 `ARCHIVE_NOT_FOUND`/ENOENT 语义。
- **方法签名**：`events.archiveInspect(name): Promise<ArchiveInspectResult>`；只按 `name`（+ 引擎自身 `fp`）查询，与既有 `archiveRead` 一致；**不**提供按 `archiveId` 查询（不擅自扩大公共接口）。
- **JSON 语义**：JSON 引擎**没有 `archiveRead`**（`json.mjs`/`PORT_METHODS.events` 均无；调用是 `TypeError`，不是 ENOENT）——A **不添加 `archiveRead`**，只加 `events.archiveInspect`。JSON 的 `archiveInspect`：
  - name 必须是单段文件名：拒绝 `/`、`\\`、`..`、空串 → `ARCHIVE_NAME_INVALID`；用 `path.basename` 归一后与 `state.archives[].name` 精确匹配，无匹配 → `status:null`（不是 `ARCHIVE_NOT_FOUND`）；
  - 文件根为 `store.dir/archive`（life-store 现有约定），`absPath=join(root, basename(name))`；文件证据按实际文件读；
  - `status:null` 只表示“该引擎没有 DB 状态机”，不是“方法未实现”、也不得据此推断 prepared/completed；缺文件 `fileExists:false`；不可读 `ARCHIVE_READ_FAILED`。

### 3.2 事务步骤（顺序固定）

1. `deadline = clock() + OP_DEADLINE_MS`（不扩大，Q8）；`gate.acquire(deadline)`（**必须配 `try/finally { gate.release() }`**，A-12：任何抛错/超时都释放，避免进程内死锁）；`begin(deadline,'archive-prepare')`。
2. **只校验 ids 形状**：先把每个 id `String(id)` 归一化（A-09：`[1,'1']` 在 SQLite affinity 下命中同一事件，但 JS `Set` 不判重），再判空、重复；事件存在性/hash 留到第 7 步（新建 attempt 才做）。
3. 确定 `archiveId`：有 ID 用之；无 ID → 事务内指纹查询（§2.4），0 命中 → 生成新 ID，1 命中 → 复用，>1 → `ARCHIVE_ID_AMBIGUOUS`。
4. 事务内按 ID 二次查询（防并发窗口）；命中非 failed → 按 §2.4 校验集合（**含 `expected_count`/`ids_digest`/items**）；通过后**先走 `commitOrUnknownDetailed()` 收尾只读事务、再返回 recovered**（第五轮 P1-1；第六轮 P2：不得裸 `db.exec('COMMIT')`，COMMIT 失败要按 §5 对账，不能被统一 catch 包成 `ARCHIVE_TX_FAILED`）。
4b. 有 ID 但 0 行（或刚生成的新 ID）→ 新 attempt，`attempt=1`，继续步骤 6。
5. **failed 重试**：先校验该 ID 全部 failed 行的 `ids_digest`/`expected_count`（不一致 → `ARCHIVE_ID_CONFLICT`，A-06）；`attempt = count(fp, archive_id)+1`；name 用生成名（忽略显式）；把**所有**旧 failed 行的 items 置 `active=0`（同一 `UPDATE ... WHERE archive_name IN (SELECT name FROM archives WHERE fp=? AND archive_id=? AND status='failed')`），旧行本身不动；随后继续步骤 6/7/9，由步骤 10 COMMIT。
6. **name 校验**（新 attempt/新 ID）：`nameRaw` 为本次选定的原始 name（显式或生成）；`path = archiveRelPath(nameRaw)`；查 `archives.name = nameRaw`（**原始名**、不限 fp、含 legacy）与 `archives(fp, path)`；任一命中 → `ARCHIVE_NAME_TAKEN`（A-03/第五轮 P1-2）。**禁止**用归一化后的 name 查 `archives.name`。
7. **新建 attempt 专用**：`SELECT * FROM events WHERE id=? AND fp=?` 逐条重新 SELECT（N=20 测试上限，事务内完成）；缺 → `ARCHIVE_EVENT_MISSING`；`at` 不是有限数字 → `ARCHIVE_EVENT_INVALID(causeCode='EVENT_AT_INVALID')`（A-08：避免绑定 NULL 污染 `from_at/to_at`）；`event_hash = resolveEventHash(ev).hash`：`HASH_MISMATCH` → `ARCHIVE_HASH_MISMATCH`，`CANONICAL_JSON_INVALID` → `ARCHIVE_EVENT_INVALID(causeCode='CANONICAL_JSON_INVALID')`；预查 claim：`SELECT archive_name FROM archive_items WHERE event_id=? AND active=1` → 命中 `ARCHIVE_EVENT_CLAIMED(eventId)`（零写入，不靠原始 UNIQUE 错误）。**本步骤任一失败的错误 `info.stage='event'`**（T08 定义），与事务级 `stage='archive-prepare'` 区分。
8. `from_at=min(at)`、`to_at=max(at)`（第 7 步已保证 `at` 是有限数字）。
9. `INSERT INTO archives(name, fp, status='prepared', expected_count=N, indexed_count=0, from_at, to_at, ids_digest, path, archive_id, created_at, updated_at)`（不含 `attempt`）；随后 N 条 `INSERT INTO archive_items(archive_name, fp, event_id, event_hash, active=1)`。
10. `commitOrUnknownDetailed()`（§5.1）：`committed:true` → 返回；否则按 §5 对账/抛 `TXN_UNKNOWN`。

- **recovered 收尾顺序写死（第五轮 P1-1 / 第六轮 P2）**：`校验 → commitOrUnknownDetailed() → return`；recovered 的只读 COMMIT 与新建 attempt 共用同一 detailed helper，失败按 §5 对账（不得裸 `db.exec('COMMIT')` 后被统一 catch 转成 `ARCHIVE_TX_FAILED`）。TA-3/TA-GATE-1 断言 recovered 返回后原连接可再次 `BEGIN IMMEDIATE` 并成功 `ROLLBACK`；COMMIT 未收尾不得当成功。TA-TXN-1/2 的注入覆盖 recovered 的 COMMIT 失败（reconcile=committed → 成功返回；absent → `TXN_UNKNOWN`）。
- 新建 attempt 的返回只在步骤 10 COMMIT 成功后给出；不得双重 COMMIT。

- 错误一律在事务内抛出 → 由统一 catch `ROLLBACK`（§6），**不**先 close；失败零残留。统一 catch 对未映射的 SQLite 错误一律转成 `ARCHIVE_TX_FAILED`（顶层 `code`；`info.causeCode` 保留原始 `code`/`errcode`，`cause` 保留原始 message），**禁止 `ERR_SQLITE_ERROR` 原样逃逸**（P1-C）。
- `published_after_commit` 顺序：COMMIT 成功后才返回 `committed:true`；崩溃发生在返回前，调用方可用指纹恢复。

### 3.3 失败语义（精确错误码，禁止原始 SQLite 错误逃逸）

| 场景 | 错误 |
|---|---|
| ids 空 / 重复 | `ARCHIVE_EMPTY` / `ARCHIVE_IDS_DUPLICATE` |
| `archiveId` 非 `arcid-` 前缀/非字符串形状 | `ARCHIVE_ID_INVALID` |
| 事件不存在或 fp 不符 | `ARCHIVE_EVENT_MISSING`（`info.stage='event'`） |
| 事件 `at` 不是有限数字 | `ARCHIVE_EVENT_INVALID`（`causeCode='EVENT_AT_INVALID'`、`info.stage='event'`） |
| 事件不可确定性序列化（字段非法） | `ARCHIVE_EVENT_INVALID`（`causeCode='CANONICAL_JSON_INVALID'`、`info.stage='event'`） |
| 热区 hash 与清单不一致 | `ARCHIVE_HASH_MISMATCH` |
| 同事件已被别的 active 清单占用 | `ARCHIVE_EVENT_CLAIMED`（带 eventId） |
| 同 ID 的 ids 集合/计数/清单不一致 | `ARCHIVE_ID_CONFLICT` |
| 指纹 >1 命中 | `ARCHIVE_ID_AMBIGUOUS` |
| 新 attempt 名称冲突（含 legacy/跨 fp） | `ARCHIVE_NAME_TAKEN` |
| name 非法（`/`、空格、非 ASCII、空） | `ARCHIVE_NAME_INVALID` |
| `archiveInspect` 找不到行 | **不是错误**：返回 `status:null` + 文件证据（A-18；JSON/SQLite 一致） |
| `archiveInspect` 文件存在但不可读（EACCES/EPERM/EBUSY/EISDIR/ENOTFILE） | `ARCHIVE_READ_FAILED`（`info.causeCode`=原始 errno 码、`cause`=原始错误） |
| `archiveInspect` 查询本身失败 | `ARCHIVE_INSPECT_FAILED`（`info.causeCode`=原始 code） |
| 迁移发现同名索引定义不符 | `KERNEL_INIT_FAILED` + `causeCode='ARCHIVE_ID_INDEX_CONFLICT'` |
| 锁/截止时间 | `MEMORY_DB_BUSY`（`stage='gate'|'begin'|'archive-prepare'`） |
| 事务内未映射的 SQLite 错误（trigger ABORT、约束、IO） | `ARCHIVE_TX_FAILED`（`info.causeCode`=原始 `code`、`info.errcode`=原始数字、`cause`=原始 message；trigger RAISE 实测 `ERR_SQLITE_ERROR`/1811/`constraint failed`） |
| COMMIT 未知 | `TXN_UNKNOWN`（`info.reconcile`，§5） |
| poisoned 后的任何调用 | `KERNEL_POISONED`（§5.1） |

失败后必须零残留：重开库后 `archives`/`archive_items` 无本次行、无文件、`events`/`archive_events` 不变、别的归档 digest 不变。

**零写入输入错误（T06/A-09）**：`ARCHIVE_EMPTY`、`ARCHIVE_IDS_DUPLICATE`、`ARCHIVE_ID_INVALID`、`ARCHIVE_EVENT_MISSING`、`ARCHIVE_EVENT_INVALID`（含 `EVENT_AT_INVALID`/`CANONICAL_JSON_INVALID`）五类都必须在 `BEGIN IMMEDIATE` 之后尽早失败、零行零文件（TA-INPUT-1…5）。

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
- **poisoned 的可观测形状与收尾（P1-G）**：`TXN_UNKNOWN` 的 `info = { reconcile, rolledBack, poisoned, archiveId, stage:'commit' }`。poisoned 时立即 best-effort `db.close()`、kernel 对象标记 `poisoned`；然后**用只读新连接做一次对账**（§5.2），把结果写回 `info.reconcile`：
  - `committed` → 不抛 `TXN_UNKNOWN`，`archivePrepare` 返回成功（`committed:true, recovered:true, status`），**不重放**；
  - `absent` → 抛 `TXN_UNKNOWN(info.reconcile='absent', poisoned:true)`；调用方**新建 kernel** 并用 `info.archiveId` 安全重试（同一逻辑操作复用 ID，不算“同一调用自动重放”，见 §5.3）；
  - `unknown`/`corrupt` → 抛 `TXN_UNKNOWN`（对应 `info.reconcile`），人工处理，禁止重试。
  - 后续任何公开方法调用（`read/tx/lock/checkpoint/project/archiveWrite/archiveInspect/meta/archivePrepare`，共 10 个公开方法中除 `archiveRead` 外的 9 个）首行 `assertNotPoisoned()` → `KERNEL_POISONED`；`archiveRead` 保持 exact、不加 guard；`_raw` 是逃生口（§9.3）。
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
- 不得创建空库；`readOnly:true` 打开失败一律 `unknown`；缺 `archives` 或 `archive_items` 任一表 → `unknown`；对账连接用完即关。
- **对账完整性约束（第五轮 T08）**：`committed` 不能只看“行存在 + items 数量 + status”；必须同时比对 `ids_digest` 与 `archive_items.event_id` 集合（与 §2.4 校验集一致）。只查数量会把“数量对但 ID 错位”误判为 committed；若实现只查存在/数量，必须在 `info.reconcile` 标注 weaker 并另立测试——本设计要求完整比对。
- 对账是只读观测，`reconcile` 函数**不导出**（§5.4）。

### 5.3 禁止盲目重放

- **非 poisoned**：只有 `rolledBack===true && reconcile==='absent'` 才允许同连接显式重试一次；`rolledBack:false`（COMMIT 可能已生效）一律不重试。poisoned 的 `absent` 见下条（新 kernel 重试）。
- `unknown` 不重试、不删任何行；返回 `TXN_UNKNOWN` 附 `reconcile:'unknown'`。
- `committed`：`archivePrepare` 返回成功（`committed:true, recovered:true, status:row.status`），不再写。
- `corrupt`：抛 `TXN_UNKNOWN` 附 `reconcile:'corrupt'`，不重试。
- poisoned 后不复用；后续调用 `KERNEL_POISONED`。poisoned 的 `absent` 是**新 kernel 的安全重试**：调用方用 `info.archiveId` 重开并重试，不属于同调用自动重放；总重试仍只允许一次（与本节“absent 仅重试一次”一致）。

### 5.4 故障注入与观测 seam（不新增生产选项）

- **TXN 注入**：测试拿到 kernel 后 patch 实例 `k._raw.exec`（附录 A 实测：实例属性可遮蔽原型 `exec`），按场景注入；`finally` 还原。`corrupt` 走同一 `commitOrUnknownDetailed`：patch 的 `COMMIT` 先调用**原始 COMMIT**（真提交）→ 删 1 条 `archive_items`（`status='prepared'` 允许裸 DELETE）→ 再 `throw`；`txn` 的 `ROLLBACK` 报 no-transaction → 视为干净 → 对账看到 items 不完整 → `corrupt`（TA-TXN-4，不需要导出 reconcile）。
- **unknown 注入**：patch `COMMIT` 先真提交 → `DELETE FROM archive_items` → `DELETE FROM archive_events`（无 FK，但清掉避免残留）→ `DROP TABLE archives` → 再 `throw`；对账缺 `archives` 表 → `unknown`（TA-TXN-3；`DROP TABLE archives` 前必须先清 `archive_items`，否则 FK 拒绝；`archive_events` 只是非 FK 残留）。
- **迁移注入**：patch `DatabaseSync.prototype.exec`，且**只匹配索引名 `ux_archives_fp_archive_id`**（不能泛匹配 `CREATE UNIQUE INDEX`：`schema.sql` 还有 `ux_events_dedupe`/`ux_archives_fp_path`，泛匹配会在 `stage='contract'` 提前失败）；命中才抛；`finally` 还原（TA-MIG-4）。
- **重放观测（T01/A-01）**：`BEGIN IMMEDIATE` 由 patch `_raw.exec` 计数，**覆盖 `archivePrepare` 的每一步 BEGIN**（absent 首调 + 显式重试 = 2，TA-TXN-2 已断言总数）；`AFTER INSERT ON archives` trigger 计数**只用于 unknown/corrupt**（都已真提交，恰 1），**不得用于 absent**——实测首调事务内计数 1、ROLLBACK 后 0，断言 2 不可实现。不要用 `_raw.exec` 数 `INSERT INTO archives`（实际走 `prepare().run()`）；trigger 计数表仍要做正控（未注入一次 prepare 计数 ≥1）。
- **poisoned close 观测（T16）**：close 后 `k._raw.prepare('SELECT 1')` 必须抛错（证明连接已关）；该行为未在仓库实测，属静态推理，实现轮先做 3 行探针再写断言。
- 不导出 `reconcile`、不加 test-only 生产参数（本轮用户裁决）。
- 注入只证明应用层分支，不证明真实磁盘故障；真实 COMMIT 失败由 SQLite 保证。

## 6. 回滚与收尾

- **prepare 失败**：事务内任何错误 → `ROLLBACK` → 抛精确错误；零残留（两表、文件、events、archive_events、别的归档）。失败后同一连接必须可再次 `BEGIN IMMEDIATE`（证明无打开事务），再 close+reopen 复核（TA-2/3）。
- **迁移失败**：ROLLBACK（尽力）→ 确定性失败 best-effort `db.close()` → 抛原始错误，由 `initWithRetry` 包成 `KERNEL_INIT_FAILED(stage='migration')`；busy 不 close、预算内重试；重开必须成功（TA-MIG-4）。
- **`initWithRetry` 的 contract/namespace 确定性失败不 close（R5 现状，第六轮架构 P2，登记不修）**：A 轮只补 migration 的 close，**不修** contract/namespace 的句柄（登记 L-A1，随 R5 Q2 句柄泄漏工单处理）；不得在文档里宣称“所有初始化失败都 close”。
- **初始化确定性失败的边界**：仅 **migration** 确定性失败在抛出前 best-effort `db.close()`（§2.3）；contract/namespace 不 close（L-A1）。busy 一律不关闭。`INIT_BUDGET_MS=10000` 不变。
- **poisoned**：COMMIT/ROLLBACK 真失败 → close + 标记；不复用。
- **范围**：只处理“初始化/迁移/COMMIT 未知”的失败连接；R5 Q2 的一般句柄泄漏（成功路径/正常 shutdown）仍另开单，不在此扩权。

## 7. SIGKILL 崩溃测试设计（真实子进程）

### 7.1 A-KILL-1：COMMIT 后被杀

1. 父建临时目录、建库、种 events（N=20）、`close()`。
2. 子进程（`whale/tests/archive-a-child.mjs`）：`createSqliteKernel` → `archivePrepare` → `fs.writeSync(1,'PREPARED <id>\n')` → **keepalive**：`setInterval(()=>{},1000)` 且**不** `.unref()`；不能只用 `await new Promise(()=>{})`（实测 TLA 61ms exit 13）。
3. 父等 stdout `PREPARED` → **轮询** `child.exitCode===null` 至多 2s（T21：不固定 sleep；期间收到 `exit` 即测试失败）→ 断言未收到 `exit` 事件 → `child.kill()` 返回 `true`。
4. 父在 `'exit'` 后断言：`code===null`（Windows）且 `signal='SIGTERM'`（或 `signal` 非空）；记录原值，不假设 `signal===null`。
5. 子 exit 后父才 `createSqliteKernel` 新连接：`archives` 1 行 prepared、items N、`expected_count/ids_digest/event_hash` 正确、路径相对、无文件。
6. 独立目录连跑 3 轮；父 `finally` 清理 child（超时 kill）。

### 7.2 A-KILL-2：COMMIT 前被杀

同 7.1；子进程 patch `_raw.exec` 拦 `COMMIT`：用 `fs.writeSync(1,'MID\n')` 立即落 stdout（T15：避免管道未 flush 导致父等不到），然后**不调用原始 COMMIT**，在 `Atomics.wait` 或 `process.stdin.once('data')` 上阻塞（保持进程存活），父确认仍存活后 kill；重开：两表 0 行、无文件。明确标注：**只证明 SQLite 事务原子性 + WAL 未提交回滚**，不证明 `archivePrepare` 代码路径（主证明是 TA-TXN 与 TA-2）。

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

- `archive_id IS NULL` 的行：只能被旧 `archiveWrite` 继续使用，或只读（`archiveRead`）——不进入 B/C/D；A 的 prepare 不命中、不补写 ID，但**参与 name 冲突与 claim 检查**。legacy completed 行 `archiveRead` 仍返回 payload；legacy 行的 `event_hash` 是旧 `archiveWrite` 的 `sha256(JSON.stringify(ev))`，与 `hash.mjs` 不同，**只读、不重算**（T18）。
- A **不修** `archiveWrite`（file-first/REPLACE）；`archiveRead` **保持原实现不变**；A 新增只读 `archiveInspect`（`status`+文件证据，用户已批准）；`:97/:267/:276` 仍归 B，`archiveRead` 的路径/语义修正仍归 B。
- **A-07 混用窗口**：旧 `archiveWrite` 无 claim 预查且 file-first；A 的 prepared 行占 claim 后，旧 writer 对同一事件会先写文件、再在插入 items 时撞 claim 回滚，留下孤儿文件。A/B 之间禁止新归档同时走两条路径（A 期间只跑 `archivePrepare`；旧 `archiveWrite` 仅用于 legacy 只读/回归）；B 接管并统一后消除。A 不宣称孤儿文件语义。
- `repairArchives` 在 A/B 之间禁止运行（会把 prepared 无文件行当孤儿删除，`store.mjs:537-544`）；B 前必须加白名单或等价保护。
- TA-9 删除，归 B 的 TB-1；A 验收注明“R5 约束 6 由 B 证明”。

## 9. 路径、根目录与 A 的精确改动清单

### 9.1 旧绝对 path

`archiveRead` 对绝对 path 原样 `readFileSync`，旧行可读；**A 不改它**（相对 path 修正归 B）。A 新增的 `archiveInspect` 对相对 path 按 `archiveRootFor(dbPath)` 解析（不按 cwd），因此能在 B 修 `archiveRead` 前提供非 completed 证据（§3.1.1）。新 prepare 写相对名（`archiveRelPath`），`UNIQUE(fp,path)` 字符串不互撞。A **不宣称** repair 对旧 path 兼容（已知缺陷 `store.mjs:537`，Q6 冻结）。

### 9.2 根目录共存

- A 的 `archivePrepare` 只存相对 path；根由 `archiveRootFor(dbPath)` 解析（`dirname(db)/archive`），但 **A 不建目录、不写文件**（B 才建/写）。
- 旧 `archiveWrite` 继续用 `dir/archives` + 绝对 path；`meta().archiveDir` 仍返回 `dir/archives`（A 不改）。
- A 期间存在两个候选根：`dir/archive`（新任务）与 `dir/archives`（旧任务）；B 统一改用 `archiveRootFor` 并兼容旧文件。`migrate.mjs:28` 默认 `archives` 与 B 的新根不一致，记 P3（B 处理）。

### 9.3 A 允许改动的精确清单（实现轮）

| 文件 | 改动 | 行号归属 |
|---|---|---|
| `whale/docs/phase2/schema.sql` | `archives` 末尾加 `archive_id TEXT` | 新行；需单独 diff 审查 |
| `whale/tools/lib/sqlite/init.mjs` | 新增导出 `migrateArchiveId(db)`（不改变 `applyWritableContract` 语义） | 新增函数；需单独审查 |
| `whale/tools/lib/storage/sqlite-kernel.mjs` | 初始化序列加 `migrateArchiveId` 调用（namespace 之后）、新增 `archivePrepare`、`commitOrUnknownDetailed`/内部 `reconcile`/`rollbackOutcome`；**新增 `archiveInspect`（只读：先 `gate.acquire` 再 `assertNotPoisoned()`，gate 内做 DB 行 + `fileExists/fileBytes/fileDigest`；未知 name 返回 `status:null`、缺文件不抛、目录→`EISDIR`、存在不可读抛 `ARCHIVE_READ_FAILED`、`absPath` 按 `archiveRootFor`）**；**`archiveRead` 完全不动（也不加 guard）**；9 个入口（`read/tx/lock/checkpoint/project/archiveWrite/archiveInspect/meta/archivePrepare`）首行各加 `assertNotPoisoned()`（入口 guard，不改其它逻辑）；旧 `commitOrUnknown` 不动；不改 `archiveWrite`/`meta` 业务逻辑 | 新增 + 初始化段 + `archiveInspect` + 入口 guard |
| `whale/tools/lib/storage/port.mjs` | `PORT_METHODS.events` 加 `'archiveInspect'`（`assertPortShape` 自动覆盖） | 新增 1 行；需单独 diff 审查 |
| `whale/tools/lib/storage/json.mjs` | `events.archiveInspect` 实现（无 DB 状态：`status:null`，按 `state.archives[].name` 匹配，`absPath=store.dir/archive/<basename>`；**不添加 `archiveRead`**——JSON 本来就没有） | 新增方法 |
| `whale/tools/lib/storage/json-kernel.mjs` | 新增 `archiveInspect`（文件证据；不改 `archiveRead`） | 新增方法 |
| `whale/tests/storage-contract.test.mjs` | `events.archiveInspect` 契约/`STORAGE_PORT_INCOMPLETE`（现有文件扩展） | 新增用例 |
| `whale/tests/archive-a.test.mjs` | 新增 TA 测试（含 TA-INSPECT-1…6） | 新文件 |
| `whale/tests/archive-a-child.mjs` | 子进程 helper（keepalive/kill/mid/prepare/barrier） | 新文件 |

**B 归属（A 不改）**：`:97`（archiveDir）、`:267-268`（文件名/写文件）、`:272-276`（path 绝对/事务内插行）、`:282-283`（REPLACE）、`:304`（`archiveRead` 的路径/语义）、`meta().archiveDir`、`repairArchives`。A 只新增 `archiveInspect`（不碰 `archiveRead`）。

### 9.4 既有测试影响（A 轮）

- `kernel-init-contract.test.mjs:173`（KI-4b `stage='namespace'`）**不需要改**：迁移在 namespace 之后。
- `kernel-init-contract.test.mjs:312`（`dir/archives/a-lock.json`）**不需要改**：A 不改根目录。
- `kernel-sqlite.test.mjs:65-73`（S2-5）与 KI-5（`:194-203`）**A 轮不改**；B 的 TB-1 才改断言。
- A 新增列 + 新增 `archiveInspect` 对既有 15+11 项应无行为影响（既有测试用 completed 行；`archiveRead` 完全不变；A 轮回归验证）。

## 10. A/B/C/D 职责

| 阶段 | 职责 | A 的接口/不变量 |
|---|---|---|
| **A** | `prepared` + 完整清单（单事务）；Kernel 生成 `archive_id`；幂等/指纹恢复；TXN 对账；**新增 `archiveInspect` 只读观察（DB 记录 + 文件证据）** | 不写文件、不删热区、不写 `archive_events`；path 相对；失败零残留；`archiveRead` 不变 |
| B | 写文件（tmp+fsync+rename）、登记 digest/count、`file_written`；接管 `archiveWrite` 重写与根统一 | 输入只有 `archiveId`；不得覆盖已完成 path；修复 digest 错配 |
| C | 写 `archive_events`、`indexed` | 逐条 hash 等于清单 |
| D | 校验 → 删热区 → `archive_items.active=0` → `completed` | 删除与 completed 同事务 |

- legacy（`archive_id IS NULL`）不进入 B/C/D（Q5）；B 前必须解决 repair 白名单（Q6）。
- `archiveAbandon` 未实现（Q11）：A 不提供 failed 创建路径；TA-10 用 raw fixture 并标注 forward-compat。

## 11. 测试计划与验收

### 11.1 本轮（设计）验收

只新增本文件；`git status --short` 只有它；无 `.mjs/.sql` diff；不改既有测试；push 按授权。

### 11.2 A 实现轮测试矩阵

统一要求：fixture 用 `hash.mjs` 的 `eventHash` 语义；断言精确 `code`/`info.stage`/`info.reconcile`；失败后**先在原连接**验证无打开事务，再 close+reopen 查零残留；并发用起跑屏障（stdin 行或 ready 文件轮询）；真实子进程：TA-4/5/6/7/TA-MIG-5/TA-BUDGET-1；测试固定 N=20（除非注明）；临时目录/child/注入一律 `finally` 清理。**对账 items 口径**：completed 用全部行（不过滤 `active`），prepared/file_written/indexed 只算 `active=1`；数量与 event_id 集合都要比对。

| ID | 用例（前置 → 执行 → 断言） | 证明 | 子进程 |
|---|---|---|---|
| TA-1 | 空库+种 20 events → prepare → 重开：archives 1 行 prepared、items 恰 20 且集合==ids、`fp` 正确、`active=1`、`event_hash === resolveEventHash(ev).hash`、`expected_count=20`、`indexed_count=0`、`count` 为 NULL、`from_at=min(at)`、`to_at=max(at)`、`ids_digest=idsDigest(ids)`、path 相对、`created_at/updated_at` 非 NULL、`digest/completed_at/error` 为 NULL、返回 `status='prepared'`、`attempt=1`、`recovered=false/committed=true`、ID `arcid-`；events 全行快照不变、`archive_events` 0、两个根目录均无文件 | A 写集正确 | 否 |
| TA-1b | raw 造 prepared 行 name `arc-<8hex>-<16hex>-a7` **并造 N=7 条 `active=1` items**（`expected_count=7`、ids 与 items 一致）→ 再 prepare 同 ID/同集 → 返回 `attempt=7`（name 后缀派生）；缺 items 会先撞 `ARCHIVE_ID_CONFLICT`，测不到 attempt | attempt 公式 | 否 |
| TA-1c | raw 把一行 `events.hash` 改成不匹配值 → prepare 同 ids → `ARCHIVE_HASH_MISMATCH`、`info.stage='event'`、零残留（两表/events/archive_events 不变、无文件）、不重试（BEGIN 计数 1） | hash 校验（M4） | 否 |
| TA-1d | 种 events `at=[3,1,2]`（乱序）→ prepare → `from_at=1`、`to_at=3`（min/max，不是首条/末条） | 派生 min/max（M20） | 否 |
| TA-2 | 安装测试 trigger：第 2 条 `archive_items` INSERT 时 `RAISE(ABORT)`（事务中段失败）→ 顶层 `code='ARCHIVE_TX_FAILED'`、`info.causeCode==='ERR_SQLITE_ERROR'`、`info.errcode===1811`、`info.errstr==='constraint failed'`、`cause` 含 trigger 文案 → 原连接 `BEGIN IMMEDIATE` 成功（无打开事务）→ ROLLBACK；再 close+reopen：两表 0 行、events/archive_events 不变、无文件、别的归档 digest 不变、`busy_timeout=5000`、`integrity_check=ok`、`foreign_key_check` 空 | 部分 INSERT 后回滚 + 错误码形状 | 否 |
| TA-3 | 同 ID：同内容 → recovered、行数/attempt 不变；ids 集合变 → `ARCHIVE_ID_CONFLICT`；乱序 ids → 同 digest、recovered；同 ids 文本变（hash-only）→ recovered（已知边界，文档记录）；每次 recovered 返回后**原连接可立即 `BEGIN IMMEDIATE` 并 `ROLLBACK`**（第五轮 P1-1，证明只读事务已 COMMIT） | 幂等/冲突轴 + 事务收尾 | 否 |
| TA-3b | completed 行三用例（T05/M6/M10）：(a) raw 改 `expected_count`；(b) raw 改 `ids_digest`；(c) raw **删 1 条 item**——必须在 **guards 之前**用 raw `DatabaseSync` 建 completed 行/items、先删行，再 `applyWritableContract`/开 kernel（completed 行的 `trg_archive_items_no_delete` 会拦截 DELETE；本文选“guards 前删除”，不采用 DROP TRIGGER）。**不要写“置 active=0”**（completed 的 items 本就 active=0，见 TA-FP-4）。三者均 `ARCHIVE_ID_CONFLICT`、零写入、行/items 不变；另 prepared 行改 `ids_digest` **或** `expected_count` → 同样冲突（§2.4 已纳入） | completed/prepared 完整性 | 否 |
| TA-INPUT-1…5 | 五类零写入输入错误各一用例：`ARCHIVE_EMPTY`（ids=[]）、`ARCHIVE_IDS_DUPLICATE`（含 `[1,'1']` 归一化后重复，A-09）、`ARCHIVE_ID_INVALID`（`arcid-x`/number）→ 这三类 `info.stage='archive-prepare'`（与 §3.3 一致）；`ARCHIVE_EVENT_MISSING`（ids 含不存在 id）、`ARCHIVE_EVENT_INVALID`（`at` 为字符串或 `1e999`（SQLite REAL Inf）→ `EVENT_AT_INVALID`；`events.data='1e999'` → `CANONICAL_JSON_INVALID`；**不要用 `undefined`**——它不能作为 SQLite 绑定值入库）→ 这两类 `info.stage='event'`；全部零行零文件、`BEGIN` 计数 1、不重试 | 输入错误零写入 | 否 |

> 实现落点：`A-6b` = TA-4 的 8 进程同 ID/同 20 ids 用例（`archive-a.test.mjs`）；`A-6c` = 显式 name 的失败子进程 + 控制行证明查询可命中 + 四表/文件/重开/WAL 逻辑零残留。五类输入错误由 `A-3c` 覆盖，均断言顶层码、`info.stage`、`causeCode` 与零残留。
| TA-EVENT-FP | 种 `events(id='e1', fp='A')`；用第二个 `createSqliteKernel({dir, fp:'B'})`（同一库）调用 `archivePrepare({ids:['e1']})` → `ARCHIVE_EVENT_MISSING`、零写入；删掉事件查询 `AND fp=?` 的变异因此可杀 | 事件 fp 绑定（M21） | 否 |
| TA-4 | 父用 A schema 预建库、种 20 disjoint events → 8 子进程同 ID 同 ids，stdin barrier 同时 prepare → 库 1 行、items 恰 20（集合==ids）、8 个子进程都返回同一 name/同一 ID 且 `recovered` 至少 7 个为 true、无 `ARCHIVE_NAME_TAKEN`/原始 UNIQUE（不比较 attempt，因为并发顺序不可控） | 并发幂等 | 是 |
| TA-5 | 8 子进程不同 ID、同一组 20 events、barrier → 恰 1 成功，7 个 `ARCHIVE_EVENT_CLAIMED`（eventId 正确）、各自两表 0 行、成功者 20 items、失败者未改成功者 active | claim 唯一 | 是 |
| TA-6 | A-KILL-1（§7.1）3 轮独立目录 | COMMIT 后持久性 | 是 |
| TA-7 | A-KILL-2（§7.2：子进程 patch `_raw.exec` 拦 COMMIT、打印 MID 后 `Atomics.wait` 阻塞）3 轮 | COMMIT 前零残留 | 是 |
| TA-8 | 两种 fixture 分开：(a) **Adapter 实际形态**的 completed 行——相对 path（`store.mjs:408` 写 `file` 相对名）、`archive_id=NULL`、`ids_digest` **非 NULL**、items `active=0`（`store.mjs:524` 完成时置 0）；(b) kernel `archiveWrite` 旧行（`archive_id/ids_digest` 均 NULL、绝对 path、items `active=1`、`event_hash=sha256(JSON.stringify(ev))`——legacy 只读、不按 `hash.mjs` 重算，T18）。两者 `archiveRead` 均成功；新 prepare 写相对 path；legacy 行/items 不变 | 旧 path 只读（真实 Adapter 形态） | 否 |
| TA-INSPECT-1 | **四状态 + 磁盘证据**：raw 造 prepared（无文件）、file_written（真实文件 B 字节）、indexed（真实文件）、completed（真实文件）四行，相对 path、`archive_id` 非空/legacy 各一；切 cwd 到无关目录后 `archiveInspect(name)`：prepared → `status='prepared'`、`fileExists:false`、`fileBytes/fileDigest null`、**不抛 ENOENT**；file_written/indexed/completed → `fileExists:true`、`fileBytes===B`、`fileDigest===sha256(file bytes)`；**fixture 的 `row.digest` 必须 ≠ `sha256(file bytes)`**（否则“读 DB digest”变异存活，M18）；name/path/expectedCount/indexedCount/attempt/idsDigest 为真实值（非 `undefined`）；legacy 行 `archiveId===null`、`legacy:true` | `archiveInspect` 四状态观察 + 真实文件证据 | 否 |
| TA-INSPECT-2 | **`archiveRead` 真实行为兼容**（A 不改）：raw 造 `completed` + 文件 digest 匹配 → 返回现有 payload；`file_written` / `indexed` + 文件 digest 匹配 → **返回 payload**（现状不按 status 分支）；`prepared` 无文件 → `ENOENT`；任一状态文件存在但改一字节 → `ARCHIVE_DIGEST_MISMATCH`；缺行 → `ARCHIVE_NOT_FOUND`；同 name 的 `archiveInspect` 对上述状态分别返回真实 `status` 与文件证据，且不改变 `archiveRead` 结果 | 现状语义未被改变 | 否 |
| TA-INSPECT-3 | **存在但不可读**：用 `mkdirSync(<absPath>)` 占住文件路径 → `archiveInspect` 抛 `ARCHIVE_READ_FAILED`、`info.causeCode==='EISDIR'`；断言**不是** `{fileExists:false}`；非目录非普通文件（如 FIFO/`stat` 报 ENOTFILE 的平台）→ `ENOTFILE`；POSIX 可选 `chmod 000` → `EACCES`（Windows 跳过并记录） | 不可读 ≠ 不存在 | 否 |
| TA-INSPECT-4 | **只读证明**：调用前取 DB 文件 sha256+mtime、归档文件 sha256+mtime、目录文件列表；连续调用 `archiveInspect`（含不存在文件/不可读各一次，后者 try/catch）→ 全部哈希/mtime/列表不变、`archives`/`archive_items` 行不变、无新文件、无临时文件、`updated_at` 不变 | 不修复/不推进/不建文件/不改库 | 否 |
| TA-INSPECT-5 | **接口契约**：`openStorage({engine:'json'})` 的 `events.archiveInspect` 是函数；`assertPortShape` 的 `PORT_METHODS.events` 深比较含 `archiveInspect`、且**不含 `archiveRead`**（JSON 无此方法；`typeof events.archiveRead==='undefined'`，调用抛 `TypeError`，**不加**）；JSON/SQLite inspect 未知归档均为 `status:null / archiveId:null / fileExists:false / legacy:true`（**不是 `ARCHIVE_NOT_FOUND`**）、name `..`/含 `/` → `ARCHIVE_NAME_INVALID`、`absPath` 在 `store.dir/archive`、缺文件 false、不可读 `ARCHIVE_READ_FAILED`；SQLite `archiveRead` 未知仍 `ARCHIVE_NOT_FOUND` | StoragePort/JsonStorage/SQLite 契约 | 否 |
| TA-INSPECT-6 | **gate 串行**：同 kernel 的 `tx`（`afterMutate` 内写未提交 archives 并暂停）未提交时，并发 `archiveInspect` 在 100ms 内不得 settle；commit 后才返回并看到该行；poison 后 inspect 抛 `KERNEL_POISONED`；外部占 gate 时 inspect 超时报 `MEMORY_DB_BUSY(stage='gate')` | 观察经 ConnectionGate（P1-1/A-21） | 否 |
| ~~TA-9~~ | 移到 B 的 TB-1（不同 payload、旧文件/旧 digest 不变） | R5 约束 6（B 证明） | 是 |
| TA-10 | raw 造 **两个** failed 行（各带 2 items，不同 name/path）→ 同 ID 再 prepare：两旧行仍 failed（name/path 不变）、两组 items 均 `active=0`、返回 `attempt=3`、新 name/path、无文件；再测 prepared+failed 共存（非 failed 优先、不新建）；再测 raw 改任一 failed 行 `ids_digest` → `ARCHIVE_ID_CONFLICT`、零写入（A-06） | failed 重试前向兼容/排序/ids 校验 | 否 |
| TA-TXN-1 | patch `COMMIT` 使“实际已提交后抛错” → `rollbackQuiet` 报 no transaction → 视为干净；`info.reconcile='committed'` → 返回成功、不重放；`archives` 的 INSERT trigger 计数恰 1；另跑一次未注入的 prepare 作正控（trigger 计数 ≥1，证明计数表可用）；kernel 仍可用 | committed 态/poison 判据 | 否 |
| TA-TXN-2 | COMMIT 抛错且实际未提交 → reconcile absent、`rolledBack:true`、抛 `TXN_UNKNOWN(info.reconcile='absent', info.archiveId)`；首调 BEGIN=1；调用方用 `info.archiveId` 重试一次成功；最终 `archives` 恰 1 行、items 20、`attempt=1`、总 BEGIN=2 | absent 才可重试 + 复用 ID | 否 |
| TA-TXN-2c | **专测 recovered 的 COMMIT 失败**：raw 造 completed（或 prepared）同 ID 行 → `archivePrepare` 命中 recovered；patch `commitOrUnknownDetailed` 的 `COMMIT` 抛错 → 断言 `code='TXN_UNKNOWN'`、`info.reconcile ∈ {absent,corrupt,unknown}`、**不出现** `ARCHIVE_TX_FAILED`、零写入；对账只读连接仍能读回原归档（行/items 不变）；若 reconcile=committed 则 recovered 成功且原连接可再 `BEGIN IMMEDIATE`。变异“recovered 仍用旧 `commitOrUnknown` / COMMIT 抛错转 `ARCHIVE_TX_FAILED` / 不做只读对账”全部被本用例打红（M23） | recovered COMMIT 对账覆盖 | 否 |
| TA-TXN-3 | patch `COMMIT` 先真提交 → `DELETE FROM archive_items` → `DELETE FROM archive_events`（`archive_events.archive_name` 无 FK，见 `schema.sql:87-97`；清掉避免残留/FTS 干扰）→ `DROP TABLE archives` → 抛错；对账缺表 → `unknown`；不创建空库（文件仍在）、不重试（`BEGIN`=1、`INSERT` 计数恰 1，不得出现第二次 INSERT）。注意：`DROP TABLE archives` 后 guard trigger 仍引用该表，随后对 `archive_items` 的任何 DML 会报 `no such table: main.archives`——本用例只断言对账 `unknown`，不再写 items | unknown 安全 | 否 |
| TA-TXN-4 | patch `COMMIT` 先调用原始 COMMIT（真提交）→ 删 1 条 item → 抛错；`rollbackQuiet` 报 no-transaction → 干净；对账 items≠expected_count → `corrupt`、抛 `TXN_UNKNOWN(reconcile='corrupt')`、不重放（INSERT 计数 1） | corrupt 可达 | 否 |
| TA-TXN-5 | patch `COMMIT` 抛错 + patch `ROLLBACK` 抛真实 IO 错误（非 no-transaction）→ `poisoned:true`；`k._raw.prepare('SELECT 1')` 抛错（close 观测，T16；未实测，先探针）；`info.reconcile` ∈ {committed,absent,unknown}；committed 返回成功、否则抛 `TXN_UNKNOWN`；随后循环 9 个 guarded 入口（`read/tx/lock/checkpoint/project/archiveWrite/archiveInspect/meta/archivePrepare`）——**同步抛用 `assert.throws`，异步用 `await assert.rejects(Promise.resolve(...))`**——全部 `KERNEL_POISONED`；`archiveRead` 保持 exact（不加 guard，不在本循环断言）；`_raw` 仍可访问（逃生口） | poisoned 收尾 + guard 边界 | 否 |
| TA-TXN-6 | 重放观测（T01，三态分开）：`BEGIN IMMEDIATE` 用 `_raw.exec` patch 计数，**覆盖 `prepare` 路径**（absent 首调+显式重试 = 2，TA-TXN-2 已断言总数）；trigger 计数表只用于 unknown/corrupt（正控未注入一次 prepare ≥1）。**absent** → 重试后 `archives` 1 行、`attempt=1`、BEGIN=2；**unknown**（TA-TXN-3 已 `DROP TABLE archives`）→ 断言表不存在/查询失败，**不得**断言“archives 1 行”；**corrupt**（TA-TXN-4）→ `archives` 1 行、`attempt=1`、INSERT 计数 1 | 禁止盲目重放（分态） | 否 |
| TA-TXN-OLD-1 | patch COMMIT 抛错 → 旧 `k.tx` 与 `k.archiveWrite` 均抛 `TXN_UNKNOWN`（不得静默成功）；`tx` 无行变化；archiveWrite 文件残留记为已知 B 缺陷 | 旧 wrapper 契约 | 否 |
| TA-FP-1 | 无 ID 首次 → 生成 `arcid-` 并写库 | 生成 | 否 |
| TA-FP-2 | 无 ID、同 ids 再次 → 指纹复用同 ID、recovered、行数不变 | 复用 | 否 |
| TA-FP-3 | 无 ID、不同 ids（与第一个归档不相交）→ 新 ID、新行 | 0 命中 | 否 |
| TA-FP-4 | raw 造 **post-D** completed 行（items `active=0`、`events` 已删）→ 无 ID 同 ids 指纹命中 → recovered committed、不读 events | completed 幂等真实场景 | 否 |
| TA-FP-5 | 两组独立 fixture：(a) 两条**不同 archive_id** 的有 ID 行同指纹（同 ids_digest/expected_count）+ 一条 legacy NULL 同指纹 → `ARCHIVE_ID_AMBIGUOUS`（证明 NULL 过滤、不与 legacy 混合）；(b) 1 条有 ID + 1 条 legacy NULL → 命中有 ID 行、不 ambiguous。legacy NULL 行分别用 Adapter 式（ids_digest 非 NULL）与 kernel 式（ids_digest NULL） | 指纹 NULL 过滤 | 否 |
| TA-FP-6 | ids 乱序 → 同 `ids_digest`、复用 | 顺序无关 | 否 |
| TA-FP-7 | recovered / completed 幂等命中前后：全表快照（`archives`/`archive_items` 的 `updated_at`、行数、ids 集合）+ `BEGIN` 计数 1，证明**零写入**（T07） | 幂等不写 | 否 |
| TA-FP-8 | 同 fp/ids_digest/expected_count **只有 failed 行**（items `active=0`，否则先撞 `ux_archive_items_claim` 测不到过滤）（无 ID 请求）→ 0 命中（`status<>'failed'`）、生成新 ID、旧 failed 行不变；去掉谓词的变异会复用 failed ID | 指纹 failed 过滤（M22） | 否 |
| TA-MIG-1 | 用**冻结的 pre-A DDL fixture**（raw DatabaseSync 建库，无 archive_id、有数据/旧行）→ 打开 kernel：`archive_id` 为最后一列、索引 unique 且 `(fp,archive_id)`、guards 在、PRAGMA 四项不变、旧行全等且 `archive_id IS NULL`、不 backfill、全表快照、`integrity_check=ok`、`foreign_key_check` 空 | 旧库迁移 | 否 |
| TA-MIG-2 | **fixture 前提写死：必须由完整 `schema.sql` 建全部表，且含 guards**（只建 `archives` 再 apply 实测 Δ+52，不是 +2）；pre-A DDL 用 **frozen literal**（不读当前 `schema.sql` 的列序，防止未来加列改变 fixture）；建全表后 apply guards，再取 `PRAGMA schema_version` 快照，最后开 kernel。不得用 raw 裸 `schema.sql` 且缺 guards（首次 `GUARD_TRIGGERS_SQL` 会 +2，实测 post-A 变 +3、pre-A 变 +4）。post-A fixture（完整 schema + `archive_id`、无 `ux_archives_fp_archive_id`、含 guards）→ Δ=**+1**；pre-A fixture（frozen pre-A DDL 完整 schema、无 `archive_id`、含 guards）→ Δ=**+2**。全新库完整 `schema.sql` 实测 0→51，不得用“全新库 +1” | 新库/旧库 DDL 次数（完整 schema + guards 前提） | 否 |
| TA-MIG-3 | (a) 有列无索引 → 打开补索引；(b) 索引存在但非 unique/列不对（`CREATE INDEX ux_archives_fp_archive_id ON archives(fp)`）→ INDEX_CONFLICT、不静默接受；(c) 正确索引 → no-op；(d) 索引唯一、列对，但缺 `status <> 'failed'` 谓词（`WHERE archive_id IS NOT NULL`）→ 行为探针 #3（failed+prepared）失败 → `ARCHIVE_ID_INDEX_CONFLICT`（T10） | 索引校验（含 partial 谓词） | 否 |
| TA-MIG-4 | patch `DatabaseSync.prototype.exec`，**仅当 SQL 含索引名 `ux_archives_fp_archive_id` 且以 `CREATE UNIQUE INDEX` 开头**时抛错（不得泛匹配，否则 `ux_events_dedupe` 提前失败）→ ROLLBACK、close、`KERNEL_INIT_FAILED(stage='migration')`；**只能用 frozen pre-A DDL fixture**（raw 建、无 `archive_id`）验证“回滚后无列/无索引”，因为新库建表已含列（`:83` 已写入 `schema.sql`），索引失败回滚后列仍在。**重开必须用 raw `DatabaseSync`（readOnly）查 `table_info`/`index_list`**（不得用 `createSqliteKernel` 查“无列”——它会重跑迁移把列补回），然后再 kernel 重开成功；目录可 rename/delete；立即重开成功。M8 的变异信号：目录 rename/delete 失败，或 raw 重开后仍见半迁移/锁 | 失败收尾（frozen pre-A fixture + raw 重开） | 否 |
| TA-MIG-5 | pre-A fixture + 8 子进程（各自 disjoint 20 events、文件 barrier）→ 全部 init 成功且各 prepare 一次；结束后列/索引/triggers 在、无 duplicate 残留、8 行 | 并发迁移 | 是 |
| TA-NAME-1 | legacy 同名（同 fp）→ `ARCHIVE_NAME_TAKEN`、零写入；跨 fp legacy 同名 → 同样 `ARCHIVE_NAME_TAKEN` | name 全局 PK/legacy | 否 |
| TA-NAME-2 | 显式 name 含 `../`、`\`、`/`、空格、非 ASCII、空 → `ARCHIVE_NAME_INVALID`、零残留 | path 校验 | 否 |
| TA-NAME-3 | failed 重试显式带旧 name → 忽略、新 name、不撞 PK | Q3 | 否 |
| TA-NAME-4 | 两进程不同 ID、同一显式 name、barrier → 1 成功、1 `ARCHIVE_NAME_TAKEN`（不是原始 UNIQUE） | 并发同名 | 是 |
| TA-NAME-5 | 已有 `foo`（`archives.name='foo'`、`path='foo.json'`，同 fp）→ prepare 显式 name **`foo.json`**（原始 name 查 `archives.name` 不命中；`archiveRelPath('foo.json')` 归一化 path 命中已有 `(fp,path)`）→ `ARCHIVE_NAME_TAKEN`、零写入、不落到原始 UNIQUE 的 `ARCHIVE_TX_FAILED`。输入 `foo` 时只靠 name 检查就拒绝，M16“只查原始 name”会存活；本用例必须同时证明 `(fp,path)` 检查生效（A-03） | name→path 归一化 | 否 |
| TA-LEGACY-1 | legacy completed 行 items active=1 + 新 ID 同事件 → `ARCHIVE_EVENT_CLAIMED`（带 eventId）；legacy 行/items/文件不变；新归档零行 | legacy claim | 否 |
| TA-BUDGET-1 | 外部进程 `BEGIN IMMEDIATE` 持锁 > `OP_DEADLINE_MS` → `MEMORY_DB_BUSY` 且 `stage='archive-prepare'`（精确）、零残留、`busy_timeout` 恢复 5000、耗时在 `[OP_DEADLINE_MS-500, OP_DEADLINE_MS+1500]` | deadline/busy | 是 |
| TA-GATE-1 | 同进程两 prepare 同 ID 并发 → 无死锁、库 1 行、两结果一致；每个结果返回后原连接可立即 `BEGIN IMMEDIATE`（recovered 事务已收尾，第五轮 P1-1） | Gate 串行 + 事务收尾 | 否 |
| TA-GATE-2 | 外部租约占住 gate（长 tx）→ prepare `MEMORY_DB_BUSY(stage='gate')`、零行、gate 释放后成功 | Gate 超时 | 否 |

### 11.3 变异测试清单（实现错误必须让测试变红）

| 变异 | 应红用例 |
|---|---|
| M1 删 `begin()` 的 finally 恢复 busy_timeout | TA-BUDGET-1 |
| M2 把 `BEGIN IMMEDIATE` 换成裸 `BEGIN` | TA-5（并发 claim）/TA-BUDGET-1 |
| M3 清单用 `INSERT OR REPLACE` | A 路径不可达（步骤 5 的 claim 预查 + 步骤 2 的 name 检查已挡住），删除本变异并注明 |
| M4 只 INSERT 不校验 `event_hash` | TA-1c（hash 不符仍成功） |
| M5 failed 重试复用旧 name | TA-NAME-3 |
| M6 completed 不查 event_id 集合/ids_digest/expected_count | TA-3b（completed 三用例）、TA-FP-4（post-D） |
| M7 迁移把 schema exec 放进事务 | TA-MIG-1/2（必挂） |
| M8 迁移失败不 ROLLBACK/close | TA-MIG-4（目录 rename/delete 失败、重开仍半迁移） |
| M9 指纹 SQL 去掉 `archive_id IS NOT NULL` | TA-FP-5（混合 legacy NULL 会 ambiguous） |
| M10 幂等命中不比较 expected_count | TA-3b（completed/prepared raw 篡改） |
| M11 name 检查移到事务外 | TA-NAME-4（两进程不同 ID、同一显式 name 并发，1 成功 1 NAME_TAKEN） |
| M12 COMMIT 错误被吞、不抛 `TXN_UNKNOWN` | TA-TXN-OLD-1 |
| M13 completed 分支读 events/重算 hash | TA-FP-4（post-D 无 events） |
| M14 recovered attempt 不用 name 后缀 | TA-1b |
| M15 部分索引删掉 `status <> 'failed'` 谓词 | TA-MIG-3(d)、TA-10（failed 重试撞约束） |
| M16 name 检查只查 `archives.name`、不查派生 path | TA-NAME-5 |
| M17 ids 不 `String()` 归一化 | TA-INPUT-2（`[1,'1']` 静默重复） |
| M18 `archiveInspect` 读失败退化为 `fileExists:false` | TA-INSPECT-3（`ARCHIVE_READ_FAILED`） |
| M19 `assertIndexShape` 不查 `partial===1` | TA-MIG-3(d)（全量 UNIQUE 索引误过探针 #1/#2） |
| M20 `from_at/to_at` 取首条/末条而非 min/max | TA-1d |
| M21 事件查询删 `AND fp=?` | TA-EVENT-FP |
| M22 指纹 SQL 删 `status<>'failed'` | TA-FP-8 |
| M23 recovered 的 COMMIT 改走旧 `commitOrUnknown` / 抛错被转 `ARCHIVE_TX_FAILED` / 不做只读对账 | TA-TXN-2c（`TXN_UNKNOWN` + reconcile + 无 `ARCHIVE_TX_FAILED` + 零写入） |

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
| P1 | `corrupt` 态在公共 API 不可达 → 对账分支未测 | 第三轮审查 P0-A | TA-TXN-4 真提交后删 item；`info.reconcile='corrupt'` |
| P1 | `INSERT` 走 prepare，`exec` 计数抓不到重放 | 第三轮审查 P0-B | 测试库 trigger 计数表 + 正控；TA-TXN-6 |
| P1 | poisoned 后无对账 → 调用方不知 committed/absent | 第三轮审查 P1-G | §5.1 close 后只读对账，`info.reconcile` 必填 |
| P2 | `archiveRead` prepared ENOENT（A 不改，B 修） | `:304` | A 新增 `archiveInspect` 只读证据；`archiveRead` 保持 ENOENT；TA-INSPECT-2 |
| P1 | `causeCode` 形状写错 → TA-2 假红/假绿 | 第四轮 T02 实测 RAISE 1811 | §0-16 定死原始 `code`+`errcode` |
| P1 | 索引缺 `status <> 'failed'` 谓词 → failed 重试永久撞约束 | 第四轮 A-02 实测 | `partial===1` + 探针 #3；TA-MIG-3(d) |
| P2 | name→path 归一化缺失 → 原始 UNIQUE 错误 | 第四轮 A-03 | §2.4/§3.2-6；TA-NAME-5 |
| P2 | A 的 claim 与旧 `archiveWrite` 混用 → 孤儿文件 | 第四轮 A-07 | §8.4 禁止混用窗口；B 接管 |
| P3 | Windows 大小写不敏感 vs name PK 敏感 | 第四轮 A-14 | B 评估；A 不扩 |
| P2 | 双根目录（dir/archive vs dir/archives） | §9.2 | B 统一；migrate.mjs P3 |
| P3 | name 非 ASCII/空格 legacy | `init.mjs:115-121` | `ARCHIVE_NAME_INVALID`，不静默改写 |
| P3 | 测试依赖 10s 预算/4096ms deadline 抖动 | 既有实测 | 固定 N=20 + barrier + 区间断言 |
| P1 | recovered 路径漏 COMMIT → 后续 BEGIN 必失败 | 第五轮 P1-1 | §3.2 收尾；TA-3/TA-GATE-1 |
| P1 | name 用归一化值查 PK → legacy 跨 fp 漏检 | 第五轮 P1-2 | §2.4/§3.2-6；TA-NAME-1/5 |
| P2 | `archiveInspect` SELECT 缺字段 → 返回 undefined | 第五轮 P1-3 | `SELECT *`；TA-INSPECT-1 |
| P2 | completed 幂等与 D 的 active=0 冲突 | 第五轮 P1-4 | TA-3b(c) 只删行；TA-FP-4 |

## 13. 不做清单

- 不实现 A/B/C/D；本轮只写设计。
- 不改 `archiveWrite`/`meta`、`:97/:267/:276`（B）；**`archiveRead` 完全不动**；A 只新增 `archiveInspect`（非 completed 也能给真实文件证据 + 状态/计数）。
- 不改 `repairArchives`（Q6）；不迁移旧绝对 path。
- 不修 R5 约束 6 / TB-1（B）。
- 不实现 `archiveAbandon`（Q11）。
- 不改 `archives.name` PK、不建库/不跑 TA、不导出 `reconcile`。
- 不扩大 `OP_DEADLINE_MS`、不改 `INIT_BUDGET_MS`；不改 `recursive_triggers` 默认。

## 14. 待裁决 / 实现前门槛

实现前仍需：

1. 用户/ChatGPT 批准 `schema.sql`、`init.mjs`、`sqlite-kernel.mjs` 的最小 diff（§9.3）。
2. A 实现轮的分支/基线（当前 `impl/archive-state-machine-a`）。

已裁决、不再作为开放问题：**不导出 `reconcile`**（用 patch `_raw.exec` 构造）；**`KERNEL_POISONED` 覆盖 10 个公开方法入口**（`read/tx/lock/checkpoint/project/archiveWrite/archiveRead/archiveInspect/meta/archivePrepare`）；**A-05 选方案 2：`archiveRead` 不变，新增 `archiveInspect`**（用户已批准）；`ARCHIVE_ID_INVALID` 采用 `arcid-` 前缀正则；迁移竞态只依赖 `BEGIN IMMEDIATE` 串行化；`causeCode` 形状按 §0-16（原始 `code` + `errcode`）；absent 重放计数按 §0-17（BEGIN 计数）。若实现轮发现某条测试在 Node/SQLite 上确实不可构造（例如实例 `exec` 不可 patch、trigger 计数不可用），不写假测试，退回本清单并说明原因。

仍需裁决/知悉（P3，不阻塞 A 设计）：
1. **A-05 已批准（方案 2）**：`archiveRead` 保持原职责与返回结构；新增 `archiveInspect(name)` 只读观察（`status`/`archiveId`/`fileExists`/`fileBytes`/`fileDigest` 等，文件不存在不抛、存在不可读抛 `ARCHIVE_READ_FAILED`、只读不改库）。用户已批准设计与实现；A 实现仍以最终双审 SHA 为准。
2. **A-10**：`meta().archiveDir` 仍是 `dir/archives`，与 A 相对根 `dir/archive` 不一致；A 不改 `meta()`，B 统一时处理。
3. **A-11**：`migrate --verify` 会把 prepared 无文件行报 `ARCHIVE_FILE_MISSING`；A/B 之间该命令不可作为验收闸。
4. **A-14**：Windows 文件名大小写不敏感 vs `name` PK 大小写敏感，B 阶段评估。
5. **T22**：8 进程迁移竞态未在本轮复跑，TA-MIG-5 为实现轮真实验证点。
6. **L-A1（第六轮登记，不修）**：`initWithRetry` 对 contract/namespace 的确定性失败不 close 句柄（R5 现状）；A 只补 migration 的 close，句柄泄漏随 R5 Q2 工单处理，不得宣称“所有初始化失败都 close”。

设计层面用户已定死 Q1-Q9、TA-9→B、abandon 不做；本轮不新增状态机语义。

## 附录 A：实测证据（Node v24.21.0 / Windows）

> 标注“实测”的行来自 R3–R5 仓库内探针或第四轮审查报告；标注“静态推理/未复跑”的行未在仓库内执行，实现轮以对应 TA 为准。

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
| `DatabaseSync` 实例 `prepare` patch | 可行（第四轮 T01 探针，prepCount=1）；trigger 计数表需先做正控 |
| `schema_version`（第四轮实测） | 全新库跑完整 `schema.sql`：0→**51**；同事务 `ALTER`+`CREATE INDEX`：+2；ROLLBACK 归零；单语句各 +1 |
| trigger `RAISE(ABORT)`（第六轮实测） | `code='ERR_SQLITE_ERROR'`、`errcode=1811`、`errstr='constraint failed'`、`message` 为 RAISE 文案；guard 对 completed 的 DELETE 直接 ABORT |
| 只建 `archives` 再 apply `init.mjs`（第六轮实测） | `schema_version` Δ+52；故 TA-MIG-2 必须完整 `schema.sql` |
| `PRAGMA index_list`（第六轮实测） | 部分唯一索引 `unique=1, partial=1`；全量索引 `partial=0`，行为探针会误通过 |
| trigger `RAISE(ABORT)` 错误形状（第四轮实测） | `{code:'ERR_SQLITE_ERROR', errcode:1811, errstr:'constraint failed', message:'<RAISE 文案>'}` |
| `PRAGMA index_list` 部分索引（第四轮实测） | `unique=1, partial=1`；全量 `UNIQUE(fp,archive_id)` 下 failed+prepared 同键直接失败 |
| absent 场景 `AFTER INSERT ON archives` 计数（第四轮实测） | 首调事务内 1、ROLLBACK 后 **0** → 不能断言“首调+重试=2”（T01/A-01） |
| `new DatabaseSync(缺失, {readOnly:true})` | 抛 `unable to open database file`，不建文件（第四轮实测） |
| `DROP TABLE archives`（FK ON，先清 items） | 成功；`archive_events.archive_name` 无 FK（T03 清理顺序依据） |
| Windows 文件名大小写（第四轮静态推理） | 不敏感，但 `archives.name` PK 大小写敏感 → B 风险（A-14，未实测） |
| `archiveInspect` 相对 path | 静态推理：按 `archiveRootFor` 解析；`archiveRead` 保持现状（实现轮 TA-INSPECT-1 验证） |

## 附录 B：相对 `75663a8` 的 R-A4 修订点

| 审查项 | 修订 |
|---|---|
| P0-A corrupt 不可达 | §5.4 TA-TXN-4：patch `COMMIT` 先真提交、删 1 条 item、再抛；`rollbackQuiet` no-transaction → corrupt；不导出 reconcile |
| P0-B INSERT 计数 | §5.4 改为测试库 trigger 计数表 + 正控；TA-TXN-6 断言 unknown/corrupt=1、absent 首调+重试=2 |
| P1-C 中段失败码 | §3.2 统一 catch → `ARCHIVE_TX_FAILED`（causeCode 保留原始码）；§3.3 表；TA-2 断言该码 |
| P1-D unknown 不可构造 | TA-TXN-3 删除“文件缺失”，改 patch COMMIT 真提交 → `DELETE archive_items` → `DROP TABLE archives` → 抛错 |
| P1-E 变异映射 | M3 删除并注明 A 路径不可达；M4→TA-1c；M11→TA-NAME-4 |
| P1-F 迁移注入误伤 | §5.4/TA-MIG-4 只匹配索引名 `ux_archives_fp_archive_id` |
| P1-G poisoned 无对账 | §5.1 close 后只读对账，`info.reconcile` 写 committed/absent/unknown/corrupt；committed 成功、absent 允许新 kernel 用 `info.archiveId` 重试；TA-TXN-5 |
| P2-H 列序 | §2.2 改为 `completed_at` 之后（`schema.sql:133`） |
| P2-I 索引文本匹配 | §2.3 `assertIndexShape` 加 SAVEPOINT 行为探针，文本匹配降为辅助 |
| P2-J 入口 guard | §0-15 与 §9.3：10 个公开方法（含 `archiveInspect`）首行 `assertNotPoisoned()`，不改其它逻辑 |
| P2-K TA-TXN-2 | 写明用 `info.archiveId` 重试、最终 1 行、attempt=1、总 BEGIN=2 |
| P2-L legacy fixture | TA-8 拆 Adapter 式（ids_digest 非 NULL）与 kernel 式（ids_digest NULL）；TA-FP-5 两 fixture |
| P2-M TA-7 停点 | §7.2 子进程 patch `_raw.exec` 拦 COMMIT、打印 MID、`Atomics.wait` 阻塞 |
| P2-N hash 用例 | 新增 TA-1c：raw 改 `events.hash` → `ARCHIVE_HASH_MISMATCH`、零残留、不重试 |
| P3 | TA-1b 完整 name `arc-<8hex>-<16hex>-a7`；TA-4 改 `recovered` 断言；TA-MIG-2 用 `PRAGMA schema_version`；§3.1 增 `archiveId` String/前缀校验；删“`:289` 待验证”；迁移竞态只依赖 `BEGIN IMMEDIATE` 串行化；`ARCHIVE_EVENT_INVALID` 明确由 `CANONICAL_JSON_INVALID` 到达（不再标不可达） |

## 附录 C：第四轮问题 → 修订落点（T01–T23、A-01–A-07 全覆盖）

| 问题 | 级别 | 修订落点 | 测试/证据 |
|---|---|---|---|
| T01 absent INSERT 计数随 ROLLBACK 消失 | P0 | §0-17、§5.4 | TA-TXN-6（BEGIN=2；trigger 仅 unknown/corrupt） |
| T02 `causeCode` 写 `SQLITE_CONSTRAINT*` 不符实测 | P0 | §0-16、§3.3 表 | TA-2（`ERR_SQLITE_ERROR`+`errcode=1811`） |
| T03 全新库 schema_version 0→51 | P0 | §2.3、TA-MIG-2 | raw post-A 无索引 fixture Δ=+1；pre-A Δ=+2 |
| T04 公开入口是 9 个（A-05 后 10 个） | P1 | §0-15、§5.1、§9.3 | TA-TXN-5 循环 10 入口 |
| T05 M6/M10 只落 TA-3、未写 prepared/completed | P1 | §11.2 TA-3b | completed 三用例 + prepared ids_digest |
| T06 五类输入错误零写入用例缺失 | P1 | §3.3、TA-INPUT-1…5 | 五个用例 |
| T07 recovered/幂等零写入未断言 | P1 | TA-FP-7 | 全表快照 + BEGIN=1 |
| T08 `stage='event'` 未定义 | P1 | §3.2-7 | TA-INPUT（事件类） |
| T09 TA-1 缺 from_at/to_at/indexed_count | P1 | TA-1 | 字段断言 |
| T10 缺 `status <> 'failed'` 谓词负例 | P1 | §2.3 探针 #3、TA-MIG-3(d) | 行为探针 |
| T11 无 prepared 观察用例 | P1 | §1.4、§3.1.1、TA-INSPECT-1/2 | archiveInspect 四状态 + archiveRead 兼容 |
| T12 gate stage 未钉死 | P2 | TA-GATE-2 | `stage='gate'` |
| T13 跨 fp legacy 同名构造 | P2 | TA-NAME-1（显式 name） | 无 |
| T14 TA-MIG-4 观测对 M8 不敏感 | P2 | §5.4、TA-MIG-4 | 重开后查 + rename/delete |
| T15 MID 未 flush | P2 | §7.2 | `fs.writeSync(1)` |
| T16 close 未观测 | P2 | §5.4、TA-TXN-5 | `_raw.prepare` 抛错（未实测） |
| T17 recovered 返回行 name | P2 | §2.4 attempt/返回 | TA-1b |
| T18 legacy event_hash 语义 | P2 | §8.4、TA-8 | 只读不重算 |
| T19 迁移错误映射 | P2 | §2.3 | TA-MIG-4（KERNEL_INIT_FAILED 包装） |
| T20 absent 计数与 TA-TXN-2 重复 | P3 | TA-TXN-6（BEGIN 单一来源） | — |
| T21 TA-6 固定 sleep | P3 | §7.1-3 | 轮询 2s |
| T22 8 进程迁移未实测 | P3 | §14-5、TA-MIG-5 | 实现轮真实执行 |
| T23 新建索引分支未复用探针 | P3 | §2.3 探针覆盖 else 分支 | 同 TA-MIG-3 |
| A-01 absent 计数 | P1 | §0-17 | 同 T01 |
| A-02 索引缺 partial 校验 | P1 | §0-18、§2.3 | TA-MIG-3(d)、TA-10 |
| A-03 name/path 归一化冲突 | P2 | §2.4、§3.2-6 | TA-NAME-5 |
| A-04 入口数量 7→9 | P2 | §0-15、§9.3 | TA-TXN-5 |
| A-05 `archiveRead` 改元数据 | P2 | §1.4、§3.1.1、§9.3 | 裁决改为新增 `archiveInspect`、`archiveRead` 不变；TA-INSPECT-1/2 |
| A-06 failed 重试未校验 ids_digest | P2 | §2.4、§3.2-5 | TA-10 |
| A-07 与旧 archiveWrite 混用孤儿文件 | P2 | §8.4 | 禁止混用窗口（B 接管） |
| A-08 event at 非有限数 | P3 | §3.2-7 | TA-INPUT-5 |
| A-09 ids 未 String 归一化 | P3 | §3.2-2 | TA-INPUT-2 |
| A-10 meta archiveDir 双根 | P3 | §14-2 | 记录 |
| A-11 migrate --verify / repair | P3 | §14-3 | 记录 |
| A-12 gate 未 finally release | P3 | §3.2-1 | TA-GATE-1 |
| A-13 索引文本匹配过严/过松 | P3 | §2.3（文本仅辅助） | TA-MIG-3 |
| A-14 Windows 大小写 | P3 | §12、§14-4 | B 评估 |
| A-15 步骤编号错位 | P3 | §3.2（按 1–10 重写） | — |

## 附录 D：第五轮（a7b4412）问题 → 修订落点

| 问题 | 级别 | 修订落点 | 证据/测试 |
|---|---|---|---|
| P1-1 recovered 返回前未 COMMIT/ROLLBACK | P1 | §0-19、§3.2-4/收尾、§4.2 | TA-3、TA-GATE-1（返回后可再 `BEGIN IMMEDIATE`）；静态推理（未复跑） |
| P1-2 name 归一化后查错 name（legacy 跨 fp 漏检） | P1 | §0-20、§2.4、§3.2-6 | TA-NAME-1（跨 fp legacy）、TA-NAME-5；静态推理 |
| P1-3 `archiveInspect` 观察字段缺失 | P1 | §0-21、§3.1.1 | TA-INSPECT-1（字段非 `undefined`） |
| P1-4 TA-3b(c) 与 TA-FP-4 互斥（active=0） | P1 | TA-3b(c)、§2.4 completed 校验 | TA-3b 只删行；TA-FP-4 active=0 仍 recovered |
| P2-1 TA-TXN-6 合写 unknown/corrupt | P2 | TA-TXN-6 三态分开 | unknown 表不存在；corrupt 1 行；absent 1 行 |
| P2-2 非 completed 无磁盘证据 | P1（A-05） | §0-21、§3.1.1、TA-INSPECT-1 | `archiveInspect` 返回实际 `fileExists/fileBytes/fileDigest`；未实测（实现轮） |
| P2-3 TA-8(a) fixture 不符 Adapter 实际 | P2 | TA-8(a) | `store.mjs:408/524`：相对 path、items active=0 |
| P2-4 早稿输入错误的 stage 名与 §3.3 不一致 | P3 | TA-INPUT-1…5 | 全文统一用 `archive-prepare` |
| P2-5 reconcile 未校验 ids/集合 | P2 | §5.2 对账完整性约束 | 静态推理；实现轮补断言 |
| P2-6 BEGIN 计数是否覆盖 prepare 路径 | P3 | TA-TXN-6 | patch `_raw.exec` 覆盖 `prepare` 的 BEGIN |
| P0-A TA-MIG-2 fixture 未钉死 guards | P0 | TA-MIG-2 | 先建 guards 再快照；post-A +1 / pre-A +2 |
| P0-B 新库无法测“迁移失败后无列” | P0 | TA-MIG-4 | 只用 frozen pre-A DDL fixture |
| P1-C `undefined` 不可入库 | P1 | TA-INPUT-5 | `events.data='1e999'`；`at` 用 string/1e999 |
| P1-E 事件 fp 不符无用例 | P1 | TA-EVENT-FP | 删 `AND fp=?` 变异可杀 |
| P1-F 无 at 乱序 fixture | P1 | TA-1d | `[3,1,2]` → min/max |
| P1-G 指纹缺 failed 负例 | P1 | TA-FP-8 | 只有 failed → 新 ID |
| P1-I 同步 throw 与 `assert.rejects` | P1 | TA-TXN-5 | `assert.throws` / `Promise.resolve` |

## 附录 E：第六轮（fb5e93e）问题 → 修订落点

| 问题 | 级别 | 修订落点 | 证据/测试 |
|---|---|---|---|
| P1-1 TA-3b prepared `ids_digest` 与 §2.4 冲突 | P1 | §0-23、§2.4、§3.2-4、TA-3b | prepared 改 `ids_digest`/`expected_count` → 冲突（静态推理） |
| P1-2 TA-3b(c) DELETE 被 guard 拦 | P1 | §0-24、TA-3b(c) | guards 前 raw 建 completed 再删（静态推理；审查已实测 1811） |
| P2-3 TA-MIG-2 必须完整 `schema.sql` | P2 | TA-MIG-2 | 完整 schema+guards；只建 `archives` 实测 Δ+52 |
| P2-4 TA-MIG-4 必须 raw 重开 | P2 | TA-MIG-4 | raw `readOnly` 查 `table_info`/`index_list`，再 kernel 重开 |
| P2-5 观察文件的 `fileDigest` 需能杀“读 DB digest” | P2 | TA-INSPECT-1 | fixture `row.digest ≠ sha256(file bytes)` |
| P2-6 TA-EVENT-FP 参数写法 | P2 | TA-EVENT-FP | 第二个 `createSqliteKernel({dir, fp:'B'})` |
| P2-7 TA-FP-8/TA-10 failed items `active=0` | P2 | TA-FP-8、TA-10 | 避免先撞 claim 索引 |
| P2-8 recovered COMMIT 失败 | P2 | §0-19、§3.2-4 | 走 `commitOrUnknownDetailed()`，按 §5 对账 |
| P2-9 contract/namespace 确定性失败不 close | P2 | §6、§14 L-A1 | 登记不修，随 R5 Q2 工单 |
| P2-10 A-05 未批准 | P2 | §0-25、§14-1 | 待用户/ChatGPT 批准 |

## 附录 F：第七轮（a88e72f）问题 → 修订落点

| 问题 | 级别 | 修订落点 | 证据/测试 |
|---|---|---|---|
| P1-1 recovered 的 COMMIT 失败无专测 | P1 | 新增 TA-TXN-2c、§11.3 M23 | recovered 命中后 patch COMMIT 抛错：`TXN_UNKNOWN`+reconcile+零写入+无 `ARCHIVE_TX_FAILED` |
| P2-2 TA-1b raw prepared 缺 items | P2 | TA-1b | 补 N=7 条 `active=1` items，否则先报冲突 |
| P2-3 L-A1 措辞自我否定 | P2 | §6 两条 | 只有 migration 确定性失败 close；contract/namespace 不 close（L-A1） |
| P2-4 TA-NAME-5 输入错 | P2 | TA-NAME-5 | 输入 `foo.json`；原始 name 不命中、`(fp,path)` 命中 → NAME_TAKEN |
| A-05 曾写成 `archiveRead` 规范行为 | P2 | §0-10/21/25、§1.4、§3.1.1、§9.3 | 已裁决改为新增 `archiveInspect`；`archiveRead` 不变（附录 G） |
| P3 TA-MIG-2 依赖现行 schema 列序 | P3 | TA-MIG-2 | pre-A DDL 用 frozen literal |
| P3 TA-TXN-5 同步/异步 | P3 | TA-TXN-5 | 已写 `assert.throws` / `Promise.resolve` |
| P3 reconcile items 口径 | P3 | §11.2 统一要求 | completed 不过滤 active；其余只算 active=1 |
| P3 TA-TXN-3 guard 残留 | P3 | TA-TXN-3 | DROP archives 后 items DML 报 `no such table: main.archives`，不再写 items |
| P3 TA-TXN-1 计数正控 | P3 | TA-TXN-1 | 追加未注入 prepare 作正控 |

## 附录 G：第八轮 A-05 裁决（archiveInspect）→ 落点

| 用户要求 | 落点 | 测试/证据 |
|---|---|---|
| `archiveRead` 保持原职责/返回结构；缺文件仍 ENOENT | §1.4、§3.1.1、§9.3 | TA-INSPECT-2 |
| 新增 `archiveInspect`：status/archiveId/fileExists/fileBytes/fileDigest（+ name/path/expectedCount/indexedCount/attempt/idsDigest） | §3.1、§3.1.1、§9.3 | TA-INSPECT-1 |
| 文件不存在是正常结果，不抛 ENOENT | §3.1.1、§3.3 | TA-INSPECT-1（prepared/缺文件） |
| 存在但不可读 → 明确错误（`ARCHIVE_READ_FAILED` + cause），不得伪装不存在 | §3.1.1、§3.3 | TA-INSPECT-3 |
| 只观察：不修复/不推进/不建文件/不改库 | §3.1.1、§10 | TA-INSPECT-4 |
| StoragePort / JsonStorage / SQLite Kernel 接口设计与测试同步 | §3.1.1、§9.3 | TA-INSPECT-5 |
| 四状态观察 + 两 API 兼容性 | §11.2 | TA-INSPECT-1/2 |
| A-05 标为“用户已批准”，实现以最终双审 SHA 为准 | §0-25、§14-1 | — |

## 附录 H：第九轮（A-05 聚焦双审，`4854504`）P1 修正

| 问题 | 修订落点 | 证据/测试 |
|---|---|---|
| `archiveRead` 被写成“非 completed 一律 ENOENT”，与 `:299-310` 不符 | §3.1.1 伪代码/说明改为真实行为（无 status 分支；file_written/indexed 文件+digest 匹配 → payload；digest 不符 → `ARCHIVE_DIGEST_MISMATCH`） | TA-INSPECT-2 |
| `archiveInspect` 目录错误：伪代码 `ENOTFILE` vs TA `EISDIR` | §3.1.1 写死 `isDirectory→EISDIR`、非目录非普通文件→`ENOTFILE`、EACCES/EPERM/EBUSY 原码 | TA-INSPECT-3 |
| JSON 没有 `archiveRead` | §3.1.1/§9.3：不改、不添加；JSON 只加 `archiveInspect`；TA-INSPECT-5 断言 `typeof archiveRead==='undefined'`、调用 `TypeError`，并更新 storage-contract 的 `PORT_METHODS.events` 深比较 | TA-INSPECT-5 |
| P2：`path`/`absPath` 双字段 | §0-21、§3.1.1、TA-INSPECT-1（相对 + legacy 绝对 path 两种 fixture） | TA-INSPECT-1 |
| P2：inspect 只保证 committed | 已改为经 ConnectionGate：同 kernel 不观察未提交；跨连接 WAL 快照；TA-INSPECT-6 | TA-INSPECT-6 |
| P2：JSON name/`..`/根/未知归档 | §3.1.1 末条、TA-INSPECT-5；未知统一 `status:null`（A-18），不再抛 `ARCHIVE_NOT_FOUND` | TA-INSPECT-5 |
| P2：poison 边界（`archiveRead` 不加 guard、`_raw` 逃生口） | §0-15、§5.1、§9.3、TA-TXN-5 | TA-TXN-5 |

## 附录 I：R-A11（2026-12-07）文档同步

用户审查 `bf1a0d2` 后裁决：保留当前实现，不回退代码；只同步设计文档。

| 同步项 | 落点 |
|---|---|
| `archiveInspect` 必须经 ConnectionGate | §3.1.1 伪代码、只读 + gate 约束；§9.3 |
| 取 gate 后检查 poison | §3.1.1 伪代码、只读 + gate 约束；TA-INSPECT-6 |
| DB 查询与文件证据采集均在 gate 内 | §3.1.1 伪代码、只读 + gate 约束 |
| JSON/SQLite 未知归档统一 `status:null` | §3.1.1 伪代码、接口归属、JSON 语义、§3.3、TA-INSPECT-5 |
| `archiveRead` 既有行为不变 | §3.1.1 伪代码/说明、TA-INSPECT-2/5 |
| gate 串行测试 | 新增 TA-INSPECT-6（对应实现轮 A-21） |
