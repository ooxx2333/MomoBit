# B 阶段设计（v3）：归档文件落地状态机（prepared → file_written）

- 阶段：A 之后、C/D 之前的 B 阶段**设计**；本轮只改文档，不实现代码。
- 仓库：`C:\Users\123\Documents\deepseek-harness\default-workspace\momobit-repo`
- 分支：`impl/archive-state-machine-a`
- 本轮基线：`4a61f7070be2c2ebf0c1fe716fc0bb6d9c0d3336`（`docs(phase22): add A archive snapshot design`），工作区干净。
- A 代码固定证据：`274ebd32cc4a6abde86059de0ec2a242ef2a75f0`；A 设计：`2061fe45d68c46b9aca086ab48c735cb94647050`；A 测试：`45b1a22e2395f49e50122b791f780656f03dd684`；A 验收记录：`e29d64d72161a1eb8d904e750bcedc9690fbeb7e`。
- A 快照设计：`whale/docs/phase22/A_ARCHIVE_SNAPSHOT_PLAN.md`，提交 `4a61f70`；它是本设计对“文件内容从哪来”的权威前置，但**尚未**进入 A 代码 `274ebd3`。
- B v2 基线：`109719bae97cca8f82f86f581f21aa237c64b9d5`；双审汇总：`whale/docs/phase22/reviews/B_DESIGN_REVIEW_109719b.md`。
- 本文代码行号以 `4a61f70` 工作树为准；A 快照行号以 `A_ARCHIVE_SNAPSHOT_PLAN.md` 为准。若后续提交改动行号，以代码语义为准。

> 本文不授权 B 阶段代码，也不表示设计已经通过。它把文件层、状态转换、失败出口、修复边界、deadline 和测试合同写到可被架构审查者逐条挑错的程度。

## 0. 文档定位与证据边界

### 0.1 这份文档回答什么

**A 已把“要归档哪些事件”持久化成 `prepared`（并在 A 快照设计中冻结了 payload 快照）之后，B 如何把这份意图安全地变成磁盘文件，并只把数据库推进到 `file_written`；崩溃、重试、并发、同名复用、确定性失败、COMMIT 未知分别如何处理。**

不回答：C 如何建 `archive_events`/`indexed`，D 如何删热区/`completed`，A 如何实现快照。它们只作为依赖或边界出现。

### 0.2 三类事实必须分开

| 类别 | 含义 | 标记 |
| --- | --- | --- |
| A 已证明 | A 的验收记录与 `274ebd3` 测试覆盖；B 只能依赖 | A 已证明 |
| A 设计、尚未实现 | `4a61f70` 的 A 快照设计；B 设计可以依赖其契约，但 B 代码启动前必须先落地 | A-设计 |
| B 要新增 | 文件发布、路径、失败、重试、repair、测试合同 | B 新增 |
| 仍属 C/D | `archive_events`、`indexed`、删热区、`completed` | C/D |

A 的验收通过不等于 B 的设计正确；“测试全绿”也不能证明 COMMIT 未知/崩溃语义正确。

### 0.3 关键决定摘要

1. **A-05 `archiveRead` 完全保留**：仍读最终文件、验 digest、返回 payload；B 不改其契约，不把 `prepared` 改成 `ARCHIVE_NOT_READY`。
2. **新增 A 的 `archiveReadFile`**：只读 `archive_snapshots`，不读当前 `events`；B 只能用这个 API 构建 wire。
3. **B 只推进 A 行**（`archive_id IS NOT NULL`）；legacy 行（`archive_id IS NULL`）只读兼容，repair 不推进、不完成、不删热区。
4. **legacy `archiveWrite` 只做文件安全与兼容**：不写 `archive_events`、不删 `events`、不置 `completed`；新调用最多到 `file_written`，旧 `completed` 只做幂等返回。
5. **同一 `archive_id` 的 final 无论完整、部分、损坏、foreign，都不得被并发重试直接标 failed**；失败只给“不同 owner 且本行无 final”或确定不可恢复。
6. **`prepared → failed` 与 `archive_items.active=0` 同一事务**；`markPreparedFailed` 以 archive_id 归属和“本行是否已有 final”为硬条件。
7. **wire 显式 producer/wire 标识**；不得用 `version` 猜 new/legacy。
8. **repair 先做全局路径归属检查**：跨 fp、跨根、大小写归一化扫描全表，禁止同一文件被两个 archive_id 收养。
9. **SQLite 与文件系统使用独立 deadline**；没有单一 30s 总预算，慢 fsync/verify 不拖垮无关 DB 写者。
10. **temp 名包含 archive_id 与 attempt**；repair 默认不删任何 temp，只报告；清理是独立、显式、按年龄的操作。
11. **文件发布只用 `link` 或 `O_EXCL` 的 no-clobber 原语**；不假设 Windows `rename` 覆盖原子且安全；不做 rename 覆盖。
12. **文件一旦成为 A 行的 final，不因 DB/校验失败而删除**；删除只允许 temp，或 legacy 本次调用创建、无 DB row、且同一调用内可证明归属的文件。
13. **B 不加 schema 唯一索引/列**；目标唯一性由路径分配、全表预检、no-clobber 三层兜底。
14. **测试必须真实触发 `archiveWriteFile` 内部的 COMMIT UNKNOWN 对账**；禁止父进程手工调 `reconcileArchiveFile` 代替。

### 0.4 v2 → v3 的实质变化

| 主题 | v2 | v3 |
| --- | --- | --- |
| 读取源 | B 从当前 `events` 构建 payload | 只从 A `archiveReadFile`/`archive_snapshots` 构建；B 普通路径禁止 `FROM events` |
| `archiveRead` | 把 prepared 改成 `ARCHIVE_NOT_READY` | 保留 A-05 原契约；新增 `archiveReadFile` |
| legacy `archiveWrite` | 仍写 `archive_events`、删 events、置 completed | 只到 `file_written`；不写 C/D 表；旧 completed 只幂等返回 |
| 同 id 失败 | 同 id 不同内容可确定性 failed | 同 id 任何 final 一律不 failed；二维表 |
| wire 判别 | 按 `version` 猜 new/legacy | 显式 `producer`/`wire`；`version` 只做附加校验 |
| repair | T3 前未全局查归属 | 全表 `assertNoForeignTarget`；legacy 只读 |
| deadline | 单一 30000ms | FS/DB 独立预算；阶段上限不矛盾 |
| temp | 名字无 archive_id | 名字含 archive_id/attempt；repair 不删活跃 temp |
| 测试 | 父进程手工 reconcile、fake unknown | 真实 COMMIT 未知、四态、并发 barrier、独立 golden bytes |

## 1. 背景、范围与非目标

### 1.1 A 已经做到哪里

A 的 `archivePrepare`（`whale/tools/lib/storage/sqlite-kernel.mjs:394-537`）在 `BEGIN IMMEDIATE` 内完成 ids/archiveId/事件/claim 校验、生成 `archive_id`、写 `archives(prepared)` 与 `archive_items(active=1)`，并用 `commitOrUnknownDetailed('prepare', aid)` 处理 COMMIT 未知（`:517`）。A 的验收只到 `prepared`，没有文件。

A 快照设计（`A_ARCHIVE_SNAPSHOT_PLAN.md:35`、`:45`、`:583-613`）新增：

- `archive_snapshots` 表，一个归档一行 `payload BLOB`，与 `archivePrepare` **同一事务**插入；
- 不可变/禁 REPLACE 触发器；
- `archiveReadFile({archiveName}|{archiveId})`：只读快照，不读 `events`，返回 `events[] + payloadDigest/idsDigest/expectedCount/status`；
- A-05 `archiveRead` 完全不变；
- `archivePrepare` recovered 路径校验快照；旧 prepared 可回填，旧 file_written 由 B repair 从已验证文件回填。

**B 的实现前置**：A 快照代码（表、`archiveReadFile`、prepare 插入）必须先落地；在 `274ebd3` 上 B 只能读到 `archive_items.event_hash`，没有 payload，不能实现本设计。B 设计可以依赖 A-设计契约，但 B 代码/测试不得假设“当前 `274ebd3` 已有快照”。

### 1.2 B 的唯一职责

新增 `archiveWriteFile(archiveId, opts)`：

- 按 `archive_id` 定位唯一非 failed A 行；没有行 `ARCHIVE_NOT_FOUND`，多条非 failed `ARCHIVE_FILE_ID_AMBIGUOUS`，只有 failed `ARCHIVE_FILE_FAILED`；
- 只接受 `status='prepared'` 推进；`file_written/indexed/completed` 只读幂等；
- 通过 `archiveReadFile` 读取快照，校验清单；**不读当前 `events` 构建 wire**；
- 生成带显式 producer 的 B wire，发布到新根；
- 重读/验证文件；
- 条件 `UPDATE ... WHERE status='prepared'` 推进 `file_written`，写 digest/count；
- 处理已存在文件、部分文件、损坏文件、重复调用、并发、COMMIT 未知；
- 确定性失败时同一事务 `failed + active=0`。

B **不**写 `archive_events`、不删 `events`、不写 `indexed_count`、不置 `indexed/completed`；正常路径不释放 `archive_items.active`。

### 1.3 非目标

| 非目标 | 归属 |
| --- | --- |
| 快照表/`archiveReadFile`/`archivePrepare` 快照插入 | A（前置） |
| `archive_events` 插入、FTS、`indexed` | C |
| 删除热区、正常路径 `active=0`、`completed` | D |
| 旧文件迁移、旧根退役、`migrate.mjs` 默认值 | P3/独立工单 |
| 多账号/多 fp 归档隔离策略 | 独立评估 |
| 压缩、加密、保留期、内容裁剪 | 独立需求 |
| 把 B 接入 port/调度器/生产启动 | C/D 或集成阶段 |
| 修改 `schema.sql`/A 的 `archiveRead`/C/D | 本设计明确不碰 |

### 1.4 A 现状与 B 必须解决的真实不一致

| 编号 | 现象 | 代码/设计事实 | B v3 处理 |
| --- | --- | --- | --- |
| I-1 | B v2 从 `events` 重建 payload | `B v2:253` 读 events、`:274` 构建；A 快照设计 `:35/:45` 明确 B 只读快照 | B 改调 `archiveReadFile`；普通路径禁用 `FROM events` |
| I-2 | B v2 改 `archiveRead` 为 `ARCHIVE_NOT_READY` | A-05 `archiveRead` 读文件/验 digest（`sqlite-kernel.mjs:582-593`） | 保留 `archiveRead`；新增 `archiveReadFile` |
| I-3 | v2 legacy `archiveWrite` 仍写 `archive_events`、删 events、置 completed | `sqlite-kernel.mjs:374-385` 旧行为；B 边界 v2:97 又说 B 不碰 C/D | legacy 只到 `file_written`；不写 C/D 表；旧 completed 只幂等 |
| I-4 | wire 用 `version` 判别 | v2:453 与 4.3 的 `version:1` 可同时被解释为 legacy/new | 显式 `producer/wire`；`version` 不作判别 |
| I-5 | repair 跨 fp 同 path 可重复收养 | v2 T3 前只查当前 row；`store.mjs:531-584` 未全表查 | repair 先全局 `assertNoForeignTarget` |
| I-6 | 单 30000ms 与阶段上限矛盾 | v2:604-619 阶段和约 75s | FS/DB 独立预算；无单一总预算 |
| I-7 | temp 名无 archive_id/attempt | v2:513 `.<finalBase>.tmp.<pid>.<nonce>` | temp 名含 `a<archive_id8>.t<attempt>`；repair 报告不删 |
| I-8 | 同 id final 不同内容被判 failed | v2:441、6.2/7.2 与 3.5 冲突 | 二维表：同 id 任何 final 不 failed |
| I-9 | A 行“孤儿文件无 DB 行”不可达 | A 行 `archives.path` 本身就是目标；删行会 `ARCHIVE_NOT_FOUND` | A 行不再有 ORPHAN；ORPHAN 只属 legacy 无 row |
| I-10 | 旧 `archiveWrite` 先 `writeFileSync` 覆盖最终文件 | `sqlite-kernel.mjs:362-364` 无条件写、`:367` 才 `BEGIN` | legacy 也改 no-clobber；不覆盖 |
| I-11 | `archiveWrite` 用 `sha256(JSON.stringify(ev))` 而非 `eventHash` | `:375`；store `hash.mjs:74-87/103-114` | 新 legacy 用 `eventHash`；旧文件内容等价比较 |
| I-12 | `INSERT OR REPLACE archive_events` 抢归属、`active` 泄漏 | `:377-380`；v2 未真正移除 C/D 职责 | legacy 不写 `archive_events`；`archive_items` 普通 INSERT；completed 幂等释放 active |

## 2. 权威路径协议

### 2.1 两个根与 path 形态

| 概念 | 值 | 权限 |
| --- | --- | --- |
| 新根 `newRoot` | `<dbDir>/archive/`（`init.mjs:104-106` `archiveRootFor`） | B 唯一允许写文件 |
| 旧根 `oldRoot` | `<dbDir>/archives/`（`sqlite-kernel.mjs:98-99` 当前创建） | 旧文件只读；不写、不删、不迁移 |
| A 相对 path | `archives.path` 相对新根；`archiveRelPath` 返回 `name.json`（`init.mjs:115-121`） | A 行只按新根解析 |
| legacy 相对 path | 旧 Adapter/`archiveWrite` 遗留 | 新根优先，旧根只读回退 |
| legacy 绝对 path | 旧内核写入的绝对路径 | 原样只读；不拼根、不写 |

`archiveRelPath` 当前允许大写/点/下划线/连字符，拒绝空、路径分隔符、`..`；B 不修改其返回格式。B 对**已持久化 A path**接受其大小写（不因大写拒绝），对**新生成** legacy name 收紧为小写。

### 2.2 读取解析优先级

| 行类型 | path | 候选 | 缺失/冲突 |
| --- | --- | --- | --- |
| A：`archive_id IS NOT NULL` | 相对 | 仅 `newRoot/path` | `ARCHIVE_FILE_MISSING`；不回落旧根 |
| A | 绝对 | 非法 | `ARCHIVE_FILE_PATH_INVALID`；不读不写 |
| legacy：`archive_id IS NULL` | 相对 | `newRoot/path` 存在则用；否则 `oldRoot/path` | 都缺 `ARCHIVE_FILE_MISSING`；都存在新根优先，`inspect` 报 `legacyShadowed` |
| legacy | 绝对 | 原样 | 缺失 `ARCHIVE_FILE_MISSING`；不拼根 |

“存在”必须是 `lstat` 成功且普通文件；目录、symlink、Windows reparse、设备都不是可读归档。读取时重新 `lstat`，防 TOCTOU。比较身份：`path.resolve`、Windows `toLowerCase()`；拒绝 `\\?\`、`\\.\`、UNC 设备名；不跟随 symlink。

### 2.3 写根与迁移决定

**写新文件只允许新根**：A 行、legacy 新文件、repair 都不写旧根（repair 不创建新文件）。旧根不复制、不 rename、不删除；旧文件原地只读。

`meta()` 在 B 实现时报告 `archiveDir=newRoot`、`legacyArchiveDir=oldRoot`；这是 A 公共 meta 的 breaking change（A-25 断言需 B 实现时更新），B 必须单列兼容说明，不得静默改。

### 2.4 名字、长度、保留名

新 A 名字应满足（B 对已持久化 A path 只拒绝非法/保留/超长，不重新生成）：

- 单段，不含 `/`、`\`、`:`、NUL；
- 不以 `.` 开头，不以 `.`/空格结尾；不是 `.`/`..`；
- 不是 Windows 保留名（大小写不敏感，含带扩展名形式）；
- `newRoot + path` UTF-16 长度 `< 240`；新 legacy name `[a-z0-9._-]`，首字符字母/数字，≤121。

A 侧 `archivePrepare` 目前没有保留名/长度检查（A 已知缺口）。B 对非法 A path 走确定性 `ARCHIVE_FILE_PATH_INVALID`/`ARCHIVE_FILE_NAME_RESERVED`/`ARCHIVE_FILE_PATH_TOO_LONG`，同事务 failed + `active=0`；A 重试生成新 name。A 侧补校验另立工单。

### 2.5 不同 archive_id 指向同一目标文件的防护

B **不新增 schema 唯一索引**：`ux_archives_fp_path` 已保证同 fp path 唯一；跨 fp 全局索引与 legacy 绝对/旧数据冲突；真正同文件要结合大小写/根/绝对路径，SQLite 索引表达不了。

三层防护：

1. **路径分配**：A 的 `newArchiveName`/`takenName`（`sqlite-kernel.mjs:471-473`）；legacy 新 name 也查 `takenName` 且目标不存在。
2. **DB 约束**：`archives.name` PK（`schema.sql:119`）、`ux_archives_fp_path (fp,path)`（`:137`）、`ux_archive_items_claim`（`:150`）；覆盖同 fp、同事件 claim，不覆盖跨 fp。
3. **写事务内全表预检 `assertNoForeignTarget`**：
   - 目标候选：A 行 `[newRoot/path]`；legacy 相对 `[newRoot/path, oldRoot/path]`；绝对 `[path]`；
   - 查询 `archives` 所有行（跨 fp、含 failed），归一化 path 与候选比较；
   - 不同 `ownerKey`（`archive_id ?? name`）且非纯 failed 死行 → `ARCHIVE_FILE_TARGET_OWNED`；
   - 目标文件存在但无任何 row → 仅 legacy 可能；A 行不可能（A 行自身拥有 path）；
   - 预检与发布在阶段 C 同一 gate；发布 `link`/`O_EXCL` 兜底竞态。

残余风险：两个跨 fp A 行同 path 且预检与发布之间无 DB row 插入；`link` 只让一个成功，另一个 `EEXIST` 走冲突。不用 schema 索引换兼容；若要绝对禁止见 §11 Q6。

## 3. 状态机与失败决策

### 3.1 状态与职责

| 状态 | 谁推进 | B 行为 |
| --- | --- | --- |
| `prepared` | A | B 唯一可写源；成功 `file_written`；确定性失败 `failed` |
| `file_written` | B | B 终点；重复调用只读幂等；repair 只验证 |
| `indexed` | C | 只读；返回当前状态 |
| `completed` | D | 只读；返回当前状态 |
| `failed` | B（确定性失败） | 终态；C/D 跳过；A 可重试新 attempt |

不变量：

1. `prepared`：`digest IS NULL`、`count IS NULL`、`indexed_count=0`、`archive_items.active=1`。
2. `file_written`：`digest` 非空、`count=expected_count`、`ids_digest` 非空；`active` 仍 1。
3. B 绝不写 `archive_events`、绝不删 `events`、绝不改 `indexed_count`。
4. `failed`：`active=0`、`error` 非空；不删文件。
5. 同一 `archive_id` 的非 failed 行至多一条；多条 `ARCHIVE_FILE_ID_AMBIGUOUS`。
6. `archive_id IS NULL` 的 legacy 行不进入 B 的 A 状态机。

### 3.2 `prepared → file_written` 的精确条件（C1–C12）

| 条件 | 内容 |
| --- | --- |
| C1 | 唯一非 failed A 行，`archive_id` 匹配，`status='prepared'`；legacy 直接 `ARCHIVE_FILE_NOT_A_TASK` |
| C2 | `archives.path` 非空、单段、非保留、长度可接受，解析到 `newRoot`；A 行不得绝对/逃逸 |
| C3 | `archive_items` 非空、`COUNT(*)=expected_count`、`event_id` 无重复、`event_hash` 全非空 |
| C4 | `archiveReadFile({archiveId})` 成功：`status` 匹配、`expectedCount/idsDigest` 与 row 一致、`events.length=expected_count`、逐条 `eventHash` 与 items 一致；**不读当前 events** |
| C5 | 本 name 的 `archive_items.active=1` 且 claim 属于本 name；无其它 active claim（A 已保证，B 复核） |
| C6 | 目标路径不存在，或存在且属于同一 `archive_id` 且内容等价；无 foreign owner；无非法/非普通目标 |
| C7 | 快照事件可投影为 B wire（显式 `producer/wire`），`canonicalJson` 成功；`eventHash`/`idsDigest` 可计算 |
| C8 | temp 创建/写入/fsync/close 成功；no-clobber 发布成功 |
| C9 | 发布后重读最终文件：字节 digest 相等、显式 producer、条数、id 集合、逐条 `eventHash`、`ids_digest` 全等 |
| C10 | 条件 `UPDATE ... WHERE status='prepared' AND digest IS NULL` 的 `changes=1` |
| C11 | `COMMIT` 成功，或 COMMIT 未知后 `reconcileArchiveFile` 返回 committed 且字段全等 |
| C12 | temp/占位清理完成（清理失败不回滚已提交状态，只记录 cleanup 错误） |

任一失败按 §3.4/§3.5 分类；不得把“文件写了但 DB 未提交”当成功。

### 3.3 阶段划分（锁边界）

**阶段 A：定位 + 快照读取（gate 内短读，随后释放）**

- `gate.acquire` 后读 row/items，校验 C1/C2/C3/C5；
- 释放 gate；调用 A `archiveReadFile`（它自己获取同一个 gate；**不得在持有 gate 时调用，Gate 非重入**）；
- 校验 C4；构建内存事件视图；若快照缺失/损坏，按 §3.7 返回，不进入发布。

**阶段 B：wire 编码 + temp（gate 外）**

- 按显式 producer 构建 B wire，算 digest/idsDigest；
- `mkdir newRoot`；同目录创建带 `archive_id/attempt` 的 temp；写入、fsync、close；
- 失败只删自己的 temp；暂时性错误保留 prepared；不碰 final。

**阶段 C：发布 + DB（gate 内，短）**

- 重新 gate + `BEGIN IMMEDIATE`；重读 row，仍 `prepared`；重跑 `assertNoForeignTarget`；
- 目标判定（§3.5 二维表）；发布 `link`/`O_EXCL`；重读校验（C9）；T3（C10）；`COMMIT`；
- COMMIT 未知：**在 `archiveWriteFile` 内部**调 `reconcileArchiveFile`，按 §3.3.1 处理；
- 释放 gate 后清理 temp；清理失败只记录。

阶段 C 不做大写入/fsync；fallback 直接 `O_EXCL` final 的写入在阶段 B 完成，阶段 C 只重读/T3。若进程在 fallback 写 final 中崩溃，final 可能 partial；DB 仍 prepared，按 §6。

#### 3.3.1 COMMIT 未知的专用对账

`reconcileArchiveFile` **只读**，输入 `{archiveId, name, path, expectedDigest, expectedCount, expectedIdsDigest}`，返回：

| 观察 | 返回 | `archiveWriteFile` 动作 |
| --- | --- | --- |
| DB 行 `file_written/indexed/completed`，digest/count/ids 全等 | `committed` | 返回成功（幂等），不再写 |
| DB 行仍 `prepared`（UPDATE 未提交/回滚） | `absent` | 返回 `TXN_UNKNOWN`（`reconcileState='absent'`），调用方重试；绝不手工判成功 |
| DB 行 `file_written+` 但 digest/count/ids 不等 | `mismatch` | 返回 `ARCHIVE_FILE_RECONCILE_MISMATCH`，保留文件，不 failed |
| 行不存在 | `absent` | `ARCHIVE_NOT_FOUND`，不清文件 |
| 连接中毒/读失败 | `unavailable` | `ARCHIVE_FILE_TXN_UNKNOWN`（`reconcileState='unavailable'`），不在同连接重试 |
| 行是 `failed` | `failed` | `ARCHIVE_FILE_FAILED`，不改 |
| T3 `changes=0` 后重读 | `prepared` | `ARCHIVE_FILE_DB_UPDATE_CONFLICT`；不重写、不 failed |
| T3 `changes=0` 后重读 | `file_written/indexed/completed` 且字段全等 | 幂等成功（`already:true`）；否则 `RECONCILE_MISMATCH` |

- 不得复用 `commitOrUnknownDetailed` 的 prepare 语义；不得把 `prepared` 判 committed。
- `reconcileArchiveFile` 本身**只读、不执行 T3**；上表最后两行是 `archiveWriteFile` 在 T3 `changes=0` 后按同一读逻辑归因的返回，不是 reconcile 的写动作。
- reconcile 读失败后不得在同一连接上继续 T3；关闭/重开由调用方处理。
- `reconcileFailedArchive` 只认 `failed + active=0`；`prepared`（含 active=1）→ 重做失败事务。

### 3.4 确定性失败与暂时性失败

**只有确定性失败可 `prepared → failed`。** 判定必须在发布最终文件之前，或在“目标属于不同 owner、本行没有任何 final”时完成。已由本 attempt 发布 final 后，任何 DB/校验失败都不得 failed；保留 prepared + 文件，走收养/repair。

| 类别 | 条件 | 动作 | code |
| --- | --- | --- | --- |
| 确定性 | path 绝对/逃逸/NUL/非法段 | failed+active=0 | `ARCHIVE_FILE_PATH_INVALID` |
| 确定性 | Windows 保留名 | failed+active=0 | `ARCHIVE_FILE_NAME_RESERVED` |
| 确定性 | 绝对路径超限 | failed+active=0 | `ARCHIVE_FILE_PATH_TOO_LONG` |
| 确定性 | 目标是目录/symlink/reparse/设备 | failed+active=0 | `ARCHIVE_FILE_TARGET_NOT_REGULAR` |
| 确定性 | 目标属于**不同 owner**，且本行无 final | failed+active=0 | `ARCHIVE_FILE_TARGET_OWNED` |
| 确定性 | 没有安全 no-clobber 原语（link 与 O_EXCL 都不可用） | failed+active=0 | `ARCHIVE_FILE_PUBLISH_UNSUPPORTED` |
| 暂时性 | gate 超时/SQLite busy | 保留 prepared | `ARCHIVE_FILE_LOCK_TIMEOUT`/`ARCHIVE_FILE_DB_BUSY` |
| 暂时性 | EPERM/EACCES/EBUSY/EAGAIN 文件占用 | 保留 prepared | `ARCHIVE_FILE_BUSY` |
| 暂时性 | EIO/ENOSPC/EDQUOT/FS 超时 | 保留 prepared | `ARCHIVE_FILE_IO`/`ARCHIVE_FILE_IO_TIMEOUT` |
| 暂时性 | 发布后校验失败（本 attempt 文件坏/不可读） | 保留 prepared；不删文件 | `ARCHIVE_FILE_VERIFY_FAILED`/`ARCHIVE_FILE_PARTIAL` |
| 未知 | COMMIT 未知/连接中毒 | 保留 prepared 或按 reconcile；不 failed | `ARCHIVE_FILE_TXN_UNKNOWN`/`ARCHIVE_FILE_RECONCILE_UNAVAILABLE` |

快照缺失/损坏/不一致**不进入 failed 表**：它们不是“目标文件归属”问题，可能是旧 A 数据或可回填；按 §3.7 返回 `ARCHIVE_SNAPSHOT_*`，保留 prepared，由 A prepare/ B repair 处理。

### 3.5 失败/冲突决策二维表

**owner 定义**：`ownerKey = archive_id ?? name`。同一 `archive_id` 的多个 attempt 共享 owner；不同 `archive_id` 或 legacy name 是不同 owner。表按“当前 attempt 的 owner”与目标文件状态判定。

单元格格式：**动作 → 目标状态；code；active；允许 failed**。`-` 表示无错误码。

| 行（owner 关系） | 无文件 | 完整且等价 | 完整不等价 | 部分 | 损坏/不可读 | foreign |
| --- | --- | --- | --- | --- | --- | --- |
| **同 archive_id，本行 prepared** | 发布 → `file_written`；-；1；否 | 收养/T3 → `file_written`；-；1；否 | 冲突 → `prepared`；`TARGET_EXISTS`；1；**否** | 冲突 → `prepared`；`FILE_PARTIAL`；1；**否** | 冲突 → `prepared`；`VERIFY_FAILED`；1；**否** | 冲突 → `prepared`；`TARGET_OWNED`/`TARGET_EXISTS`；1；**否** |
| **同 archive_id，但另一次 attempt 的 final** | 发布本行 path → `file_written`；-；1；否 | 同 path 收养/T3 → `file_written`；-；1；否；不同 path 冲突 → `prepared`；`PATH_CHANGED`；1；否 | 冲突 → `prepared`；`TARGET_EXISTS`；1；否 | 冲突 → `prepared`；`FILE_PARTIAL`；1；否 | 冲突 → `prepared`；`VERIFY_FAILED`；1；否 | 冲突 → `prepared`；`TARGET_OWNED`；1；否 |
| **不同 archive_id，本行无 final** | 无 owner：发布 → `file_written`；-；1；否；有 owner：冲突 → `failed`；`TARGET_OWNED`；**0**；**是** | 冲突 → `failed`；`TARGET_OWNED`；**0**；**是** | 冲突 → `failed`；`TARGET_OWNED`；**0**；**是** | 冲突 → `failed`；`TARGET_OWNED`；**0**；**是** | 冲突 → `failed`；`TARGET_OWNED`；**0**；**是** | 冲突 → `failed`；`TARGET_OWNED`；**0**；**是** |
| **不同 archive_id，但本行已有 final（异常）** | 不适用 | 冲突 → `prepared`；`TARGET_EXISTS`；1；**否** | 冲突 → `prepared`；`TARGET_EXISTS`；1；**否** | 冲突 → `prepared`；`FILE_PARTIAL`；1；**否** | 冲突 → `prepared`；`VERIFY_FAILED`；1；**否** | 冲突 → `prepared`；`TARGET_OWNED`；1；**否** |
| **无 DB row（legacy/orphan）** | legacy 写/收养 → `file_written`；-；1；否；A 行不可达 | legacy 仅 `legacyWire` 等价时收养 → `file_written`；-；1；否；A 行 `ORPHAN` 不可达 | legacy 冲突 → 无 row；`TARGET_EXISTS`；0；否；A 行不可达 | legacy 冲突 → 无 row；`FILE_PARTIAL`；0；否；A 行不可达 | legacy 冲突 → 无 row；`ORPHAN`；0；否；A 行不可达 | legacy 冲突 → 无 row；`ORPHAN`；0；否；A 行不可达 |

关键规则：

- **同 owner 任何 final（完整/部分/损坏/foreign）都不 failed**；只能冲突/保留 prepared，交给 repair/下一次调用收养（完整）或人工。
- **不同 owner + 本行无 final** 才可 failed；文件被不同 owner 完整/部分/损坏占用都算确定性冲突，active 必须同事务置 0。
- **同 owner 但本行已有 final**（异常/旧 attempt）也不 failed；不得删除/覆盖。
- “完整且等价”对 A 行必须同时满足 bytes/digest/显式 producer/条数/ids/逐条 eventHash；legacy 用 §4.3 内容等价。
- “部分”= 文件存在但 JSON 不完整/字节截断；`corrupt`= 可解析但 digest/hash/结构不符；两者都不覆盖。
- A 行“无 DB row 的孤儿”不可达：A 行自身拥有 `archives.path`，删 row 会先 `ARCHIVE_NOT_FOUND`；ORPHAN 只是 legacy 无 row 场景。

### 3.6 `markPreparedFailed` 硬条件

同一 `BEGIN IMMEDIATE`：

1. 按 `archive_id` 读唯一非 failed 行；已 failed 幂等返回；
2. 必须 `status='prepared'`；`file_written+` 返回 `ARCHIVE_FILE_BAD_STATUS`，不降级；
3. **硬条件**：本行/本 owner 在目标路径（含大小写归一化、同根）没有任何 final；若存在任何 final（完整/部分/损坏），禁止 failed，返回冲突/`ARCHIVE_FILE_TARGET_EXISTS`；
4. 再跑 `assertNoForeignTarget`；只有不同 owner 且本行无 final 才允许；
5. 条件 `UPDATE archives SET status='failed', error=?, updated_at=? WHERE name=? AND status='prepared'`；
6. 同一事务 `UPDATE archive_items SET active=0 WHERE archive_name=?`；
7. `COMMIT`；COMMIT 未知用 `reconcileFailedArchive`（只认 failed+active=0）。

failed 行保留：不删 archives/items/文件；`archive_id` 可复用但 new name/path；不带 id 的 A 重试因 `archivePrepare:423` 排除 failed 生成新 id；C/D 必须排除 failed。

### 3.7 快照读取失败语义

B 只能通过 `archiveReadFile` 取 payload。失败：

| 情况 | B 返回 | DB/文件 | 是否 failed |
| --- | --- | --- | --- |
| 快照缺失（旧 A prepared/file_written） | `ARCHIVE_SNAPSHOT_MISSING` | 保持 prepared；不写文件；`info.backfillCandidate` | 否；A prepare 回填/B repair 回填 |
| 快照损坏/digest 不符/结构错 | `ARCHIVE_SNAPSHOT_INVALID`/`DIGEST_MISMATCH` | 保持 prepared；不写 | 否 |
| 快照 metadata 与 row/items 不一致 | `ARCHIVE_SNAPSHOT_METADATA_MISMATCH` | 保持 prepared；不写 | 否 |
| 快照事件 hash 与 items 不一致 | `ARCHIVE_SNAPSHOT_EVENT_HASH_MISMATCH` | 保持 prepared；不写 | 否 |
| 只读旧库无 snapshot 表 | `ARCHIVE_SNAPSHOT_MIGRATION_REQUIRED` | 保持 prepared；不写 | 否 |
| 快照正常 | 继续 C6–C12 | 正常 | — |

普通 B 路径**禁止** `SELECT ... FROM events`；唯一例外是 B repair 对 `prepared` 缺快照的回填：调用 A 的纯 `buildSnapshot`/`validateSnapshotAgainstArchive`，把事件一次性写成快照，之后 wire 仍从快照构建。

### 3.8 错误契约

所有错误为 `KernelError`（store 等价），字段 `code/stage/info`：

| code | stage | 何时 |
| --- | --- | --- |
| `ARCHIVE_NOT_FOUND` | locate | 无该 archive_id 行 |
| `ARCHIVE_FILE_NOT_A_TASK` | locate | legacy 行，B 不推进 |
| `ARCHIVE_FILE_ID_AMBIGUOUS` | locate | 同 id 多条非 failed |
| `ARCHIVE_FILE_BAD_STATUS` | locate | 状态不允许推进且不可幂等 |
| `ARCHIVE_FILE_FAILED` | locate | 只有 failed |
| `ARCHIVE_FILE_PATH_INVALID`/`NAME_RESERVED`/`PATH_TOO_LONG` | path | 非法/保留/超长 |
| `ARCHIVE_FILE_TARGET_NOT_REGULAR` | target | 目录/symlink/reparse/设备 |
| `ARCHIVE_FILE_TARGET_OWNED` | target | 不同 owner 占用 |
| `ARCHIVE_FILE_TARGET_EXISTS` | target | 同 owner 文件不等价 |
| `ARCHIVE_FILE_PARTIAL` | verify | 部分/截断 |
| `ARCHIVE_FILE_EXISTING_UNREADABLE` | target | 目标不可读，无法判等价 |
| `ARCHIVE_FILE_ORPHAN` | target | legacy 文件无 row，不能收养（A 行不可达） |
| `ARCHIVE_FILE_TEMP_ACTIVE` | repair | temp 有活跃写者/归属不明，不允许删除 |
| `ARCHIVE_FILE_MISSING` | read/verify | 期望文件但缺失 |
| `ARCHIVE_FILE_SOURCE_INVALID` | snapshot | 清单/快照事件不一致（不读 events） |
| `ARCHIVE_FILE_WIRE_INVALID` | encode | canonicalJson/wire 失败 |
| `ARCHIVE_FILE_BUSY` | publish | 文件占用/共享冲突 |
| `ARCHIVE_FILE_IO`/`IO_TIMEOUT` | temp/fsync | I/O/空间/FS 超时 |
| `ARCHIVE_FILE_LOCK_TIMEOUT` | gate | gate 等待超时 |
| `ARCHIVE_FILE_DB_BUSY` | db | BEGIN IMMEDIATE busy |
| `ARCHIVE_FILE_PUBLISH_TIMEOUT` | publish | link/O_EXCL 超时 |
| `ARCHIVE_FILE_VERIFY_FAILED`/`VERIFY_TIMEOUT` | verify | 发布后重读失败/超时 |
| `ARCHIVE_FILE_PUBLISH_UNSUPPORTED` | publish | 无安全 no-clobber |
| `ARCHIVE_FILE_DB_UPDATE_CONFLICT` | db | T3 changes=0 无法解释 |
| `ARCHIVE_FILE_RECONCILE_MISMATCH` | reconcile | DB/字段不一致 |
| `ARCHIVE_FILE_RECONCILE_UNAVAILABLE` | reconcile | 连接中毒/读失败 |
| `ARCHIVE_FILE_TXN_UNKNOWN` | commit | COMMIT 未知且对账不能确认 |
| `ARCHIVE_FILE_FAILED_MARK_FAILED` | failed | 失败事务失败 |
| `ARCHIVE_SNAPSHOT_*` | read/decode | A 契约错误，按 §3.7 透传 |
| `ARCHIVE_NAME_TAKEN` | legacy | legacy 同名不等价 |
| `ARCHIVE_EVENT_CLAIMED` | legacy | 事件被其它 active claim |

`info` 含 `archiveId/name/path/stage/causeCode/expectedDigest/actualDigest/count/idsDigest/status`；不写事件正文。

### 3.9 `file_written` 与 C/D 边界

- B 成功返回 `{status:'file_written', digest, count, idsDigest, path, name, archiveId, already}`。
- C 只认 `file_written` 后建索引；C 必须重验文件 digest，不能只信 B 返回值。
- D 只在 `indexed` 后删热区/置 completed；同一事务。
- B 不释放 active（正常路径）、不写 archive_events、不删 events。
- B 的 `file_written` 不是 completed；对调度器不得宣称完成。

## 4. TA-9、wire 与 legacy 边界

### 4.1 旧 `archiveWrite` 为什么会覆盖

`sqlite-kernel.mjs:355-393`：

1. `:358` 获取 gate；
2. `:362` `file = archiveDir/name.json`；
3. `:363` **无条件** `writeFileSync(file,...)`，不检查存在 → 同名旧文件被覆盖；
4. `:367` 才 `BEGIN IMMEDIATE`；
5. `:369-371` `INSERT archives`；同名冲突回滚；
6. DB 回滚不回滚已覆盖文件；
7. 无 row 但文件存在时 DB 插入成功，旧文件已被替换；
8. `:377-380` `INSERT OR REPLACE` 抢 items/events 归属，放大破坏。

结论：旧“同名”是破坏性覆盖，不是幂等。

### 4.2 A 行新语义

`archiveWriteFile` 只按 `archive_id` 定位；目标已存在按 §3.5 二维表：

| 情形 | 动作/返回 |
| --- | --- |
| 同 id，同 path，完整等价 | 幂等/收养；prepared → T3；file_written+ → `already:true` |
| 同 id，同 path，完整不等价 | `ARCHIVE_FILE_TARGET_EXISTS`；不覆盖；**不 failed** |
| 同 id，partial/corrupt | `ARCHIVE_FILE_PARTIAL`/`VERIFY_FAILED`；不覆盖；**不 failed** |
| 同 id，不同 path | `ARCHIVE_FILE_PATH_CHANGED`/冲突；不改文件；不 failed |
| 不同 id/owner，目标被占 | `ARCHIVE_FILE_TARGET_OWNED`；不覆盖；不同 owner 且本行无 final → failed+active=0 |
| 目标无 row（A 行） | 不可达；若发生 `ARCHIVE_NOT_FOUND`/`ORPHAN`，不覆盖不收养 |

A 行的“等价”必须用 B wire 的 bytes digest + 显式 producer + 条数 + ids + 逐条 eventHash（来源快照），不能用旧文件字节猜测。

### 4.3 wire 契约（显式 producer）

| 契约 | 生成者 | 顶层形状 | 判别 |
| --- | --- | --- | --- |
| `BWireV1` | B `archiveWriteFile` | `{producer:"momobit-archive", wire:"b-archive-v1", version:1, events:[...]}`，events 按 `(at,id)` 排序、字段投影固定、`JSON.stringify + "\n"` | `producer==="momobit-archive" && wire==="b-archive-v1"` |
| `LegacyWire` | legacy `archiveWrite` | 调用者 payload 原样 `JSON.stringify + "\n"`；无 `producer`/`wire`；可无 `version`、无排序、无投影 | 无 `producer` 且无 `wire`（或旧 `version` 但无 producer） |

规则：

- **禁止用 `version` 猜 new/legacy**。`version` 只做附加校验：BWire 必须 1；LegacyWire 可无/有任意旧值，不作为判别。
- 带未知 `producer`/`wire` 的文件既不是 BWire 也不是 LegacyWire → `foreign`；不得收养、不得覆盖。
- 带 `producer:"momobit-archive"` 但不是 `b-archive-v1` → foreign/unsupported。
- legacy 不得把 BWire 当 LegacyWire 收养；A 行不得把 LegacyWire 当 BWire。
- B 构建 wire 只从 `archiveReadFile` 的 `events[]`，不读当前 `events`；快照顺序已是 `(at,id)`，B 仍校验严格递增。
- `eventHash` 对快照 event 计算（`hash.mjs:74-87`）；`idsDigest` 用 `hash.mjs:117-119`；payload digest 用 `sha256Buffer`（字节，`hash.mjs:64-66`）。

### 4.4 legacy `archiveWrite` 的受限兼容

`archiveWrite(name, payload)` 只做**文件安全与兼容**：

| 情形 | 行为 |
| --- | --- |
| 无 row、无文件 | 写 LegacyWire 到新根（no-clobber）；同一事务插 `archives(status='file_written', digest, count, archive_id=NULL)` + `archive_items(active=1)`；**不写 archive_events、不删 events、不置 completed**；返回 `{status:'file_written'}` |
| 无 row、文件存在且 LegacyWire 内容等价 | 一次性收养：插 row + items；不重写文件；返回 `{adopted:true,status:'file_written'}` |
| 无 row、文件不等价/foreign | `ARCHIVE_FILE_ORPHAN`/`ARCHIVE_NAME_TAKEN`；不覆盖、不删、不收养 |
| 有 legacy completed row、文件等价 | 幂等返回 `completed`；若 `active=1`，同一事务释放 `active=0`；不写 archive_events、不删 events |
| 有 legacy completed row、文件不等价 | `ARCHIVE_NAME_TAKEN`；不覆盖 |
| 有 prepared/file_written/indexed row | `ARCHIVE_NAME_TAKEN`；不推进、不覆盖 |
| 有 A 行（archive_id 非空）同名 | `ARCHIVE_NAME_TAKEN`；legacy 不碰 A 行 |
| 文件写成功、DB 事务失败 | 仅当文件由本次调用 `O_EXCL`/`link` 创建、无 DB row 时可删自己的文件；A 行不删 |
| 文件写成功、DB COMMIT 未知 | 只认 `file_written`（legacy 新语义）或旧 `completed` + digest/count；不得把 prepared 当 completed |
| 硬杀在文件后、DB 前 | 留下无 row 的 LegacyWire final；同内容可收养；不同内容冲突；不自动删 |

legacy 额外规则：

- 现行 `archiveWrite` 已在 `sqlite-kernel.mjs:358` 显式 `gate.acquire`；问题不是“没有门控”，而是**门控横跨文件写与 DB 事务**（`:359-390`）。B 保留 gate，但把文件写入移出锁/缩短锁内时间；不得绕过。
- `archive_items` 用普通 `INSERT`，冲突 `ARCHIVE_EVENT_CLAIMED`/`ARCHIVE_NAME_TAKEN`；禁止 `INSERT OR REPLACE`。
- item hash 用 `eventHash`，不再用 `sha256(JSON.stringify(ev))`。
- 路径：相对写新根；绝对不新写；旧文件只读。
- **不写 `archive_events`、不删 `events`、不置 `indexed/completed`**；C/D 的完成职责不得塞进 legacy。

### 4.5 legacy `completed` 语义与调用方兼容

- **旧 completed 行**：只作为历史记录；同内容调用幂等返回 `completed`，可释放历史 `active` 泄漏；不改 events/archive_events。
- **新 legacy 调用**：最多 `file_written`，绝不 completed。调用方若原先依赖 `{status:'completed'}`，必须改为把 `file_written` 交给 C/D，或迁移到 A `archivePrepare` + B `archiveWriteFile`。这是 B 的 breaking change，必须在发布说明中列出。
- 旧 `completed` 行不因新调用降级；`archiveWrite` 不更新其 `digest/count`。
- C/D 是否处理 `archive_id IS NULL` 的 `file_written` 行：C/D 负责人决定；B 不代行，也不把 legacy 行伪装成 A 行。若 C/D 不处理，legacy 新调用只能停在 file_written，等待 P3/迁移。

### 4.6 旧文件无 DB 行的孤儿

来源：旧 `archiveWrite` 在 `writeFileSync` 后、COMMIT 前 hard kill（`:362-367`）；或 DB 回滚后文件未删。

- **不自动删除**任何孤儿 final；无法证明归属。
- A 行：目标存在但无 row **不可达**（A 行自身拥有 path）；若因手工删行出现，`ARCHIVE_NOT_FOUND`，不覆盖。
- legacy：仅当文件是 LegacyWire、内容等价、无 active claim 时一次性收养；否则 `ARCHIVE_FILE_ORPHAN`。
- repair 只报告；不删除、不收养；清理需显式运维，先备份。

## 5. 文件发布协议

### 5.1 temp 文件

- 根准备：阶段 B `mkdirSync(newRoot,{recursive:true})`；失败 `ARCHIVE_FILE_IO`/`BUSY`；不创建旧根。
- 位置：final 同目录（同卷）；`newRoot`。
- 名字：`.<finalBase>.tmp.a<archive_id8>.t<attemptId>.<pid>.<nonce>`；`archive_id8` 为 archive_id 前 8 位（legacy 用 `l<nameHash8>`）；`attemptId` 为每次调用随机 `randomBytes(8).hex`；总长受 §2.4。
- 打开：`openSync(temp,'wx',0o600)`；`EEXIST` 换 nonce（最多 3 次）；不覆盖别人 temp。
- 写入：循环 `writeSync` 处理 `EINTR`/短写；`fsyncSync`；关闭。
- 清理：发布成功后 `unlink(temp)`；失败只删**本次调用创建**的 temp；不删无法识别归属的 temp。

### 5.2 no-clobber 发布

主路径（支持 hard link）：

1. `linkSync(temp, final)`；成功即同 inode 完整文件；
2. `unlink(temp)`；目录 fsync best-effort（Windows 不支持目录 fsync 时忽略）；
3. `EEXIST` → 目标已存在，走 §3.5；
4. `EPERM/EACCES/EBUSY` → 暂时性 `ARCHIVE_FILE_BUSY`；
5. `ENOTSUP/EMLINK/EOPNOTSUPP` → fallback；
6. `EXDEV` → 配置错误 `PUBLISH_UNSUPPORTED`。

Fallback（无 hard link）：

1. **不 rename 覆盖**；
2. 阶段 B 用 `openSync(final,'wx',0o600)` 直接创建；`wx` 是 no-clobber；
3. 写入/fsync/close；失败**不删**已出现的 final（可能 partial），返回 IO/VERIFY，由 repair 判；
4. 阶段 C 重读/T3；崩溃可能留下 partial final；DB 仍 prepared，repair 报 partial，不覆盖。

为什么不能直接 rename 覆盖：

- Windows `MoveFileEx`/`rename` 覆盖、共享锁、杀毒/索引器占用不可靠；覆盖已存在目标不是“只覆盖自己的占位”的 OS 保证；
- 先 `O_EXCL` 占位再 rename，其他进程仍可在 rename 前删除/替换；lstat/inode 校验与 rename 间有 TOCTOU；
- 覆盖旧归档不可恢复，违反 R5；
- 因此只用 `link`/`O_EXCL`，两者都不覆盖已有文件。

### 5.3 Windows 错误矩阵

| 错误 | 含义 | 分类 | 动作 |
| --- | --- | --- | --- |
| `EEXIST` | 目标/temp 已存在 | 目标冲突/换 nonce | §3.5；temp 重试 |
| `EPERM` | 共享冲突/权限/reparse | 共享暂时性；reparse 确定性 | lstat 后 `BUSY`/`TARGET_NOT_REGULAR` |
| `EACCES` | 权限/只读 | 暂时性 | `BUSY`，保留 prepared |
| `EBUSY` | 文件占用 | 暂时性 | `BUSY` |
| `ENOTSUP`/`EMLINK` | 不支持 hard link | fallback | `O_EXCL` final |
| `EXDEV` | 跨卷 | 配置错误 | `PUBLISH_UNSUPPORTED` |
| `ENAMETOOLONG` | 路径超长 | 确定性 | `PATH_TOO_LONG` |
| `EISDIR`/`ENOTDIR` | 目录/路径段错 | 确定性 | `TARGET_NOT_REGULAR`/`PATH_INVALID` |
| `EIO`/`ENOSPC`/`EDQUOT` | I/O/空间 | 暂时性 | `IO`，保留 prepared |

Windows `TerminateProcess` 不给清理机会；temp/partial final/句柄由 OS 释放；重启协议必须假设残留（§6）。

### 5.4 发布后重读与验证

发布成功后阶段 C 重读 **final**（不是 temp）：

1. `lstat` 普通文件，大小 = 预期字节数；
2. 读全量 bytes，`sha256Buffer(bytes) === expectedDigest`；
3. UTF-8 + `JSON.parse`；失败 `VERIFY_FAILED`；
4. 显式 `producer==='momobit-archive' && wire==='b-archive-v1'`；`version=1`；`events` 数组；
5. 条数 = `expected_count`；id 集合 = 快照/items；无重复/缺失/多余；
6. 逐条 `eventHash(event) === 快照 eventHash`；
7. `idsDigest(ids) === archives.ids_digest`；
8. `from_at/to_at`（若有）与 min/max 一致，不作为 B 写入依据。

任一失败：本 attempt 文件保留、清 temp、保持 prepared、返回 `VERIFY_FAILED`/`PARTIAL`；不 failed。`fileDigest` 必须对字节哈希，禁止 utf8 再哈希（`hash.mjs:59-71`）。

### 5.5 与 SQLite 事务的最终一致性

文件与 COMMIT 无法原子：

1. 文件先完整发布 + fsync；
2. DB 事务 T3；
3. COMMIT；
4. 未知 → `reconcileArchiveFile`；
5. 未提交（absent）→ prepared + 合法文件 → 收养/T3；不重写；
6. 已提交（committed）→ file_written；重复调用幂等；
7. 已提交但 mismatch → 冲突，不覆盖、不 failed；
8. 发布后 DB 确定性失败（仅限不同 owner/本行无 final）→ failed；同 owner 有 final 不 failed；
9. 崩溃 → §6；不假设“回滚文件”，文件是不可变对象。

不变量：**A 行 final 一旦创建，不因 DB/校验失败删除**；删除只允许 temp，或 legacy 本次调用创建、无 DB row、同一调用可证明归属的文件。repair 永不删 final。

### 5.6 锁、deadline 与预算

B 不引入跨进程文件锁。串行化原语：SQLite `ConnectionGate` + `BEGIN IMMEDIATE`（`sqlite-kernel.mjs:54-88`）；文件层由 `link`/`O_EXCL` no-clobber 仲裁。Windows 文件锁/网络盘/进程死亡释放不可靠，第二把锁会制造死锁面。

**FS 与 DB 使用独立预算**，没有单一 30000ms 总预算：

| 预算 | 阶段 | 上限 | 超时 |
| --- | --- | --- | --- |
| FS-temp | mkdir/open/write/fsync/close temp | 20000ms（单次 fsync 15000ms） | `ARCHIVE_FILE_IO_TIMEOUT` |
| FS-publish | link/O_EXCL | 5000ms | `ARCHIVE_FILE_PUBLISH_TIMEOUT` |
| FS-verify | 重读 final + 校验 | 10000ms | `ARCHIVE_FILE_VERIFY_TIMEOUT` |
| FS-total | temp+publish+verify | 45000ms（各项独立上限，不互相抵扣） | 按阶段 code |
| DB-gate | 等待 ConnectionGate | 5000ms | `ARCHIVE_FILE_LOCK_TIMEOUT` |
| DB-begin | `BEGIN IMMEDIATE` | 5000ms | `ARCHIVE_FILE_DB_BUSY` |
| DB-update | T3 | 5000ms | `ARCHIVE_FILE_DB_BUSY` |
| DB-commit | COMMIT / reconcile | 5000ms | `TXN_UNKNOWN`/`RECONCILE_UNAVAILABLE` |
| DB-total | gate+begin+update+commit | 20000ms | 按阶段 code |
| cleanup | 删除 temp/占位 | 2000ms | 只记录，不改主结果 |

- `archiveWriteFile` 总 worst-case ≤ FS-total 45s + DB-total 20s；没有“总 30s”与之矛盾。若调用方传 `deadline`（测试/上层），每阶段取 `min(阶段上限, remaining)`；总 deadline 只作为额外上界，不得让阶段上限之和超过它而不报错。
- 慢 fsync：FS-temp 超时 → 删自己的 temp、prepared、`IO_TIMEOUT`；不持有 gate，不阻塞无关 DB 写者。
- 慢 verify：final 已发布，超时 → 保留 final、prepared、`VERIFY_TIMEOUT`；不 failed；repair 处理。
- 发布超时：final 可能出现 → 不删、不 failed；prepared + 文件；下一次收养/repair。
- COMMIT 超时：一律 COMMIT UNKNOWN → 内部 reconcile；不得猜成功/失败。
- DB busy 与 gate deadline 分别计时，不互相抵扣；清理失败只记录。
- `archiveReadFile` 自己获取同一 gate；B 不得在持有 gate 时调用（非重入）；先释放，快照不可变，阶段 C 再重读 row。

崩溃后锁语义：OS 释放句柄；SQLite 回滚未提交；无文件锁需恢复；残留 temp/partial final 按 §6/§7；不用锁文件/PID 推断所有权。

### 5.7 temp 所有权与 repair 清理

- 每个 writer 只拥有**本次调用**以 `wx` 创建、名字含本次 `attemptId` 的 temp；不得删除别人的 temp。
- 名字含 `archive_id8` 与 `attemptId`，供 inspect/repair 识别，但**名字不是所有权证明**。
- `repairArchives` 默认**不删除任何 temp**，只报告 `{path,archiveId,attempt,ageMs,size}`；避免删除活跃写者。
- 独立 `archiveCleanupStaleTemps({olderThanMs=86400000})` 才能删；条件：age > 24h、名字匹配、目标 row 是 prepared、无 final；删除前再 `lstat`/核对；失败只报告。
- 活跃写者期限：temp age < 2×FS-total（90s）视为活跃，永不删；即使 cleanup 也只删 >24h。
- 崩溃后 temp 可留在磁盘；不阻塞 prepared 重试（新 attempt 用新 temp 名）。

## 6. 崩溃恢复矩阵

### 6.1 崩溃点与判断

| 崩溃点 | DB | 文件 | 重启判断 | 允许 | 禁止 |
| --- | --- | --- | --- | --- | --- |
| CP1 写文件前 | prepared，digest NULL | 无 final，可能旧 temp | 无本 attempt 产物 | 重试 | 删 prepared/置 failed |
| CP2 temp 写入中 | prepared | 部分 temp | temp 不可信 | 删自己的 temp；重试 | 发布 partial temp/删 final |
| CP3 temp 完成、发布前 | prepared | 完整 temp，无 final | temp 仍不可信 | 删自己的 temp；重试 | 把 temp 当 final/rename 覆盖 |
| CP4 发布后、DB 更新前 | prepared | 完整 final | 合法文件 + prepared | 收养/T3 → file_written | 重写/置 failed/删文件 |
| CP5 UPDATE 后、COMMIT 前 | prepared（回滚） | 完整 final | 同 CP4 | 收养/T3 | 认为已提交/重复发布 |
| CP6 COMMIT 未知 | prepared 或 file_written | 完整 final | `reconcileArchiveFile` 四态 | committed 幂等；absent 重试 T3；mismatch/unavailable 冲突 | 只看 prepared/文件判成功 |
| CP7 COMMIT 成功后、清理前 | file_written+ | 完整 final + 可能 temp | 已提交 | 幂等；清 temp | 回滚状态/重写 |
| CP8 发布后 DB 失败 | prepared | 完整 final | 同 owner 有 final | 保留文件，返回冲突；repair 收养 | 删文件/置 failed/无条件收养 |
| CP9 置 failed 事务中崩溃 | prepared 或 failed | 无本 attempt final | 查 failed+active | 已 failed 幂等；prepared 重做失败事务 | 把 failed 当成功/删文件 |
| CP10 legacy 文件后、DB 前 kill | 无 row | 孤儿 final | 内容等价才收养 | 同内容收养；不同冲突 | 自动删/覆盖 |
| CP11 legacy COMMIT 未知 | 可能 file_written/旧 completed | 孤儿/最终 | 只认 file_written/旧 completed 或等价收养 | 对账/幂等 | 把 prepared 当 completed |

### 6.2 重启后三类结论

**可自动完成**：prepared + 合法 final（CP4/5/6-absent/8）→ 收养/T3；file_written+ 字段一致 → 幂等；COMMIT 已提交 → reconcile confirmed；自己的 temp → 清理；failed+active=0 → 幂等 failed。

**必须保留 prepared**：无 final；partial/完整 temp 未发布；目标暂时占用；IO 超时/ENOSPC；发布后校验失败；COMMIT 未知 reconcile 不能确认；目标归属不明但未分类。

**必须报冲突、不得自动改**：同 id final 不匹配（partial/corrupt/foreign）；file_written/indexed 缺/坏文件；同 id 多条非 failed；不同 owner 占用；DB/digest/count/ids 不一致；legacy 被要求推进/完成；任何删除/覆盖旧文件场景。

### 6.3 禁止规则

- 禁止静默覆盖任何已存在 final；
- 禁止静默删除 A 行 final；legacy 只删本 attempt 验证失败、无 row、可证明归属的文件；
- 禁止删除 prepared/items“修复”；
- 禁止 prepared 当 committed、file_written 当 completed；
- 禁止 repair 代 C/D 建索引/删热区；
- 禁止 `INSERT OR REPLACE` 改 archive_events 归属；
- 禁止未确认归属时把 temp/placeholder 发布为 final；
- 禁止用 `version` 猜 wire 类型。

## 7. `repairArchives` 规则

### 7.1 总原则

`repairArchives` 是观察/收养器，不是第二个归档器：

- 只处理 A 行（`archive_id IS NOT NULL`）的 `prepared/file_written/indexed`；
- A 行最多推进到 `file_written`；不调用 `indexArchive`/`completeArchive`；
- legacy 行只读：不推进、不完成、不删热区、不删文件；
- 不删除 prepared 无文件行；不删除任何 final；
- 所有状态变更条件 UPDATE + 同一事务；失败进 conflicts/errors；
- 与 `archiveRead`/`archiveInspect` 职责分开。

### 7.2 A 行规则

| 初始 | 文件 | 动作 | 结果 |
| --- | --- | --- | --- |
| prepared | 快照缺失、无 final/temp | A prepare 回填；B repair 可调 A 纯 builder 从 events 一次性回填；失败报告 | `snapshot-backfilled` 或 `snapshot-conflict`；不 failed |
| prepared | 快照缺失、有合法 final | 先 `backfillFromFile`（已验证文件），再走本表“合法 final” | `recovered`；快照/状态同事务 |
| prepared | 快照损坏/不一致 | 保留 prepared；报告 conflict；不覆盖、不 failed | `conflicts: snapshot-invalid` |
| prepared | 无 final、无 temp | 保留 | `stillPending: awaiting-file` |
| prepared | temp（任意） | 只报告；默认不删 | `temp-reported`；不发布 |
| prepared | 合法 final（快照+wire+digest/count/ids/hash 全等） | 全局归属检查 → T3 | `recovered: prepared+file → file_written` |
| prepared | final partial/corrupt/不等价 | 冲突；保留 prepared | `conflicts: file-mismatch`；不 failed |
| prepared | 目标非普通/逃逸/保留名 | 冲突；保留 prepared | `conflicts: target-invalid` |
| file_written | 快照缺失、final 合法 | `backfillFromFile`；状态不变 | `snapshot-backfilled`；不推进 |
| file_written | final 合法 | 只验证 | `verified`；不推进 |
| file_written | 缺/坏/digest 不符 | 冲突；保持 | `conflicts: file-lost/corrupt` |
| indexed | 任意 | 只读报告 | 不改 |
| completed | 任意（含无快照） | 跳过 | 不读不删不回填 |
| failed | 任意 | 跳过；若 active=1 只释放 active | `stillPending: failed` |

`file_written` 缺/坏不自动 failed：B 已发布验证过，之后丢失/损坏可能外部原因；自动 failed 会释放 claim、让 A 重试，但旧 row/路径仍可能被 C/D 引用。保留证据报冲突。

### 7.3 legacy 行规则

| 初始 | 动作 | 结果 |
| --- | --- | --- |
| prepared，无文件 | 保留；报告 | `legacy: awaiting-file`；绝不删除（修正 `store.mjs:537-544`） |
| prepared，有文件 | 只读检查存在/可解析 | `legacy: file-present`；不 markFileWritten |
| file_written | 只读 | 报告；不推进 |
| indexed | 只读 | 不完成 |
| completed | 跳过/只读 | 不删不改 |
| failed | 跳过 | 不删 |

legacy “一次性完成”只发生在 `archiveWrite` 自己的受限事务里（且新调用只到 file_written）；repair 永不代完成。

### 7.4 全局路径归属检查（T3 前）

`assertNoForeignTarget` 在 T3 前必须扫描**全表** `archives`（跨 fp、含 failed、含 legacy），不能只看当前 row：

1. 目标候选：A `[newRoot/path]`；legacy 相对 `[newRoot/path, oldRoot/path]`；绝对 `[path]`；
2. 每个候选做 `resolve` + Windows `toLowerCase()`，与所有 row 的 path 归一化比较；
3. 若匹配到不同 `ownerKey` 且非“纯 failed 死行” → `ARCHIVE_FILE_TARGET_OWNED`，不收养；
4. 若匹配到同 owner 的 final → 允许收养，但必须同 id/path 等价；
5. 若多个 row 指向同一文件（跨 fp）→ 报 conflict；绝不把同一文件给两个 archive_id；
6. 检查与 T3 同一 `BEGIN IMMEDIATE`；T3 条件 UPDATE 失败则重读归因。

### 7.5 修复动作与 DB 状态

- `prepared + 合法 final`：确认 `archive_items.active=1` 且 claim 属于本 name；验证 `archiveReadFile` 快照 + final（显式 producer/digest/count/ids/hash）；全局归属；T3 `UPDATE ... WHERE status='prepared' AND digest IS NULL`；changes=0 重读，已 file_written+ 且一致则幂等，否则 conflict；不释放 active、不写 archive_events、不删 events。
- 快照缺失的回填：`prepared` 无文件 → A 纯 builder 从 events 回填（唯一例外）；`prepared/file_written` 有合法 final → `backfillFromFile`（不读 events）；写在独立短事务，失败回滚；不改变 archives.status（除非随后 T3）；`completed` 永不回填。
- `prepared + temp`：只报告；删除仅由独立 cleanup（§5.7）。
- `prepared + 无文件`：`stillPending`，不 failed。
- `failed`：若 active=1，同一事务 `UPDATE archive_items SET active=0`；不改 archives 其他字段；不删。
- 所有写入 gate + `BEGIN IMMEDIATE`；单个任务失败不中断其它任务；返回 `{recovered,stillPending,conflicts,errors,legacy}`，每项含 `name/archiveId/status/action/code/message`。
- `error` 只在置 failed 时写；repair 不因暂时性错误置 failed。

### 7.6 与 `archiveRead`/`archiveInspect` 的边界

| API | 允许 | 禁止 |
| --- | --- | --- |
| `archiveWriteFile` | 读 row/items/snapshot；发布/T3；确定性 failed | 读 events；写 archive_events；删热区；C/D |
| `repairArchives` | 读/验证；T3 到 file_written；failed 释放 active；报告 temp | 删 prepared/final；index/complete；legacy 推进；删 temp |
| `archiveRead`（A-05） | 读 row；解析路径；读 final；验 digest；返回 payload | 改状态/文件；读快照替代文件；清 temp |
| `archiveReadFile`（A） | 只读 snapshot；校验 metadata/items；返回 events | 读 events；写/回填；写文件 |
| `archiveInspect` | 读 row；报告 status/path/legacy/targetKind/temp/final/digestMatch | 改状态/文件；清理；修复 |
| `archiveWrite` legacy | 文件 no-clobber；file_written；旧 completed 幂等；active 释放 | 写 archive_events；删 events；completed 新调用；覆盖 |

`archiveInspect` 的 `targetKind`：`absent/regular/directory/symlink/reparse/other`；`finalExists`、`tempFiles[]`、`legacy`、`legacyShadowed`、`caseCollision`、`digestMatch`（false/null）；只读。

## 8. 幂等与并发

### 8.1 同一 `archive_id` 重复执行

| 当前 | 第二次行为 | 返回 |
| --- | --- | --- |
| prepared，无 final | 正常执行 | `file_written` |
| prepared，合法 final | 收养 + T3，不重写 | `file_written, recovered:true` |
| prepared，partial/corrupt | 冲突；**不 failed** | `PARTIAL`/`VERIFY_FAILED` |
| file_written，一致 | 幂等 | `{status:'file_written',already:true}` |
| file_written，缺/坏 | 冲突 | `MISSING`/`VERIFY_FAILED` |
| indexed/completed，一致 | 只读幂等 | 当前状态 `already:true` |
| failed | 终态 | `ARCHIVE_FILE_FAILED` |
| 多条非 failed | 冲突 | `ID_AMBIGUOUS` |

幂等返回含 `digest/count/idsDigest/path/name`；不能从“成功”推断 C/D 完成。

### 8.2 同 `archive_id` 并发 + fallback partial

场景：两进程同 id，fallback 无 hard link，P1 `O_EXCL` 直接写 final 到一半（partial 可见），P2 进入阶段 C。

| 步骤 | P1 | P2 |
| --- | --- | --- |
| 初始 | prepared | prepared |
| P1 写 partial final | final 存在、JSON 不完整 | — |
| P2 预检 | — | 同 owner final 存在但 partial → `FILE_PARTIAL`；**不 failed**、active 1 |
| P1 完成/fsync/T3 | T3 changes=1；file_written | — |
| P2 重试 | — | 读 row 已 file_written；重读 final 完整等价 → 幂等；不重写 |
| 若 P1 在 T3 前被杀 | prepared+partial | P2 保留 prepared+partial；repair 冲突；**不 failed** |
| 若 P1 在 T3 后被杀 | file_written | P2 幂等；一个文件/一个终态 |

要求：两进程 barrier（P1 `mid-final` ready；P2 等 ready 后启动）；断言只有一个 final、一个 file_written、无 failed、无孤儿 row；P2 不得删除/覆盖 partial。

### 8.3 不同 `archive_id`/owner 抢同一目标

- DB：同 fp `ux_archives_fp_path`；跨 fp 由 `assertNoForeignTarget`；
- 文件：`link`/`O_EXCL` 只有一个成功，另一个 `EEXIST`；
- 失败方：不同 owner 且本行无 final → 确定性 `TARGET_OWNED` + failed + active=0；不得收养/删对方文件；
- 同内容也不共享；不同 id 一律冲突；
- 大小写变体归一化后同目标；`inspect` 报 `caseCollision`；
- 两个都 prepared 的 case-alias：gate 内串行；先到者发布，后到者预检见 owner；若先到者最终 failed 死行，后到者可发布；最终恰好一个 file_written。

### 8.4 两个进程/事务分工

| 原语 | 作用 |
| --- | --- |
| `ConnectionGate` | 进程内连接互斥/事务栅栏；不跨进程 |
| `BEGIN IMMEDIATE` + busy_timeout | 跨进程 DB 写互斥；只覆盖阶段 C |
| `archives.name` PK / `ux_archives_fp_path` / `ux_archive_items_claim` | 身份/路径/claim |
| `link`/`O_EXCL` | 跨进程 no-clobber 最终仲裁 |
| 文件锁 | **不使用**；目标锁会引入死锁/孤儿锁 |

### 8.5 failed 重试与 A 指纹

- 不带 `archiveId`：A 排除 failed（`archivePrepare:423`）→ 新 id/name/path；旧 failed 保留；
- 带 `archiveId`：A 复用 id，生成新 name/path（`:454-473`）；B 只取非 failed 唯一行；
- 旧 failed path 仍占 `ux_archives_fp_path`；新 attempt 新 path；
- 若未来 A 允许复用 failed name/path，B 的全局预检/唯一索引会拒绝；另立设计。

## 9. API/实现改动清单（不写代码）

### 9.1 A 侧（B 的前置，不在本轮实现）

| 项 | 内容 |
| --- | --- |
| `archive_snapshots` | A 快照设计 §3.2；与 prepare 同事务；不可变触发器 |
| `archiveReadFile` | A 快照设计 §8.2；只读快照、不读 events；共享 `ConnectionGate` |
| `archivePrepare` | 插快照；recovered 校验/回填；旧 file 行由 B repair 回填 |
| `archiveRead` | **不改**；A-05 行为保留 |

### 9.2 内核 `sqlite-kernel.mjs`

| 项 | 改动 |
| --- | --- |
| `archiveDir` | `:98` 旧根 → `archiveRootFor(dbPath)` 新根；`legacyArchiveDir` 保留旧根；`:99` mkdir 新根 |
| `meta()` | `archiveDir=newRoot`、`legacyArchiveDir=oldRoot`；A-25 断言 B 实现时更新 |
| `archiveWriteFile` | 新增；签名 `async ({archiveId, deadline})`；只处理 A 行；返回 §8.1 |
| `reconcileArchiveFile` | 新增只读；内部调用；返回 committed/absent/mismatch/unavailable/failed |
| `commitArchiveFileOrUnknown` | 新增；COMMIT 未知专用；不复用 prepare 语义 |
| `archiveWrite` | 重写 legacy 受限语义；显式 gate；no-clobber；普通 INSERT；不写 C/D 表 |
| `archiveRead` | 保留 A-05；仅统一路径解析（新根/legacy 回退/绝对），不改文件+digest 语义 |
| `archiveInspect` | 报告 legacy/targetKind/tempFiles/digestMatch；不清理 |
| `markPreparedFailed` | 新增内部；同事务 failed+active=0；硬条件 §3.6 |
| `reconcileFailedArchive` | 新增内部；只认 failed+active=0 |
| `assertNoForeignTarget` | 新增内部；跨 fp/根/大小写；全表 |
| `testHooks` | `createSqliteKernel(opts)` 新增受控 hook 契约；生产关闭 |

### 9.3 store `store.mjs`

| 项 | 改动 |
| --- | --- |
| `archivePathFor`（`:125-129`） | 绝对原样；A 相对新根；legacy 新→旧；不拼绝对 |
| `readArchivePayload`（`:131-151`） | 统一解析；返回 bytes/digest/payload/path/legacy；不读 prepared digest |
| `verifyArchive`（`:154-176`） | prepared 不允许 `requireDigest`；file_written+ 校验 digest/count/ids |
| `repairArchives`（`:531-584`） | 重写：A 只到 file_written；legacy 只读；不删 prepared；不 index/complete；不删 temp；全局归属；failed 释放 active |
| `openStore`（`:104-107`） | 新根；新增 `legacyArchivesDir`；`archivesDir` 不再当 legacy 根 |
| 其它 store API | 不碰 |

### 9.4 helper 与测试文件（未来实现）

| 文件 | 内容 |
| --- | --- |
| `init.mjs` | `archiveRootFor`/`archiveAbsPath`/`archiveRelPath` 格式不变；新增 `legacyArchiveRootFor`/`isSafeArchiveName`/`resolveArchiveAbsPath` |
| `archive-wire.mjs`（建议） | `BWireV1`/`LegacyWire` 显式 producer、`projectEvents`、`wireDigest`、`legacyContentEquivalent`；只依赖 `hash.mjs` |
| `hash.mjs` | 不改算法；字节级 `sha256Buffer`/`fileDigest` |
| `archive-b.test.mjs` | 测试合同 §10 |
| `archive-b-fixture.mjs`/`archive-b-child.mjs` | fixture/真实子进程 |

### 9.5 明确不碰

- 不改 `schema.sql`/不新增列/唯一索引；
- 不改 `migrate.mjs` 默认根（P3）；
- 不改 A `archivePrepare`/`archiveRead` 语义（快照由 A 设计前置）；
- 不改 C/D、life-archive、port、调度器、生产目录、`plugins-src`；
- 不合并、不部署、不恢复桃桃、不启动 B 代码。

## 10. 可执行测试合同

### 10.1 harness 与 `createSqliteKernel(opts)` hook 契约

未来实现必须提供：

- `whale/tests/archive-b.test.mjs`
- `whale/tests/helpers/archive-b-fixture.mjs`：`makeTempDb()`（空格/中文路径变体）、`seedEvents`、`prepareArchive`、`readRow/readItems/readSnapshot`、`listFiles/fileBytes/fileDigest`、`assertRow/assertFiles`；
- `whale/tests/helpers/archive-b-child.mjs`：CLI `--db --archive-id --mode write|legacy|repair --hook <point> --ready <file> --exit <file> --timeout <ms>`；启动后执行，ready 文件写后 `fsync`；默认等父进程 kill；`--self-kill` 在 hook 后自杀；
- `createSqliteKernel(opts)` 扩展（设计契约，不实现）：

```js
createSqliteKernel({
  dir, fp, clock,
  testHooks: {           // 仅测试；生产必须不可达
    beforeTemp, midTemp, tempReady, afterPublish, midFinal,
    afterUpdate, beforeCommit, afterCommit, commitUnknown,
    slowFsync, slowVerify, dbFail
  },
  allowTestHooks: true   // 必须同时满足 DSH_TEST=1 且 NODE_ENV!=='production'
})
```

生产门控：

- `testHooks` 只在 `process.env.DSH_TEST === '1'` 且 `process.env.NODE_ENV !== 'production'` 且 `opts.allowTestHooks === true` 时生效；否则 `KERNEL_OPTIONS`/忽略，绝不进入生产路径。
- hook 只能由测试 fixture 传入；生产 port 不暴露；hook 抛错不得被包装成普通成功。
- hook 点：`before-temp`（CP1）、`mid-temp`（CP2）、`temp-ready`（CP3）、`after-publish`（CP4）、`mid-final`（fallback partial）、`after-update`（CP5）、`before-commit`（unknown absent）、`after-commit`（committed unknown）、`commit-unknown`（真实 COMMIT 后注入未知）、`slow-fsync`、`slow-verify`、`db-fail`。
- **COMMIT UNKNOWN 必须由 `archiveWriteFile` 内部触发 reconcile**：hook 执行真实 `COMMIT` 后抛出 `TXN_UNKNOWN`，或执行真实失败 `COMMIT` 抛错；测试只调用 `archiveWriteFile`，不得父进程手工调 `reconcileArchiveFile` 代替。
- 四态测试：
  - committed：hook 真实 COMMIT 成功后抛 unknown；内部 reconcile 见 file_written 全等；
  - absent：hook 在 COMMIT 前抛错/真实 COMMIT 失败；事务回滚；reconcile 见 prepared；
  - mismatch：hook 真实 COMMIT 后、reconcile 前改 `archives.digest`（测试注入），reconcile 见不一致；
  - unavailable：hook 真实 COMMIT 后关闭/毒化连接，reconcile 读失败。

### 10.2 测试矩阵（每项固定字段）

字段：**初始 DB / 初始文件 / 操作 / 故障注入 / ready/exit / 预期 DB / 预期文件 / 断言**。无故障写“无”；无文件写“无 final/temp”；kill 测试必须 `exitCode===null` 且 hook 标志文件存在。为控制篇幅，下面每条至少写初始/操作/预期三项；未单列“故障/ready/exit”的即无故障、父进程同步返回 0；E 组（崩溃）每条必须单列 hook、ready 信号与 kill 方式，不得省略。

#### A. 正常、快照与 wire

**TB-01 正常 A 行：快照 → 文件**
- 初始 DB：A prepared + snapshot（2 事件），items active=1。
- 初始文件：无。
- 操作：`archiveWriteFile(id)`。
- 故障：无；同步返回 0。
- 预期 DB：file_written；digest=文件字节；count=2；ids_digest 不变；active=1；archive_events=0；events=2。
- 预期文件：`newRoot/<name>.json`；显式 BWire；无 temp。
- 断言：C1–C12；`events` 未被读；快照顺序；逐条 hash；digest 字节。

**TB-02 events UPDATE 后仍写快照原值**
- 初始：prepared+snapshot；`UPDATE events SET text='changed'`。
- 文件：无。
- 操作：write。
- 故障/exit：无。
- 预期 DB：file_written；digest 按快照原值；events 仍是 changed。
- 文件：wire 的 text 是 prepare 时值，非 changed。
- 断言：B 不读 events；wire 与 A 快照一致；SQL 代理断言无 `FROM events`。

**TB-03 events DELETE 后仍写快照原值**
- 初始：prepared+snapshot；删一条热区 event。
- 操作：write。
- 预期：成功 file_written；文件含被删事件；events 仍缺。
- 断言：不因 events 缺失失败；快照唯一来源。

**TB-04 快照缺失/损坏**
- 初始：A prepared，删 snapshot（或改 payload/digest）。
- 文件：无。
- 操作：write。
- 预期 DB：prepared，digest NULL，active=1；**不 failed**。
- 文件：无。
- 断言：`ARCHIVE_SNAPSHOT_MISSING`/`INVALID`/`DIGEST_MISMATCH`；不读 events；repair 可回填。

**TB-05 独立 golden bytes**
- 初始：prepared+snapshot，固定 2 事件。
- 操作：write。
- 预期：文件字节等于 fixture 中**手写**的 golden BWire 字节。
- 断言：不调用实现 `BWireV1` 生成期望；golden SHA 固定；producer/wire/排序/投影。

#### B. TA-9、wire、legacy

**TB-06 同 id 完整等价幂等**
- 初始：file_written 一致；文件完整。
- 操作：write。
- 预期：DB 不变；`already:true`；文件字节/mtime 不变；无 temp。
- 断言：不重写；digest/count/ids 全等。

**TB-07 同 id 完整不等价：不 failed**
- 初始：prepared；同 id final 完整但内容不同。
- 操作：write。
- 预期 DB：prepared，digest NULL，active=1；`TARGET_EXISTS`；不 failed。
- 文件：不变。
- 断言：`markPreparedFailed` 不执行；同 owner final 硬条件。

**TB-08 同 id partial/corrupt：不 failed**
- 初始：prepared；同 id final 截断/损坏。
- 操作：write。
- 预期：prepared；`FILE_PARTIAL`/`VERIFY_FAILED`；active 1；不 deleted。
- 断言：不覆盖、不 failed、repair 报 conflict。

**TB-09 legacy completed 同内容幂等**
- 初始：legacy completed row，items active=1；旧 LegacyWire 文件。
- 操作：`archiveWrite(name,samePayload)`。
- 预期 DB：仍 completed；active=0；无新 row；archive_events/events 不变。
- 文件：字节/mtime 不变。
- 断言：内容等价按 count+ids+eventHash；不是 newWire digest；释放历史 active。

**TB-10 legacy 无 row 新写只到 file_written**
- 初始：无 row；events 热区。
- 操作：`archiveWrite`。
- 预期 DB：archives file_written（archive_id NULL）；items active=1；**archive_events=0；events 不删**；无 completed。
- 文件：LegacyWire 新根；无 temp。
- 断言：不写 C/D 表；返回 `status:'file_written'`；调用方兼容影响被记录。

**TB-11 legacy 不同内容冲突**
- 初始：legacy completed + 文件；payload 改一条。
- 操作：archiveWrite。
- 预期：`ARCHIVE_NAME_TAKEN`；DB/文件不变；不 failed。
- 断言：不覆盖、不 REPLACE。

**TB-12 wire producer 判别**
- 初始：文件分别为 BWire、LegacyWire、未知 producer、仅 `version:1` 无 producer。
- 操作：A/legacy 读取/收养。
- 预期：BWire 只被 A 认；LegacyWire 只被 legacy 认；未知 producer/仅 version 均 foreign。
- 断言：`version` 不决定类型；显式 producer/wire。

#### C. 路径

**TB-13 新/旧根隔离**
- 初始：A prepared；旧根预置同名不同内容。
- 操作：write；`archiveRead`。
- 预期：新根新文件；旧根字节不变；`archiveRead` 读新根（A 行）；`meta.archiveDir=newRoot`。
- 断言：A 不回落旧根。

**TB-14 legacy 新→旧回退/绝对**
- 初始：legacy 相对仅旧根；另一 legacy 绝对路径。
- 操作：archiveRead。
- 预期：相对读旧根；绝对原样；不拼根。
- 断言：digest 匹配；绝对不变。

**TB-15 A 行不读旧根**
- 初始：A prepared，仅旧根有同名。
- 操作：write/read。
- 预期：write 新根发布；read 新根；旧根不参与。
- 断言：旧根文件字节不变。

**TB-16 非 ASCII/空格**
- 初始：临时目录含中文/空格；prepared。
- 操作：write/read。
- 预期：成功；路径编码正确。
- 断言：`fileURLToPath`（`sqlite-adapter.test.mjs:18`）与 `:507` 修复；无双重编码。

#### D. repair

**TB-17 prepared 无文件**
- 初始：A prepared；无文件/temp。
- 操作：repair。
- 预期：仍 prepared；items 保留；`awaiting-file`；不删不 failed。
- 断言：修正 `store.mjs:537-544`。

**TB-18 prepared + 合法 final**
- 初始：prepared+snapshot；合法 BWire final。
- 操作：repair。
- 预期：file_written；digest/count；active=1；不 index/complete；events 不删。
- 断言：全局归属；快照/文件双向校验；T3 changes=1。

**TB-19 prepared + partial/corrupt**
- 初始：prepared；final 截断/坏。
- 操作：repair。
- 预期：prepared；conflict；不 failed/不删。
- 断言：不覆盖、不完成。

**TB-20 file_written 缺/坏**
- 初始：file_written 缺/坏；indexed 缺/坏；completed 正常。
- 操作：repair。
- 预期：file_written/indexed 不变；conflicts；completed 跳过。
- 断言：不 failed、不降级、不创建。

**TB-21 legacy repair 只读**
- 初始：legacy prepared/file_written/indexed 各状态；文件合法。
- 操作：repair。
- 预期：状态全不变；不 index/complete；不删 events/文件/active。
- 断言：legacy 只读。

**TB-22 跨 fp 同 path 全局归属**
- 初始：两个不同 fp A prepared，归一化 path 相同；一个合法 final。
- 操作：repair 第二个。
- 预期：冲突 `TARGET_OWNED`；第二个保持 prepared；不 failed/不收养；文件仍属于第一个。
- 断言：`assertNoForeignTarget` 扫描全表；同一文件不归两个 id。

**TB-23 failed+active=1 repair**
- 初始：failed row，active=1。
- 操作：repair。
- 预期：active=0；failed 不变；不删。
- 断言：释放泄漏；不改状态。

#### E. 崩溃（真实子进程）

**TB-24 CP1 before-temp kill**
- 初始：prepared；无文件。
- 操作：child write；hook `before-temp` ready；父 TerminateProcess。
- 预期 DB：prepared；digest NULL；active=1。文件：无 final/temp。
- 断言：`exitCode===null`；hook 标志；重试成功；不 failed。

**TB-25 CP2 mid-temp kill**
- 初始：prepared。
- 操作：hook `mid-temp` ready；kill。
- 预期：prepared；部分 temp，无 final。
- 断言：重试清自己 temp；不发布；最终完整。

**TB-26 CP3 temp-ready kill**
- 初始：prepared。
- 操作：hook `temp-ready` ready；kill。
- 预期：prepared；完整 temp，无 final。
- 断言：不把 temp 当 final；清理后重写。

**TB-27 CP4 after-publish kill**
- 初始：prepared。
- 操作：hook `after-publish` ready；kill。
- 预期：prepared；完整 final；无 temp。
- 断言：重启收养 → file_written；文件不重写；一个文件。

**TB-28 CP5 after-update kill**
- 初始：prepared。
- 操作：hook `after-update` ready；kill。
- 预期：prepared（回滚）；digest NULL；完整 final。
- 断言：同 TB-27；不重复发布。

**TB-29 CP6 committed unknown**
- 初始：prepared。
- 操作：hook `commit-unknown` 执行真实 COMMIT 后抛 unknown；**archiveWriteFile 内部** reconcile。
- 预期：file_written；正确字段；完整 final。
- 断言：返回成功/幂等；测试未手工 reconcile；DB committed。
- 四态之一。

**TB-30 CP6 absent unknown**
- 初始：prepared。
- 操作：hook `before-commit` 真实 COMMIT 失败/抛错；内部 reconcile。
- 预期：prepared；digest NULL；完整 final。
- 断言：返回 `TXN_UNKNOWN`（`absent`）；不判成功；重试 T3 → file_written。

**TB-31 CP6 mismatch unknown**
- 初始：prepared。
- 操作：`after-commit` 真实提交后改 `archives.digest`（注入）；内部 reconcile。
- 预期：file_written 但字段 mismatch；返回 `RECONCILE_MISMATCH`；不 failed；文件保留。
- 断言：不覆盖、不删、不降级。

**TB-32 CP6 unavailable unknown**
- 初始：prepared。
- 操作：`after-commit` 真实提交后关闭/毒化连接；内部 reconcile 读失败。
- 预期：DB 可能 file_written；返回 `TXN_UNKNOWN`（`unavailable`）；不 failed。
- 断言：不在同连接继续 T3；重开/repair；文件保留。

**TB-33 CP7 after-commit cleanup**
- 初始：prepared。
- 操作：hook `after-commit` 让 child 退出（不 kill）或残留 temp；父等待。
- 预期：file_written；temp 可能残留；下次幂等清。
- 断言：残留 temp 不阻塞；不重复写。

**TB-34 CP8 after publish DB fail**
- 初始：prepared。
- 操作：hook `db-fail` 在 T3 前让事务失败（非 COMMIT fake）。
- 预期：prepared；完整 final；不 failed（同 owner final）。
- 断言：返回冲突/暂时性；重试收养；不删文件。

**TB-35 CP9 failed txn kill**
- 初始：prepared，确定性目标占用；`markPreparedFailed`。
- 操作：hook `before-commit` kill（真实）。
- 预期：prepared 或 failed；active 对应。
- 断言：reconcileFailedArchive 只认 failed+active=0；未提交重做；不把 prepared 当 failed。

**TB-36 CP10 legacy after file kill**
- 初始：无 row。
- 操作：legacy write；hook `after-publish` kill。
- 预期：无 row；孤儿 LegacyWire。
- 断言：同内容收养 → file_written；不同冲突；不删。

**TB-37 CP11 legacy COMMIT unknown**
- 初始：无 row。
- 操作：legacy write；hook `commit-unknown`。
- 预期：file_written 或旧 completed；文件存在。
- 断言：只认 file_written/旧 completed；不把 prepared 当 completed。

#### F. 并发/deadline/失败

**TB-38 两进程同 id**
- 初始：prepared。
- 操作：两 child 同时 write（不同连接）；barrier。
- 预期：一个 file_written；一个幂等；一个 final；无 temp。
- 断言：无重复写；无 failed；无 SQLITE_BUSY 泄漏。

**TB-39 同 id 并发 + fallback partial**
- 初始：prepared；强制 fallback（无 hard link）。
- 操作：P1 `mid-final` 写 partial 后暂停；P2 write；ready/barrier；释放 P1。
- 预期：P2 见 partial → conflict/prepared，**不 failed**；P1 完成后 P2 幂等；一个 final/一个终态。
- 断言：P2 不删/覆盖；无 failed/孤儿 row；active 1。

**TB-40 不同 id 同 path/case**
- 初始：两 A prepared，path `name.json`/`NAME.json`（Windows 同目标）。
- 操作：两 child 并发。
- 预期：恰好一个 file_written；另一个不同 owner + 无 final → failed+active=0；不共享。
- 断言：归一化 + no-clobber；失败方不删。

**TB-41 跨 fp 同 path**
- 初始：两个不同 fp A prepared，同 path。
- 操作：两个 write。
- 预期：一个成功；另一个 `TARGET_OWNED`（不同 fp）→ failed；一个文件。
- 断言：全表预检；不收养。

**TB-42 慢 fsync deadline**
- 初始：prepared；另一无关写者。
- 操作：hook `slow-fsync` > FS-temp；另一连接写 events。
- 预期：B `IO_TIMEOUT`，prepared，无 final/仅 temp；无关写者成功。
- 断言：fsync 不在 gate/DB 锁内；无单一 30s 总预算；不 failed。

**TB-43 确定性 failed + active**
- 初始：prepared；目标被不同 owner 占用（无本行 final）。
- 操作：write。
- 预期：failed+error；active=0；items 保留；同事务；文件不变。
- 断言：`markPreparedFailed` 硬条件；不删文件。

**TB-44 failed 重试**
- 初始：TB-43 后 failed。
- 操作：A prepare 同 ids（带/不带 id）。
- 预期：不带 id 新 id/name/path；带 id 同 id 新 name/path；旧 failed 保留；B 只认新非 failed。
- 断言：A 指纹排除 failed；新 path 不撞旧。

**TB-45 同 id partial 并发不得 failed**
- 初始：prepared；一个 partial final（本 owner）。
- 操作：两个并发 write / 一个重试。
- 预期：均不 failed；一个最终完成或冲突；active 1。
- 断言：复现 review P0；无孤儿 row。

**TB-46 清单/快照不一致（C3、C9）**
- 初始：prepared+snapshot；分别注入：`expected_count` 与 items 不符、items 有重复 `event_id`、items 有 NULL `event_hash`、snapshot events 数与 payload 不符。
- 文件：无 final/temp。
- 操作：write。
- 预期 DB：prepared；digest NULL；active=1；**不 failed**；`last_error.code=ARCHIVE_FILE_SOURCE_INVALID`；不发布。
- 文件：无 final/temp；已有 foreign 文件不动。
- 断言：`buildTree`/`validate` 在任何 temp 创建前失败；不读 events；repair 只报告。

**TB-47 认领被抢/失效（C5）**
- 初始：prepared+snapshot；将 `archive_items.active=0`，或把该 `archive_name` 的 active 行改成另一 `archive_id`。
- 文件：无。
- 操作：write。
- 预期 DB：prepared；active 保持注入值；`ARCHIVE_FILE_SOURCE_INVALID`/`ARCHIVE_EVENT_CLAIMED`；**不 failed**；不发布。
- 文件：无。
- 断言：T3 条件更新 `active=1 AND archive_id=我` 不成立时，重读解释为认领冲突，而非重试发布。

**TB-48 同 id foreign / 不同 owner partial（2D 表边界）**
- 初始 A：prepared；目标已有同 id 的 foreign 完整文件，DB 无该 path 行。
- 初始 B：prepared；目标已有不同 owner 的 partial 文件（该 owner 的 A 行存在）。
- 操作：分别 write。
- 预期 A：prepared；`TARGET_OWNED`；active 1；**不 failed**；不删/覆盖。
- 预期 B：failed；`TARGET_OWNED`；active 0；不删 partial。
- 断言：同 id 任何 final 均不 failed；不同 owner + 无本行 final 且非暂时性才 failed。

**TB-49 repair 不删活跃 temp**
- 初始：prepared；一个 temp 名含 archive_id=`X`，`mtime<现在`；另一进程正在写 X（PID/心跳文件或 hook 标记）。
- 操作：repair。
- 预期：不动该 temp；prepared 保留；报告 `TEMP_ACTIVE`；不 failed。
- 断言：所有权解析优先于年龄；无归属/过期才可清；不删 final。

**TB-50 发布后清理失败（C12）**
- 初始：prepared。
- 操作：hook 让 final `unlink`/rename 清理抛 EPERM/EBUSY（final 已发布且 verified）。
- 预期 DB：file_written；digest/count 正确；`last_error.code=ARCHIVE_FILE_IO`（可重试清理）；不 failed；final 完整。
- 文件：final 在；temp 可能残留。
- 断言：清理失败不回滚 DB；repair 可再清；不再发布/覆盖。

**TB-51 `archiveRead` A-05 兼容 + `archiveReadFile` 仅快照**
- 初始：`file_written` A 行有 final；同一库另一 A prepared 行无 final。
- 操作：`archiveRead` 与 `archiveReadFile` 分别读。
- 预期：`archiveRead` 读 final 成功；prepared 无 final 仍按 A-05 原错误；`archiveReadFile` 对 prepared 返回快照（若 A 已落）或 `ARCHIVE_SNAPSHOT_MIGRATION_REQUIRED`；不读 events。
- 断言：A-05 行为不变；B 新 API 不以 `archiveRead` 代替快照；共享 gate 不重入。

**TB-52 repair 快照回填边界（S-12/S-12c/S-14）**
- 初始 A：`file_written` A 行，无 snapshot，final 合法。
- 初始 B：`prepared` A 行，无 snapshot，无文件，events 未变。
- 初始 C：`completed` A 行，无 snapshot，final 合法。
- 文件：A/C 各一个合法 final；B 无。
- 操作：repair。
- 预期 A：`backfillFromFile` 插入 snapshot；status 仍 file_written；不读 events；`archiveReadFile` 通过。
- 预期 B：A 纯 builder 从 events 一次性插入 snapshot；status 仍 prepared；不建 final；不 failed。
- 预期 C：跳过；不插入 snapshot；`archiveRead` 仍可读文件。
- 断言：回填只由 A 纯 builder/validator；B 不构建 wire；completed 不主动回填；失败回滚无半份快照。



### 10.3 C1–C12 追溯矩阵

| 条件 | 覆盖 TB | 关键断言 | 可达性 | 缺口 |
| --- | --- | --- | --- | --- |
| C1 定位 | TB-01、TB-44、TB-51 | 唯一非 failed/legacy 拒绝；A-05 不变 | 可达：公开 API + SQL 种子 | 无 |
| C2 path | TB-13、TB-14、TB-15 | 新根/旧根/绝对 | 可达：fixture 预置两文件 | 无 |
| C3 items | TB-01、TB-02、TB-03、TB-46 | count/重复/null hash | 可达：SQL 注入 items/快照 | 无 |
| C4 快照 | TB-01、TB-02、TB-03、TB-04、TB-52 | 只读快照、events 变更不影响、回填边界 | 可达：SQL UPDATE/DELETE events | 无 |
| C5 claim | TB-01、TB-38、TB-39、TB-47 | active 归属/并发/被抢 | 可达：SQL 改 active + 两进程 | 无 |
| C6 目标 | TB-06、TB-07、TB-08、TB-40、TB-41、TB-48 | 同/不同 owner/大小写/foreign | 可达：预置 final/两行 | 跨 fp 同 path 的竞态窗口无法完全消除，见 Q6 |
| C7 wire | TB-05、TB-12 | 显式 producer/canonical | 可达：独立 golden + 手写旧 wire | 无 |
| C8 发布 | TB-24…27、TB-39 | temp/partial/fallback | 可达：真实 hook/子进程 | O_EXCL 真实 fallback 只测本地盘，网络盘见 Q7 |
| C9 重读 | TB-01、TB-05、TB-27 | digest/count/hash | 可达：发布后改 final | 无 |
| C10 T3 | TB-01、TB-28、TB-34 | changes=1/0 | 可达：hook/并发 | 无 |
| C11 COMMIT | TB-29…32 | 四态 | 可达：真实 COMMIT + hook | 不模拟整机掉电（见 CP 缺口） |
| C12 cleanup | TB-33、TB-42、TB-50 | temp 残留/超时/删除失败 | 可达：hook unlink 失败 | 无 |

### 10.4 CP1–CP11 追溯矩阵

| 崩溃点 | TB | 断言 | 可达性 | 缺口 |
| --- | --- | --- | --- | --- |
| CP1 写文件前 | TB-24 | prepared；无 final/temp | 可达：真实子进程 + hook | 无 |
| CP2 temp 中 | TB-25 | 部分 temp；不发布 | 可达：真实子进程 | 无 |
| CP3 temp 完成 | TB-26 | 完整 temp；不发布 | 可达：真实子进程 | 无 |
| CP4 发布后 | TB-27 | 收养/T3 | 可达：真实子进程 | 无 |
| CP5 UPDATE 后 | TB-28 | 回滚 prepared；收养 | 可达：真实子进程 | 无 |
| CP6 COMMIT 未知 | TB-29、30、31、32 | committed/absent/mismatch/unavailable | 可达：真实 COMMIT + hook | 不模拟整机掉电；COMMIT 后的磁盘持久性依赖 SQLite/OS |
| CP7 COMMIT 后清理 | TB-33 | 幂等；temp 可残留 | 可达：真实子进程退出 | 无 |
| CP8 发布后 DB 失败 | TB-34 | 同 owner final 不 failed | 可达：db-fail hook | 非 OS 崩溃注入，是 DB 错误注入 |
| CP9 failed 事务 | TB-35 | failed+active 或重做 | 可达：真实子进程 kill | 无 |
| CP10 legacy 文件后 | TB-36 | 孤儿；等价收养 | 可达：真实 legacy 子进程 | 无 |
| CP11 legacy COMMIT 未知 | TB-37 | 只认 file_written/旧 completed | 可达：真实 COMMIT + hook | 不模拟整机掉电 |

### 10.5 A 回归与 golden

- A-6/A-9/A-18 已有证据继续跑 `archive-a.test.mjs`；B 不重复造 A 的 prepare/claim 测试，只用它们作为前置回归。
- B 新增端到端：TB-01/02/03 证明 events 变化后仍以快照为准；TB-04 证明缺快照不 failed；TB-09/10 证明 legacy 不越 C/D。
- golden bytes：`whale/tests/fixtures/archive-b-golden.json`（手写/固定 hex），不得调用实现 `BWireV1` 生成期望；至少覆盖正常 2 事件、空事件、非 ASCII、`data:null`、key 顺序差异的 LegacyWire。
- 独立 SQL 代理断言 B 普通路径不执行 `FROM events`；repair 回填例外单测。
- 真实 kill：父进程等待 ready 文件 + hook 标志；`exitCode===null`；5s 超时失败；Windows 用 `TerminateProcess`；POSIX 用 SIGKILL。

## 11. 未决问题（需 ChatGPT/用户裁决）

| # | 问题 | 本文默认 | 裁决者 |
| --- | --- | --- | --- |
| Q1 | legacy `archiveWrite` 新调用只到 `file_written` 的 breaking change 是否接受？调用方如何迁移？ | 接受；发布说明列出；调用方改用 A prepare+B 或等 C/D | 用户/产品 |
| Q2 | C/D 是否处理 `archive_id IS NULL` 的 `file_written`（legacy 新行）？ | C/D 处理；B 不代行 | C/D 负责人 |
| Q3 | failed 行 TTL/GC | 永久保留，不自动 GC | 用户/运维 |
| Q4 | 旧 prepared 缺快照：B repair 是否允许用 events 一次性回填？ | 允许，仅 A 纯 builder + 同事务；其他路径禁止读 events | A/B 负责人 |
| Q5 | 同 id final partial/corrupt 长期无法修复时，是否提供 operator 放弃命令（非自动 failed）？ | 本文不提供；只报冲突 | 用户/架构 |
| Q6 | 是否加全局 `UNIQUE(path)`/文件锁彻底禁止跨 fp 同目标？ | 不加；全表预检+no-clobber；残余竞态记录 | 用户/架构 |
| Q7 | Windows 无 hard link 时接受 `O_EXCL` 直接写 final（崩溃可能 partial）？ | 接受；no-clobber 优先；repair 冲突不覆盖 | Windows 负责人 |
| Q8 | `archiveReadFile` 的共享 gate 是否允许 B 在阶段 C 内调用？ | 不允许；B 阶段 A 释放 gate 后调用，阶段 C 重读 row | A 负责人 |
| Q9 | `testHooks` 的生产门控环境变量命名/是否允许打包测试构建？ | `DSH_TEST=1` + `NODE_ENV!=='production'`；仅测试构建 | 安全/发布 |

## 12. 边界与交付声明

- 本文只改设计文档；不新增/修改 `.mjs/.sql`、schema、init、store、测试实现、main、生产目录、`plugins-src`。
- 不启动 B 代码，不建库，不合并，不部署，不恢复桃桃，不 push。
- 本文不宣称设计已通过；它是待架构审查的 v3 修订稿。
- 实现顺序建议：A 快照先落地；再 TB-01/04/05/06/09/10；再 TB-17/18/22/23；再 TB-24…37；最后 TB-38…52（含 C3/C5/C12 的清单、认领、清理失败、A-05 兼容与快照回填边界）。
- A-05 保留、legacy 不越 C/D、同 id 不 failed、显式 wire、全表归属、独立 deadline、temp 所有权是 v3 的七个不可妥协点。
