# A 阶段：归档状态机 A（prepared + 完整清单）设计方案

> 状态：**设计稿，未实现**。基线 `e21baba`（R5–R8 已验收，分支 `impl/archive-state-machine-a`）。
> 授权边界：本轮只写本文件并做 docs-only 提交；不改 `.mjs` / `.sql` / 现有文档，不 push、不合并、不开始实现。
> 需求来源：`whale/docs/phase22/reviews/R5_ACCEPTANCE_RECORD.md` §2（6 条硬约束）、`whale/docs/phase22/reviews/R5_REVIEW_RECORD.md` §6（5 条 A 阶段硬约束）。
> 本文件区分「已核实事实（file:line）」「设计决定」「待验证」「需裁决」；未标注的推断一律按待验证处理。

## 0. 结论摘要

1. **`archives` 表没有 `archive_id` 列**（`whale/docs/phase2/schema.sql:118-136`；全仓库 `archive_id` 只出现在文档）。A 实现必须先做一次最小 schema 变更：`archives.archive_id TEXT` + 部分唯一索引；**未获批准前不得开工**（§2、§14 Q1）。
2. `archive_id` 由 **Kernel 在首次 `archivePrepare` 时生成**（遵循既有裁决），写入 `archives.archive_id` 并返回；同一操作的**技术性重试必须复用**首次 ID；只有「明确放弃后重新发起」才创建新 ID。`name` 是单次 attempt 的内部主键（文件名/索引键），二者**不是同一概念**，不得合并（§2）。
3. A 的职责只有一件事：**在同一事务内**写 `archives(status='prepared')` 与完整 `archive_items` 清单，然后 COMMIT；A **不写归档文件、不删热区、不碰 `archive_events`**（§3）。
4. A 的 path 必须是**相对名**（`archiveRelPath(name)`），根目录统一为 `dirname(dbFile)/archive`（与 `store.mjs:107`、`json-kernel.mjs:131` 对齐）；Kernel 现在用 `dir/archives` 且写绝对路径（`whale/tools/lib/storage/sqlite-kernel.mjs:97`、`:267`、`:276`），A 必须改（§9）。
5. 幂等键是 `(fp, archive_id)`：已完成 → 校验后返回既有记录；`prepared/file_written/indexed` → 校验后返回同一记录（续做）；`failed` → **新建 attempt**（新 name、新 path），同一事务内先把旧 failed 清单置 `active=0`，旧行与旧文件永不覆盖（§4）。
6. 禁止 `INSERT OR REPLACE INTO archive_items`：它在 `recursive_triggers=0` 下会静默抢走别的归档的 claim（R5 实测：`a1` 认领 `e1` 后 `a2` 写 `e1` 成功，清单只剩 `a2/e1/1`，见 `KERNEL_INIT_INTEGRATION_PLAN.md:199`），也是 guard 触发器在 `recursive_triggers=ON` 时 ABORT 的来源（`init.mjs:19-35`）。A 只允许 `INSERT` 与 `UPDATE ... SET active=0`（§3）。
7. COMMIT 结果未知时**禁止重放**：先按 `archive_id` 查询是否已提交；能判定已提交 → 返回成功（标记 `recovered`）；能判定未提交 → 抛出可安全重试的 `TXN_UNKNOWN`；无法判定 → 抛未知错误交调用方对账（§5）。
8. 同名 digest 错配的根因是「先覆盖旧文件、后撞唯一约束」（`sqlite-kernel.mjs:268` 在 `:272`/`:274` 之前）。修复设计 = **attempt 级唯一 path + 临时文件 + fsync + rename**，且 A 保证「已完成的 path 绝不会被重新发放」；Windows 上 `fs.renameSync` 覆盖已存在文件已实测可行（附录 A），但仍需处理 EPERM/EBUSY（§8）。
9. 旧绝对路径的归档**不迁移也能读**：读路径统一走 `archiveAbsPath(root, row.path)`（`init.mjs:109-112`）；但 Adapter 的 `repairArchives` 对绝对路径有真实缺陷（`store.mjs:537` 用 `path.join`，实测会拼出 `C:\dir\archive\C:\dir\archives\a.json`），A 实施时必须同时裁决「迁移旧行」还是「修 Adapter」（§9、§14 Q7）。
10. B/C/D 本轮只定接口与不变量，不实现（§10）。A 轮实现完成的判定见 §11.2。

## 1. 已核实事实

### 1.1 `archives`（`whale/docs/phase2/schema.sql:118-136`）

| 项 | 事实 |
|---|---|
| 主键 | `name TEXT PRIMARY KEY`（`:119`）——**全局唯一，不含 fp** |
| 状态 | `status CHECK (status IN ('prepared','file_written','indexed','completed','failed'))`（`:121`） |
| 计数 | `expected_count INTEGER NOT NULL DEFAULT 0`、`indexed_count INTEGER NOT NULL DEFAULT 0`、`count INTEGER`（`:122-124`） |
| 时间 | `from_at`、`to_at`、`created_at NOT NULL`、`updated_at NOT NULL`、`completed_at`（`:125-133`） |
| 摘要 | `digest TEXT`（文件字节 SHA-256，`:127`）、`ids_digest TEXT`（排序后事件 id 的 SHA-256，`:128`） |
| 路径 | `path TEXT NOT NULL`（`:129`）、`UNIQUE INDEX ux_archives_fp_path ON archives(fp, path)`（`:136`） |
| 错误 | `error TEXT`（`:130`） |
| 索引 | `ix_archives_fp_status(fp, status)`（`:135`） |
| 不变式（注释） | `prepared` 时同一事务固定 `archive_items` 清单；path 在 prepared 时生成，重试不得覆盖旧文件（`:111-117`）；`failed` 重试新建任务（`:8`） |

**没有 `archive_id` 列**（`:118-136` 全列已核对）。全仓库检索 `archive_id` 只命中 `whale/docs/phase22/KERNEL_INIT_INTEGRATION_PLAN.md:6,286`、`whale/docs/phase22/KERNEL_INIT_INTEGRATION_REPORT.md:7`、`whale/docs/phase22/reviews/R5_REVIEW_RECORD.md:6,85`，即只存在于文档。

### 1.2 `archive_items`（`whale/docs/phase2/schema.sql:141-150`）

- 主键：`PRIMARY KEY (archive_name, event_id)`（`:147`）。
- 外键：`archive_name REFERENCES archives(name) ON DELETE CASCADE`（`:142`）。
- 清单内容：`event_hash TEXT NOT NULL`（`:145`），`active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1))`（`:146`）。
- 认领唯一：`CREATE UNIQUE INDEX ux_archive_items_claim ON archive_items(event_id) WHERE active = 1`（`:149`）——**同一事件同一时刻只能被一个未完成归档认领**，不含 fp 也无需含（`events.id` 本身全局主键）。
- 索引：`ix_archive_items_archive(archive_name)`（`:150`）。

### 1.3 guard 触发器（`whale/tools/lib/sqlite/init.mjs:19-35`）

```sql
trg_archive_items_immutable: BEFORE UPDATE OF archive_name, event_id, event_hash, fp ON archive_items
  → RAISE(ABORT, 'archive_items 清单不可修改（只允许释放 active）')
trg_archive_items_no_delete: BEFORE DELETE ON archive_items
  WHEN EXISTS (SELECT 1 FROM archives a
               WHERE a.name = old.archive_name
                 AND a.status IN ('file_written','indexed','completed'))
  → RAISE(ABORT, '已完成/进行中的归档清单不可删除')
```

由此得到 A 可用的写操作集合（已核实 + 实测）：

| 操作 | 是否允许 | 依据 |
|---|---|---|
| `INSERT INTO archive_items ... active=1` | 允许 | 无对应触发器 |
| `UPDATE archive_items SET active=0` | 允许 | immutable 只覆盖 4 列（`init.mjs:21`） |
| `UPDATE` 那 4 列 | **禁止**（ABORT） | `init.mjs:20-24` |
| `DELETE` 属于 `file_written/indexed/completed` 归档的 item | **禁止**（ABORT） | `init.mjs:26-34` |
| `INSERT OR REPLACE` | **禁止使用**：`recursive_triggers=0` 时绕过 guard 并抢 claim；`=ON` 时 ABORT | `KERNEL_INIT_INTEGRATION_PLAN.md:185,196-199`；KI-5 实测 |

### 1.4 Kernel 现状（`whale/tools/lib/storage/sqlite-kernel.mjs`）

- 归档目录硬编码 `path.join(dir,'archives')`（`:97`），与 Adapter 的 `dirname(file)/archive`（`store.mjs:107`）、JSON Kernel 的 `dir/archive`（`json-kernel.mjs:131`）都不一致。
- `archiveWrite`（`:261-298`）：`fs.writeFileSync` 写**最终**文件（`:268`）→ 算 digest（`:269`）→ `begin(deadline,'archive')`（`:272`）→ 插 `archives`（`:274-276`，`path` 写绝对 `file`）→ 立刻 `file_written`（`:277-278`）→ 循环 `INSERT OR REPLACE` `archive_items`（`:282-283`）与 `archive_events`（`:284-285`）→ `indexed`（`:287`）→ `completed`（`:289`）→ COMMIT（`:291`）。一条语句跨越 A/B/C/D 四个阶段，没有 prepared 停留点。
- `archiveRead`（`:299-310`）：`fs.readFileSync(row.path)`（`:304`）——相对 path 会被当作 cwd 相对。
- `meta().archiveDir` 返回 `dir/archives`（`:311`）；仓库内无调用方（grep `archiveDir` 只命中 Kernel 自身与 Kernel 测试）。

### 1.5 Adapter 参照实现（`whale/tools/lib/sqlite/store.mjs`）

- `beginArchive({ids})`（`:397-424`）：热区逐条核 hash（`:402-405`）、生成 `name='arc-<now>-<uuid8>'`（`:407`）、生成不冲突的 `path`（`:408-412`）、同一事务插 `archives(status='prepared', expected_count, from_at, to_at, ids_digest, path)`（`:414-417`）与清单（`:418-419`）。
- `markFileWritten`（`:433-447`）：自己读文件字节算 digest、校验条数后才 `file_written`。
- `manifest`（`:449-451`）、`verifyArchive`（`:154-176`）、`indexArchive`（`:474-504`）、`completeArchive`（`:507-528`）、`repairArchives`（`:531-584`）。
- `readArchivePayload` 处理绝对路径（`:132`），但 `repairArchives` 的 prepared 分支用 `path.join(archivesDir, t.path)`（`:537`）——绝对路径会被拼接成非法路径（实测，附录 A），随后走 `:538-544` 把任务当作「文件缺失」删除。
- 现有 Adapter 测试已覆盖 prepared/manifest/崩溃恢复（`whale/tests/sqlite-adapter.test.mjs:49,107-109,485` 等），可作为 A 的语义参照，但**不能替代** Kernel 自己的测试。

### 1.6 哈希契约（`whale/tools/lib/sqlite/hash.mjs`）

- `resolveEventHash(event)`（`:103-114`）：stored 存在则校验，不存在补算；不符抛 `HASH_MISMATCH`（`eventId` 附带）。
- `idsDigest(ids)`（`:117-119`）：`sha256Hex([...ids].map(String).sort().join('\n'))`——排序后 join，与清单顺序无关。

## 2. `archive_id` 设计（需 schema 变更，待批准）

### 2.1 概念

| 概念 | 含义 | 谁生成 | 生命周期 | 持久化 |
|---|---|---|---|---|
| `archive_id` | **一次逻辑归档操作**的稳定标识，重试/崩溃重开/跨进程续做都用它找回原操作 | **Kernel** 在首次 prepare 时生成（`arcid-<uuid>`）并返回；调用方保存并在重试时传回；新操作不传旧 ID | 跨 attempt/进程/重启不变；明确放弃后新操作才新 ID | `archives.archive_id`（新列） |
| `name` | 单个 attempt 的内部主键，也是归档文件名与 `archive_events.archive_name` | Kernel 依 `(fp, archive_id, attempt)` 确定性生成 | 一个 attempt 一个；失败重试换新 name | `archives.name`（已是 PK） |
| `path` | 归档文件相对名（存库） | `archiveRelPath(name)` | 跟随 name；attempt 级唯一 | `archives.path`（`UNIQUE(fp,path)`） |

**不得合并**：把 `archive_id` 塞进 `name` 会让「逻辑操作」与「一次尝试」绑定，失败重试无法区分；把 `name` 当 `archive_id` 会让调用方重试时被迫复用旧文件名，从而覆盖旧文件（正是 R5 P2-2 的根因）。

**生成方与复用的既有裁决（不得改动）**：首次归档由 Kernel 生成 `archive_id`；同一操作的技术性重试复用首次 ID；明确放弃后重新发起才创建新 ID。调用方不传 ID 时，Kernel 先尝试指纹恢复（§2.4），命中则复用，未命中才生成新 ID 并返回。

**变更请求（若有人主张改为「调用方生成」）**：那会改变既有裁决，必须单列理由并回答「崩溃发生在首次返回 ID 之前时，调用方凭什么找回同一操作」；本方案不采纳为默认，默认严格按上述裁决执行。

### 2.2 最小 schema 变更（需批准）

```sql
-- 1) 新列（Nullable；旧行为 NULL）
ALTER TABLE archives ADD COLUMN archive_id TEXT;
-- 2) 同一 fp 下，非 failed 的 archive_id 唯一；failed 允许保留历史 attempt
CREATE UNIQUE INDEX ux_archives_fp_archive_id
  ON archives(fp, archive_id)
  WHERE archive_id IS NOT NULL AND status <> 'failed';
```

**注意**：这条索引**不要**放进 `schema.sql`——旧库没有 `archive_id` 列时，`db.exec(schema.sql)`（`init.mjs:91-94`）会在建索引处直接失败；索引由 `ensureSchema` 在 `ALTER` 补列之后创建（§2.3）。

已实测（附录 A）：`ALTER TABLE ... ADD COLUMN` 在非空表可用；`prepared` 重复 `(fp,archive_id)` 被唯一索引拒绝；两个 `failed` 行可共存；旧行 `archive_id IS NULL` 不受索引约束。索引是部分索引，`status` 变化会自动维护成员资格（把行改为 `failed` 会移出索引）。

**实施前提（Q1）**：`whale/docs/phase2/schema.sql` 是 `init.mjs:7` 的 `SCHEMA_PATH`，`ensureSchema`（`init.mjs:91-94`）只 `exec` 该文件；`CREATE TABLE IF NOT EXISTS` 不会给旧库补列。因此 A 实现必须同时获得：`schema.sql` 加列/索引（新库）+ 旧库 `ALTER` 迁移（`init.mjs` 的 `ensureSchema` 或独立迁移模块，带 `PRAGMA table_info` 检查，幂等）。**未批准前 A 不得开工**。备选「新开 `archive_ops` 表」同样要改 schema，且多一次 join，不采纳。

### 2.3 旧库迁移顺序（实现前置）

`ensureSchema` 目前直接 `db.exec(schema.sql)`（`init.mjs:91-94`），而 `CREATE ... IF NOT EXISTS` 不会给旧表补列；若把 `archive_id` 的部分唯一索引写进 `schema.sql`，旧库会在缺列处直接失败。因此**顺序固定**：

```text
ensureSchema(db):
  1. hasArchives = SELECT 1 FROM sqlite_master WHERE type='table' AND name='archives'
  2. if hasArchives:
       cols = PRAGMA table_info(archives)
       if !cols.some(c => c.name === 'archive_id'):
         ALTER TABLE archives ADD COLUMN archive_id TEXT      // 旧库先补列
  3. db.exec(schema.sql)      // 新库建表（CREATE TABLE 文本已含 archive_id）；旧库 IF NOT EXISTS 跳过
  4. CREATE UNIQUE INDEX IF NOT EXISTS ux_archives_fp_archive_id ...   // 补列之后才建
  5. db.exec(GUARD_TRIGGERS_SQL)
```

- 索引**不写在 `schema.sql` 里**（否则步骤 3 在旧库执行时缺列报错）；新库/旧库都走步骤 4，两条路径一致。
- 步骤 2–4 包在 `BEGIN IMMEDIATE` 里；并发首建时第二个进程可能遇到 `duplicate column name`，按「已迁移」处理并继续（Kernel 初始化本就有 busy 重试包装，`sqlite-kernel.mjs:127`）。
- 迁移**幂等**：重复执行只做列存在性检查与 `IF NOT EXISTS`。
- 旧表若已有数据，`ALTER ... ADD COLUMN` 不需要重写表数据（SQLite 加可空列是 O(1) 元数据变更）；索引构建只需扫一遍 `archives`，预期行数小。
- **若 Q1 未批准（`schema.sql`/`init.mjs` 都不许改），A 无法实现**：没有列就无法持久化 `archive_id`，指纹恢复也无从谈起。

### 2.4 查询与兼容

- 新代码一律以 `(fp, archive_id)` 定位；`archive_id IS NULL` 的旧行按 `name` 定位（`archiveRead(name)` 语义不变）。
- `archives.name` 仍是全局 PK：name 生成时混入 fp 的摘要（`arc-<sha256(fp)[:8]>-<sha256(fp+archive_id)[:16]>-a<attempt>`），避免跨 fp 撞名；Adapter 的 name 不含 fp（`store.mjs:407`），这是已存在的理论风险，A 不改 Adapter。
- 旧行回填：**不做**（保持 NULL，按 name 兼容）；回填会把 name 当 archive_id，等于合并概念。
- **ID 由 Kernel 生成**：`archiveId = 'arcid-' + crypto.randomUUID()`，只在 prepare 返回时交给调用方；调用方必须持久化（随逻辑任务一起存），重试时原样传回。
- **崩溃在「首次返回 ID」之前**：调用方无 ID 可用 → 不带 `archiveId` 重新 prepare，Kernel 按指纹恢复：`SELECT ... WHERE fp=? AND ids_digest=? AND expected_count=? AND status <> 'failed'`；恰好 1 行 → 复用该行与 ID（`recovered:true`）；0 行 → 生成新 ID；>1 行 → `ARCHIVE_ID_AMBIGUOUS`（正常不可能：同一事件集同时只能有一个非 failed claim）。
  - 指纹用「排序后的 id 集合摘要 + 条数」，与清单顺序、重试时机无关。
  - **不**用 `created_at` 最近邻猜测（两个操作时间接近时会认错）。
- **明确放弃**：`archiveAbandon(archiveId)` 语义 = 同一事务 `UPDATE archives SET status='failed', error='abandoned'` + `UPDATE archive_items SET active=0`（guard 允许）；之后重新发起的新操作才生成新 ID。该原语是否随 A 实现见 §14 Q11。
- **旧行（archive_id IS NULL）**：只能按 `name` 找到；不参与指纹恢复（无 ID），也不回填。

## 3. A 事务：prepared + 完整清单（同一事务）

### 3.1 接口（A 轮唯一新增写原语）

```text
archivePrepare({ archiveId?, ids, name? }) →
  { archiveId, name, path, status, count, idsDigest, items: [{id, hash, at}],
    committed: true, recovered?: boolean, attempt: number, legacy?: boolean }
```

- `archiveId`：**可选**。传入 = 同一操作的重试/续做，必须复用首次返回的 ID；不传 = Kernel 先指纹恢复（§2.4），未命中才生成 `arcid-<uuid>` 并返回。调用方原样回传，不解析格式。
- `ids`：必填、非空、不得重复（重复报 `ARCHIVE_IDS_DUPLICATE`）；A 只认已存在热区事件；顺序无关。
- `name`：可选，仅兼容/测试；缺省 `arc-<fp8>-<aid16>-a<attempt>`。显式 name 已存在 → 按名命中/续做（legacy 兼容）或 `ARCHIVE_NAME_TAKEN`（不同 archive_id），绝不 REPLACE。
- 返回 `path` 是**相对名**（`archiveRelPath`），不是绝对路径；绝对路径由 `archiveAbsPath(root, path)` 得到。

### 3.2 事务步骤（A 的完整写集）

```text
1. gate.acquire(deadline, 'archive-prepare')
2. BEGIN IMMEDIATE（begin(deadline, 'archive-prepare')）
3. 定位既有操作：
   a. 有 archiveId → SELECT * FROM archives WHERE fp=? AND archive_id=?
   b. 无 archiveId、有 name → SELECT * FROM archives WHERE fp=? AND name=?
   c. 无 archiveId、无 name → 指纹恢复：
        SELECT * FROM archives WHERE fp=? AND ids_digest=? AND expected_count=? AND status <> 'failed'
        0 行 → 无既有；1 行 → 即本次操作；>1 行 → ARCHIVE_ID_AMBIGUOUS
4. 命中任意状态（completed/prepared/file_written/indexed）都必须校验：
   expected_count=?、ids_digest=?、清单集合（event_id 与 event_hash）逐条相等
     ├─ 全部一致且 completed → 提交/释放 → 返回既有（recovered:true）
     ├─ 全部一致且非 completed → 返回既有（状态即续做点，recovered:true，attempt 不变）
     └─ 任一不一致 → ARCHIVE_ID_CONFLICT（回滚；不得「续做」别的请求）
5. 未命中或命中 failed → 新 attempt：attempt = 同 archive_id 行数+1；
   name = 显式 name 或 arc-<fpHash8>-<aidHash16>-a<attempt>；path = archiveRelPath(name)
6. 释放旧 failed 清单（同事务、先于插入）：
   UPDATE archive_items SET active=0
    WHERE archive_name IN (SELECT name FROM archives WHERE fp=? AND archive_id=? AND status='failed')
   （guard 只保护 4 列，改 active 合法；旧行保留）
7. 逐条 SELECT * FROM events WHERE id=? AND fp=? → resolveEventHash
   缺任何一条 → ARCHIVE_EVENT_MISSING；hash 不符 → HASH_MISMATCH（不覆盖）
8. idsDigest = idsDigest(ids)；from_at = min(at)，to_at = max(at)
9. INSERT INTO archives(name, fp, status='prepared', expected_count=N, indexed_count=0,
     from_at, to_at, ids_digest, path, archive_id, created_at, updated_at)
10. INSERT INTO archive_items(archive_name, fp, event_id, event_hash, active=1) × N   // 纯 INSERT
11. commitOrUnknown('archive-prepare')   // 失败 → TXN_UNKNOWN（§5）
```

要点：

- **同一事务**：9 与 10 之间没有其它事务；任一条失败 → ROLLBACK，两表零残留（§6）。
- **顺序**：先 archives 后 items，满足 `archive_items.archive_name` 外键（`schema.sql:142`）。
- **计数**：`expected_count = ids.length = 实际 item 行数`；`ids_digest` 从**排序后的 id 列表**计算（`hash.mjs:117-119`），与插入顺序无关。
- **校验范围**：步骤 4 对**所有**命中状态比对（`expected_count` + `ids_digest` + 清单集合逐条 hash），不只 completed；否则同 ID 不同 ids 会绕过 `ARCHIVE_ID_CONFLICT`。
- **`active=1` 与 claim**：插入即认领；旧 failed 清单已在步骤 6 释放，故新 attempt 可重新认领；若事件已被**别的**未完成归档认领，`ux_archive_items_claim`（`schema.sql:149`）拒绝 → 捕获 UNIQUE（`archive_items.event_id`）翻译成 `ARCHIVE_EVENT_CLAIMED`（带 eventId/archiveId），整笔回滚。
- **不做**：不写文件、不改 `events`、不写 `archive_events`、不把 `active` 置 0——这些属于 B/C/D（§10）。

### 3.3 失败语义

| 失败点 | 结果 | 断言 |
|---|---|---|
| 事件缺失 / 哈希不符 / 重复 id / 空清单 | `ARCHIVE_EVENT_MISSING` / `HASH_MISMATCH` / `ARCHIVE_IDS_DUPLICATE` / `ARCHIVE_EMPTY`，事务未开始或已回滚 | 两表无行 |
| claim 冲突 | `ARCHIVE_EVENT_CLAIMED`（cause 保留 SQLite UNIQUE 文本） | 两表无行，别的归档清单不变 |
| BEGIN 超时 | `MEMORY_DB_BUSY{stage:'archive-prepare'}` | 无行 |
| COMMIT 失败 | `TXN_UNKNOWN`（§5） | 由对账决定，不得盲目重放 |
| 写入过程任何异常 | `KernelError` 原码，`rollbackQuiet()` | 无行、无文件 |

## 4. 并发、重复请求与幂等

### 4.1 判定矩阵

| 场景 | 行为 | 依据/机制 |
|---|---|---|
| 同 `archive_id` 并发（两进程/两连接） | `BEGIN IMMEDIATE` 串行化；后到者拿到写锁后 SELECT 命中已有行 → 返回同一记录，不重复插入 | 写锁 + 先查后插；不得用 `INSERT OR IGNORE` 掩盖（会丢失 content 校验） |
| 同 `archive_id` 同进程并发 | Kernel `Gate`（`sqlite-kernel.mjs:53-87`）串行化 | 所有原语都走 gate |
| 同 `archive_id` 重试且内容相同 | 返回既有 `prepared`（续做）或 `completed`（完成），`attempt` 不变 | 按状态机续做 |
| 同 `archive_id` 但 ids 集合不同 | `ARCHIVE_ID_CONFLICT`；**completed/prepared/file_written/indexed 全部比对**（`expected_count` + `ids_digest` + 清单逐条 hash） | 宁失败不污染；见 §3.2 步骤 4 |
| 同 `archive_id` 并发、ID 来自首次返回 | 后到者 SELECT 命中 → 校验 → 返回同一记录；`attempt` 不变 | 写锁 + 事务内先查后插 |
| ID 丢失（崩溃在首次返回前） | 不带 ID 重新 prepare → 指纹恢复唯一命中 → 续做并返回原 ID（`recovered:true`）；0 命中 → 新 ID；>1 → `ARCHIVE_ID_AMBIGUOUS` | §2.4；指纹 = `ids_digest` + `expected_count` |
| 明确放弃后重新发起 | `archiveAbandon` 置 failed 并释放清单；新操作新 ID、新 name/path | 既有裁决（§2.1） |
| 同 `name`（调用方显式给 name） | 按 `(fp,name)` 命中 → 校验后续做（legacy 兼容）；同 name 不同 archive_id → `ARCHIVE_NAME_TAKEN` | `archives.name` PK（`schema.sql:119`） |
| 同事件被两个活跃归档要求 | 第二个 `ARCHIVE_EVENT_CLAIMED` | `ux_archive_items_claim`（`schema.sql:149`） |
| 已完成归档被重试 | 命中 `completed` → 校验一致 → 直接返回；**不新建 attempt、不重新发 path** | 幂等 + 保护旧文件 |
| `failed` 后重试 | 同一事务先 `UPDATE archive_items SET active=0`（旧 failed 清单），再插新 attempt；旧行/旧文件保留 | `schema.sql:8,111-117`；guard 允许改 active；否则撞 claim |

### 4.2 单 fp 前提与全局主键

- 现有 Kernel 的所有归档查询都带 `fp`（`sqlite-kernel.mjs:302`），但 `archives.name` 是**全局** PK：两个 fp 若生成相同 name，第二个插入直接失败。A 的 name 生成混入 fp 摘要（§2.3），把碰撞概率降到可忽略；**不**在 A 里改 schema 的 PK（那会影响 Adapter 与迁移）。
- `ux_archive_items_claim` 不带 fp：因为 `events.id` 是全局 PK（`schema.sql:53`），跨 fp 的同一 event_id 本来就不该存在；若未来允许跨 fp 复用 id，这条索引会变成跨 fp 冲突——记为待验证约束（§12 P3）。

### 4.3 拒绝的替代方案

| 替代 | 否决理由 |
|---|---|
| `INSERT OR REPLACE INTO archive_items` | 会隐式 DELETE：`recursive_triggers=0` 时抢走别归档 claim（实测），`=ON` 时被 guard ABORT；两种都错 |
| `INSERT OR IGNORE` 忽略 claim 冲突 | 表面成功、清单缺行，`expected_count` 与文件条数对不上，崩溃后无法恢复 |
| 事务外先查再插 | 两进程竞态下会双写；必须靠 `BEGIN IMMEDIATE` + 事务内查询 |
| 用 `archives.name` 当幂等键 | name 是 attempt 级，重试换名后就找不到原操作；COMMIT 未知时无法对账 |

## 5. COMMIT 结果未知（`TXN_UNKNOWN`）

`commitOrUnknown`（`sqlite-kernel.mjs:166-173`）在 COMMIT 抛错时 `ROLLBACK` 并抛 `TXN_UNKNOWN`；**事务可能已提交也可能未提交**。

```text
prepare 捕获 TXN_UNKNOWN
  ↓
对账查询（**新连接**，只读，不再 BEGIN，避免二次不确定）：
  SELECT * FROM archives WHERE fp=? AND archive_id=?
  ├─ 有行：校验 expected_count / ids_digest / 清单行数
  │    ├─ 一致 → 视为已提交：返回 { committed:true, recovered:true, ... }
  │    └─ 不一致（理论上不应发生）→ TXN_UNKNOWN{reconciled:'corrupt'}
  ├─ 无行 → 视为未提交：抛 TXN_UNKNOWN{reconciled:'absent', retryable:true}
  └─ 查询本身失败（连接不可用/库被删）→ 抛 TXN_UNKNOWN{reconciled:'unknown'}
```

规则：

1. **禁止盲目重放**：`prepare` 内部不自动重跑 INSERT；是否重试由调用方用**同一 archive_id** 重新调用 `archivePrepare` 决定（重试天然幂等）。
2. `reconciled:'absent'` 是「可安全重试」的唯一信号；`'committed'` 直接成功返回，不再写。
3. `reconciled:'unknown'` 时必须保留 `archiveId` 与请求摘要，交逻辑层/人工对账；不得返回「成功」。
4. 查询必须用**新语句**，不复用失败事务中的 prepared statement；查询失败不掩盖原始错误（`cause` 保留 COMMIT 错误）。
5. 对账查询读到 `prepared` 但清单行数不符 → 视为 `corrupt`（不得静默补行）。
6. **对账必须用新连接**（`new DatabaseSync(dbPath)`，读后关闭）：`commitOrUnknown` 失败时 `rollbackQuiet()` 若也失败，同一连接上可能仍挂着未结束事务，SELECT 会看到**未提交**行并误判「已提交」。新连接看不到未提交事务，是唯一可靠视角；新连接打开失败 → `reconciled:'unknown'`。
7. 一旦 `rollbackQuiet()` 失败，原连接视为 **poisoned**：不再用于任何写入或对账，直接抛 `TXN_UNKNOWN{reconciled:'unknown'}`/要求重开；不得在 poisoned 连接上继续 prepare。

错误形状（沿用 KernelError）：

```text
TXN_UNKNOWN {
  stage: 'archive-prepare',
  archiveId, name?, recovered?: 'committed'|'absent'|'unknown'|'corrupt',
  cause: <COMMIT 原始错误文本>
}
```

## 6. A 事务提交前异常的回滚

A 的写集只有两张表（`archives` + `archive_items`），**不写文件**，所以：

| 异常 | 回滚后重开能看到什么 | 清理 |
|---|---|---|
| 步骤 7 前失败 | 两表无行 | 无 |
| 步骤 8 中途失败（如 claim 冲突） | 两表无行（同一事务） | 无 |
| COMMIT 前 SIGKILL | WAL 未提交 → 两表无行；重开只见上一次已提交状态 | 无（A 不写文件） |
| COMMIT 成功、返回前进程崩溃 | 两表都有行、`status='prepared'`，无文件 | B/repair 续做 |

因此 A 阶段**不存在**「半份清单」：清单与 `archives` 行同生共死。测试必须显式验证「异常后重开：`archives` 0 行、`archive_items` 0 行」，不能只看返回码。

## 7. A 提交后 SIGKILL 的真实子进程测试设计

### 7.1 用例 A-KILL-1：COMMIT 后被杀，prepared + 完整清单必须存活

```text
父：spawn(node, [tests/archive-a-child.mjs, 'prepare-then-hang', dir])
子：const k = createSqliteKernel({dir}); const r = await k.archivePrepare({archiveId, ids})
    fs.writeSync(1, 'PREPARED ' + JSON.stringify(r) + '\n')
    await new Promise(() => {})            // 永不退出，等父杀
父：读到 PREPARED 行 → child.kill()        // Windows = TerminateProcess
父：等 exit（15s 超时判失败）
父：另起一个**新进程**（或父进程新建 kernel，子已退出）打开同一 dir：
    - archives: 恰好 1 行，status='prepared'，expected_count=N，ids_digest 与请求一致，path 为相对名
    - archive_items: 恰好 N 行，event_hash 与热区重算一致，active=1
    - events 仍在（A 不删热区），archive_events 0 行
    - 归档文件不存在（A 不写文件）
```

Windows 语义：Node 的 `child.kill()` 在 Windows 上映射为 TerminateProcess，子进程 `signal === null`、`status !== 0`（S2-4 已用同一形态，`whale/tests/kernel-sqlite.test.mjs:53-59`）。测试断言 `status !== 0`，不断言 `'SIGKILL'`。

### 7.2 用例 A-KILL-2：COMMIT 前被杀，必须零残留

公开 API 无法精确停在 COMMIT 前（也没有为测试加 hook 的授权），因此用子进程 `_raw` 复刻 A 的两条 INSERT：

```text
子：db.exec('BEGIN IMMEDIATE')
    INSERT archives(...prepared, path=..., archive_id=...)
    INSERT archive_items(...) × N
    fs.writeSync(1, 'MID\n'); await new Promise(() => {})
父：读到 MID → kill → 新进程打开：
    archives 0 行、archive_items 0 行
```

明确标注：这条证明的是「SQLite 事务原子性 + WAL 未提交回滚」，**不**证明 `archivePrepare` 的代码路径；代码路径由 A-KILL-1、A-ABORT（异常回滚）覆盖。若要直接杀在 `archivePrepare` 内部，必须加测试专用 hook——本轮不采纳（生产接口不暴露 hook）。

### 7.3 防假阳性

| 风险 | 防护 |
|---|---|
| 子进程还没 COMMIT 就被杀，却断言到行 | 必须读到 `PREPARED` 行才杀；`PREPARED` 只在 `await archivePrepare()` 返回后打印 |
| 父进程持有旧连接看到未提交数据 | 父进程在子进程 exit 之后才 `new DatabaseSync`/`createSqliteKernel` |
| 杀失败（子进程已退出） | 断言 kill 后 exit 在 15s 内；`status !== 0`；记录 stderr |
| 顺序偶然（只跑一次就绿） | A-KILL-1/2 各连跑 3 轮；每轮独立 tmp 目录 |
| 清单被 REPLACE 抢走但计数仍对 | 额外断言 `archive_items` 里 `archive_name` 全等于本行 name，且 `event_hash` 逐条等于热区重算 |
| 测试只证明「文件可读」 | 断言 `archives.status='prepared'` 且文件**不存在**（A 阶段不写文件） |

## 8. 同名 `archiveWrite` digest 错配修复设计（最高优先级）

### 8.1 根因（已核实）

`sqlite-kernel.mjs:268` 先 `fs.writeFileSync(file, ...)` 覆盖最终文件，`:269` 对新文件算 digest；`:272` 才 `BEGIN`，`:274-276` 插 `archives`。若同名行已存在（`archives.name` PK + `UNIQUE(fp,path)`），事务在 `:274` 就失败并回滚，但文件已被覆盖——旧 `digest` 留在库里，文件已是新内容，`archiveRead` 永久 `ARCHIVE_DIGEST_MISMATCH`（R5 审查 P2-2；`KERNEL_INIT_INTEGRATION_PLAN.md:29` 的实测同样证明第二次失败在 `archives` 而非 guard）。

### 8.2 修复不变量（必须同时满足）

1. 已 `completed` 的归档：其 `path` 永不被重新发放，文件永不被覆盖；读仍按旧 `digest` 校验成功。
2. 同一 `archive_id` 重试：内容相同 → 幂等返回；内容不同 → `ARCHIVE_PAYLOAD_CONFLICT`，且不触碰旧文件/旧 digest。
3. 任何时刻 DB 的 `digest` 要么为 NULL（prepared），要么等于当时文件的字节 SHA-256；不存在「DB 旧 digest + 文件新字节」的可观察组合（崩溃窗口由恢复收敛，见 8.4）。
4. 失败（含 rename 失败、COMMIT 未知）不破坏此前任何 `completed` 归档。

### 8.3 机制：attempt 级 path + 临时文件 + fsync + rename

- **A 保证**：`path` 在 prepared 时生成且 attempt 级唯一（`UNIQUE(fp,path)`）；对 `completed` 的 `archive_id`，A 只返回既有记录，不产生可写 attempt。于是 B 的 path 永远不会指向已完成的归档文件。
- **B 的写序列**（复用 `json-kernel.mjs:31-46` 的 `atomicJson` 语义：0600、`+ '\n'`、`fsyncSync`、tmp+rename、finally 清理 tmp）：

```text
1. 读 row（status ∈ prepared/file_written），取 path → final = archiveAbsPath(root, row.path)
2. payload 规范化 bytes（与 digest 同一份 Buffer；禁止 utf8 往返）
3. 若 row.digest 已存在且 != sha256(bytes) → ARCHIVE_PAYLOAD_CONFLICT（不写）
4. tmp = final + '.' + uuid + '.tmp'（同一目录，保证同卷 rename）
5. 写 tmp（0600）→ fsync → close
6. BEGIN IMMEDIATE
7. UPDATE archives SET status='file_written', digest=sha256(bytes), count=N, updated_at=? 
     WHERE name=? AND status IN ('prepared','file_written')
8. fs.renameSync(tmp, final)          // 同目录、目标不存在（attempt 级唯一）或仅本次崩溃残留
9. COMMIT                             // 失败 → TXN_UNKNOWN + 对账（§5）
10. finally: fs.rmSync(tmp, {force:true})
```

顺序理由（**rename 在 COMMIT 之前**）：

| 顺序 | 崩溃后果 | 判定 |
|---|---|---|
| rename → COMMIT（采用） | rename 后崩溃：文件在、DB 仍 prepared（digest NULL）；恢复可读文件、校验清单后补 digest，状态收敛到 `file_written` | 采纳：文件是权威载荷，DB 只是索引，**向前恢复** |
| COMMIT → rename | COMMIT 后崩溃：DB `file_written` + digest 指向新字节，但 final 是旧内容/不存在 → 所有校验失败，只能置 `failed`，且旧归档已不可用 | 否决 |
| 直接写 final（现状） | 覆盖旧文件后才失败 → 永久 digest 错配 | 否决（P2-2 根因） |

崩溃窗口矩阵（B）：

| 窗口 | 磁盘 | DB | 重开/repair 行为 |
|---|---|---|---|
| W1 写 tmp 前后、rename 前 | tmp 残留，final 不存在 | prepared，digest NULL | 删 tmp；保留 prepared，可重试 |
| W2 rename 后、COMMIT 前 | final 已是新字节 D | prepared，digest NULL | 读 final → 校验条数/`ids_digest`/逐条 hash → 补 `digest=D`、`file_written` |
| W3 COMMIT 后 | final=D | file_written，digest=D | 继续 C |
| W4 COMMIT 未知 | final=D | 可能 file_written(prepared) | 按 archive_id 对账（§5）；file 与 digest 由同一 Buffer 派生，不会错配 |
| W5 重试不同 payload | final 未动 | 旧 digest 不变 | 步骤 3 拒绝（`ARCHIVE_PAYLOAD_CONFLICT`） |

Windows rename 语义（**已实测**，附录 A）：`fs.renameSync(tmp, final)` 覆盖已存在文件成功（内容被替换），且目标被只读句柄打开时本机仍成功。仍存在的真实风险：杀软/索引器瞬时占用可能 `EPERM/EBUSY`——设计为**可重试的 `ARCHIVE_RENAME_BUSY`**：事务回滚、tmp 清理、DB 仍 `prepared`、文件未变；不得把 rename 失败当成「已写成功」。`fsync` 目录在 Node/Windows 无 API，掉电语义待验证（§12 P2）。

### 8.4 与旧 `archiveWrite` 的兼容层

建议把旧原语改为**编排器**（B 轮实现）：

```text
archiveWrite(name, payload) ≡ archivePrepare({ archiveId: 'legacy:' + name, ids: payload.events.map(ev => ev.id), name })
                              → B(写文件/登记) → C(索引) → D(完成)
```

- 同名第二次：`archive_id` 相同 → A 命中 `completed` → 校验请求 digest 与 `row.digest`：相同 → 幂等返回；不同 → `ARCHIVE_PAYLOAD_CONFLICT`（**不再**先覆盖文件）。
- 现有 `S2-5`（`whale/tests/kernel-sqlite.test.mjs:65-73`）与 `KI-5` 的断言需同步修改：KI-5 现在断言第二次「以 `UNIQUE(archives.fp,path)` 失败」，改造后应是 `ARCHIVE_PAYLOAD_CONFLICT`/幂等返回。这属于 **B 轮**改动，需 B 轮单独授权；**A 轮不改这两处测试**（§9.2）。
- `payload.events` 里没有 `id` 的事件：A 拒绝（`ARCHIVE_EVENT_ID_MISSING`），不再用 hash 前缀伪造 id（现状 `:281`）。
- **查找顺序（legacy 兼容）**：先 `(fp, archive_id='legacy:'+name)`；无命中再 `(fp, name)`（覆盖 `archive_id IS NULL` 旧行）。旧行命中不写 `archive_id`（不回填），返回 `legacy:true`，按状态续做/幂等返回，**不会误报 `ARCHIVE_NAME_TAKEN`**。
- **name/path 校验**：`archiveRelPath(name)`（`init.mjs:115-121`）只接受 `^[A-Za-z0-9._-]+$` 且不含 `..`，否则 `ARCHIVE_NAME_INVALID`。含 `/`、空格、非 ASCII 的 legacy name 会从「可用」变为「报错」；**不静默改写**（改写会破坏 name=path 身份与旧文件定位）。放宽容忍度需改 `init.mjs`，并入 Q1 授权范围（§14 Q12）。
- **`.json` 后缀**：`archiveRelPath` 避免重复后缀（`x.json` → `x.json`）；现状 `sqlite-kernel.mjs:267` 对 `x.json` 会生成 `x.json.json`，属行为变化，记录在 §9.2。
- **A 的 REPLACE 边界**：A 新增 `archivePrepare` 路径禁止 REPLACE；旧 `archiveWrite`（`:282`）的 REPLACE 保留，由 B 移除。A 验收只检查「**新增行**无 REPLACE」（§11.2 按 diff 新增行判定）。

## 9. 旧绝对路径 `archives.path` 的兼容

### 9.1 现状与处理

| 情况 | 现状 | A 的处理 |
|---|---|---|
| Kernel 旧行（本分支之前创建） | `path` = 绝对路径（`sqlite-kernel.mjs:276`），文件在 `dir/archives/` | 读：`archiveAbsPath(root, row.path)` 对绝对路径原样返回（`init.mjs:111`）→ 仍可读；不迁移 |
| Adapter 行 | `path` = 相对名（`store.mjs:408,417`），根 `dirname(file)/archive` | 读：`archiveAbsPath` 拼根；新写入也只写相对名 |
| 新 Kernel 行（A 起） | — | `path = archiveRelPath(name)`，根 `archiveRootFor(dbPath, opts.archiveRoot)`；**不再写绝对路径** |
| `UNIQUE(fp,path)` | 绝对 vs 相对字符串不同，不会互撞 | 同一 fp 下 attempt 级唯一由 name 保证；旧行不迁移 |

不迁移的理由：迁移需要把旧绝对路径重写为相对名并可能移动文件（跨目录 `archives/` → `archive/`），是不可逆写操作；而 `archiveAbsPath` 已能双读。代价：`meta().archiveDir` 语义变更（`dir/archives` → `dir/archive`），且 Adapter 的 `repairArchives:537` 对绝对行有缺陷（见 §1.5）。A 必须裁决：

- 方案 P（推荐）：Kernel 只读旧绝对行、只写新相对行；Adapter 的 `repairArchives` 改为 `archiveAbsPath`（**需改 `store.mjs`，单独授权**），否则旧 Kernel 库中「prepared + 绝对 path」的任务会被 repair 误判文件缺失并删除（`:537-544`）。
- 方案 M：一次性迁移旧绝对行 → 相对名并移动文件；风险高、要停写、不在 A 授权内，否决。

### 9.2 根目录与既有测试影响（必须执行的改动清单）

根从 `dir/archives`（`sqlite-kernel.mjs:97`）统一为 `archiveRootFor(dbPath)` = `dir/archive`（`init.mjs:104-106`），同时 `archives.path` 新行写相对名、`archiveRead` 走 `archiveAbsPath`。已知受影响点（grep 全仓库 `archives`/`archiveDir` 核对）：

| 位置 | 当前断言/用法 | 需要怎么改 | 归属 |
|---|---|---|---|
| `whale/tests/kernel-init-contract.test.mjs:312` | `fs.existsSync(path.join(dir,'archives','a-lock.json')) === true` | 路径改 `dir/archive`；B 之后改为「不存在最终文件、无 tmp」 | A（改测试需 Q4 授权） |
| `whale/tests/kernel-sqlite.test.mjs:67,69` | 用 `archiveWrite` 返回的 `file` 绝对路径篡改 | 保留返回 `{file,digest,count}` 则无需改；若改返回形状需同步 | A（仅当改形状） |
| `whale/tests/kernel-init-contract.test.mjs:76,194-203` | KI-2/KI-5 调 `archiveWrite`，不查路径 | A 不改 file-first/REPLACE → 不改；B 轮 KI-5 第二次同名断言必须改 | B |
| `whale/tests/kernel-init-contract.test.mjs:292-318` | KI-9 断言孤儿文件、stage、busy_timeout | 仅路径改 `dir/archive`；其余不变（A 保留 file-first，仍有孤儿文件） | A |
| `whale/tools/commands/migrate.mjs:28` | 默认 `archivesDir = dirname(dbPath)/archives` | 与 Kernel 新根不一致；非测试，记录 P3，A 不改 | 后续 |
| `whale/tests/sqlite-migrate.test.mjs:112` | 自建 `out/archives`，直接传参 | 不受 Kernel 影响 | 无 |
| `whale/tests/memory-phase11*.test.mjs` | JSON kernel 的 `dir/archive` | 不受 SQLite Kernel 影响 | 无 |

> 结论：改动面只有 `kernel-init-contract.test.mjs:312` 的路径字符串（以及若改返回形状时的 `kernel-sqlite.test.mjs:67-70`），其余 15 项 Kernel 测试不动。`sqlite-kernel.mjs:97` 的目录常量、`:267` 的文件名拼接、`:276` 的绝对 path、`:304` 的裸读，是 A 轮一并改的四点（不涉及 file-first/REPLACE）。

## 10. A/B/C/D 职责与边界

| 阶段 | 职责 | 事务边界 | 不变量 | 本轮 |
|---|---|---|---|---|
| **A** | 固定清单：`archives(prepared)` + `archive_items` | 单事务，COMMIT 即完成 | 清单与行同生共死；path 相对且 attempt 唯一；不写文件不删热区 | **设计**（实现需另行批准） |
| B | 写文件（tmp→fsync→rename）并登记 `digest/count`、`file_written` | 文件操作 + 单事务 | DB digest = 文件字节；rename 前不覆盖任何已完成 path；失败保持 `prepared` | 只定接口 |
| C | 从热区写 `archive_events`、`indexed` | 单事务 | 逐条 hash 必须等于清单 `event_hash`；不删热区 | 只定接口 |
| D | 校验（digest/条数/ids/逐条 hash/索引一致）→ 删热区 → `archive_items.active=0` → `completed` | 单事务 | 删除与 completed 同一事务；`active=0` 是唯一清单变更；任何校验失败不删 | 只定接口 |

接口草案（B/C/D 不实现，仅固定签名与错误面）：

```text
archiveBeginFile({ archiveId, payload }) → { archiveId, digest, count, status:'file_written', path }
archiveIndex({ archiveId })              → { archiveId, status:'indexed', indexed: count }
archiveComplete({ archiveId })           → { archiveId, status:'completed', removed: count }
```

- A→B 的输入只有 `archiveId`；B/C/D 都从 `(fp, archive_id)` 读状态，不接受调用方传 digest/count（沿用 `markFileWritten` 的教训，`store.mjs:433-447`）。
- A 结束状态必须是 `prepared`；B 只接受 `prepared|file_written`；C 只接受 `file_written|indexed`；D 只接受 `indexed`（可复用 `store.mjs:436-437,477-478,510-511` 的状态校验先例）。
- failed 的重试一律「新 attempt」，旧行保留；repair 只做状态收敛，不发明新 attempt。

## 11. 测试计划与验收

### 11.1 本轮（设计）验收

- 只新增 `whale/docs/phase22/A_ARCHIVE_STATE_MACHINE_PLAN.md`；`git status --short` 只有该文件；commit 单文件；无 `.mjs/.sql` diff；未 push。

### 11.2 A 实现轮验收（供下一轮授权参照）

新增 `whale/tests/archive-a.test.mjs` + `whale/tests/archive-a-child.mjs`，Node v24.21.0，`cwd=whale/`：

| ID | 用例 | 证明 | 子进程 |
|---|---|---|---|
| TA-1 | `archivePrepare` 后 `archives` 1 行 prepared、`archive_items` N 行、`expected_count`/`ids_digest`/`from_at`/`to_at` 正确、path 为相对名且文件不存在 | A 写集正确 | 否 |
| TA-2 | 异常注入（事件缺失、hash 不符、重复 id、claim 冲突）后：两表 0 行，别的归档清单不变 | 同事务原子回滚 | 否 |
| TA-3 | 同 archive_id 连续两次、内容相同 → 同一行（attempt 不增）；内容不同 → `ARCHIVE_ID_CONFLICT`；两次都在事务内 | 幂等 | 否 |
| TA-4 | 8 个子进程同时 prepare 同一 archive_id（同 ids）→ 全部成功返回同一 `name`，库内 1 行、N 条清单 | 并发幂等 | **是** |
| TA-5 | 8 个子进程同时 prepare 不同 archive_id 但同一事件 → 恰好 1 个成功，其余 `ARCHIVE_EVENT_CLAIMED`，库内 1 条 claim | claim 唯一 | **是** |
| TA-6 | A-KILL-1（§7.1）连跑 3 轮 | COMMIT 后崩溃持久性 | **是** |
| TA-7 | A-KILL-2（§7.2） | COMMIT 前零残留 | **是** |
| TA-8 | 旧库（已存在绝对 path 的 completed 行）用新代码 `archiveRead` 仍成功；新 prepare 写相对 path；`UNIQUE(fp,path)` 无冲突 | 旧路径兼容 | 否 |
| TA-9 | 旧 `archiveWrite` 建的 completed 行（`archive_id IS NULL`）：再次 `archiveWrite` 同名 → 幂等返回、文件字节与 digest 不变；`archivePrepare({name})` 按名命中，不报 `ARCHIVE_NAME_TAKEN` | 旧行按 name 回退 | 否 |
| TA-10 | failed 后重试：旧 attempt 清单 `active=1` → 新 prepare 同 archive_id：旧清单全部 `active=0`、旧行仍 failed、新行 prepared、新清单 N 行、无 claim 冲突 | failed 释放 claim | 否 |
| TA-11 | 旧库（无 `archive_id` 列、含数据）打开：列被补、部分唯一索引存在、旧行 `archive_id` 为 NULL、再打开幂等；8 子进程并发首建不因 `duplicate column` 失败 | 迁移顺序 | **是** |

digest 修复（B 轮）测试：TB-1 已完成归档 D1 → 同 archive_id 不同 payload → `ARCHIVE_PAYLOAD_CONFLICT`，旧文件字节与 `archiveRead` digest 不变；TB-2 rename 失败（把 final 指向目录或注入 EACCES）→ `ARCHIVE_RENAME_BUSY`/EPERM，DB 仍 prepared、旧归档可读；TB-3 W2 窗口（写 tmp、rename、不 COMMIT 后退出）→ 重开 repair 补 digest 成功、清单一致。

命令（Node v24.21.0）：

```bash
# cwd = whale/
node --check tools/lib/storage/sqlite-kernel.mjs
node tests/archive-a.test.mjs
node tests/kernel-sqlite.test.mjs            # 15 项回归（A 轮不改其断言）
node tests/kernel-init-contract.test.mjs     # 11 项回归（仅 :312 路径字符串按 §9.2 改）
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

REPLACE 验收（按**新增行**，不是全文）：

```bash
git diff --unified=0 44393a5..HEAD -- whale/tools/lib/storage/sqlite-kernel.mjs \
  | grep '^+' | grep -c 'INSERT OR REPLACE INTO archive_items'   # 期望 0
grep -n 'INSERT OR REPLACE INTO archive_items' whale/tools/lib/storage/sqlite-kernel.mjs
# 期望只剩旧 archiveWrite 内 1 处（:282），报告注明留待 B
```

判定：

1. 上表 TA 全过；TA-4/TA-5/TA-6/TA-7/TA-11 连跑 3 轮一致。
2. 既有 15 项 Kernel 测试不回归；只允许 `kernel-init-contract.test.mjs:312` 的路径字符串按 §9.2 改（需 Q4 授权），KI-2/KI-5 在 A 轮不改。
3. REPLACE 按**新增行**验收（命令见上）：新增 diff 中 0 处；全文允许只剩旧 `archiveWrite` 内 `:282` 一处，报告注明留待 B。
4. `archives.path` 新行一律相对名（`path.isAbsolute === false`）；旧行绝对路径仍可读（TA-8）。
5. `init.mjs`/`store.mjs`/`schema.sql` 若在 A 轮有改动，必须有 Q1/Q5 的单独授权与 diff 审查；未授权则 A 不得开工。

## 12. 风险清单

| 级别 | 风险 | 依据 | 缓解 |
|---|---|---|---|
| **P0** | 无 `archive_id` 列就实现 → 重试无法幂等、COMMIT 未知无法对账 | `schema.sql:118-136` 无该列 | 先批准 schema 变更（§2.2），否则不开工 |
| **P0** | 继续用 `INSERT OR REPLACE` 写清单 → 抢 claim / guard ABORT | R5 实测（`KERNEL_INIT_INTEGRATION_PLAN.md:199`） | A 只 INSERT + `UPDATE active=0`；TA-5 |
| **P0** | 先写最终文件再开事务 → digest 错配 | `sqlite-kernel.mjs:268-276` | tmp+rename+attempt 级 path（§8）；TB-1/TB-2 |
| **P1** | COMMIT 未知被当作失败重放 → 重复归档 | 事务语义 | §5 对账 + 禁止自动重放 |
| **P1** | `archives.name` 全局 PK 与 fp 的碰撞 | `schema.sql:119` | name 混入 fp 摘要；不改 PK |
| **P1** | 旧 Kernel 绝对 path 被 Adapter repair 误删任务 | `store.mjs:537` + 实测 join 行为 | 方案 P（修 Adapter）需单独授权；否则冻结该风险 |
| **P1** | 旧库 `db.exec(schema.sql)` 在 `ALTER` 之前建 `archive_id` 索引 → 缺列失败 | `init.mjs:91-94`；§2.3 | 固定顺序：table_info/ALTER → schema → index；TA-11 |
| **P2** | A 轮 `:282` 的 `INSERT OR REPLACE` 仍在，抢 claim/guard 风险延续到 B | §8.4；验收范围 | A 验收只查新增路径；B 移除 |
| **P2** | `archiveRelPath` 拒绝含 `/`、空格、非 ASCII 的 legacy name（行为变化） | `init.mjs:115-121` | 显式 `ARCHIVE_NAME_INVALID`；放宽容忍度 → Q12 |
| **P2** | Windows rename 被占用（杀软/索引）→ 文件已换、事务失败 | 实测覆盖成功路径，失败路径未复现 | `ARCHIVE_RENAME_BUSY` 可重试；TB-2 |
| **P2** | 掉电时 rename/fsync 目录语义 | Node 无目录 fsync API | 记录为待验证；WAL+FULL 只保证 DB |
| **P3** | `ux_archive_items_claim` 不带 fp | `schema.sql:149` | 依赖 `events.id` 全局唯一；文档化 |
| **P3** | 迁移旧行/回填 archive_id 的诱惑 | — | A 不做回填，旧行按 name 兼容 |

## 13. 不做清单

- 不实现 A（本文件只是设计）；更不实现 B/C/D。
- 不改 `init.mjs`、`store.mjs`、`schema.sql`、Adapter、`repairArchives`（§14 Q1/Q7 批准前）。
- 不改 `archiveWrite` 的 file-first/REPLACE 语义（B 轮重写）；A 只把它接到新根目录与相对 path（§9.2）。
- 不迁移旧绝对路径、不移动文件、不回填 `archive_id`。
- 不修句柄泄漏（R5 Q2 独立工单）、不修非 ASCII 路径测试缺陷、不修 `project()` deadline。
- 不 push、不合并 `main`、不碰生产目录 / `plugins-src` / 桃桃。

## 14. 开放问题（需裁决）

| # | 问题 | 默认方案 | 需谁裁决 |
|---|---|---|---|
| Q1 | 是否批准 A 实现的 schema 变更：`schema.sql` 加 `archive_id` + 部分唯一索引，并在 `init.mjs`/迁移模块加旧库 `ALTER`？ | 批准后才开工；未批准则 A 无法实现 | 用户 + ChatGPT |
| Q2 | ID 由 Kernel 生成（既有裁决）后，若崩溃发生在「首次返回 ID」之前，调用方如何找回同一操作？本方案用 `(ids_digest, expected_count)` 指纹恢复（唯一命中即续做）。是否接受？ | 接受指纹恢复；**不改成「调用方生成」** | 用户 + ChatGPT |
| Q3 | failed 重试是「新 attempt 新 name/path」（本方案）还是「同 name 复用」？ | 新 attempt（符合 `schema.sql:8,117`） | ChatGPT |
| Q4 | A 轮是否授权改 `archiveWrite` 的根目录/存库 path（会改 `kernel-init-contract.test.mjs:312`，以及若改返回形状时的 `kernel-sqlite.test.mjs:67-70`）？file-first 与 REPLACE 仍留 B。 | 允许 A 改「根 + 相对 path + 读路径」，并授权同步 :312；REPLACE/file-first 留 B | 用户 |
| Q5 | 旧绝对 path 兼容走方案 P（改 `store.mjs` 的 `repairArchives`）还是只冻结风险？ | 冻结风险 + 单独工单；A 不改 Adapter | 用户 |
| Q6 | `meta().archiveDir` 从 `dir/archives` 改为 `dir/archive` 是否允许（无调用方，但属接口可见字段）？ | 允许并写进 A 报告 | 架构审查 |
| Q7 | A 轮是否包含 `archiveRead` 的 `archiveAbsPath` 改造（读路径，严格说不属于 A 写集，但不改则相对 path 读不了）？ | 包含：读路径最小修复 | ChatGPT |
| Q8 | 是否为崩溃恢复加测试专用 hook（`onBeforeCommit`）以便精确杀在事务内？ | 不加，用 A-KILL-2 的 `_raw` 复刻 + 文件说明 | 测试审查 |
| Q9 | `archives.path` 的根：`dirname(dbFile)/archive`（Adapter/JSON 一致）还是保留 `dir/archives`？ | 统一 `archive` | 架构审查 |
| Q10 | 旧行 `archive_id IS NULL` 是否需要在 A 报告里统计数量/给出回填脚本（不执行）？ | 只统计/记录，不写库 | 用户 |
| Q11 | 显式放弃原语 `archiveAbandon(archiveId)` 是否随 A 实现（置 failed + 释放清单）？ | 纳入 A（否则「明确放弃后重新发起才新 ID」无法落地） | 用户 |
| Q12 | 是否放宽容忍 legacy name 的非 ASCII/空格（需改 `init.mjs:117` 正则）？ | 不放宽，报 `ARCHIVE_NAME_INVALID`；如旧调用方确有此名再单独立项 | 用户 |

## 附录 A：本轮实测记录（Node v24.21.0，Windows）

1. **Windows rename 覆盖**：`fs.renameSync(tmp, existing)` 成功，目标内容由 `AAA` 变 `BBB`，源文件消失；目标被只读 fd 打开时本机仍成功。→ 支持 §8.3；杀软占用路径仍待验证。
2. **`path.join` 不重置绝对路径**：`path.join('C:\\dir\\archive','C:\\dir\\archives\\a.json')` → `C:\dir\archive\C:\dir\archives\a.json`。→ 证实 `store.mjs:537` 对旧绝对 path 的缺陷；`readArchivePayload:132` 因先 `path.isAbsolute` 判断而无此问题。
3. **schema 变更可行性**：非空 `archives` 表 `ALTER TABLE ... ADD COLUMN archive_id TEXT` 成功；部分唯一索引 `(fp, archive_id) WHERE archive_id IS NOT NULL AND status <> 'failed'`：prepared 重复被拒（`UNIQUE constraint failed: archives.fp, archives.archive_id`），两个 failed 行可共存，旧行 NULL 不受限。
4. 未实测：WAL 掉电持久性、rename 在杀软/网络盘下的失败码、`ALTER TABLE` 在大表上的耗时（`archives` 预期行数小，可忽略）。

## 附录 B：相对 `44393a5` 的修订点（逐条回应 lead 预检）

| # | 预检问题 | 修订位置 |
|---|---|---|
| 1 | `archive_id` 生成方与既有裁决冲突 | §0-2、§2.1（Kernel 生成）、§2.4（指纹恢复/放弃）、§14 Q2；不再默认「调用方生成」 |
| 2 | A 验收 REPLACE 条件自相矛盾 | §8.4 边界、§11.2 改为「按 diff 新增行」、§13 明确 file-first/REPLACE 留 B、§12 P2 |
| 3 | 根目录变更的测试影响 | §9.2 逐文件清单（`kernel-init-contract.test.mjs:312`、`kernel-sqlite.test.mjs:67-70` 等） |
| 4 | 旧库迁移顺序 | §2.3 固定顺序（table_info/ALTER → schema → 索引），索引不进 `schema.sql` |
| 5 | failed 重试的 claim 释放 | §3.2 步骤 6、§4.1 矩阵、TA-10 |
| 6 | prepared/file_written/indexed 命中未校验 | §3.2 步骤 4（所有状态比对）、§4.1「ids 集合不同」行、TA-3 |
| 7 | COMMIT 未知对账的可见性 | §5 规则 6（新连接）、规则 7（poisoned 连接） |
| 8 | 旧行 `archive_id IS NULL` 兼容 | §8.4 查找顺序（先 ID 后 name）、TA-9 |
| 9 | name/path 校验（`/`、空格、非 ASCII） | §8.4 name 校验、§9.2 `.json` 后缀变化、§14 Q12 |
