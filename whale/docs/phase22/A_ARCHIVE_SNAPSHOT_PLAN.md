# A 阶段归档快照设计（A Archive Snapshot Plan）

> 状态：**设计草案，未批准；本轮只写文档，不改 `.mjs` / `.sql` / schema / 测试，不建库。**
>
> 写作基线：分支 `impl/archive-state-machine-a`，HEAD `9f343ac`（四路审查汇总）；A 代码基线 `274ebd3`；B 设计基线 `109719b`、B v3 `fc0e4ec`。
>
> 修订说明：本版按 2026-12-07 ChatGPT 六项正式裁决和四路审查修订（items 全量、historical completed、prepared 僵尸唯一出口、repair 分类、快照自检/损坏、`archiveReadFile` gate/poison/reentrant），并重写 §9 为可执行测试合同。
>
> 结论一句话：**在 `archivePrepare` 提交的同一事务里，把“B 要写的完整 wire 内容”冻结成 A 自己的不可变快照；B 之后只读快照，不再读可变的 `events`。历史 completed 无快照是允许的终态兼容，不进入 B 文件发布流程；prepared 僵尸只有显式 `archiveAbandonPrepared` 一个出口。**

---

## 0. 摘要与边界

### 0.1 要解决的问题

A 的 `archivePrepare` 只做了三件事：读 `events`、算 `event_hash`/`ids_digest`、把 **id 与 hash** 写进 `archive_items`（`whale/tools/lib/storage/sqlite-kernel.mjs:478-516`）。**payload 本身没有落库**。B 在写文件前按设计从 `events` 重新读源事件（`whale/docs/phase22/B_ARCHIVE_FILES_PLAN.md:253` 的 C4、`:274` 的“读取源事件”）。而 `events` 在 A 的 `prepared` 之后仍然是可变的普通表（`whale/docs/phase2/schema.sql:52-63`），`completeArchive` 还会删除它们（`whale/tools/lib/sqlite/store.mjs:522-525`）。

因此存在一个 A 已验收、但 B 无法补救的窗口：

1. A `archivePrepare(ids)` 成功，`prepared` 行 + items 提交，`event_hash = h1`；
2. 在 B 运行前，`events.text` 被 UPDATE（或事件被 DELETE）；
3. B 的 C4 重新读 `events`，得到 `h2`，与 `archive_items.event_hash = h1` 不一致；
4. B 无法从 `h1` 反推出原 payload；A 的重试路径 `archivePrepare` 对已存在的 `prepared` 行直接返回（`sqlite-kernel.mjs:430-451`），**不会重读事件、也不会重新校验 payload**；
5. 该归档永久卡在 `prepared`，既不能写成正确文件，也没有安全出口。

这不是“B 多读一次表”的性能问题，而是**事实来源错位**：B 需要的是“A 提交那一刻的事件内容”，而 `events` 只保证“当前内容”。快照必须在 A 的提交点产生。

### 0.2 设计决定（摘要）

| 决定 | 内容 |
|---|---|
| 存放 | 新增独立表 `archive_snapshots`，一归档一行，整包 payload 存 BLOB；**不**给 `archive_items`/`archives` 加 payload 列 |
| 内容 | 规范化 JSON 字节（`archive-snapshot-v1`）：archive 元数据 + 按 `(at,id)` 排序的完整事件对象 + 每事件 `eventHash` |
| 一致性 | `payload_digest`（字节）+ `ids_digest`（id 集）+ `expected_count` + 逐条 `eventHash` 四重校验 |
| 事务 | 与 `archives prepared`、`archive_items` 同一个 `BEGIN IMMEDIATE` 事务；任一步失败整体回滚；`COMMIT` 未知沿用 A 的 `TXN_UNKNOWN`，不重放 |
| 读契约 | 新增 `archiveReadFile`，只读 `archive_snapshots`，**绝不读 `events`**；必须获取 gate、检查 poison、拒绝事务内重入；A-05 `archiveRead` 完全不变 |
| 旧数据 | 打开不阻塞；旧 `prepared` 在 `archivePrepare` 重试时惰性回填；有文件的旧行由 **B repair** 从**已验证文件**回填；历史 `completed` 无快照是允许的终态，不回填；不能证明等价就报冲突，不猜 |
| 僵尸出口 | `prepared` 无文件不再由 A repair 删除；唯一显式出口是 B 的 `archiveAbandonPrepared`（A 只定义契约，不实现命令） |
| repair | A 不改 `store.mjs`；A 契约要求按错误类型分类，禁止把 `prepared/file_written/indexed` 笼统标 `failed`；B 未上线前旧 repair 必须被门禁挡住 |
| 快照完整性 | 写入前内存 `decode + validate` 自检；快照损坏不可用 `events` 自动重建/洗白；schema 级禁止 UPDATE/DELETE |
| schema | `schema.sql` 增加 `CREATE TABLE IF NOT EXISTS` + 不可变触发器（含 DELETE）；不 bump 运行期 `schema_version`；不改 A 已验收表的列 |
| C/D | 不改变 C/D 的状态推进；不在本设计里做 index/complete；快照保留策略见 §3.6 |

### 0.3 A / B / C / D 职责边界

| 阶段 | 职责 | 本设计是否改变 |
|---|---|---|
| A | 选事件、claim、prepared、**冻结 payload 快照** | 新增快照写入；`archivePrepare` 签名不变 |
| B | 从快照构建 wire、发布文件、file_written/indexed；B repair 加白名单，用 A 的纯 builder/validator 自己写 `INSERT`；实现 `archiveAbandonPrepared` 命令 | 读取源从 `events` 改为 `archiveReadFile`；B 的状态机不变；repair/abandon 代码归 B |
| C | 校验文件、index、complete、清理热区 | **不改变**；C 不应读 `events` 重建 payload |
| D | 运维/恢复/审计（如存在） | **不改变**；不得用当前 `events` 覆盖快照 |

> 注意：本设计只负责“A 把事实冻结下来”和“B 如何只读它”。B 的 `file_written/indexed`、C 的 `indexed/completed`、D 的恢复策略仍按 B v2/A 计划执行；本文不替它们扩权。

---

## 1. 背景：A 现状与真实不一致

### 1.1 A 已经证明的事实

1. **`archivePrepare` 的持久化只有 hash，没有 payload。**
   - 读事件：`sqlite-kernel.mjs:478-509`；
   - 插入 `archives`：`:512-514`；
   - 插入 `archive_items`（`event_id,event_hash,active`）：`:515-516`；
   - `archive_items` 的 DDL 只有 `archive_name, fp, event_id, event_hash, active`（`schema.sql:142-150`），**没有 payload/JSON 列**。
2. **`archives` 也没有 payload 列。** `schema.sql:118-137` 只有 `expected_count/digest/ids_digest/path/status/error/...`。`digest` 在 prepared 时是 `NULL`，要等 B 写完文件才有值。
3. **`event_hash` 是可验证的，但不是可逆的。** `eventHash` 对 `{id,fp,seq,at,kind,text,title,dedupeKey,data}` 做 `canonicalJson` 后 SHA-256（`whale/tools/lib/sqlite/hash.mjs:74-87`）。给定 `h1` 不能恢复 `text/data`；事件被改/删后，B 没有原字节可用。
4. **`events` 在 prepared 后仍可变。**
   - A 没有“已归档即冻结”的触发器；
   - `events` 是普通表，任何拿到连接的代码都可 `UPDATE/DELETE`；
   - `completeArchive` 在完成时删除事件（`store.mjs:522-525`），这是设计行为，不是异常。
5. **A 的重试路径不重读事件。**
   `archivePrepare` 对已存在的 `prepared` 行走 `sqlite-kernel.mjs:430-451`：只比较 `expected_count`、`ids_digest`、items 集合，然后**直接返回**。它不会校验 `events` 是否还是 prepare 时的内容，也没有 payload 可比。
6. **A-05 `archiveRead` 只读文件，不读事件。**
   `sqlite-kernel.mjs:582-593` 读 `archives.path`、文件 digest、`JSON.parse`；这条已验收路径与本设计无关，必须保持字节/行为不变。

### 1.2 B v2 当前会踩的坑

B v2 的 C4/C7（`B_ARCHIVE_FILES_PLAN.md:253-256`）要求：

- C4：逐条从 `events` 读源事件，`resolveEventHash` 与 `archive_items.event_hash` 一致；
- C7：payload 能规范化为 `newWire`，能算 `eventHash/idsDigest`。

在 §1 的窗口里，C4 必然失败；而 B 的恢复路径如果按 `prepared` 重试，A 的 `archivePrepare` 又直接返回旧行，形成**“B 永远读不到原 payload、A 永远认为它没变”**的死锁。B 若把该行标 `failed`，也只是放弃一个本来可以正确归档的事件集；若 B 用当前 `events` 覆盖，则写出与 `event_hash` 不一致的 wire，破坏 `archive_items` 的完整性契约。

### 1.3 为什么不能在 B 侧修

| B 侧方案 | 为什么不可行 |
|---|---|
| B 缓存第一次读到的 events | B 可能重启；第一次读也可能已经晚于 UPDATE；没有“A 提交点”的锚 |
| B 用 `event_hash` 反推 payload | SHA-256 不可逆；事件文本/JSON 无结构可恢复 |
| B 重跑 `archivePrepare` 拿新 hash | 会生成新 `archive_id`/新路径，旧 prepared 成孤儿；且新 hash 与旧 items 不同，等于换了一个归档 |
| B 读 `archive_items` 的 `event_hash` 当 payload | 只有 hash，没有内容 |
| B 把 `events` 当前值写文件并忽略 hash | 文件内容与 A 的 items 不一致，C 的逐条校验会失败；等于静默篡改 |

所以快照必须由 **A 在 prepare 事务内**产生；B 只是消费者。

### 1.4 本轮目标 / 非目标

**目标**

- 设计 `archive_snapshots` 的存储、格式、事务、回填、修复、读契约和测试规格；
- 让 B 可以在 `events` 被 UPDATE/DELETE 后仍重建与 `archivePrepare` 完全一致的 wire；
- 让旧 A 数据有明确、可审计的兼容路径；
- 让实现者能按本文逐条写代码/测试，不需要再猜语义。

**非目标**

- 不实现 B 的文件发布、状态机、repair 逻辑；
- 不改 C/D 的 index/complete 语义；
- 不把 `events` 变成只读表（历史/其他功能仍需要写）；
- 不做归档文件格式升级（快照格式版本与文件 wire 版本独立）；
- 不解决 B v2 的 TA-9、Windows 发布、COMMIT UNKNOWN 等问题，除非它们与快照读取直接相交。

---

## 2. 现状代码事实（设计依据）

### 2.1 表结构

`schema.sql` 关键列：

- `events`（`:52-63`）：`id TEXT PRIMARY KEY, fp, seq, at, kind, text, title, dedupe_key, data TEXT, hash`。
- `archive_events`（`:87-98`）：旧版归档事件映射（`archive_name, event_id, ...`）。
- `archives`（`:118-137`）：`name TEXT PRIMARY KEY`、`status CHECK (prepared/file_written/indexed/completed/failed)`、`path TEXT NOT NULL`、`expected_count`、`indexed_count`、`count`、`digest`、`ids_digest`、`archive_id`、`UNIQUE(fp,path)`。
- `archive_items`（`:142-150`）：`archive_name, fp, event_id, event_hash, active`，PK `(archive_name,event_id)`；部分唯一索引保证同一 `event_id` 只有一个 `active=1` 的 claim。
- **没有** `archive_snapshots` 表；`schema_migrations` 表存在，但运行期打开路径不使用它（见 §2.4）。

### 2.2 `archivePrepare` 的精确流程（`sqlite-kernel.mjs:394-537`）

1. 参数校验：`ids` 非空、去重/排序、`archiveId` 类型；`idsDigest`（`:394-429`）。
2. `BEGIN IMMEDIATE` 后，先查“同 `archiveId` 的已有行”（`:430-451`）：
   - 比较 `expected_count`、`ids_digest`；
   - 查 `archive_items` 的 `(event_id,event_hash)` 集合；
   - 一致则 `recovered:true` 返回；**不读 `events`**。
3. 无 `archiveId` 时查同事件集的旧 `failed` 行（`:454-464`）：释放旧 claim，允许新 name/新 `archive_id`。
4. 生成新 `name`/`path`（`:466-474`）。
5. 逐条读 `events`（`:478-509`）：缺失→`ARCHIVE_EVENT_MISSING`；`resolveEventHash` 不一致→`ARCHIVE_HASH_MISMATCH`；`at` 非法/被其他 active claim→对应错误。
6. 插入 `archives prepared`（`:512-514`），插入 `archive_items`（`:515-516`），`COMMIT`（`:517`）。
7. 任何错误走统一包装（`:531-535`）；`COMMIT` 未知由 `commitOrUnknownDetailed` 表达（`:208-228`），`reconcileArchive` 只处理“已有 row + digest”的上层对账（`:184-207`），**不是** prepare 的 payload 对账。

### 2.3 事务与并发

- `BEGIN IMMEDIATE` 保证同一时刻只有一个写者；`events` 的 UPDATE 不能在 prepare 事务内并发发生（WAL 读者仍可读旧快照）。
- 但 prepare **提交之后**写锁释放，`events` 可以被改。
- `archive_items` 的 partial unique index 是“事件只属于一个 active 归档”的数据库级保证；快照表不能削弱它。
- `archive_items` 有不可变触发器（`init.mjs:19-35`）：`archive_name/event_id/event_hash/fp` 不许 UPDATE；父归档 `file_written/indexed/completed` 时不许 DELETE。快照也应遵守同类不可变语义。

### 2.4 schema 初始化与运行期版本

- `ensureSchema`（`init.mjs:91-94`）在**可写打开**时执行 `schema.sql` + `GUARD_TRIGGERS_SQL`；因此新增 `CREATE TABLE IF NOT EXISTS` 会自动出现在旧库。
- `REQUIRED_TABLES`（`init.mjs:16`）是只读打开的最小表集合；**不能**把快照表加进去，否则旧只读库会打不开，破坏 A 已验收的 `archiveRead`/`archiveInspect` 路径。
- `migrateArchiveId`（`init.mjs:226-253`）是现有的“加列 + 唯一索引 + 行为探针”迁移，在 `BEGIN IMMEDIATE` 内执行；失败 `ROLLBACK`，调用方在 `stage='migration'` 时关闭连接（`sqlite-kernel.mjs:133-140`）。
- `migrate.mjs` 的 `MIGRATION_VERSION = 2` 是 JSON→SQLite 迁移工具的版本，不是运行期 `schema.sql` 的版本；本设计不 bump 它。

### 2.5 B 当前读路径

`B_ARCHIVE_FILES_PLAN.md:253` 明确 C4 读 `events`；`:274` 构建 payload；`:453` 定义 `newWire` 为 `{version:1, events:[...]}`，按 `(at,id)` 排序。B 尚未有 `archiveReadFile` 这个 A API。本文要补的正是这个只读契约。

---

## 3. 存放位置：独立 `archive_snapshots` 表

### 3.1 候选方案与取舍

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| A. `archive_items` 加 `payload` 列 | 与 item 同生命周期；无需新表 | 每事件重复整包 payload，行宽爆炸；items 是 claim/索引热表；现有不可变触发器要改；B 要聚合 N 行；旧库 ALTER | 拒绝 |
| B. `archives` 加 `payload` 列 | 一归档一行；查询简单 | 旧库 ALTER 已验收表；`archives` 是状态机热表，行宽/备份/锁放大；`SELECT *` 会拖 payload；schema 形状变化大 | 拒绝 |
| C. 独立 `archive_snapshots` 表 | 不改旧表；一归档一行；可单独加不可变触发器；B 一次 SELECT；旧库 `CREATE TABLE IF NOT EXISTS` 即可；备份/索引独立 | 多一张表；需要 FK/生命周期；旧库只读时没有表 | **采用** |
| D. 文件 sidecar（`archive/*.snapshot.json`） | 不占 DB；可直接看 | 与 prepare 事务无法原子；崩溃半文件；B 要处理路径/锁；备份不一致；与 A 的 SQLite 单事实源冲突 | 拒绝 |

**决定：C。** 理由不是“新表更优雅”，而是：

- 不能对 A 已验收的 `archives`/`archive_items` 做 `ALTER`（旧库升级风险 + A 触发器/索引形状已验收）；
- payload 是**归档级**（B 写一个 wire），不是 item 级；per-item 复制是纯浪费；
- 独立表可以让“快照不可变”成为表级约束，而不是给状态机热表加语义；
- 旧库可写打开时由 `schema.sql` 幂等建表，不需要 `schema_version` 升级。

### 3.2 表 DDL（设计，不执行）

```sql
CREATE TABLE IF NOT EXISTS archive_snapshots (
  archive_name   TEXT PRIMARY KEY
                 REFERENCES archives(name) ON DELETE RESTRICT,
  format         TEXT NOT NULL CHECK (format = 'archive-snapshot-v1'),
  fp             TEXT NOT NULL,
  payload        BLOB NOT NULL,
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
  ids_digest     TEXT NOT NULL CHECK (length(ids_digest) = 64),
  expected_count INTEGER NOT NULL CHECK (expected_count >= 0),
  snapshot_bytes INTEGER NOT NULL CHECK (snapshot_bytes = length(payload)),
  created_at     INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS trg_archive_snapshots_immutable
BEFORE UPDATE ON archive_snapshots
BEGIN
  SELECT RAISE(ABORT, 'archive_snapshots is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_archive_snapshots_no_replace
BEFORE INSERT ON archive_snapshots
WHEN EXISTS (SELECT 1 FROM archive_snapshots WHERE archive_name = NEW.archive_name)
BEGIN
  SELECT RAISE(ABORT, 'archive_snapshots already exists');
END;

CREATE TRIGGER IF NOT EXISTS trg_archive_snapshots_no_delete
BEFORE DELETE ON archive_snapshots
BEGIN
  SELECT RAISE(ABORT, 'archive_snapshots is immutable');
END;
```

设计说明：

- `archive_name` 是主键，和 `archives.name` 一一对应；**不采用 `ON DELETE CASCADE`**：快照不可变必须覆盖 DELETE，且正常路径不删除归档行。父行删除用 `RESTRICT`，直接删快照被 `trg_archive_snapshots_no_delete` 无条件拒绝；需要维护性删除时只能由受控运维事务临时 drop trigger（不在业务代码里）。
- `format` 与 payload 内 `format` 双写，便于 SQL 侧快速识别；两者不一致即 `ARCHIVE_SNAPSHOT_METADATA_MISMATCH`。
- `fp` 冗余存一份，防止 `archives` 行被错误改名/迁移后快照被跨 fp 复用；读取时与 `archives.fp` 比对。
- `payload` 用 BLOB，不用 TEXT：避免 SQLite 连接编码/转义差异；字节 digest 直接对 BLOB。
- `payload_digest` 是 payload 字节的 SHA-256 十六进制（小写 64 位）；`ids_digest` 是 id 集（排序后）的 idsDigest；`expected_count` 与 `archives.expected_count` 双写，便于快照自校验。
- `snapshot_bytes` 是 `length(payload)` 的冗余，读取时校验，防止 BLOB 截断/替换后长度字段与内容不符。
- `WITHOUT ROWID`：主键就是 archive_name，没有额外 rowid/索引；一归档一行，适合点查。
- **不建** payload 索引、FTS、表达式索引；B 只按 name 取整包，不需要搜索 payload。
- 不可变触发器覆盖 UPDATE / INSERT-REPLACE / DELETE；DELETE 的父行 `RESTRICT` 与快照 DELETE trigger 共同保证快照不能从普通业务路径消失。任何“删除归档行”的旧代码（包括 `store.mjs:539-544` 的 prepared 删除分支）都会在这里失败，这是有意的安全闸，必须按 §7.1 修掉，不得绕过。

### 3.3 为什么不是 per-item，也不是 JSON 列

- **per-item**：一个归档 N 个事件，整包 payload 复制 N 份；`archive_items` 有 partial unique index 和不可变触发器，行宽放大会拖慢 claim/校验；B 需要的是整包，不是逐条重组。
- **JSON 列 vs BLOB**：SQLite 的 JSON1 函数对超大 payload 会解析/复制；B 只需要字节和 digest，BLOB 最直接。规范化由 JS 的 `canonicalJson` 完成，DB 不参与 JSON 语义。
- **压缩**：本期不做。压缩会引入 CPU/解压失败/格式版本，且 B 的 wire digest 是对未压缩内容；快照 digest 应覆盖“B 将看到的内容”。若未来做压缩，必须另加 `encoding` 字段和独立 digest 契约，不能静默改变 `payload_digest` 的含义。

### 3.4 行宽、备份、WAL、旧库 ALTER 的具体取舍

| 维度 | 影响 | 本设计处理 |
|---|---|---|
| 行宽 | `archive_snapshots` 单行可达数 MB（大 `text`/`data`）；SQLite 溢出页，读整包会分配内存 | 接受；B 本来就要构建同等大小的 wire。实现层需在 encode 前检查 `Buffer.byteLength`，但**本期不设硬上限**（见 §10 Q4） |
| 旧库 ALTER | 给 `archives`/`archive_items` 加列需要 `ALTER TABLE`、默认值、旧行回填、索引重建，风险高 | 完全避免；新表 `CREATE TABLE IF NOT EXISTS` |
| 备份 | `VACUUM INTO`/文件拷贝会包含快照，大小约等于归档 payload 总量 | 接受；`completed` 后 `events` 被删，快照大致替代原事件存储，不是永久双份（见 §3.6） |
| WAL | 一次 prepare 插入一个 BLOB，WAL 会增长到 checkpoint | 接受；不改变现有 WAL 配置；大批量归档时由运维 checkpoint，不在 prepare 内做 |
| 索引 | 只需要 `archive_name` 主键；额外索引会按 payload 大小放大 | 不建额外索引 |
| 只读旧库 | 旧库没有表，`CREATE` 不能执行 | 不加入 `REQUIRED_TABLES`；`archiveReadFile` 返回 `ARCHIVE_SNAPSHOT_MIGRATION_REQUIRED`，A-05 路径照旧 |

### 3.5 与 `archives`/`archive_items` 的完整性关系

- `archive_snapshots.archive_name` FK → `archives.name`：不能存在无父归档的快照。
- 快照的 `expected_count`/`ids_digest`/`fp` 必须与父行一致；读取时校验，不一致即 `ARCHIVE_SNAPSHOT_METADATA_MISMATCH`，不自动修。
- `archive_items` 仍是“事件归属/claim”的唯一权威；快照不复制 claim，不替代 partial unique index。
- 快照插入发生在 items 之后（§5.2），所以“快照存在 ⇒ items 已插入”在同一事务内成立；反过来 items 存在但快照缺失只可能是旧数据/故障，按 §6 处理。

### 3.6 生命周期与保留

**默认（待 Q1 裁决）：快照保留，不随 `completed` 删除（本期设计按此展开）。**

理由：

- `completeArchive` 删除 `events` 后，快照成为该归档在 DB 内的唯一 payload 副本；删掉会让审计/重建只能依赖文件；
- 保留不改变 C/D 的代码；删除则需要改 C 的 `completeArchive`，超出本文范围；
- 体量上，completed 后热事件已删，快照大致替代原事件存储，不是“永久双份”；
- 旧 completed 行没有快照时不回填也不阻塞（§6），所以保留策略不要求历史全量回填。

代价：备份/WAL 包含快照；若未来需要压缩归档存储，应另立设计做“快照冷存/压缩/归档表分区”，不在本期偷偷删除。

### 3.7 失败模式

| 失败 | 表现 | 处理 |
|---|---|---|
| 旧库 `CREATE TABLE` 失败（磁盘满/锁/损坏） | 可写打开失败 | 现有可写契约错误；不把旧库当只读静默降级 |
| 同名表结构不符 | `migrateArchiveSnapshot` 形状检查失败 | `KERNEL_INIT_FAILED(stage='migration')` + `ARCHIVE_SNAPSHOT_SCHEMA_CONFLICT`，关闭连接 |
| payload 超过 SQLite/内存限制 | INSERT/encode 失败 | 整体回滚；`ARCHIVE_SNAPSHOT_WRITE_FAILED`/`ENCODE_FAILED`；不留半份 |
| FK 父行不存在 | INSERT 失败 | 整体回滚；说明 archives 插入/事务顺序有 bug，修实现，不吞错 |
| 只读旧库无表 | 不能建表 | `archiveReadFile` 报 `MIGRATION_REQUIRED`；A-05 路径不受影响 |

---

## 4. 快照内容、规范化与校验

### 4.1 逻辑格式 `archive-snapshot-v1`

```json
{
  "format": "archive-snapshot-v1",
  "archive": {
    "name": "arc-20261207-abc12345",
    "fp": "device-fp",
    "expectedCount": 2,
    "idsDigest": "…64 hex…"
  },
  "events": [
    {
      "eventId": "e1",
      "eventHash": "…64 hex…",
      "event": {
        "id": "e1",
        "fp": "device-fp",
        "seq": 1,
        "at": 111,
        "kind": "like",
        "text": "…",
        "title": null,
        "dedupeKey": null,
        "data": { "topic": "萌宠", "delta": 1 }
      }
    }
  ]
}
```

字段契约：

| 字段 | 类型 | 说明 |
|---|---|---|
| `format` | string | 固定 `archive-snapshot-v1`；未来不兼容变更必须换新字符串 |
| `archive.name` | string | 必须等于 `archives.name` / 表主键 |
| `archive.fp` | string | 必须等于 `archives.fp` |
| `archive.expectedCount` | integer | 必须等于 `archives.expected_count`、等于 `events.length` |
| `archive.idsDigest` | string | 必须等于 `archives.ids_digest`、等于对排序 id 集重算的 `idsDigest` |
| `events[].eventId` | string | 冗余主键，便于扫描；必须等于 `event.id` |
| `events[].eventHash` | string | 必须等于 `eventHash(event)`（`hash.mjs:74-87` 直接接受 `dedupeKey`），且等于 `archive_items.event_hash` |
| `events[].event` | object | B wire 事件形状：`id, fp, seq, at, kind, text, title, dedupeKey, data`；不含 `eventHash` 自身 |

**规范化投影**：快照里的 `event` 必须先按 `eventHash` 的取值为准做投影——`fp/seq/at/kind/title/dedupeKey` 用 `?? null`，`text` 用 `?? ''`，`data` 用 `safeParse(event.data) ?? null`；不得出现 `undefined`（`canonicalJson` 会直接拒绝）。这样“快照 event”与 `eventHash(event)` 的输入完全同源。

**事件顺序**：按 `(at ASC, id ASC)` 排序；`at` 数值比较，`id` 按 UTF-16 code unit 字典序（与 JS `Array.prototype.sort` 默认字符串比较一致）。B 的 `newWire` 也按 `(at,id)` 排序（B v2 `:453`），快照顺序与之一致，B 可以顺序消费，但仍应校验顺序。

**`data` 的规范化**：与 `eventHash` 的语义完全一致（`hash.mjs:74-87`）：

- `events.data IS NULL` → `null`；
- `events.data` 是可解析 JSON 文本 → 解析后的 JSON 值（对象/数组/字符串/数字/布尔/null）；
- 否则 → 原始字符串。

这样 `eventHash` 对“快照 event”和“DB row”得到同一个值；不保存“原始文本 vs 解析值”的差异，因为该差异不进入 hash，也不影响 B wire 的语义。若未来 B 需要逐字节保留 `data` 原文，必须新增字段和版本，不能改 v1 的 `data` 含义。

### 4.2 规范化字节

```text
payload_bytes = Buffer.from(canonicalJson(snapshot), 'utf8')
```

- `canonicalJson` 使用 `hash.mjs:50-53`：递归对象键排序、数组保持顺序、拒绝 `undefined/NaN/Infinity/BigInt/function/symbol/循环`。
- **无 BOM、无尾随换行、无缩进**；UTF-8。
- `canonicalJson` 的拒绝条件就是 `ARCHIVE_SNAPSHOT_ENCODE_FAILED` 的判定条件；prepare 必须回滚，不能写半份。
- `payload_digest = sha256Buffer(payload_bytes)`；`snapshot_bytes = payload_bytes.length`。
- `ids_digest = idsDigest(events.map(e => e.id))`；注意 `idsDigest` 自己会排序（`hash.mjs:117-119`），不要重复排序出不同结果。
- 逐事件 `eventHash` 由 `eventHash(event)` 计算（`hash.mjs:74-87`）；`resolveEventHash` 只用于**旧行缺少 `event_hash`** 的迁移兜底，不用于新快照，避免把旧行的存储 hash 直接抄进快照；快照中的 `eventHash` 是“写入时冻结值”，读取时重算比对。

### 4.3 读取时的校验顺序（`decodeSnapshot`）

1. BLOB 非空、`snapshot_bytes === payload.length`；
2. `sha256Buffer(payload) === payload_digest`；
3. `JSON.parse(payload)` 成功；
4. `format === 'archive-snapshot-v1'`；
5. `archive.name/fp/expectedCount/idsDigest` 与 `archives` 行一致；
6. `events.length === expectedCount`；
7. `idsDigest(events.map(e=>e.id)) === ids_digest`；
8. 每个 `eventId === event.id`，无重复；
9. 每个 `eventHash(event) === eventHash`，且与 `archive_items` 的 `(event_id,event_hash)` **全量行**集合一致：必须 `SELECT event_id,event_hash FROM archive_items WHERE archive_name = ?`，**严禁** `AND active = 1`；`archive_items` 缺失/不完整/多行/重复 event_id 即 `ARCHIVE_SNAPSHOT_METADATA_MISMATCH`。注意 A 现有 recovered 路径在 `sqlite-kernel.mjs:437-438` 对非 completed 过滤 `active=1`，本设计不得照抄；`store.mjs:524` 在 completed 时把全部 items 置 `active=0`，按 active 过滤会读空集；
10. 事件顺序按 `(at,id)` 严格递增（允许相等 at 时 id 递增）；
11. 任一条失败 → 对应错误码，不返回部分 payload。

> **全量行契约（强制）**：`archive_items` 校验只按 `archive_name`，不按 `active`。completed 行的 `active` 全为 0，仍必须与快照事件集全量相等；`active=0` 不是“删除/忽略”的信号。`archiveReadFile`、`archivePrepare` recovered、`backfillFromEvents`、B repair 的校验都必须复用这一条，不能各自写“visible items”。

### 4.4 错误码与 stage

| code | 触发 | stage | info |
|---|---|---|---|
| `ARCHIVE_SNAPSHOT_MISSING` | 行存在但快照不存在 | `read`/`decode` | `archiveName,status,backfillCandidate,compatibilityState,fileFallbackAvailable`；historical completed 固定 `compatibilityState='historical-completed'`, `fileFallbackAvailable=false` |
| `ARCHIVE_SNAPSHOT_INVALID` | JSON 解析失败/结构不对/格式版本不对 | `decode` | `archiveName,reason` |
| `ARCHIVE_SNAPSHOT_DIGEST_MISMATCH` | payload 字节 digest 不符 | `decode` | `archiveName,expected,actual` |
| `ARCHIVE_SNAPSHOT_IDS_MISMATCH` | ids_digest 不符 | `decode` | `archiveName,expected,actual` |
| `ARCHIVE_SNAPSHOT_COUNT_MISMATCH` | expectedCount/events.length 不符 | `decode` | `expected,actual` |
| `ARCHIVE_SNAPSHOT_EVENT_HASH_MISMATCH` | 某事件 hash 不符 | `decode` | `archiveName,eventId,expected,actual` |
| `ARCHIVE_SNAPSHOT_METADATA_MISMATCH` | name/fp/expected/ids/items 全量集合与 archives 行不一致 | `validate` | `archiveName,field,expected,actual` |
| `ARCHIVE_SNAPSHOT_BACKFILL_CONFLICT` | 旧行无法证明等价，不能生成快照 | `backfill` | `archiveName,status,reason` |
| `ARCHIVE_SNAPSHOT_ENCODE_FAILED` | `canonicalJson` 拒绝/编码失败 | `encode` | `archiveName,reason` |
| `ARCHIVE_SNAPSHOT_SELFCHECK_FAILED` | INSERT 前内存 decode/validate/重编码自检失败 | `selfcheck` | `archiveName,reason` |
| `ARCHIVE_SNAPSHOT_WRITE_FAILED` | INSERT 约束/FK/IO 失败（包装层） | `insert` | `archiveName,causeCode` |
| `ARCHIVE_SNAPSHOT_SCHEMA_CONFLICT` | 表存在但形状/触发器不对 | `schema` | `table,reason` |
| `ARCHIVE_SNAPSHOT_MIGRATION_REQUIRED` | 只读旧库无快照表 | `read` | `path` |
| `ARCHIVE_READFILE_REENTRANT` | 调用方已在 gate/事务内调用 `archiveReadFile` | `gate` | `archiveName,heldOperation,causeCode='GATE_REENTRANT'` |

既有错误不变：`ARCHIVE_EVENT_MISSING`、`ARCHIVE_HASH_MISMATCH`、`ARCHIVE_EVENT_CLAIMED`、`ARCHIVE_NAME_TAKEN`、`TXN_UNKNOWN`。快照错误只新增，不重命名既有 code。

### 4.5 失败模式

- **payload 损坏**：读取报 digest/invalid，**绝不**回退到 `events`；回退会把“当前内容”冒充“提交时内容”。
- **损坏不可自动重建**：快照一旦损坏（digest/结构/eventHash/items 不一致），不得用当前 `events` 重算、不得用文件回填、不得 `INSERT OR REPLACE`“修好”；只能由人工/运维走明确处置（B 的 `archiveAbandonPrepared` 或人工 runbook）。A 不提供隐式修复。
- **写入前自检**：build 后、INSERT 前必须在内存 `decodeSnapshot(payload_bytes)` + `validateSnapshotAgainstArchive` + 重编码字节相等；任何失败整体回滚，错误 `ARCHIVE_SNAPSHOT_SELFCHECK_FAILED`/既有更具体 code，不留半份。
- **快照比 archives 旧/新**：metadata mismatch；不自动 update（表不可变）。
- **事件在 prepare 后更新**：快照不变，B 读到原值；这是本设计的目的，不是错误。
- **事件在 prepare 后删除**：快照不变；B 仍可写文件；A-05 读文件也不依赖事件。
- **snapshot_bytes 与 BLOB 长度不符**：视为 invalid；防止截断/替换。
- **历史 completed 无快照**：允许的兼容态；`archiveReadFile` 返回 `ARCHIVE_SNAPSHOT_MISSING` + `info.compatibilityState='historical-completed'`、`fileFallbackAvailable=false`；B 必须拒绝该归档的 B 发布，A 不自动回填。

---

## 5. 与 `archivePrepare` 同事务

### 5.1 事务内顺序

在现有 `BEGIN IMMEDIATE`（`sqlite-kernel.mjs` 内）之后：

1. 已有行恢复/失败行释放（保持现有逻辑）；
2. 新归档：读 `events`、校验、构建 `snapshot` 内存对象与 `payload_bytes`、`payload_digest`、`ids_digest`；
3. **写入前自检**：`decodeSnapshot(payload_bytes)` 全量校验 + `validateSnapshotAgainstArchive`（含 `archive_items` 全量行）+ `encodeSnapshot(decoded)` 重编码与 `payload_bytes` 逐字节相等；失败抛 `ARCHIVE_SNAPSHOT_SELFCHECK_FAILED`，事务整体回滚；
4. `INSERT INTO archives (... status='prepared' ...)`；
5. `INSERT INTO archive_items (...)`（现有 claim）；
6. `INSERT INTO archive_snapshots (...)`；
7. `COMMIT`。

**为什么 snapshot 最后**：

- `archive_items` 的插入可能因 partial unique index 冲突（`ARCHIVE_EVENT_CLAIMED`）失败；先做便宜的 claim，再做大的 BLOB，失败时回滚的写放大更小；
- 快照 FK 依赖 `archives`，所以必须在 archives 之后；
- 同一事务内顺序对外不可见；B 只能在 COMMIT 后看到 `prepared`，不会看到“有 items 无快照”的中间态。

### 5.2 一致性保证

- `BEGIN IMMEDIATE` 阻止其他写者在事务期间 UPDATE/DELETE `events`；快照读到的就是提交点内容。
- 读事件、算 hash、encode **以及写入前自检**都在同一事务内；没有“读完再被改”的窗口，也不会把半份/自相矛盾的快照写进去。
- 自检使用与读取相同的 `decodeSnapshot`/`validateSnapshotAgainstArchive`，但**不查 DB 外部状态**：items 由调用方在同一事务内查好后作为参数传入；自检失败不得降级为 warning。
- 事务失败：SQLite 回滚 archives/items/snapshot；claim 释放；不会留下半份清单/半份快照。
- 事务成功但进程在返回前崩溃：DB 已有完整 row+items+snapshot；重试 `archivePrepare` 走 recovered 路径（需快照校验，见 §5.4）。

### 5.3 `COMMIT` 未知

沿用 A 的语义：

- `commitOrUnknownDetailed` 返回 unknown 时，`archivePrepare` 抛/返回 `TXN_UNKNOWN`（`code='TXN_UNKNOWN'`, `info.stage='commit'`, `info.causeCode`）；
- **不重放** prepare；调用方不得假设提交失败；
- 重试 `archivePrepare` 同一 `archiveId`：
  - 若 commit 已生效：row+items+snapshot 都在，recovered 返回；
  - 若未生效：没有 row，走新 prepare；
  - 若 row 在但 `status='prepared'` 且 snapshot 缺失：按 §6.2 回填；回填冲突则报 `ARCHIVE_SNAPSHOT_BACKFILL_CONFLICT`，不得返回成功；`file_written/indexed` 按 §5.4 返回旧行（B repair 处理）；
  - 若 row 在但 `status='completed'` 且 snapshot 缺失：这是允许的历史兼容态，返回旧行；`archiveReadFile` 报 `MISSING` + `compatibilityState='historical-completed'`；B 不得把该行接入 B 发布，A 不自动回填；
- `TXN_UNKNOWN` 不是“确定性失败”，不得把行标 `failed`；B 的 `reconcileArchiveFile` 负责文件侧未知，A 的 prepare 不替它做。

### 5.4 recovered 路径必须校验快照

`archivePrepare` 的 `:430-451` 当前只校验 count/ids/items。新增：

- 查 `archive_snapshots`；
- 存在：校验 `format/payload_digest/ids_digest/expected_count` 与 row/**全量 items** 一致；不一致 → `ARCHIVE_SNAPSHOT_METADATA_MISMATCH`（不返回旧行当成功）；不得使用现有 `:437-438` 的 `active` 过滤 idiom，必须查全量 items；
- 不存在且 `status='prepared'`：尝试 `backfillSnapshotFromEvents`（§6.2）；成功则插入并返回；失败 → `ARCHIVE_SNAPSHOT_BACKFILL_CONFLICT`；
- 不存在且 `status in (file_written,indexed)`：返回旧行（A 兼容），但 `archiveReadFile` 会报 `ARCHIVE_SNAPSHOT_MISSING`；由 **B repair** 从文件回填（§6.3）；
- 不存在且 `status='completed'`：**不要求快照、不自动回填**；返回旧行（A-05 不变）；`archiveReadFile` 报 `MISSING` + `compatibilityState='historical-completed'`，B 拒绝 B 发布；
- `failed`：保持现有失败行处理，不因快照改变。

### 5.5 失败回滚矩阵

| 失败点 | DB 结果 | 文件结果 | 错误 |
|---|---|---|---|
| 读事件缺失 | 无新 row/items/snapshot；旧 claim 不变 | 无 | `ARCHIVE_EVENT_MISSING` |
| `eventHash` 不一致 | 同上 | 无 | `ARCHIVE_HASH_MISMATCH` |
| `canonicalJson` 拒绝 | 同上 | 无 | `ARCHIVE_SNAPSHOT_ENCODE_FAILED` |
| 写入前内存自检失败 | 同上 | 无 | `ARCHIVE_SNAPSHOT_SELFCHECK_FAILED` |
| snapshot INSERT 约束/FK 失败 | 整个事务回滚，无 row/items/snapshot | 无 | `ARCHIVE_SNAPSHOT_WRITE_FAILED`（包装 `causeCode`） |
| `archive_items` claim 冲突 | 整个事务回滚 | 无 | `ARCHIVE_EVENT_CLAIMED` |
| `COMMIT` 未知 | 可能已提交/未提交；不做假设 | 无 | `TXN_UNKNOWN` |
| 进程在 COMMIT 前被杀 | 事务回滚（SQLite） | 无 | 无返回；重启后无 row |

> 注：`ARCHIVE_SNAPSHOT_WRITE_FAILED` 是包装层 code；若现有 DB 错误包装已有统一 code（如 `ARCHIVE_DB_WRITE`），实现应复用，不新增重复语义。本文只要求 `info.stage='insert'` 与 `causeCode` 可观测。

### 5.6 schema 升级 / 旧库

- `schema.sql` 增加 §3.2 的 `CREATE TABLE IF NOT EXISTS` 与触发器；可写打开时 `ensureSchema` 自动建表。
- **不 bump** `schema_version`，不改 `REQUIRED_TABLES`（旧只读库继续可打开）。
- 新增 `migrateArchiveSnapshot(db)`，在 `init.mjs` 的 `migrateArchiveId` 之后调用（`sqlite-kernel.mjs:133` 之后）：
  - 仅当表存在时做形状检查：`PRAGMA table_info(archive_snapshots)` 的列名/类型/非空/默认值/`pk` 标记（`archive_name` 必须 `pk=1`；`WITHOUT ROWID` 下不要依赖 `index_list` 判断主键）、`PRAGMA foreign_key_list` 的父表/`on_delete=RESTRICT`、三个触发器（immutable/no_replace/no_delete）存在性；
  - 形状不符 → `ARCHIVE_SNAPSHOT_SCHEMA_CONFLICT`，`stage='migration'`，关闭连接，外层 `KERNEL_INIT_FAILED`；
  - 表不存在（只读旧库）→ 跳过，不报错；由 `archiveReadFile` 报 `ARCHIVE_SNAPSHOT_MIGRATION_REQUIRED`；
  - 迁移函数不写业务数据、不回填快照；只做形状/存在性。
- `applyWritableContract` 执行 `schema.sql` 失败仍是现有 `KERNEL_INIT_FAILED(stage='contract')` 行为；本设计不改变该路径。若希望所有快照 schema 失败都关闭连接，应把建表 DDL 移到 `migrateArchiveSnapshot` 内（备选，见 §10 Q6），但本期选择“schema.sql 建表 + migration 只校验”，避免两处 DDL。

**失败模式**：旧库有同名但结构不同的 `archive_snapshots`（人工/插件创建）→ 不静默 `ALTER`，不删除，启动失败；这是有意的，避免把未知表当快照写坏。

### 5.7 性能与锁的失败模式

- 快照 encode 是 O(payload)，发生在 `BEGIN IMMEDIATE` 内；大归档会持有写锁，阻塞同库其他写者（包括无关事件写入）。
- 本设计接受这一点：把 encode 移出事务会引入“读到的 events 在 encode 期间被改”的窗口，破坏快照与 `event_hash` 的一致性；正确性优先。
- 失败模式：encode 期间进程被杀 → 事务回滚，无 row/items/snapshot；不会留下“已插入 items 但无快照”的 committed 状态。
- 失败模式：`SQLITE_BUSY`/锁超时 → 事务回滚；错误应保留 `causeCode`/`stage='insert'` 或 `begin`，不转成 `ARCHIVE_SNAPSHOT_INVALID`。
- 失败模式：payload 很大导致 `SQLITE_TOOBIG` → 回滚；不得截断 payload 或改 `expected_count` 来“适配”。

---

## 6. 旧 A 数据兼容

### 6.1 总原则

1. **打开不阻塞**：不在 `init` 时扫描所有旧行回填；旧库只读/大库不因快照变慢或失败。
2. **不猜**：只有能证明“与 prepare 提交时等价”的数据才生成快照；否则报冲突。
3. **不静默覆盖/删除**：缺快照不删除归档行、不删除事件、不改 `active`、不改 `status`；唯一的状态出口是 §6.6 的显式 `archiveAbandonPrepared`（B 实现）和 §7 分类后允许的确定性 failed，普通 repair/read 都不得改。
4. **B 不读 `events` 兜底**：旧行在回填前，B 应拒绝处理；B 不得用当前事件“凑”一个 wire。

### 6.2 旧 `prepared`（无文件、无快照）

在 `archivePrepare` 重试（同 `archiveId`）时惰性回填：

- 读当前 `events`，按 §4 构建快照；
- 校验：事件集合与 `archive_items` **全量行**完全一致（id/hash，**不过滤 active**；completed `active=0` 也全量参与），`expected_count`、`ids_digest` 一致，`at` 合法；若 items 有多余行/缺行/重复 event_id，同样视为冲突，不得“取 visible 子集”通过；
- 全部一致 → 插入快照（同一事务），返回 `recovered:true`；
- 任一不一致/缺失/被其他 claim → `ARCHIVE_SNAPSHOT_BACKFILL_CONFLICT`，**保留 prepared 行与 active claim**，不标 failed；
- 为什么保留：事件可能只是被临时改坏/可恢复；标 failed 会永久放弃一个本可修复的归档。唯一显式放弃出口是 §6.6；A 不提供自动/隐式 failed。

### 6.3 旧 `file_written/indexed`（有文件、无快照）与历史 completed

**`file_written/indexed`** 由 **B repair**/迁移命令从**已验证文件**回填：

- 读 `archiveRead` 的文件 payload（A-05 路径，不读事件）；
- 校验文件 digest 与 `archives.digest`、`expected_count`、`ids_digest`、逐条 `eventHash`，以及快照事件集与 `archive_items` **全量行**一致（不过滤 active）；
- 文件事件是旧 wire（可能无 `version`/无排序）→ 先按 B 的兼容读取解析，再按 §4 规范化；
- 全部一致 → 插入快照；**不改变 status**；
- 文件缺失 → `ARCHIVE_FILE_MISSING`；文件存在但 digest 不符 → `ARCHIVE_DIGEST_MISMATCH`；文件可读但事件集无法证明与 `archive_items` 等价 → `ARCHIVE_SNAPSHOT_BACKFILL_CONFLICT`；均报告，不删除文件/行，不完成；
- 快照损坏（已存在但 digest/结构/items 不符）→ 报 `ARCHIVE_SNAPSHOT_*`；**不得从文件重建/覆盖**，防止用文件洗白损坏记录；人工处置。

**历史 `completed` 无快照是允许的终态兼容，不进入 B 文件发布流程**：

- A 不主动回填、不因 B 需要而回填；`archiveRead`（A-05）继续读文件，字节/行为不变；
- `archiveReadFile` 对无快照的 completed 返回 `ARCHIVE_SNAPSHOT_MISSING`，`info.status='completed'`、`info.compatibilityState='historical-completed'`、`info.fileFallbackAvailable=false`；**不得**返回 `archiveRead` 的文件 payload 冒充快照；
- B 必须拒绝该归档的 B 发布（B 的错误码/契约由 B 定义，例如 `B_ARCHIVE_HISTORICAL_COMPLETED`；A 只固定兼容态字段）；B repair 不得回填 completed；
- 若未来 B/D 要读 completed 快照，另立显式迁移设计，不能把“B 需要”变成 A 自动回填。

### 6.4 旧 `failed` / legacy 行

- `failed` 行不属于 B 的输入；不生成快照；保留现有 failed 语义。
- legacy（`archive_id IS NULL`）行：B 只处理 A 新行（B v2 约束）；快照表按 name 存，不区分；legacy 的 `archiveWrite` 一次性完成路径不经过 `archivePrepare`，**不自动**获得快照；A-05 `archiveRead` 不变。若 future 要 B 处理 legacy，需另立设计，不在本期扩权。

### 6.5 状态矩阵

| archives.status | snapshot | 文件 | `archivePrepare` 重试 | `archiveReadFile` | B repair |
|---|---|---|---|---|---|
| prepared | 有 | 无 | 校验一致→返回；不一致→错误 | 正常返回 | 不删；报告 awaiting-file |
| prepared | 无 | 无 | 尝试事件回填；冲突→错误 | `MISSING`（backfillCandidate=true） | 尝试回填；冲突→报告；**不删除**；僵尸走 §6.6 |
| prepared | 有 | 有 | 返回 | 正常返回 | 现有文件校验；不因快照改状态 |
| prepared | 无 | 有 | 返回旧行（A 兼容） | `MISSING` | 从文件回填；失败→报告 |
| file_written/indexed | 有 | 有 | 返回 | 正常返回 | 现有校验/完成；快照不动 |
| file_written/indexed | 无 | 有 | 返回旧行 | `MISSING` | 从文件回填；失败→报告；不盲目完成 |
| completed | 有 | 有 | 返回 | 正常返回 | 跳过；不删 |
| completed | 无 | 有 | 返回旧行 | `MISSING` + `compatibilityState='historical-completed'`, `fileFallbackAvailable=false` | **跳过；不回填；不接入 B 发布** |
| failed | 任意 | 任意 | 现有 failed 处理 | 拒绝（B 不接） | 现有 failed 处理；不动快照 |

> 上表所有 `archive_items` 判定都是**全量行**，不按 `active` 过滤；completed 的 `active=0` 仍参与快照校验。`archiveReadFile` 对 completed 无快照只返回兼容错误，不读文件、不回填。

### 6.6 prepared 僵尸的唯一显式出口：`archiveAbandonPrepared`（B 实现，A 只定义契约）

**归属**：该命令由 B 的运维/管理模块实现（名称可调整），A 不实现、不暴露第二个自动或隐式出口。A 只要求 schema 保留 `archives.status='failed'`、`archive_items.active=0` 与 `archives.error` 可写，并保证 repair 不删 prepared 行（§7.1）。A 的 `archivePrepare` 不会自动把 prepared 标 failed；B 的 repair 也不得在没有该命令的情况下把“无法证明”的 prepared 标 failed。

**前置条件（全部必须在同一 `BEGIN IMMEDIATE` 内重验）**：

1. `archiveName` 存在、`status='prepared'`、`archive_id IS NOT NULL`（只处理 A 新行；legacy 不走此命令）；否则 `ARCHIVE_ABANDON_STATUS`。
2. 能获取 A 的 `ConnectionGate` 且未 poisoned；获取失败/超时 → `ARCHIVE_ABANDON_BUSY`（暂时性，不 failed）。
3. 无活跃写入者：B 在 gate 内确认没有同 owner 的 `intent`/temp（新根下含该 `archive_id`/attempt 的临时文件），且没有待完成 B 操作。存在 → `ARCHIVE_ABANDON_TEMP_ACTIVE`，拒绝，不删任何文件。
4. 本 owner 任意路径没有需要保留的 final：同一 `archive_id` 的任意 `archives` 行不得处于 `file_written/indexed/completed` 或 `digest IS NOT NULL`；当前 `archives.path` 指向的文件不得存在；两者任一成立 → `ARCHIVE_ABANDON_FINAL_PRESENT`，拒绝。只报告，不删 final。
5. `archive_items` 必须全量存在且全部 `active=1`、归属本 name；缺失/部分 active=0/串行 claim → `ARCHIVE_ABANDON_INCONSISTENT`。
6. 快照可有可无；有快照不阻止放弃（failed 行保留快照作审计，不删除）。**不允许**为了 abandon 删除快照或归档行。

**事务**：

```text
BEGIN IMMEDIATE
  recheck 1-5
  UPDATE archives
     SET status='failed', error='ABANDONED: ' || reason, updated_at=?
   WHERE name=? AND status='prepared' AND archive_id IS NOT NULL
  -- changes 必须 =1，否则 ROLLBACK + ARCHIVE_ABANDON_STATUS
  UPDATE archive_items SET active=0 WHERE archive_name=?
COMMIT
```

- 成功返回 `{ abandoned:true, archiveName, previousStatus:'prepared', active:0, reason, auditCode:'ABANDONED' }`；`archives.error` 是审计字段，格式 `ABANDONED: <reason>`；不删除 archives/items/snapshot/final/temp。
- 任一步失败整体 `ROLLBACK`；不得留下 `failed+active=1` 或 `prepared+active=0` 的半套。
- `COMMIT` 未知：抛 `TXN_UNKNOWN`（`info.stage='abandon'`, `info.causeCode`），**不重放**；调用方重新 `archiveInspect`：若已是 `failed + active=0` 则视为已放弃；否则报告 unknown，不得第二次盲写。
- 放弃后的归档身份：旧 failed 行永久保留（审计）；同 `archive_id` 的后续 `archivePrepare` 按 A 现有 failed 重试语义生成新 name/新 attempt，旧行不删除；指纹恢复只命中 `status <> 'failed'`（`sqlite-kernel.mjs:423`），不会再次命中死行；failed 行不进入 B/C/D。
- 这是**唯一**出口：没有自动 TTL、没有 repair 隐式 failed、没有“prepared 无文件就删除”。A 的旧 repair 删除分支必须按 §7.1 被门禁挡住。

### 6.7 旧数据失败模式

- 旧 prepared + 事件被改：回填校验失败 → 保留 prepared/claim；不标 failed、不删除；B 继续被拒绝。这是“可修复但不自动放弃”。
- 旧 prepared + 事件被删：同上；不能凭 `event_hash` 重建。
- 旧 file 行 + 文件缺失 → `ARCHIVE_FILE_MISSING`；digest 不符 → `ARCHIVE_DIGEST_MISMATCH`；文件可读但事件集不匹配 → `ARCHIVE_SNAPSHOT_BACKFILL_CONFLICT`；不覆盖快照、不完成。
- 旧 completed + 无快照：不报错、不回填；`archiveRead` 仍按 A-05 读文件。
- 旧库只读 + 无表：`MIGRATION_REQUIRED`；不尝试写入，不降级读 events。
- 任何“用当前 events 补旧快照”的路径都必须经过 §6.2 的三重等价校验；不满足就停，不能“先写再报错”。

---

## 7. `repairArchives` 与 B 的读取契约

### 7.1 职责边界与 A repair 的已知缺陷

- **先明确：A 代码基线 `store.mjs:531-584` 的 repair 不是正确行为**。它有两处必须修掉的缺陷：
  1. `:536-544`：`prepared` 且目标文件不存在时，删除 `archive_items` 与 `archives` 行；
  2. `:567-580`：catch 里对 `prepared/file_written/indexed` **不加分类**地标 `failed`，包括文件缺失、busy/IO、快照损坏等非确定性错误。
- 本设计**本轮不改 `store.mjs`**（docs-only），但 A 的契约明确要求：A repair 不得再删除 `prepared` 无文件行，也不得笼统标 failed；在 A repair 代码变更前，**旧 repair 必须被门禁挡住，不得在 A 数据上运行**。门禁的具体代码归 B（B 的 repair 白名单/启动检查）；A 文档只固定“被挡住”的行为和错误，不把门禁推给操作员自觉。
- A 只向 B repair 提供纯函数 `buildSnapshot`/`validateSnapshotAgainstArchive`（新 `snapshot.mjs`）；B repair 自己执行 `INSERT`，A 不提供也不调用 `backfillArchiveSnapshot(db)`，A 的 `repairArchives` 不改。（`archiveReadFile` 是 A 的只读 API，不是给 B repair 的写 helper。）
- A 自己在 `archivePrepare` 内只对“同 `archiveId` 的 prepared 行”做惰性回填（§6.2），不改 repair，也不推进 status。
- **prepared 僵尸的唯一出口是 §6.6**；A repair、B repair、`archiveReadFile`、`archivePrepare` 都不得隐式删除/标 failed/释放 active。旧 repair 的“删除/笼统 failed”路径必须在 B 上线前被拒绝；B 未实现白名单时，A 数据上禁止运行旧 repair。

### 7.2 B repair 的快照规则

| 场景 | B 的动作 | DB 状态 | 文件/错误 |
|---|---|---|---|
| prepared + snapshot 有效 + 无文件 | 不动作；报告 `awaiting-file` | 不变 | 不删除；`ARCHIVE_FILE_MISSING` 仅报告；僵尸走 §6.6 |
| prepared + snapshot 有效 + 文件有效 | 走 C 的完成条件；B 不因“有文件”自动 complete | 由 C 推进 | 快照保留 |
| prepared + snapshot 缺失 + 无文件 | 只报告 `awaiting-file`；可尝试 `backfillFromEvents`，失败报告 | 成功插入快照；status 不变 | 冲突 `ARCHIVE_SNAPSHOT_BACKFILL_CONFLICT`；**不标 failed、不删除**；放弃走 §6.6 |
| prepared + snapshot 缺失 + 文件有效 | `backfillFromFile`；成功插入；失败报告 | 成功插入；status 不变 | 同上；不删除 |
| file_written/indexed + snapshot 缺失 + 文件有效 | `backfillFromFile`；再按 B 现有校验 | 插入快照；status 由 B 规则 | 文件不符则报告；不删 |
| file_written/indexed + snapshot 有效 | 不重写；按 B 规则校验 | 不变 | — |
| file_written/indexed + 文件缺失/坏 | 只报告；不删快照/行 | 不变 | `ARCHIVE_FILE_MISSING`/`ARCHIVE_DIGEST_MISMATCH`；**不得标 failed** |
| completed + snapshot 有效 | 跳过 repair；不删 | 不变 | 正常；B 不得重新发布 |
| completed + snapshot 缺失 | **跳过；不回填、不接入 B 发布** | 不变 | `ARCHIVE_SNAPSHOT_MISSING` + `compatibilityState='historical-completed'`；B 自己的拒绝码 |
| snapshot 存在但 digest/ids/eventHash/items 不符 | 只报告；不删/不覆盖/不改 status | 不变 | `ARCHIVE_SNAPSHOT_*`；人工处置 |
| snapshot 缺失 + 历史 completed | 不动作 | 不变 | 同 completed 无快照；A 不回填 |
| failed | B 不接手；不删 | 不变 | 现有 failed 报告；不得复用为“临时失败” |
| 目标路径被不同 owner 占用 | 只报告 | 不变 | `ARCHIVE_TARGET_FOREIGN`（B 定义）；不得 failed |
| busy/IO/锁超时 | 只报告；下次重试 | 不变 | 原始 `causeCode`；不得 failed |

#### 7.2.1 repair 错误分类（A 契约，B 实现）

**只有“确定性缺陷 + 本 owner 任意路径无 final + 无活跃写入者”才允许 `failed`；其余只报告或人工。** A 不改 `store.mjs`，但 A 的快照/状态契约必须给 B 这套分类依据。

| 类别 | 判据 | 动作 | DB | 文件 |
|---|---|---|---|---|
| 可删除 | 只允许**临时文件**，且能证明无同 owner 活跃写者、无 final、非正式文件；正式文件/行/快照永不在这一类 | 删除 temp | 不变 | 只删 temp |
| 可 failed | 确定性缺陷：路径非法/保留名/超长、row 结构不可修复（如 `archive_id` 非法）、且同一 owner 任意路径无 final、无活跃写入者、不是快照缺失/损坏、不是文件缺失/foreign | `status='failed'`, `active=0`, `error` 带分类码 | 事务内改 | 不删文件 |
| 只报告 | 快照缺失/不一致、文件缺失、digest 不符、目标被不同 owner 占用、busy/IO、prepared 无文件、completed 无快照、有活跃写入者 | 报告 + `causeCode` | 不变 | 不删 |
| 必须人工 | 快照损坏/被篡改、items 与快照/文件语义冲突、多个 owner 争同一路径、无法判定归属、历史 completed 缺快照但业务要求 B 发布 | runbook；可引用 §6.6 显式放弃 | 只有显式 abandon 可改 | 不删/不覆盖 |

- `failed` 必须写 `error`（含分类码/原因）且 `active=0` 同事务；不得留 `failed + active=1`。
- `file_written/indexed` 的文件缺失/坏、busy/IO、快照损坏**不得**直接 failed；先报告，等文件恢复或人工。
- 路径被不同 owner 占用是“只报告”，不是 failed；避免先检查者误杀后到者。
- 可在 failed 前检查 `archives` 同 `archive_id` 的所有行：任一 `file_written/indexed/completed` 或 `digest IS NOT NULL` 即“有 final”，只报告，不 failed。
- 旧 repair 的 `catch` 一律 failed 必须删除；B 未上线时旧 repair 门禁（§7.1）优先于分类。

### 7.3 A 的只读契约

- `archiveRead`：只读文件，不读快照；A-05 不变。
- `archiveInspect`：保持现有输出；不新增快照字段（若要暴露，另立 `archiveSnapshotInspect`，本期不做）。
- `archiveReadFile`：只读快照，不写、不回填、不读 `events`；必须获取 `ConnectionGate`，获取后检查 poisoned；若调用方已持有 gate/事务（B 在阶段 C 内）必须在 `BEGIN` 前返回 `ARCHIVE_READFILE_REENTRANT`，禁止嵌套事务。
- `archiveReadFile` 缺快照直接报错：`prepared/file_written/indexed` 的 `backfillCandidate` 仅表示“状态上可尝试回填”；`completed` 固定 `compatibilityState='historical-completed'`、`fileFallbackAvailable=false`，B 必须拒绝该归档的 B 发布。
- B 只能通过 `archiveReadFile` 构建 wire；不得 `SELECT ... FROM events`（B 测试用 SQL 代理断言）。唯一例外是 B repair 的 `backfillFromEvents`：它只允许在读 `prepared` 缺快照时把事件集**一次性**写成快照，写完后 wire 仍必须从快照构建；普通 B 路径不得借此读 events。该回填也必须用**全量 items**校验。
- B 不得在同一个 SQLite 事务里先做 C/D 的写入再调用 `archiveReadFile`；必须先读到内存快照、释放读事务/gate，再做 C/D 写入。`archiveReadFile` 自身只 `BEGIN DEFERRED` 读，不升级写事务。

### 7.4 B repair 失败模式

- 回填时 snapshot INSERT 冲突 → 重新读取；已有快照 digest 一致视为成功；不一致报 `METADATA_MISMATCH`，不覆盖。
- 回填成功但文件校验失败 → 快照保留（它只证明“当时事件集合”），B 不得据此 complete；报告文件错误。
- 回填失败在事务中 → 回滚；不留下“有快照但无 items”的新状态。
- 快照损坏且文件有效 → 报 `ARCHIVE_SNAPSHOT_INVALID`；不删快照、不从文件重建（防止用文件洗白损坏记录）；人工处置。
- 历史 completed 无快照 → B 不得回填、不得从文件重建；只返回兼容拒绝。
- 回填前必须确认 `archives.status` 仍是 `prepared`（或 file_written/indexed 的合法回填），且 `active` 全量完整；否则 `ARCHIVE_ABANDON_*`/`ARCHIVE_TARGET_FOREIGN` 类错误，不写。

---

## 8. API 与实现改动清单（不写代码）

### 8.1 拟改文件/函数

| 文件 | 改动 | 说明 |
|---|---|---|
| `whale/docs/phase2/schema.sql` | 增加 `archive_snapshots` 表 + 不可变触发器 | §3.2；`CREATE TABLE IF NOT EXISTS`；不改旧表 |
| `whale/tools/lib/sqlite/init.mjs` | 新增 `migrateArchiveSnapshot(db)`；在 `migrateArchiveId` 后调用；不改 `REQUIRED_TABLES` | 只做形状检查；失败 `KERNEL_INIT_FAILED(stage='migration')` 并关闭 |
| `whale/tools/lib/sqlite/snapshot.mjs`（新） | `buildSnapshot`、`encodeSnapshot`、`decodeSnapshot`、`validateSnapshotAgainstArchive`、`snapshotEventHash` | 纯函数，无 DB；便于单测/B 复用 |
| `whale/tools/lib/storage/sqlite-kernel.mjs` | `archivePrepare` 插入快照 + 写入前自检；recovered 全量 items 校验/回填；新增 `archiveReadFile`（gate/poison/reentrant）；错误映射 | 不改签名；不改 A-05 `archiveRead`；`archiveReadFile` 的 reentrant 检测需要 kernel 内新增 gate 上下文标记 |
| `whale/tools/lib/sqlite/store.mjs` | **本轮不改**；A 契约要求 repair v2：不删 prepared 无文件、不笼统 failed、按 §7.2.1 分类；在 A 代码变更前旧 repair 必须被 B 门禁挡住 | A 不代行 B 的白名单/快照回填；`repairArchives` 的删除/笼统 failed 是已知缺陷，不得当正确行为 |
| `whale/tools/lib/b-archive-admin.mjs`（拟，B 实现，不在 A 本期） | `archiveAbandonPrepared` 命令（§6.6）；B 的 repair 白名单/门禁 | A 只定义契约，不实现命令；最终路径由 B 设计定 |
| `whale/tests/archive-snapshot.test.mjs`（新） | 见 §9 | 本轮只设计，不写 |
| `whale/tests/helpers/archive-snapshot-child.mjs`（新，测试用） | 子进程/崩溃注入 | 本轮只设计 |

**不碰**：`archiveWrite` 的 legacy 行为、B 的 `archive-wire.mjs`、C/D 的 index/complete 实现、生产目录、`plugins-src`。

### 8.2 `archiveReadFile` 契约

```text
archiveReadFile({ archiveName } | { archiveId })
```

返回：

```js
{
  archiveName,
  archiveId,          // 可能为 null（旧行）
  status,             // prepared/file_written/indexed/completed
  format: 'archive-snapshot-v1',
  expectedCount,
  idsDigest,
  payloadDigest,
  snapshotBytes,
  compatibilityState, // 通常 null；completed 无快照时 'historical-completed'
  fileFallbackAvailable, // completed 无快照固定 false；其余见下
  events: [
    { eventId, eventHash, event: { id, fp, seq, at, kind, text, title, dedupeKey, data } }
  ]
}
```

- **gate/poison/reentrant**：调用必须先获取 `ConnectionGate`；获取后立即 `assertNotPoisoned()`（poisoned → 既有 `KERNEL_POISONED`）。若调用方当前 async 上下文已持有 gate 或 SQLite 事务（例如 B 在阶段 C 内），必须在 `BEGIN` 前返回 `ARCHIVE_READFILE_REENTRANT`（`stage='gate'`, `causeCode='GATE_REENTRANT'`），**禁止嵌套 `BEGIN`/嵌套 gate**。实现可用 kernel 内新增的 `AsyncLocalStorage` gate 上下文标记（与 `sqlite-kernel.mjs:94` 的 `als` 分开命名，避免和 state tx 语义混用）；不得靠“等待一会儿再看 gate.held”猜。
- **只读事务**：`BEGIN DEFERRED`；不写、不回填、不读 `events`、不调用 `archiveRead`（后者会再次获取 gate，造成重入）。读 archives + snapshot 后 `COMMIT`/`ROLLBACK` 并释放 gate。
- 按 name 或 id 查 `archives`，再查 `archive_snapshots`；两者都不可少。
  - `{archiveName}`：精确 name，必须存在且未 failed；否则 `ARCHIVE_NOT_FOUND`。
  - `{archiveId}`：同 `fp` 下按 `archive_id` 查；0 行 → `ARCHIVE_NOT_FOUND`；>1 个非 failed 行 → `ARCHIVE_ID_AMBIGUOUS`；只有 failed 行 → `ARCHIVE_NOT_FOUND`（`info.status='failed'`）；唯一非 failed 行才继续。
- 校验 §4.3 全部（含 **全量 items**，不按 active 过滤）；失败抛对应 code，不返回部分 payload。
- 缺快照：`ARCHIVE_SNAPSHOT_MISSING`，`info.status`、`info.backfillCandidate`（仅表示“状态上可尝试回填”，**不代表已证明等价**；`archiveReadFile` 不读 `events`，不做等价探测，实际校验由 `archivePrepare`/B repair 完成）。
  - `status='completed'` 且无快照：`info.compatibilityState='historical-completed'`、`info.fileFallbackAvailable=false`；不得返回文件 payload；B 必须拒绝该归档的 B 发布（B 自己的错误码/契约）。
  - `status in (prepared,file_written,indexed)` 且无快照：`compatibilityState=null`，`fileFallbackAvailable` 仅在 B 能证明文件存在且可读时为 true；A 不探测文件，默认 false，由 B repair 决定。
- 旧只读库无表：`ARCHIVE_SNAPSHOT_MIGRATION_REQUIRED`；不尝试 `CREATE`。
- 返回深拷贝/冻结对象，避免调用方修改缓存；不暴露 BLOB。
- B 必须用这个 API 构建 wire，**不得**再 `SELECT ... FROM events`；测试用 SQL 代理断言。B 必须在事务外读取，读到内存后再开 C/D 写事务。

### 8.3 不新增/不改变

- 不改 `archivePrepare` 入参/返回值（除错误新增）；
- 不改 `archiveRead`（A-05）；
- 不改 `archiveInspect` 既有字段；
- 不改 `archiveWrite` legacy 的“写文件→一次性完成”语义；
- **本轮不改 `repairArchives` 代码**，但 A 契约要求它不得删除 prepared 无文件、不得笼统 failed（§7.1/§7.2.1）；A 代码变更前旧 repair 必须被 B 门禁挡住，不得把“现有代码”当正确行为；
- 不新增 B 状态、不改 C/D 状态机；
- 不新增 `schema_version` 迁移；
- 不引入压缩/加密/外键级联之外的生命周期。

### 8.4 API 失败模式

- `archiveReadFile` 在 `prepared` 但快照缺失时返回 `MISSING`，不自动用 `events` 补；B 必须走 A 的 `archivePrepare`/B repair。
- `archiveReadFile` 在 `completed` 但快照缺失：固定 `MISSING` + `compatibilityState='historical-completed'` + `fileFallbackAvailable:false`；不读文件、不回填；B 必须拒绝 B 发布。
- `archiveReadFile` 遇到只读旧库无表：`MIGRATION_REQUIRED`；不尝试 `CREATE`（只读连接会失败）。
- `archiveReadFile` 无法获取 gate 时按 gate 的 `MEMORY_DB_BUSY`（`stage='gate'`）返回；poisoned 按既有 `KERNEL_POISONED`；事务内重入按 `ARCHIVE_READFILE_REENTRANT`，不得转成 `MISSING`。
- `archiveReadFile` 读到 snapshot 但 `archives` 行不存在（FK 损坏/手工删父行）：`ARCHIVE_SNAPSHOT_METADATA_MISMATCH` 或 `ARCHIVE_NOT_FOUND`，不返回孤立 payload。
- `archiveReadFile` 的 `events` 数组是快照内容，不是当前 `events`；调用方修改返回值不得影响后续读取（返回新对象/冻结）。
- schema 迁移失败关闭连接，不能让半初始化连接继续服务。
- 快照损坏（digest/结构/eventHash/items 不符）不返回部分数据、不回退 events/文件；只报对应 `ARCHIVE_SNAPSHOT_*`。

---

## 9. 测试合同（只设计，不实现）

> 本节是**可执行测试规格**，不是“测试已通过”的证据。所有用例必须能在 `archive-snapshot.test.mjs` + `archive-snapshot-child.mjs` 中落地；A 测试套件不验证 B 的文件状态机，B 的文件/abandon 用例由 B 套件实现（表中标注 `B-owned`）。

### 9.1 测试基建与可执行约定

**文件与 fixture**

- `whale/tests/archive-snapshot.test.mjs`：A 自己的 prepare/readFile/init 用例；每例独立临时目录 + 独立 DB，不复用连接。
- `whale/tests/helpers/archive-snapshot-child.mjs`：真实子进程；只通过 `createSqliteKernel` 公共入口操作，不直接依赖测试内部函数。
- `whale/tests/helpers/archive-snapshot-fixtures.mjs`：冻结的旧 DDL/旧行 builder（见下）、`makeEvent`、`prepareArchive`、`readSnapshot`、`assertSnapshotInvariants`。
- **旧数据 fixture 必须冻结**：旧 `archives`/`archive_items`/`events` 的 DDL 和旧字节/旧 wire 用本文件内的常量构造，**不得**用当前 `snapshot.mjs`/`newWire` 生成“旧数据”再自证；旧 DDL 必须与 A 代码 `274ebd3` 的 `schema.sql` 对齐。
- **独立 golden bytes**：S-37 的期望字节由测试内手写 JSON 字符串/固定 hex 提供，**不得**调用 `encodeSnapshot`/`newWire` 生成期望值；否则实现错，golden 跟着错。

**子进程协议（真实 kill）**

- 子进程启动后执行指定阶段；在注入点写 `ready.json`（`{pid, phase, archiveName, archiveId, startedAt}`）并进入阻塞；父进程轮询到 `ready.json` 后 kill。
- POSIX：父进程 `child.kill('SIGKILL')`；断言 `exitCode === null && signal === 'SIGKILL'`，且 `ready.json.phase` 与预期注入点一致。
- Windows：`child.kill('SIGKILL')` 实际是 TerminateProcess；**不得**断言 `exitCode===null` 在所有平台成立。Windows 断言 `exitCode !== 0`（或 `null`，以 Node 实际返回为准）+ `ready.json.phase` + 父进程重开 DB；测试文件必须在 POSIX/Windows 分支写清，不能只写“kill 成功”。
- 父进程必须用**新连接/新进程**重开 DB 断言，不能用子进程残留句柄；子进程死亡后等待 `close` 事件再读。
- 每个 kill 用例必须同时有“无 hook 的正常子进程成功”对照（S-01 基线），防止 hook 自身把流程打挂。

**故障注入 hook 契约**

- 仅当 `process.env.DSH_TEST_ARCHIVE_SNAPSHOT === '1'` 时可传入 `createSqliteKernel({ __testHooks })`；生产构建/未设 env 时传入 hook 必须立即 `KERNEL_OPTIONS`（或 `TEST_HOOKS_FORBIDDEN`），**不得静默忽略**。
- hook 签名/语义（实现必须按此提供，测试不得猜）：
  - `beforeSnapshotInsert({ archiveName, archiveId, payloadBytes })`：抛错 → 模拟 INSERT 前失败；返回 `'kill'` → 写 ready 后 `process.kill(process.pid,'SIGKILL')`；返回 `undefined` 继续。
  - `forceSelfCheckFailure({ archiveName, reason })`：仅测试用，强制 `decodeSnapshot`/`validateSnapshotAgainstArchive` 在写入前失败，用于证明自检回滚；生产禁止。
  - `afterSnapshotInsert({ archiveName, archiveId, snapshotBytes })`：在 `INSERT archive_snapshots` 之后、`COMMIT` 之前；`'kill'` / 抛错。
  - `beforeCommit({ phase:'prepare'|'recovered'|'abandon' })`：`COMMIT` 之前；`'throw-unknown'` 抛 `TXN_UNKNOWN`（事务回滚），`'kill'` 杀进程。
  - `afterCommitBeforeReturn({ phase, archiveName, archiveId })`：真实 `COMMIT` 已成功、函数返回前；`'throw-unknown'` 抛 `TXN_UNKNOWN`；`'corrupt-reconcile'` 用第二连接插入重复 `archives.archive_id` 行或使只读 probe 失败；`'unknown-reconcile'` 让 `reconcileArchive` 的只读打开失败（测试专用 `reconcileProbe`）；`'kill'` 杀进程。
  - `reconcileProbe({ archiveId })`：仅测试用于制造 corrupt/unknown；默认不设置时走真实只读连接。
- 所有 hook 失败必须保留原始 `causeCode`/`stage`；不得把 hook 错误伪装成业务 `ARCHIVE_SNAPSHOT_INVALID`。

**真实 COMMIT UNKNOWN 四态**

- 禁止父进程手工调用 `reconcileArchive` 代替；必须由 `archivePrepare` 内部 `commitOrUnknownDetailed` 触发。
- **committed**：`_raw.exec` 包装器真实执行 `COMMIT` 后抛错；`commitOrUnknownDetailed` 的只读对账看到 `committed`，`archivePrepare` 返回成功（`recovered` 或新行），不返回 `TXN_UNKNOWN`；重试同 `archiveId` 走 recovered，不重复插入。
- **absent**：包装器在真实 `COMMIT` 前抛错；`ROLLBACK` 成功；对账 `absent`；`archivePrepare` 抛 `TXN_UNKNOWN`（`info.reconcile='absent'`）；DB 无 row/items/snapshot；重试走新 prepare。
- **corrupt**：真实 `COMMIT` 后由 hook 插入重复 `archives` 行（同 `archive_id`）或破坏 items 一致性；对账 `corrupt`；抛 `TXN_UNKNOWN`（`info.reconcile='corrupt'`）；不得自动删除/修复。
- **unknown**：真实 `COMMIT` 后只读对账打不开（`reconcileProbe` 抛/文件不可读）；抛 `TXN_UNKNOWN`（`info.reconcile='unknown'`）；DB 状态以重开检查为准，不得假设已提交/未提交。
- 四态都必须断言“快照行/文件不半套”；`committed` 的快照必须完整，`absent` 必须完全没有。

### 9.2 用例矩阵

| ID | 初始 DB / 文件 | 操作 | 故障注入 / ready / exit | 最终 DB 断言 | 最终文件 / 错误 / 断言 |
|---|---|---|---|---|---|
| S-01 | 新库；2 事件；无文件 | `archivePrepare` | 无 | archives prepared + 2 items + 1 snapshot；`expected_count/ids_digest/payload_digest/snapshot_bytes` 正确；items 全量=2 | `archiveReadFile` 返回 2 事件，顺序 `(at,id)`；无文件；`archiveRead` 报文件缺失 |
| S-02 | 新库；事件含对象/数组/字符串/`data:null` | prepare | 无 | 快照 `event.data` 按 §4.1 规范化；每 `eventHash` 与 row 一致 | `archiveReadFile` 重算通过；golden 事件形状正确 |
| S-03 | 新库；事件 | prepare，`beforeSnapshotInsert` 抛错 | hook 抛 `ARCHIVE_SNAPSHOT_WRITE_FAILED`（测试专用） | 无 archives/items/snapshot；claim 未被占用 | 错误 `stage='insert'`、`causeCode` 可观测；下一归档可成功 |
| S-04 | prepared + snapshot | 直接 SQL `UPDATE events SET text='changed'` | 无 | 快照字节、digest、items hash 全部不变；`archives` 不变 | `archiveReadFile` 仍原文；`archiveRead` 不读 events；B 若构建 wire，字节与 prepare 时一致（B-owned） |
| S-05 | prepared + snapshot | 直接 SQL `DELETE FROM events WHERE id='e1'` | 无 | 快照/row/items 不变 | `archiveReadFile` 仍含 e1；A-05 文件读不受影响 |
| S-05b | prepared + snapshot；2 事件 | 直接 SQL `DELETE FROM events` 全删 | 无 | 快照/row/items 不变；`events` 空 | `archiveReadFile` 仍返回 2 事件且 hash 通过；证明不依赖 events |
| S-06a | 新库；2 事件；无文件 | 子进程 prepare，真实 `COMMIT` 后 hook 抛 `TXN_UNKNOWN` | `afterCommitBeforeReturn='throw-unknown'`；ready 后子进程退出（非 kill） | 重新打开：row+items+snapshot 完整 | 父进程重试同 `archiveId` → recovered；不重复 BLOB；无 `TXN_UNKNOWN` 重复写 |
| S-06b | 新库；2 事件 | 子进程 prepare，真实 `COMMIT` 前 hook 抛 `TXN_UNKNOWN` | `beforeCommit='throw-unknown'` | 重新打开：无 row/items/snapshot | `TXN_UNKNOWN`（`reconcile='absent'`）；重试走新 prepare |
| S-06c | 新库；2 事件 | 真实 `COMMIT` 后制造重复 `archive_id` 行 | `afterCommitBeforeReturn='corrupt-reconcile'` | 至少 2 个同 `archive_id` 行；快照完整或按实际；无半套 | `TXN_UNKNOWN`（`reconcile='corrupt'`）；不自动删除/修复；后续 `archiveReadFile` 对歧义 id 报 `ARCHIVE_ID_AMBIGUOUS` |
| S-06d | 新库；2 事件 | 真实 `COMMIT` 后只读对账失败 | `afterCommitBeforeReturn='unknown-reconcile'` + `reconcileProbe` 抛 | 重开检查 row/items/snapshot 是否完整，**不假设** | `TXN_UNKNOWN`（`reconcile='unknown'`）；不得重放；重试按 recovered/新 prepare 的实际状态处理 |
| S-07a | 新库；2 事件 | 子进程 prepare，`beforeSnapshotInsert` 后 kill | hook 写 `ready.json`，父进程 SIGKILL/TerminateProcess；POSIX `exitCode===null` | 重开：无 row/items/snapshot（事务回滚） | `ready.phase='beforeSnapshotInsert'`；重试可成功；无残留测试 hook 标志 |
| S-07b | 新库；2 事件 | 子进程 prepare，`afterSnapshotInsert` 后 kill | 同上，`ready.phase='afterSnapshotInsert'` | 重开：无 row/items/snapshot（COMMIT 前回滚） | 重试可成功；不得出现“有 snapshot 无 archive” |
| S-08 | 旧库有 archives/items、无 snapshot 表；可写 | 打开 + `archivePrepare` 新归档 | 无 | `schema.sql` 建表/触发器；旧行保留；新行有快照 | 旧 `archiveRead` 不变；形状检查通过 |
| S-09 | 旧库无 snapshot 表；只读连接 | 打开 + `archiveRead` + `archiveReadFile` | 无 | 不建表；旧数据只读可读 | `archiveReadFile` → `ARCHIVE_SNAPSHOT_MIGRATION_REQUIRED`；`archiveRead` A-05 不变；不得写 |
| S-10 | 旧 prepared 无快照；事件未变；items 全量 active=1 | 同 `archiveId` 重试 `archivePrepare` | 无 | 插入 1 snapshot；row/items 不变；无第二行 | 返回 `recovered:true`；snapshot invariants 通过；不重复插入 |
| S-11 | 旧 prepared 无快照；事件文本已改 | 同 `archiveId` 重试 | 无 | 不插入快照；row 仍 prepared；active 仍 1；无 failed | `ARCHIVE_SNAPSHOT_BACKFILL_CONFLICT`；不删行/不释放 claim；后续 §6.6 可放弃 |
| S-12 | 旧 file_written 无快照；文件 digest/count/ids 有效 | B repair（B-owned） | 无 | 插入 snapshot；status 不变 | 文件不动；`archiveReadFile` 通过；不 complete |
| S-12b | prepared + snapshot + 无文件 | B repair（B-owned） | 无 | row/items/snapshot 全保留 | 报告 `awaiting-file`；**不删除**；`active` 不变 |
| S-12c | 旧 prepared 无 snapshot + 无文件；事件未变 | B repair（B-owned） | 无 | 插入 snapshot；row/items 不变 | 回填成功；不 complete；不 failed |
| S-13 | 旧 file_written 无快照；文件被改 | B repair（B-owned） | 改文件字节/digest | 不插入；status/文件保留；无 failed | `ARCHIVE_DIGEST_MISMATCH`；不删、不标 failed |
| S-14 | 旧 completed 无快照；文件存在 | A `archiveReadFile` + `archiveRead`；B 拒绝（B-owned） | 无 | 不插入、不删、不改 status | `archiveReadFile` → `MISSING` + `compatibilityState='historical-completed'` + `fileFallbackAvailable=false`；`archiveRead` 返回文件 payload；B 返回自己的拒绝码、不读 events/不写 |
| S-15 | prepared + snapshot | 直接 `UPDATE archive_snapshots` | SQL update | 触发器 ABORT；payload 不变 | `SQLITE_CONSTRAINT`/trigger；`archiveReadFile` 仍原值 |
| S-16 | prepared + snapshot | 直接 `DELETE FROM archive_snapshots` | SQL delete | 触发器 ABORT；snapshot 仍在 | `SQLITE_CONSTRAINT`；证明 DELETE 防护 |
| S-17 | prepared + snapshot | 直接 `DELETE FROM archives WHERE name=?` | SQL delete | 父行被 `RESTRICT`/快照保护拒绝；row/items/snapshot 全在 | 错误可观测；不得绕过 trigger |
| S-18 | 两连接同事件集、不同 archiveId | 并发 prepare（同一 fp） | 无 | 只有一个成功；另一个 `ARCHIVE_EVENT_CLAIMED`；仅成功者有 snapshot | 失败者无 row/items/snapshot；active 未被偷 |
| S-19 | 同 archiveId 连续两次 prepare | 连续调用 | 无 | 一行/一份 snapshot；第二次 recovered | 返回一致；BLOB 不重复；`archive_items` 不重复 |
| S-20 | 表存在但列缺失/多列/触发器缺失 | 可写打开 | 手工建错表 | `KERNEL_INIT_FAILED`；连接关闭 | `causeCode=ARCHIVE_SNAPSHOT_SCHEMA_CONFLICT`；stage='migration' 或 contract（按实际入口，测试固定根因） |
| S-21 | prepared + snapshot；B 读取 | `archiveReadFile` | SQL 代理 | 仅 `archives/archive_snapshots/archive_items` 查询；无 `FROM events` | 返回快照；SQL 记录断言 |
| S-22 | prepared + snapshot；直接改 payload 字节（等长/不等长） | 改 BLOB | 无 | digest/bytes 校验失败；row 仍 prepared | `ARCHIVE_SNAPSHOT_DIGEST_MISMATCH`/`INVALID`；不回退 events、不覆盖、不 failed |
| S-23 | prepared + snapshot；改 `archives.expected_count`/`ids_digest`/`fp` | SQL update | 无 | metadata mismatch；快照不自动改 | `ARCHIVE_SNAPSHOT_METADATA_MISMATCH`；不改 status |
| S-24 | 新库；事件 `data` 为非法 JSON 文本 | prepare | 无 | 快照 `data` 保持字符串；hash 与 row 一致 | `archiveReadFile` 通过 |
| S-25 | 新库；大 payload（如 5MB text） | prepare | 无 | snapshot bytes/digest 正确；无截断 | `archiveReadFile` 可读；无 SQLITE_TOOBIG（或明确错误不写半份） |
| S-26 | 旧库只读；`archiveInspect`/`archiveRead` | 打开 | 无 | 不查快照、不写；A-05 输出不变 | 既有 A 断言通过；`archiveReadFile` 报 MIGRATION_REQUIRED |
| S-27 | prepared 无 snapshot；`archiveReadFile` | 只读 | 无 | 不读 events、不插入 | `ARCHIVE_SNAPSHOT_MISSING`；`backfillCandidate=true`；不返回 payload |
| S-28 | **completed** 行；`active=0`；snapshot 有 | 直接读 `archiveReadFile`/校验 | 无 | snapshot 与 **全量** items（active=0）一致；不得读空集 | 返回快照；若实现误按 `active=1` 过滤，断言必须失败（negative control） |
| S-29 | completed 行；active=0；无 snapshot | `archiveReadFile` | 无 | 不插入、不删、不改 status | `MISSING` + `historical-completed` + `fileFallbackAvailable=false`；B 拒绝（B-owned） |
| S-30 | 新库；2 事件；无文件 | prepare，`forceSelfCheckFailure` 让写入前 decode/validate 失败 | hook 强制自检失败 | 无 row/items/snapshot；旧 claim 不受影响 | `ARCHIVE_SNAPSHOT_SELFCHECK_FAILED`；事务回滚；不留半份；下一归档可成功 |
| S-31 | prepared + snapshot；B 在已持有 gate/事务内调用 | `archiveReadFile` 嵌套 | 无（真实 gate） | 不 BEGIN、不读、不写 | `ARCHIVE_READFILE_REENTRANT`（`stage='gate'`, `causeCode='GATE_REENTRANT'`）；外层事务不被破坏 |
| S-32 | prepared + snapshot；kernel poisoned | `archiveReadFile` | 注入 poison（既有测试手段） | 不读、不写 | 既有 `KERNEL_POISONED`；不返回缓存快照 |
| S-33 | prepared 僵尸：无文件、无活跃写者；前置全满足 | `archiveAbandonPrepared`（B-owned） | 无 | `status='failed'`、`active=0`、`error='ABANDONED: ...'`；row/items/snapshot 保留 | 不删文件/temp；返回 auditCode；后续 `archivePrepare` 同 id 走新 attempt，旧行保留 |
| S-34 | prepared 僵尸；同 owner 有 temp/有 final/status 非 prepared 各一例 | `archiveAbandonPrepared`（B-owned） | 无 | 任一前置不满足 → 全部不变 | `ARCHIVE_ABANDON_TEMP_ACTIVE`/`FINAL_PRESENT`/`STATUS`/`INCONSISTENT`；不删、不 failed |
| S-35 | prepared 僵尸；abandon 的 `COMMIT` 未知 | 真实 commit 后 hook 抛 `TXN_UNKNOWN` | `afterCommitBeforeReturn` | 按实际状态；成功则 failed+active0，否则仍 prepared | `TXN_UNKNOWN`；不重放；重新 inspect 决定 |
| S-36 | 旧库有同名但结构不同的 snapshot 表/触发器缺失 | 可写打开 | 手工建错表 | `KERNEL_INIT_FAILED`，连接关闭 | `ARCHIVE_SNAPSHOT_SCHEMA_CONFLICT`；不写业务数据 |
| S-37 | 新库；固定 2 事件，独立手写 golden bytes | prepare + `archiveReadFile` | 无 | snapshot payload 与手写 golden **逐字节相等**；digest/ids/count 由独立常量算 | 不调用 `encodeSnapshot`/`newWire` 生成期望；golden 文件入库版本化 |
| S-38 | 在 S-01 基础上对实现做变异：按 active 过滤 items、跳过 eventHash、交换 at/id 排序、少写一个 event | 逐变异运行 S-01/S-27/S-28 | 无 | 每个变异必须让至少一个用例失败 | 变异负向控制通过才算测试有效；不得只跑 happy path |
| S-39 | 旧库只读；`archiveInspect`/`archiveRead` | 打开 | 无 | 不建表、不调用新 migration 写；旧输出不变 | 与 S-26 同断言；证明只读旧库不被新表破坏 |
| S-40 | 旧库读路径有 `new URL(import.meta.url).pathname` 非 ASCII 问题（`sqlite-adapter.test.mjs:18`、`:507`） | 独立回归（A 代码修复前 skip/xfail，不把失败当通过） | 无 | 记录现状；修复建议见 §10 Q9 | 测试必须显式标注已知缺陷，不能假装通过 |
| S-41 | prepared 无文件；旧 A repair v1 代码仍在；B 门禁入口 | 通过 B repair/启动检查入口触发旧 repair | `legacyRepairAllowed=false`（测试 hook/配置） | 不进入 `repairArchives`；row/items/snapshot 不变 | `ARCHIVE_REPAIR_LEGACY_BLOCKED`（B 定义）；不删除、不 failed；调用日志证明未执行旧删除分支 |

### 9.3 覆盖追溯（需求 → 用例）

| 设计命题 | 用例 | 断言要点 |
|---|---|---|
| 快照与 prepare 同事务、失败无半套 | S-01/S-03/S-30 | row/items/snapshot 同生共死 |
| events UPDATE/DELETE 后仍可重建 | S-04/S-05/S-05b | `archiveReadFile` 字节/hash 不变 |
| COMMIT 未知四态 | S-06a~S-06d | committed/absent/corrupt/unknown，真实 COMMIT，无手工 reconcile |
| 真实崩溃点 | S-07a/S-07b | ready/exit 平台断言；重开无半套/可 recovered |
| 同 archiveId recovered | S-10/S-19 | 不重复行/BLOB；items 全量 |
| items 全量（completed active=0） | S-28 | 误用 active 过滤必失败 |
| 历史 completed 兼容 | S-14/S-29 | `historical-completed` + `fileFallbackAvailable=false`；B 拒绝 |
| 旧 repair 门禁 | S-41 | 不进入旧删除/failed 分支；不删行 |
| prepared 僵尸唯一出口 | S-11/S-12b/S-33/S-34/S-35 | 不删；abandon 前置/原子/unknown |
| 快照损坏/不可重建 | S-22/S-23/S-30 | 报错、不覆盖、不 failed、不洗白 |
| gate/poison/reentrant | S-31/S-32 | 明确 code；不嵌套 BEGIN |
| 迁移/只读旧库 | S-08/S-09/S-20/S-36/S-39 | 旧库可开；结构冲突关闭；A-05 不变 |
| 独立 golden/变异 | S-37/S-38 | 期望不由实现生成；变异必被杀 |

### 9.4 测试通过标准

- 每个快照都满足 §4.3 全部不变量（含 items **全量**、bytes、order、name/fp）；
- 任何失败路径都不留“archives 有 row、items 有 claim、snapshot 无 row”的新半套（旧数据除外，按 §6 报告）；
- 事件 UPDATE/DELETE 后，`archiveReadFile` 返回的 wire 与 prepare 时逐条 `eventHash` 一致；
- 旧只读库 A-05 测试全部保持通过；
- B 的 SQL 代理测试证明没有读 `events`；
- S-06a~S-06d 必须由 `archivePrepare` 内部真实触发；S-07 必须是真实子进程 kill，不允许 fake；
- S-38 的每个变异至少杀死一个用例，否则测试合同不成立；
- 所有 B-owned 用例在 B 未实现前只能报告“未运行”，不得写成通过。


---

## 10. 未决问题（需要裁决，不自行扩权）

| ID | 问题 | 本文建议 | 需要谁裁决 |
|---|---|---|---|
| Q1 | 快照在 `completed` 后是否永久保留？ | 保留（不改 C/D；completed 后事件已删，快照替代原事件存储） | 架构/存储负责人 |
| Q2 | A repair 的代码修复由谁、何时做？本设计只定义契约；A 代码仍含删除/笼统 failed，B 门禁是临时措施 | 在 B 实现前由 A 负责人修 `store.mjs` repair 或加可测试的硬门禁；本设计不冒充已修 | A 负责人/架构 |
| Q3 | `ON DELETE RESTRICT` + 快照 `BEFORE DELETE` trigger 会让旧 `DELETE FROM archives`（含 repair 删除分支）失败；是否接受“归档行不可删” | 接受；旧删除是已知缺陷，正常路径不删 archives；维护删除只能受控 drop trigger | 架构/DBA |
| Q4 | 单快照是否设大小上限（如 16MB）？ | 本期不设；只记录 `snapshot_bytes`，超限交由 SQLite/运维 | 用户/运维 |
| Q5 | `archiveReadFile` 的返回是否要直接给 `wire`（`{version,events}`）而不是 events 数组？ | 给 events + 元数据，B 自己构建 wire，避免 A 绑定 B 的 wire 版本 | B 负责人 |
| Q6 | schema 建表放 `schema.sql` 还是 `migrateArchiveSnapshot`？ | 放 `schema.sql`（单一 DDL 源），migration 只校验；失败关闭语义需接受 contract 阶段的既有行为 | 架构 |
| Q7 | 是否允许 `archiveInspect` 增加 `snapshotPresent/snapshotDigestMatch` 字段？ | 不改既有输出；新增独立 inspect 或内部 helper | A 兼容性负责人 |
| Q8 | 非 ASCII 路径回归基线（`sqlite-adapter.test.mjs:18` 的 `new URL(...).pathname` 未解码、`:507` 双重编码）是否单独修？ | 本轮不改代码；作为 A 后续修复项，测试先标 known-fail，不得把失败当通过 | A 负责人/架构 |
| Q9 | `archiveReadFile` 的 gate reentrant 检测用 kernel 新增 ALS 标记，是否接受对现有 `als` 语义的侵入？ | 用独立 `AsyncLocalStorage`（不复用 state `als`），只做 gate 上下文；若架构不接受，则退回“文档约束 B 必须在事务外调用 + 运行期 `db.isTransaction` 探测”，但错误码仍为 `ARCHIVE_READFILE_REENTRANT` | 架构 |

---

## 11. 自检清单（设计审查用）

- [ ] 每个“现状”都有文件+行号；没有把 B v2 的计划当成 A 已实现。
- [ ] 每个“方案”都回答了“为什么不选另一个”。
- [ ] `archivePrepare` 失败时不会留下 archives/items/snapshot 半套；写入前自检覆盖 decode/validate/重编码。
- [ ] `COMMIT` 未知四态（committed/absent/corrupt/unknown）都有真实 COMMIT 测试，未被当成失败，也没有被重放。
- [ ] `archiveReadFile` 不读 `events`，缺快照不回退；必须 gate/poison/reentrant，completed 缺快照固定 `historical-completed` + `fileFallbackAvailable=false`。
- [ ] `archive_items` 所有校验都是**全量行**，completed `active=0` 不被读空。
- [ ] 旧 prepared 回填只在可证明等价时发生；冲突不删行、不释放 claim；唯一出口是 `archiveAbandonPrepared`。
- [ ] repair 归属已写清：A 代码现有删除/笼统 failed 是缺陷；A 契约要求分类；B 未上线前旧 repair 必须被门禁挡住。
- [ ] 快照 UPDATE/INSERT-REPLACE/DELETE 都被 schema 级保护；损坏不可自动重建/洗白。
- [ ] 旧只读库不因新表打不开；A-05 `archiveRead` 行为不变。
- [ ] 测试矩阵覆盖 items 全量、同 archiveId recovered、全删 events、历史 completed、prepared 僵尸 + abandon 前置/成功、快照损坏、gate/poison/reentrant、只读旧库、迁移失败、独立 golden bytes、变异负向控制。
- [ ] 测试合同写清 ready 文件/退出确认/平台差异；kill 测试不把 TerminateProcess 冒充 SIGKILL。
- [ ] 未决问题没有被偷偷做成既定事实；本文不宣称设计已批准。
