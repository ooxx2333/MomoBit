# B 阶段设计：归档文件落地状态机（prepared → file_written）

- 阶段：A 之后、C/D 之前的 B 阶段**设计**（本轮不实现）。
- 仓库：`C:\Users\123\Documents\deepseek-harness\default-workspace\momobit-repo`
- 分支：`impl/archive-state-machine-a`
- 写作前基线：`HEAD = e29d64d72161a1eb8d904e750bcedc9690fbeb7e`，`git status --short --branch` 干净且与 `origin/impl/archive-state-machine-a` 一致。
- A 固定证据：业务代码 `274ebd32cc4a6abde86059de0ec2a242ef2a75f0`；设计 `2061fe45d68c46b9aca086ab48c735cb94647050`；测试 `45b1a22e2395f49e50122b791f780656f03dd684`；验收记录 `e29d64d`。
- 行号基准：以上文件在 `e29d64d` 工作树中的行号。若后续提交改动行号，以代码语义为准。

## 0. 文档定位与证据边界

### 0.1 这份文档是什么

这份文档只回答一个问题：**A 已经把“要归档哪些事件”持久化成 `prepared` 意图之后，B 如何把这份意图安全地变成磁盘上的归档文件，并把数据库推进到 `file_written`，同时保证崩溃、重试、并发、同名复用都不会破坏已经完成的归档。**

它不授权 B 阶段代码，也不表示设计已经被批准。它的目标是可被架构审查者逐条挑错：每个决定都给出代码事实、失败分支、可观测错误，以及可执行的测试断言。

> 本文引用的“R5 硬约束”指 phase22 归档安全约束的编号（本文引用 1/4/5/6 条）；具体条文以项目 R5 文档为准，本文不重述其全文。

### 0.2 三类事实必须分开

| 类别 | 含义 | 本文中的标记 |
| --- | --- | --- |
| 已由 A 证明 | A 的测试与验收记录已经覆盖的行为；B 只能依赖，不能重新解释 | “A 已证明” |
| B 要新增 | B 必须实现的文件层、路径层、重试层语义 | “B 新增” |
| 仍属 C/D | 建 `archive_events`、推进 `indexed`、删热区、置 `completed` | “C/D” |

A 的验收通过不等于 B 的设计正确；反过来，B 的测试通过也不等于设计正确。本文的每个状态转换都要能被独立复核。

### 0.3 关键决定摘要（详细论证见后文）

1. 新写入只允许落到新根 `<dbDir>/archive/`；旧根 `<dbDir>/archives/` 只读兼容，不迁移。
2. A 行的相对 `archives.path` 一律只按新根解析，绝不按进程 CWD；只有 legacy 行（`archive_id` 为空）才允许“新根优先、旧根只读回退”，且永不写旧根。
3. 旧绝对路径是 legacy 只读通道；新写入禁止绝对路径。
4. B 只用 `archive_id` 定位 A 的 `prepared` 行，不按 `name` 猜。
5. `prepared → file_written` 的唯一提交点是 SQLite `COMMIT`；文件先发布，DB 后推进。
6. 文件发布主路径用 `link(2)` 语义的 no-clobber 发布；`rename` 只用于覆盖“本进程用 `O_EXCL` 预留的占位文件”，绝不直接覆盖任意已存在文件。
7. 同名 `archiveWrite`：内容相同 = 幂等成功；内容不同 = `ARCHIVE_NAME_TAKEN` 冲突，且不碰旧文件。
8. `repairArchives` 不再删除“prepared 且无文件”的任务；prepared 是合法中间态。
9. `repairArchives` 对 A 行只推进到 `file_written`，不代 C/D 建索引或删热区。
10. 同一目标文件的第二身份由“路径分配规则 + 写事务内全表目标预检”阻止；B 不新增 schema 唯一索引。
11. 跨进程互斥依赖 SQLite 写事务（`BEGIN IMMEDIATE` 覆盖文件发布窗口），不新增文件锁。
12. 发布后必须重读最终文件，验字节 digest、条数、id 集合、逐条 `eventHash`、`ids_digest`。
13. 已发布且验证通过的文件在 DB 失败时**不删除**（`archiveWriteFile` 有 prepared 行可收养；legacy `archiveWrite` 无行，按 §4.4 补偿删除）。
14. 损坏/不匹配的既有文件永不静默覆盖或删除；只报告冲突，交给显式人工处理。
15. 不修改 schema、不迁移文件、不接 C/D、不接生产入口。

## 1. 背景、范围与非目标

### 1.1 A 已经做到哪里

A 的 `archivePrepare`（`whale/tools/lib/storage/sqlite-kernel.mjs:394-537`）在**一个写事务**里完成：

- 校验输入与事件；
- 读取热区事件并逐条 `resolveEventHash`，发现 `HASH_MISMATCH` 就拒绝；
- 检查事件是否已被其它未完成归档 claim；
- 生成 `archive_id`；
- 写入 `archives` 的 `prepared` 行，`path` 是**相对路径**（`archiveRelPath`，`sqlite-kernel.mjs:475`、`:512-514`）；
- 在 `archive_items` 固定清单（`sqlite-kernel.mjs:515-516`）；
- 用 `commitOrUnknownDetailed('prepare', aid)` 处理 COMMIT 未知。

A 的验收范围明确到 `prepared` 为止；A **没有**写归档文件。A 的测试因此只能证明“意图是持久的、清单是固定的、claim 是唯一的”，不能证明“磁盘上有一个与清单一致的文件”。

### 1.2 B 的唯一职责

B 新增 `archiveWriteFile(archiveId)`（名字是设计选择，见 §9）：

- 输入只有 `archiveId`；
- 找到该 `archive_id` 在**非 failed** 行中的唯一一行；只有 failed 行时返回 `ARCHIVE_FILE_BAD_STATUS`，没有行时 `ARCHIVE_NOT_FOUND`；
- 按 `archive_items` 清单从热区 `events` 读取事件，生成规范化 payload；
- 以 no-clobber 方式发布到 `archives.path` 解析出的最终路径；
- 重读并验证文件；
- 用一个条件 `UPDATE ... WHERE status = 'prepared'` 把状态推进到 `file_written`，写入 `digest`、`count`；
- 对重复调用、已存在文件、崩溃残留给出确定的幂等/冲突结果。

B **不**写 `archive_events`，**不**删除热区事件，**不**改 `archive_items.active`（唯一的例外是确定性失败时释放 claim，见 §3.4），**不**把状态推进到 `indexed`/`completed`。

### 1.3 非目标

| 非目标 | 归属 |
| --- | --- |
| `archive_events` 插入、FTS 索引、`indexed` | C |
| 删除热区 `events`、`active = 0`、`completed`、`completed_at` | D |
| 旧文件迁移、旧根退役、`migrate.mjs` 的 archive 目录默认值 | P3 / 独立工单 |
| 多账号/多 `fp` 的归档隔离策略 | 现状之外，独立评估 |
| 加密、压缩、保留期、归档内容裁剪 | 独立需求 |
| 把 B 接入 port / 调度器 / 生产启动路径 | C/D 或集成阶段 |
| 修改 `schema.sql` | 本设计明确不改 |

### 1.4 A 现状与 B 必须解决的真实不一致

下面每一条都是代码事实，不是推测。

| 编号 | 现象 | 代码事实 | B 的处理 |
| --- | --- | --- | --- |
| I-1 | 内核的写入根与 A 的路径语义不一致 | 内核 `archiveDir = path.join(dir, 'archives')`（`sqlite-kernel.mjs:98`）并 `mkdir`（`:99`），但 A 的 `archiveRelPath` 由 `archiveRootFor` 解析到 `<dbDir>/archive`（`whale/tools/lib/sqlite/init.mjs:104-106`、`:115-121`） | B 把内核 `archiveDir` 改为 `archiveRootFor(dbPath)`，新写入只用新根 |
| I-2 | `meta().archiveDir` 报告的是旧根 | `sqlite-kernel.mjs:594` 返回 `archiveDir`，而 A 的文件实际写到新根 | 改为新根，并额外暴露 `legacyArchiveDir`；A-25 的旧断言在 B 测试中更新 |
| I-3 | `archiveWrite` 先写最终文件、后开事务 | `:362-364` 直接 `writeFileSync` 到最终路径；`:367` 才 `begin` | 重写为“事务内预检 → 临时文件 → no-clobber 发布 → DB 提交” |
| I-4 | `archiveWrite` 存绝对路径，A 存相对路径 | `:369-371` 的 `path` 参数是 `file`（绝对）；A 的 `:512-514` 是 `relPath` | 新 `archiveWrite` 行写到新根、存相对路径；旧绝对行只读 |
| I-5 | `archiveRead` 直接用 `row.path` 读 | `:587` `fs.readFileSync(row.path)`；相对路径按进程 CWD 解析 | 统一走路径解析器：绝对原样、相对新根优先/旧根只读回退 |
| I-6 | `repairArchives` 把 prepared 无文件当垃圾删掉 | `whale/tools/lib/sqlite/store.mjs:537-544`：文件不存在就 `DELETE archive_items` + `DELETE archives` | 删掉这一分支；prepared 保留并报告 `awaiting-file` |
| I-7 | `repairArchives` 用错误根拼路径 | `store.mjs:537` `path.join(archivesDir, t.path)`，对绝对 `t.path` 会拼成 `root\C:\...` 之类的错误路径 | 统一解析器；绝对原样 |
| I-8 | `repairArchives` 代 C/D 推进到 `completed` | `store.mjs:546-565` 对 prepared/file_written/indexed 都直接 `markFileWritten`、`indexArchive`、`completeArchive` | 对 A 行（`archive_id IS NOT NULL`）只推进到 `file_written`；legacy 行保留原推进语义（见 §7.7） |
| I-9 | `archiveWrite` 的条目 hash 与 store 的规范不一致 | `:375` 用 `sha256(JSON.stringify(ev))`；`store` 用 `resolveEventHash`/`eventHash`（`whale/tools/lib/sqlite/hash.mjs:74-87`） | B 重写 `archiveWrite` 时改用 `eventHash`，否则 legacy 行无法被 `verifyAgainstManifest` 复核 |
| I-10 | 现有测试把错误行为固化了 | `whale/tests/kernel-init-contract.test.mjs:197-201` 期待同 name 触发 `UNIQUE(fp,path)`；`:312` 期待 begin 前留下孤儿文件；`whale/tests/sqlite-adapter.test.mjs:130-135` 期待 `dropped-empty-prepared`；`whale/tests/archive-a.test.mjs:949` 期待 `meta().archiveDir` 是旧根 | B 实现时必须同步改这些断言（本轮不改测试） |
| I-11 | 没有 B 阶段代码 | `archivePrepare` 之后没有任何函数读取 `archive_items` 生成文件；`archiveWrite` 是独立 legacy 通道 | 新增 `archiveWriteFile` 与修复 `repairArchives` |

补充事实（不在 B 修复范围，但审查时必须知道）：

- `store.mjs:107` 的 Adapter `archivesDir` 已经是 `<dbDir>/archive`，即 Adapter 早就用新根；这与内核 `:98` 的旧根是两套实现的分叉。
- `store.mjs:125-129` 的 `archivePathFor` 也会 `path.join(archivesDir, row.path)`，是 I-7 的同型隐患；当前未发现外部调用，B 一并修正或删除，避免未来误用。
- `migrate.mjs:79` 的默认导入目录仍是 `archives`，`:923` 仍用 `path.join(archivesDir, a.path)`；这属于 P3，B 不碰，但文档必须标注它不会因 B 自动变正确。

## 2. 权威路径协议

### 2.1 两个根与一个“非根”

| 名称 | 定义 | 状态 | 谁可以写 |
| --- | --- | --- | --- |
| 新根 | `archiveRootFor(dbPath)` = `path.dirname(dbPath) + '/archive'`（`init.mjs:104-106`） | **B 起唯一写入根** | B、`archiveWrite`（legacy 通道也改用新根） |
| 旧根 | `path.dirname(dbPath) + '/archives'`（`sqlite-kernel.mjs:98`、`migrate.mjs:79`） | 冻结、只读、无迁移 | **无**（B 不写、不建、不删） |
| 进程 CWD | `process.cwd()` | **永远不是归档根** | 无 |

`store.mjs:107` 允许调用方传 `archiveRoot` 覆盖根；内核没有这个选项。B 的解析器以“调用方配置的根，缺省为新根”为准：内核用 `archiveRootFor(dbPath)`，Adapter 用 `archivesDir`。

### 2.2 解析优先级（读路径）

解析函数只做一件事：把 `archives.path` 变成绝对路径。优先级如下，**没有第四条回退**。

| 序号 | `archives.path` 形态 | 解析结果 | 适用行 | 说明 |
| --- | --- | --- | --- | --- |
| R1 | 绝对路径 | 原样使用（`path.normalize`） | 旧 `archiveWrite` 行、legacy 导入行 | 旧根或任何显式绝对位置；只读 |
| R2 | 相对路径 | **A 行**（`archive_id IS NOT NULL`）：只 `resolve(newRoot, p)`；**legacy 行**（`archive_id IS NULL`）：候选 `[resolve(newRoot, p), resolve(legacyRoot, p)]`，读第一个存在，写只用 `newRoot` | A 行、Adapter `beginArchive` 行、旧内核 legacy 行 | A 行不能回退旧根：C/D 只按新根读，若 B 把旧根文件当 A 行权威，C 会读不到；旧内核 `archiveWrite` 的 legacy 行相对 path 曾在 `archives/`，只有 legacy 行需要旧根回退 |
| R3 | 相对路径含 `..` 或解析后逃出所选根 | 拒绝，`ARCHIVE_PATH_ESCAPE` | 任何行 | 两个候选根都要做逃逸检查 |
| R4 | 空、非字符串、NUL | 拒绝，`ARCHIVE_PATH_INVALID` | 任何行 | 防御损坏行 |
| — | A 行：新根缺失、旧根有同名文件 | **不回退**；`ARCHIVE_FILE_MISSING`，`info.legacyCandidate` 仅供诊断 | A 行 | 旧根文件不是 A 行的权威文件；B 不得收养它，否则 C 按新根读会失败 |
| — | legacy 行：新根缺失、旧根存在 | 命中旧根，`legacy: true`；不迁移、不复制 | legacy 行 | 旧相对行的读取兼容路径 |
| — | 新根存在、旧根也存在 | 新根优先；旧根忽略（不比较、不删除） | 任何行 | 新根是 B 之后唯一写入根，旧根不得“抢权威” |
| — | 新根存在但不合法/损坏 | 报 `ARCHIVE_FILE_INVALID`/`ARCHIVE_DIGEST_MISMATCH`，**不回落旧根** | 任何行 | 防止一个坏的新文件被旧文件静默替换 |

Windows 额外规则：

- 解析结果用于**比较**时，统一 `path.resolve(...).toLowerCase()`；真实读写仍用原始大小写。NTFS 默认大小写不敏感，`Foo.json` 与 `foo.json` 是同一文件。
- 不使用 `\\?\` 长路径前缀；新路径总长度按 `< 240` 字符预检（`ARCHIVE_PATH_INVALID`），避免 Windows MAX_PATH 与临时文件后缀叠加越界。
- 不允许 UNC/设备路径作为新写入目标（`\\server\share`、`\\.\`），只允许 `path.isAbsolute` 的本地盘符路径用于 legacy 读。

### 2.3 写路径规则（B 新增）

分两类，规则不能混：

**A. `archiveWrite`（legacy 通道）与新名称分配**必须满足全部条件，否则在创建任何文件之前失败：

1. `path` 必须是**相对路径**，且等于 `archiveRelPath(name)`。
2. `name` 必须满足：
   - `/^[a-z0-9][a-z0-9._-]{0,120}$/`（小写字母、数字、点、下划线、连字符；首字符非点）；
   - 不是 `.`、`..`；
   - 不是 Windows 保留设备名（`CON`、`PRN`、`AUX`、`NUL`、`COM1`-`COM9`、`LPT1`-`LPT9`，含带扩展名的形式）；
   - 不以点或空格结尾（Windows 会静默去掉）。
3. `path.basename(name) === name`，不允许子目录。
4. 最终绝对路径必须位于新根内：`path.relative(newRoot, abs)` 不以 `..` 开头且不是绝对路径。
5. 旧根永远不是写目标；旧根文件只按 R1/R2 读（legacy 行）或作诊断（A 行），绝不写、不复制、不移动。

**B. `archiveWriteFile`（A 已持久化的行）**必须满足：

1. `row.path === archiveRelPath(row.name)`，且是相对、单段、在新根内（§2.2 R2/R3）。
2. `name` 不是 Windows 保留设备名、不以点/空格结尾、不是 `.`/`..`；否则 `ARCHIVE_FILE_NAME_INVALID`（这类名字在 Windows 上根本写不出来）。
3. **允许大写**：A 的 `archivePrepare` 可以通过显式 `name` 产生大写名（`takenName` 只比较 raw name/path，不检查大小写）。B 若在这里拒绝，会把 A 已经持久化的意图卡死；因此 B 接受 A 已生成的大小写，并用 §2.6 第三层的“大小写归一目标预检”阻止它与既有行指向同一文件。目标已被占用时 `ARCHIVE_FILE_TARGET_EXISTS`，不覆盖。
4. `Foo` 与 `foo` 在 B 内不会被静默改名或合并：目标不存在则按原名写；目标已存在（任何大小写变体）则冲突。

A 生成的 `arc-<8hex>-<16hex>`（`sqlite-kernel.mjs` 的 `newArchiveName`）天然满足 A 组 1-5。`archiveWrite` 的调用方若传大写名，B 选择**拒绝**（`ARCHIVE_FILE_NAME_INVALID`），而不是静默转小写：静默改名会让调用方持有的 name 与实际文件名不一致。

> A 的 prepare 侧缺口：`archivePrepare` 目前不校验大小写/保留名。B 在写时以冲突/错误收口，不能凭空修复已持久化的坏名字；建议 A 在后续提交把 `isSafeArchiveName` 前移到 prepare 输入校验。本设计不把它算作 B 的已完成项，列入 §11。

### 2.4 旧文件读取兼容

- 旧 `archiveWrite` 行：`path` 是绝对路径，可能位于 `<dbDir>/archives/`，也可能在别处；按 R1 原样读。
- 旧 Adapter 行：`path` 是相对路径（`archiveFileName`，`store.mjs:94-102`），`archive_id` 为 NULL，按 R2 先新根，必要时旧根回退。
- A 行（`archive_id` 非空）：相对 path **只读新根**；旧根有同名文件也不回退，报 `ARCHIVE_FILE_MISSING` 并给出 `legacyCandidate` 诊断。
- 旧根目录不存在：不是错误；没有命中任何候选时才是 `ARCHIVE_FILE_MISSING`。
- 新根缺失但旧根存在：只有 legacy 行读旧根，返回 `legacy: true`，**不迁移、不复制、不删除**；A 行不回退。
- 旧文件损坏/缺失：按 §3.5/§7.5 返回明确错误；新根存在但损坏时**不**回退旧根。
- `archiveInspect` 对 legacy 行返回 `legacy: true`（A 已有该字段），并显示实际命中的 `absPath` 与另一候选 `legacyCandidate`。

### 2.5 迁移决定：不迁移

**决定：B 不移动、不复制、不删除任何旧文件；旧根在 B 之后冻结为只读。**

理由：

1. R5 硬约束 1/5：在确认新归档操作成功前不得覆盖旧归档，失败不得破坏此前已完成的归档。文件迁移本身就是一次“移动已完成归档”的高风险写操作。
2. 文件移动与 SQLite 行更新无法原子；迁移需要自己的准备/校验/回滚状态机，不能塞进 B。
3. 旧绝对路径行（R1）与旧相对路径行（R2 旧根回退）都可读，没有“不迁移就读不了”的问题；迁移只会制造新的崩溃窗口。
4. `migrate.mjs` 的导入流程仍以 `archives` 为默认目录（`:79`），迁移策略必须和导入、verify（`:923`）一起设计，属于 P3。

后果（必须写进运维说明）：

- B 之后磁盘上会同时存在 `archive/`（新）和 `archives/`（旧），旧目录只增不减（因为不再写）。
- 旧目录的退役、旧行的重写、`migrate.mjs` 的路径修复都不在 B；B 只保证“新根写对、旧根读对、绝不混写”。

### 2.6 不同 `archive_id` 指向同一目标文件的防护

这是 B 必须正面回答的问题。分三层：

**第一层：路径分配规则（根本）**

- 新行的 `path = archiveRelPath(name)`，而 `name` 是 `archives.name` 主键（`schema.sql:119`）。对 B 分配的名字（小写）而言，同一新根下 `name ↔ path` 是单射：同 path 必同 name，同 name 必同 path。
- 但**相对 path 有“新根/旧根”两个候选**（§2.2 R2）：两个不同 name 的行可能一个在新根、一个在旧根，拥有相同相对 path 字符串；DB 的 `(fp,path)` 唯一索引拦不住跨根/跨形态。B 在写事务内把“候选路径集合有交集”一律视为目标冲突，绝不因为“根不同”就认为安全。
- A 的显式 `name` 可能大写，Windows 大小写变体因此**不能保证在 prepare 阶段被阻止**；B 在写事务内按归一化路径比较，把“同一文件、两个名字”变成 `ARCHIVE_FILE_TARGET_EXISTS`，绝不覆盖。要把它前移为止损点，需要 A 的 prepare 侧校验（§11）。
- `A` 的 `archivePrepare` 本来就用 `takenName` 同时检查 `archives.name` 和 `(fp, path)`（`sqlite-kernel.mjs` 的 `takenName`），新规则不破坏它。

**第二层：数据库唯一约束（已有的）**

- `archives.name PRIMARY KEY`（`schema.sql:119`）阻止同名两行。
- `ux_archives_fp_path ON archives(fp, path)`（`schema.sql:137`）阻止同一 `fp` 下同 raw path 两行。
- `ux_archive_items_claim`（`schema.sql:150`）阻止同一事件被两个未完成任务 claim。
- `ux_archives_fp_archive_id`（`init.mjs:226-253` 的迁移创建）阻止同一 `fp` 下同一 `archive_id` 有两个非 failed 行。

**第三层：写事务内的目标预检（补 DB 约束覆盖不到的部分）**

`assertNoForeignTarget(fp, name, targetPaths)` 在 `BEGIN IMMEDIATE` 内执行；`targetPaths` 由调用方按行类型给出：**A 行的 `archiveWriteFile` 只查新根 `[newAbs]`**（旧根同名文件只作 `legacyCandidate` 诊断，不参与收养/冲突）；**`archiveWrite` 的新名称查 `[newAbs, legacyAbs]`**（legacy 通道不复活旧根孤儿）；绝对 path 只有自身：

1. 查询**所有 `fp`** 的 `archives` 行（不只当前 `fp`；文件系统是共享的）；
2. 对每行按 §2.2 解析出候选路径集合（绝对行 1 个；相对行 2 个），做 Windows 大小写归一；
3. 若存在 `name <> 当前 name` 且**候选集合有交集** → `ARCHIVE_FILE_TARGET_EXISTS`，`info.conflictName/conflictStatus/conflictPath`；跨根同名 path 也按冲突处理，不做“根不同就放行”的推断；
4. 若存在同名但候选集合无交集 → `ARCHIVE_NAME_TAKEN`（主键本应阻止，预检只做防御）；
5. 若目标文件已存在但没有对应 DB 行（孤儿/外来文件），按 §3.4 的“可收养/冲突”规则处理，不直接覆盖。

为什么第三层必须存在：

- `(fp, path)` 只比较 raw string。一个 legacy 绝对行 `C:\...\archive\foo.json` 和一个新相对行 `foo.json` 在字符串上不同，但解析到同一个文件；DB 唯一索引允许两者共存。
- 不同 `fp` 的两行可以共享同一 path string（`(fp, path)` 唯一索引不覆盖跨 `fp`），但文件系统只有一个目标。
- 大小写变体在 raw string 上不同，在 NTFS 上相同。

**是否新增唯一索引：B 不新增。**

- 对 `path` 直接建唯一索引会阻止不同 `fp` 共用字符串，与现有多账号假设冲突，且无法处理绝对/相对两种形态。
- 对 `lower(path)` 建表达式唯一索引只覆盖 ASCII 大小写，不覆盖“绝对 vs 相对解析到同一文件”，也不能在不回填历史数据的情况下安全上线。
- 真正可靠的 DB 级约束需要一个“规范化目标路径”列（例如 `path_key`）加回填 + 唯一索引；这是 schema 变更，牵动 A/C/D 与历史数据，应作为独立迁移评审。B 用“写事务内全表预检 + 主键/现有唯一索引 + no-clobber 发布”达到同等效果；非协作进程（手工改文件/手工插行）不在保证范围，但仍受 no-clobber 的最后一道保护。

### 2.7 `meta()` 的修正

`sqlite-kernel.mjs:594` 的 `meta()` 改为：

- `archiveDir`: `archiveRootFor(dbPath)`（新根，真实写入根）；
- `legacyArchiveDir`: `<dbDir>/archives`（旧根，只读）；
- `dir`、`db`、`fp` 不变。

这是有意的行为变更：`whale/tests/archive-a.test.mjs:949` 的旧断言必须由 B 的测试更新。A 的验收提交本身不改。

## 3. 状态机

### 3.1 状态与职责边界

schema 的状态集合是 `prepared / file_written / indexed / completed / failed`（`schema.sql:121`）。B 只新增一条边：

```
prepared --(B: archiveWriteFile)--> file_written --(C)--> indexed --(D)--> completed
   |
   +--(B: 确定性源失败)--> failed
```

| 状态 | 谁创建 | B 能做什么 | C 能做什么 | D 能做什么 |
| --- | --- | --- | --- | --- |
| `prepared` | A | 读清单、写文件、推进到 `file_written`；确定性失败置 `failed` | 不应处理（等 B） | 不应处理 |
| `file_written` | B | 幂等校验（文件存在且 digest 一致则返回成功）；不重写、不推进 | 读文件、建 `archive_events`、推进到 `indexed` | 不应处理 |
| `indexed` | C | 只读校验/修复缺失文件（§7），不改状态 | 幂等返回 | 读文件+索引、删热区、推进到 `completed` |
| `completed` | D | 跳过，不碰文件 | 跳过 | 幂等返回 |
| `failed` | A 重试/B 确定性失败 | 跳过（A 负责重试） | 跳过 | 跳过 |

不变式（来自 `schema.sql:112-117`，B 必须继续满足）：

1. 只有 `completed` 才允许热区事件已删除；
2. 删除热区与置 `completed` 同一事务（D）；
3. `failed` 绝不删除热区；
4. `prepared` 创建时固定 `archive_items`，之后不可修改（B 不改清单）；
5. `path` 在 prepared 时生成、`NOT NULL`、`(fp,path)` 唯一，重试不得覆盖旧文件。

B 额外坚持：

6. `file_written` 之前，`archives.digest` 必须为 `NULL`；B 是唯一写 `digest` 的阶段。
7. B 不修改 `indexed_count`、`completed_at`、`from_at`、`to_at`；
8. B 不写 `archive_events`；
9. B 不删除任何 `events` 行。

### 3.2 `prepared → file_written` 的精确转换条件

`archiveWriteFile(archiveId)` 只有在下列条件**全部**成立时才允许 `UPDATE ... SET status = 'file_written'`：

| 条件 | 检查方式 | 失败 code |
| --- | --- | --- |
| C1 行存在且属于当前 `fp` | `SELECT ... WHERE fp = ? AND archive_id = ?`；无行 → `ARCHIVE_NOT_FOUND`；只有 failed 行 → `ARCHIVE_FILE_BAD_STATUS` | `ARCHIVE_NOT_FOUND` / `ARCHIVE_FILE_BAD_STATUS` |
| C2 行状态是 `prepared` | `row.status === 'prepared'` | `ARCHIVE_FILE_BAD_STATUS` |
| C3 `row.digest IS NULL` | 防御：prepared 不应有 digest | `ARCHIVE_FILE_STATE_CONFLICT` |
| C4 `archive_id` 非空且等于输入 | 规范化后比较；为空即 legacy 行 | `ARCHIVE_FILE_BAD_INPUT` / `ARCHIVE_FILE_LEGACY_UNSUPPORTED` |
| C5 `row.path === archiveRelPath(row.name)` 且是合法相对单段路径 | §2.3 的校验 | `ARCHIVE_FILE_PATH_INVALID` |
| C6 清单非空且条目 `fp` 全部等于 `row.fp` | `SELECT * FROM archive_items WHERE archive_name = ? AND active = 1` | `ARCHIVE_FILE_STATE_CONFLICT` |
| C7 `expected_count === COUNT(items)` | 计数 | `ARCHIVE_FILE_STATE_CONFLICT` |
| C8 `ids_digest === idsDigest(items.event_id)` | 复用 `hash.mjs:117-119` | `ARCHIVE_FILE_STATE_CONFLICT` |
| C9 清单中每个 `event_hash` 非空且是 64 位 hex | 格式检查 | `ARCHIVE_FILE_STATE_CONFLICT` |
| C10 热区存在每个 id，且 `resolveEventHash(row)` 等于 `item.event_hash` | 逐条 | `ARCHIVE_SOURCE_MISSING` / `ARCHIVE_SOURCE_CHANGED` |
| C11 目标路径上没有“不可收养”的既有文件/目录/符号链接 | §3.4 | `ARCHIVE_FILE_TARGET_EXISTS` |
| C12 发布后重读的文件满足 §5.6 全部校验 | 重读 | `ARCHIVE_FILE_VERIFY_FAILED` |
| C13 条件 UPDATE 影响行数为 1 | `changes === 1` | `ARCHIVE_FILE_STATE_CONFLICT` |

任何一条不成立，都不得写 `file_written`，也不得写 `digest`。C10 的确定性失败（源缺失/源变化）是唯一允许把行置 `failed` 的分支（§3.4）。

### 3.3 主流程（B 新增）

所有步骤在同一个 `BEGIN IMMEDIATE` 写事务 T1 内，除非明确标注“T2”。

1. **输入与 gate**：校验 `archiveId` 非空字符串；`assertNotPoisoned()`；`gate.acquire(deadline)`（A 的进程内串行化）。
2. **T1 BEGIN**：`begin(deadline, 'archive-file')`。拿不到写锁 → 现有 `MEMORY_DB_BUSY`，`info.stage = 'archive-file'`，未创建任何文件。
3. **读行**：按 C1/C2/C3 判断。`completed/indexed/file_written` 走幂等分支（§3.4），不进入写文件流程；`archive_id` 为空（legacy 行）→ `ARCHIVE_FILE_LEGACY_UNSUPPORTED`，B 主入口不接受 legacy 行。
4. **路径校验**：C4/C5 + §2.3。
5. **读清单与不变量**：C6-C9；`items` 按 `event_id` 排序，供后续集合比较。
6. **目标预检**：§2.6 第三层（A 行只查新根 `[newAbs]`；旧根不参与收养/冲突）+ §3.4 的“已存在文件”判定（只看新根）。
7. **读源事件**：`SELECT * FROM events WHERE fp = ? AND id = ?` 逐条；C10。此时仍在 T1 内，源不会被其它写事务改动。
8. **编码 payload**：`{version: 1, events: [...]}`，事件按 `(at ASC, id ASC)` 排序；字段投影见 §3.6；`JSON.stringify(payload) + '\n'`；UTF-8；算 `intendedDigest`。
9. **写临时文件**：§5.2；`fsync` 文件；关闭。
10. **发布**：§5.3；no-clobber。失败按 §3.4 分支。
11. **重读最终文件并验证**：§5.6；任何不一致 → `ARCHIVE_FILE_VERIFY_FAILED`，不更新 DB。
12. **条件 UPDATE**：
    ```
    UPDATE archives
       SET status = 'file_written', digest = ?, count = ?, error = NULL, updated_at = ?
     WHERE name = ? AND fp = ? AND archive_id = ? AND status = 'prepared'
    ```
    `changes !== 1` → C13 分支。
13. **T1 COMMIT**：`commitOrUnknownDetailed('archive-file', archiveId)`；未知走 §3.4 的 COMMIT 分支。
14. **清理**：删除临时文件（best effort；失败只记 warning，不影响成功）。
15. **返回**：§8.5。

事务边界说明：B 把“读清单、读源、写文件、发布、重读、UPDATE、COMMIT”放在同一个 `BEGIN IMMEDIATE` 内，目的是让 SQLite 写锁成为**跨进程**的归档文件发布互斥量。协作进程要么在 T1 外等锁，要么看到已提交的 `file_written`；不会出现两个进程同时处于“已发布未记账”的窗口。代价是文件 I/O 期间持有写锁；这是 B 明确接受并在 §11 提请裁决的取舍。

### 3.4 失败、重试、已存在文件、digest 不匹配、COMMIT 未知

| 场景 | 判定 | 动作 | 结果 |
| --- | --- | --- | --- |
| 行已是 `file_written`/`indexed`/`completed`，新根文件存在且 digest/count 与行一致 | 幂等 | 不写文件、不改 DB，直接返回 | `{ already: true, status }` |
| 行已是 `file_written`/`indexed`/`completed`，文件缺失，或字节 digest/count 与行不一致 | 状态与磁盘不一致 | 不改状态、不覆盖；`ARCHIVE_FILE_MISSING` / `ARCHIVE_DIGEST_MISMATCH` / `ARCHIVE_FILE_VERIFY_FAILED`；交给 `repairArchives` | 错误，`safeToRetry: false` |
| 行是 `failed` | 终态 | `ARCHIVE_FILE_BAD_STATUS` | 错误 |
| 目标文件已存在、可解析、且与清单完全一致（digest、count、ids、逐条 hash） | 上次崩溃留下的合法文件 | **收养**：不重写；UPDATE 到 `file_written`（digest 用重算值） | 成功，`adopted: true` |
| 目标文件已存在但不是普通文件（目录/符号链接/设备） | 不可收养 | `ARCHIVE_FILE_TARGET_EXISTS`，`info.targetKind` | 错误；不删除 |
| 目标文件已存在、是普通文件但与清单不一致 | 可能是外来文件/篡改 | `ARCHIVE_FILE_TARGET_EXISTS`（`info.existingDigest/existingCount`）；**不覆盖、不删除** | 错误；保留 prepared |
| 目标不存在，临时文件创建/写入/`fsync` 失败 | 本地 I/O | 删除本次临时文件（best effort）；回滚 T1 | `ARCHIVE_TEMP_FAILED`；prepared 不变 |
| 发布时 `EEXIST`（竞态/外来写入） | 另一个发布者先到 | 重读目标：与本次 intended 一致 → 删临时、收养/继续；不一致 → `ARCHIVE_FILE_TARGET_EXISTS`，删临时 | 成功收养或冲突 |
| 发布 `EPERM/EBUSY/EACCES` 重试后仍失败 | Windows 占用/权限 | 保留临时文件；回滚 T1 | `ARCHIVE_PUBLISH_FAILED`；prepared 不变；`tempPath` 可观测 |
| 发布后重读 digest/条数/清单不一致 | 发布后文件被改/写坏 | 若本次是 `link` 新建且可证明是我们创建的 → 删除本次文件（或隔离，见 §5.7）；否则不碰 | `ARCHIVE_FILE_VERIFY_FAILED`；prepared 不变 |
| 源事件缺失 | 清单与热区不一致 | 回滚 T1；T2：`status='failed', error=...`、`archive_items.active=0` 同一事务 | `ARCHIVE_SOURCE_MISSING`；`failed`；热区事件不动 |
| 源事件 hash 与清单不符 | 事件在 A 之后被改写 | 同上 | `ARCHIVE_SOURCE_CHANGED`；`failed`；`changedIds` |
| 清单不变量失败（C6-C9） | DB 损坏/手工改行 | 回滚；不置 failed | `ARCHIVE_FILE_STATE_CONFLICT`；prepared 保留 |
| 条件 UPDATE `changes = 0` | 并发状态推进/行被改 | 回滚 T1；新事务重读：若已 `file_written` 且 digest 一致 → 幂等成功；否则冲突 | `ARCHIVE_FILE_STATE_CONFLICT` 或成功 |
| COMMIT 返回未知 | `commitOrUnknownDetailed` 无法确认 | 见下方专用流程 | `ARCHIVE_FILE_COMMIT_UNKNOWN` 或成功 |

**A 行只有一个写目标（新根）**：`prepared` 的收养、`file_written` 的幂等校验都只读新根；旧根有同名文件也不收养（`legacyCandidate` 仅诊断）。只有 legacy 行（`archive_id IS NULL`）的 `archiveRead`/`archiveWrite` 才走旧根回退；`archiveWriteFile` 的返回永远没有 `legacyPath: true`。这样 C 继续按新根读，不会因为 B 收养了旧根文件而读不到。

**COMMIT 未知的专用流程**（B 新增）：

1. 不删除已发布的合法文件；它可能是已提交状态，也可能是未提交的孤儿。
2. 用只读连接重读 `archives`（最多 3 次，间隔退避）：
   - `status = 'file_written'|'indexed'|'completed'` 且 `row.digest === fileDigest` → 成功；
   - `status = 'prepared'` 且目标文件通过 §5.6 校验 → UPDATE 实际未提交，文件是合法的“未记账发布”；在**新事务 T3** 里重做条件 UPDATE（同一 `digest`），成功则成功；T3 再未知 → 返回未知，`safeToRetry: true`；
   - 行不存在/被改成别的状态 → 返回 `ARCHIVE_FILE_STATE_CONFLICT`，不删文件；
   - 读不到 DB → `ARCHIVE_FILE_COMMIT_UNKNOWN`，`reconcile: 'unknown'`，`filePublished: true`，`safeToRetry: true`。
3. 任何情况下都不得用“删除文件”来猜测回滚。

**为什么允许 T3 重做 UPDATE**：文件已经按清单验证过，UPDATE 是单调的 `prepared → file_written`，且带 `status = 'prepared'` 条件；重复执行不会产生第二行、不会改变已推进状态。这与 A 对 `prepare` 的“未知不重放”不同，因为 A 的重放会插入清单行，而 B 的重放只更新同一行到同一目标状态。

### 3.5 错误目录（code / stage / info）

B 使用内核的 `KernelError` 形状（`code`、`message`、`info`），并新增 `info.op = 'archive-file'`。`stage` 是稳定字符串，测试可以断言。

| code | stage | 触发条件 | 可观测 `info`（至少包含） | DB/文件效果 |
| --- | --- | --- | --- | --- |
| `ARCHIVE_FILE_BAD_INPUT` | `input` | `archiveId` 缺失/非字符串/空 | `archiveId` | 无 |
| `ARCHIVE_NOT_FOUND` | `state` | 当前 `fp` 找不到该 `archive_id` 的非 failed 行 | `archiveId`, `fp` | 无 |
| `ARCHIVE_FILE_BAD_STATUS` | `state` | 行是 `failed` 或非法状态 | `status`, `archiveId`, `name` | 无 |
| `ARCHIVE_FILE_LEGACY_UNSUPPORTED` | `state` | `archive_id` 为空（legacy 行）被误送进 B 主入口 | `name`, `status` | 无 |
| `ARCHIVE_FILE_PATH_INVALID` | `path` | 绝对路径、多段、转义、超长、NUL、非字符串 | `path`, `absPath`, `reason` | 无 |
| `ARCHIVE_PATH_ESCAPE` | `path` | 相对路径解析后逃出新根 | `path`, `root`, `resolved` | 无 |
| `ARCHIVE_FILE_NAME_INVALID` | `path` | `archiveWrite` 调用方传大写/保留名/尾点空格/非法字符；`archiveWriteFile` 仅对保留名/尾点空格/非法字符报此错（A 已持久化的大写按 §2.3 接受） | `name`, `reason` | 无 |
| `ARCHIVE_FILE_STATE_CONFLICT` | `state` | C3/C6-C9/C13 失败、行被并发改 | `status`, `expected`, `actual` | 无（已发布文件按 §5.7） |
| `ARCHIVE_SOURCE_MISSING` | `source` | 清单 id 在热区不存在 | `missingIds`, `count` | T2 置 `failed`，`active=0` |
| `ARCHIVE_SOURCE_CHANGED` | `source` | 热区 `resolveEventHash` ≠ `item.event_hash` | `changedIds`, `expectedHash`, `actualHash` | T2 置 `failed`，`active=0` |
| `ARCHIVE_SOURCE_COUNT_MISMATCH` | `source` | 热区条数/清单条数不一致 | `expectedCount`, `actualCount` | 同 `SOURCE_MISSING` |
| `ARCHIVE_ENCODE_FAILED` | `encode` | payload 无法 JSON 序列化/含非法值 | `causeCode`, `eventId` | prepared；无文件 |
| `ARCHIVE_TEMP_FAILED` | `temp` | `open('wx')`/write/fsync/close 失败 | `tempPath`, `causeCode` | prepared；临时文件可能残留 |
| `ARCHIVE_PUBLISH_FAILED` | `publish` | link/占位+rename 重试后失败 | `tempPath`, `absPath`, `causeCode`, `partialFinal` | prepared；可能留占位/临时 |
| `ARCHIVE_FILE_TARGET_EXISTS` | `publish` | 目标已存在且不可收养 | `absPath`, `existingDigest`, `existingCount`, `conflictName`, `conflictStatus` | prepared；目标原样 |
| `ARCHIVE_FILE_VERIFY_FAILED` | `verify` | 重读 digest/条数/ids/逐条 hash/JSON 失败 | `absPath`, `expectedDigest`, `actualDigest`, `expectedCount`, `actualCount`, `badIds` | prepared；本次新建文件按 §5.7 清理 |
| `ARCHIVE_FILE_MISSING` | `verify` | 幂等分支发现应存在文件不存在 | `absPath`, `status`, `digest` | 无 |
| `ARCHIVE_DIGEST_MISMATCH` | `read`/`verify` | 读到的文件 digest 与行不符 | `absPath`, `expectedDigest`, `actualDigest` | 无 |
| `ARCHIVE_FILE_COMMIT_UNKNOWN` | `commit` | COMMIT 结果未知且重读无法判定 | `archiveId`, `filePublished`, `fileDigest`, `reconcile`, `safeToRetry` | 文件保留；DB 可能是 prepared/file_written |
| `ARCHIVE_FILE_CLEANUP_FAILED` | `cleanup` | 临时文件删除失败 | `tempPath`, `causeCode` | 成功结果 + `warning` |
| `MEMORY_DB_BUSY`（现有） | `archive-file` / `archive` | 写锁在 deadline/busy_timeout 内未拿到 | 现有字段 + `op` | 无文件 |

约定：

- 所有错误都带 `archiveId`、`name`、`op`（如已知）；文件相关错误带 `absPath`；临时文件相关带 `tempPath`。
- `causeCode` 保留底层 `err.code`（`EPERM`、`EBUSY`、`EEXIST`、`ENOSPC` 等），不把底层错误吞成字符串。
- 不允许把 `ARCHIVE_FILE_TARGET_EXISTS` 伪装成“幂等成功”；只有内容与清单完全一致才允许收养。

### 3.6 归档文件 payload 契约（B 新增，C/D 需要确认）

B 写出的文件内容：

```
{"version":1,"events":[ ... ]}
```

- 末尾一个 `\n`（与 `life-archive.mjs:67` 的 `atomicWriteJson`、`sqlite-kernel.mjs:363` 的现有格式一致）。
- 事件顺序：`(at ASC, id ASC)`；同一输入必须产生逐字节相同的文件（决定 digest 可复现）。
- 每个事件只投影以下字段：
  `id`、`fp`、`seq`、`at`、`kind`、`text`、`title`、`dedupeKey`、`data`。
  - `dedupeKey` 用 camelCase（与 `hash.mjs:83` 的 `event.dedupeKey ?? event.dedupe_key` 兼容）；
  - `data` 保持数据库中的原始字符串（不二次 parse 再序列化），避免改变字节；
  - **不写 `hash` 字段**：文件里的 hash 由验证方按 `eventHash` 重算，避免“文件自称 hash”造成信任混淆。
- 不写 `name`、`archive_id`、`fp` 以外的归档元数据：元数据以 DB 为准；文件只保存事件载荷。
- 与 `store.verifyAgainstManifest`（`store.mjs:453-472`）兼容：它读 `payload.events`，逐条 `resolveEventHash`；上述字段满足 `eventHash` 的输入契约（`hash.mjs:74-87`）。

如果 C/D 需要额外元数据（例如 `archive_id` 写进文件），必须在本设计批准前提出；B 不擅自加字段。

## 4. TA-9：同名重试

### 4.1 当前 `archiveWrite` 为什么会覆盖旧文件

顺序（`sqlite-kernel.mjs:355-393`）：

1. `file = path.join(archiveDir, name + '.json')`（`:362`）；
2. `fs.writeFileSync(file, JSON.stringify(payload) + '\n')`（`:363`）——**直接截断/覆盖最终文件**；
3. 计算新文件 digest（`:364`）；
4. `begin(deadline, 'archive')`（`:367`）；
5. `INSERT INTO archives(...)`（`:369-371`）：如果同名行已存在，`archives.name` 主键或 `(fp,path)` 唯一约束失败；
6. catch `rollbackQuiet()`（`:388`），但**不回滚文件**。

于是第二次 `archiveWrite('a1', 不同 payload)` 的结果是：

- 旧文件已被新字节覆盖；
- DB 回滚，旧 `completed` 行的 `digest` 仍是旧值；
- `archiveRead('a1')` 读到新字节，digest 与行不符 → `ARCHIVE_DIGEST_MISMATCH`；
- 旧归档不可恢复。

即使第二次 payload 完全相同，也只是“碰巧字节相同”；`mtime`/inode 已被改写，且这个成功依赖覆盖而不是拒绝。

现有测试只证明了“第二次调用抛 UNIQUE”，没有证明旧文件仍可读、digest 不变（`kernel-init-contract.test.mjs:197-203`）；A 验收把 TA-9 移交给 B 是准确的。

### 4.2 新语义：同名同内容幂等，同名异内容冲突

**决定：`archiveWrite(name, payload)` 是 create-only + 内容幂等，不是 upsert。**

| 已存在的 `archives` 行 | 新 payload | 结果 |
| --- | --- | --- |
| 无 | 任意 | 创建新归档（走安全发布） |
| `completed`，`row.digest === newDigest`、`row.count === events.length`，候选路径命中同一物理文件，**且现有文件字节 digest 等于 `row.digest`** | 与旧文件逐字节相同 | **幂等成功**：返回旧 `{file, digest, count}`，`idempotent: true`；只读文件验证，**不重写文件** |
| `completed`，digest/count 相同，但行路径是旧绝对路径，或相对 path 只在旧根命中，文件字节 digest 等于 `row.digest` | 与旧文件逐字节相同 | **幂等成功 + `legacyPath: true`**：返回旧 `file`（旧路径），不写新根、不迁移；调用方按返回值识别旧位置 |
| `completed`，digest 或 count 不同 | 不同内容 | **`ARCHIVE_NAME_TAKEN`**：不创建临时文件、不碰旧文件；`info.existingDigest/newDigest/existingCount` |
| `completed`，digest/count 相同但文件缺失或字节 digest ≠ `row.digest` | — | 不改行、不覆盖；`ARCHIVE_FILE_MISSING` / `ARCHIVE_DIGEST_MISMATCH`，交 `repairArchives` |
| `prepared`/`file_written`/`indexed`（未完成） | 任意 | **`ARCHIVE_NAME_TAKEN`**：不碰旧行/旧文件；避免与 A/B/C/D 竞争 |
| `failed` | 任意 | `ARCHIVE_NAME_TAKEN`（name 仍被主键占用；A 的重试走 `archivePrepare`，不是 `archiveWrite`） |
| 无行但目标文件存在 | 与目标字节相同 | 内容收养：继续插入（上次崩溃的孤儿） |
| 无行但目标文件存在 | 字节不同 | `ARCHIVE_FILE_TARGET_EXISTS`；不覆盖 |

注意：相对 path 的旧行即使 `path` 字符串与本次新 `relPath` 相同，只要实际命中旧根，就返回 `legacyPath: true`；B 不因为“字符串一样”就假设文件在新根。

为什么不是“同名总是幂等”：

- 同名不同 payload 若被当成 upsert，会违反 R5 硬约束 1/5，并让 `completed` 行的 digest 失效；
- 若总是拒绝（包括相同 payload），则失去 R5 硬约束 4 要求的明确重试语义；内容相同应可安全重试。

为什么用“内容”而不是“调用次数”区分：

- 文件系统没有可靠的调用身份；内容 digest 是唯一可验证的身份；
- `archive_id` 属于 A 的新流程，legacy `archiveWrite` 没有 `archive_id`，不能要求调用方提供。

### 4.3 新 `archiveWrite` 算法（设计，不写代码）

在 `BEGIN IMMEDIATE` 内：

1. 校验 `payload.events` 是数组；`name` 先做“非空字符串”基础校验（**不**先做大写/保留名拒绝，否则旧的大写 name 行无法被幂等命中）；
2. 按 raw `name` 查行：
   - 有行 → 按 §4.2 处理幂等/冲突（幂等判定按 §2.2：legacy 行读新根后旧根，A 行只读新根；读现有文件并验字节 digest，不能只看 `row.digest`）；**旧行即使 name 大写也走这条只读分支**；
   - 无行 → 进入新名称校验（§2.3），计算 `relPath = archiveRelPath(name)`、`newAbs = path.resolve(newRoot, relPath)`、`legacyAbs = path.resolve(legacyRoot, relPath)`；**不要**再手工拼 `${name}.json`，否则 `name` 本身以 `.json` 结尾时会产生 `a.json.json` 与 `a.json` 两个身份（`init.mjs:115-121`）；
3. 新名称才做目标预检：`assertNoForeignTarget(fp, name, [newAbs, legacyAbs])`；
4. 目标文件存在但无行：
   - **新根**目标存在：读字节；与本次 `JSON.stringify(payload)+'\n'` 逐字节比较；相同 → `adoptedExisting = true`；不同 → `ARCHIVE_FILE_TARGET_EXISTS`；
   - **只有旧根**存在、新根缺失：`ARCHIVE_FILE_TARGET_EXISTS`（`info.legacyCandidate`）；`archiveWrite` 是 legacy 通道，不跨根收养旧孤儿，避免把已删除/来源不明的旧文件复活；
5. 若未收养：写临时文件 → no-clobber 发布（§5）；
6. 重读验证（digest、条数；legacy payload 不要求 `version`/事件字段形状，因为它是调用方自定义对象）；
7. 在 T1 内写 `archives`：
   - `INSERT ... status='prepared'`，`path = relPath`（相对），`archive_id = NULL`；
   - `INSERT archive_items`，`event_hash = eventHash(ev)`（**修正 I-9**）；
   - `UPDATE status='file_written', digest, count`；
   - `INSERT OR REPLACE archive_events`（保持旧兼容行为）；
   - `UPDATE status='indexed'`；
   - `UPDATE status='completed', count, completed_at`；
8. COMMIT；失败按 §4.4。

注意：`archiveWrite` 的 `archive_events` 与 `completed` 是 legacy 一次性通道，B 保留其“直接完成”的语义（不改成 C/D 两段）；新 A 流程绝不走 `archiveWrite`。

### 4.4 失败与补偿

| 失败点 | 文件状态 | 动作 |
| --- | --- | --- |
| 预检冲突/幂等 | 未碰文件 | 直接返回/抛错 |
| 临时写失败 | 临时可能残留 | 回滚；删除临时（best effort）；旧文件不动 |
| 发布失败 | 最终可能已有他人文件 | 回滚；删除本次临时；旧文件不动 |
| DB 写入失败（已发布，`createdFinal=true`，仅 legacy `archiveWrite` 无行） | 本次新建的最终文件 | 回滚；**删除本次新建文件**（补偿，因为无 DB 行指向它）；删除失败则报 `ARCHIVE_FILE_CLEANUP_FAILED` 并保留孤儿 |
| DB 写入失败（已发布，`adoptedExisting=true`） | 文件在本次之前就存在 | **不删除**；回滚；报错 |
| COMMIT 未知（legacy `archiveWrite`） | 文件合法 | 重读：行存在且 `completed`/digest 一致 → 成功；能确定事务未提交且 `createdFinal` → 删除并报未知；**无法确定 → 保留文件**，报 `ARCHIVE_FILE_COMMIT_UNKNOWN` |

`createdFinal` 只能由本次 `link` 成功或本次 `open('wx')` 预留证明；`EEXIST` 后收养不能标记为 `createdFinal`。

**与 §5.7 的边界**：`archiveWriteFile` 始终有 `prepared` 行，DB 失败时文件是“未记账发布”，**保留**给下一次收养；上表“删除本次新建文件”只适用于 legacy `archiveWrite`（它没有 `archive_id`，没有行能收养孤儿）。两者不矛盾：是否保留取决于“是否存在一个可收养的 DB 行”。

### 4.5 旧 `archiveWrite` 兼容策略（明确列出破坏点）

保留：

- 函数签名 `archiveWrite(name, payload)`；
- 返回 `{ file, digest, count }`（新增 `idempotent`/`adopted` 是增量字段）；
- 写 `archive_events`、直接 `completed` 的 legacy 语义；
- 旧行（绝对路径）仍可被 `archiveRead`/`archiveInspect` 读。

有意改变（必须在 B 的测试与发布说明中列明）：

1. 新文件写到 `<dbDir>/archive/`，不再是 `<dbDir>/archives/`；`file` 返回值随之变化；`name` 以 `.json` 结尾时只保留一个 `.json`（以 `archiveRelPath` 为准，不再手工追加）。
2. 同名第二次调用不再抛 `UNIQUE constraint failed`；相同内容返回成功，不同内容抛 `ARCHIVE_NAME_TAKEN`。
3. 外部持锁时，`archiveWrite` 在写文件**之前**就 `begin`，失败不会留下最终文件（`kernel-init-contract.test.mjs:306-312` 的孤儿断言必须反转）。
4. `archive_items.event_hash` 改为规范化 `eventHash`，不再是 `sha256(JSON.stringify(ev))`（I-9）；这让 legacy 行能被 `verifyAgainstManifest` 复核，但如果旧代码依赖旧 hash 值，需要一次性重算/接受旧行不可复核（旧行仍可读，因为 read 用文件 digest，不用 item hash）。
5. `meta().archiveDir` 变为新根（§2.7）。

兼容旧大写 name：旧行已存在时，`archiveWrite` 只按 `row.path` 做只读幂等/冲突判定，不再用新名称规则拒绝；只有**创建新行**传大写 name 才 `ARCHIVE_FILE_NAME_INVALID`。这样旧归档仍可被同名重试命中，而不会因为升级后校验变严而失去幂等入口。

不改变：

- 不把 `archiveWrite` 改成需要 `archive_id`；
- 不把 legacy 行纳入 A 的 `archivePrepare` 重试逻辑；
- 不迁移旧根文件。

## 5. 文件发布协议

### 5.1 总体顺序

```
校验 → T1 BEGIN → 预检/收养判定 → 读源 → 编码 → 临时文件+fsync
     → no-clobber 发布 → 重读最终文件+验证 → 条件 UPDATE → COMMIT
```

**文件先于 DB 状态**，DB `COMMIT` 是唯一提交点。原因见 §5.7。

### 5.2 临时文件

- 位置：与最终文件**同一目录**（保证同一文件系统/卷，`link` 与 `rename` 不会 `EXDEV`）。
- 命名：`.<finalBasename>.tmp.<owner>.<nonce>`，其中 `owner` 是 `archiveId`（legacy `archiveWrite` 用 `name`），例如 `.arc-1a2b3c4d-5e6f7a8b9c0d.json.tmp.arcid-....a1b2c3`。
  - 前缀 `.` 降低被普通目录扫描误读的概率；
  - `archiveId` 用于 repair 关联；
  - `nonce` 每次尝试随机（`crypto.randomBytes(8).toString('hex')`），避免两个进程/两次重试撞名。
- 路径长度预检必须同时覆盖最终路径和临时路径：临时名比最终名多约 40 字符，只检查最终路径会在 Windows MAX_PATH 上先失败于临时文件。两者都 `< 240`，否则 `ARCHIVE_FILE_PATH_INVALID`。
- 打开：`fs.openSync(tmp, 'wx', 0o600)`（`O_CREAT|O_EXCL|O_WRONLY`）。`EEXIST` 时换 nonce 重试，最多 5 次；仍失败 → `ARCHIVE_TEMP_FAILED`。
- 写入：循环 `fs.writeSync` 直到全部字节；任何短写都继续，不假设一次写完。
- 持久化：`fs.fsyncSync(fd)`；关闭 fd。**fsync 必须在发布前完成**，否则崩溃可能留下“目录项存在但内容为空”的最终文件。
- 临时文件不 `rename` 到最终名（除非 fallback 的占位方案，§5.3）。

### 5.3 no-clobber 发布

**主路径：硬链接（link）**

1. `fs.linkSync(tmp, final)`。
   - 成功：最终名与临时名指向同一 inode；内容已 fsync；`final` 从出现的第一刻就是完整内容。
   - `EEXIST`：目标已存在 → 进入“已存在判定”（§3.4），不覆盖。
   - `EPERM`/`EACCES`/`EBUSY`/`ENOTSUP`/`EMLINK`/`EXDEV`：进入 fallback。
2. 成功后 `fs.unlinkSync(tmp)`（best effort）。失败只记 `tempLeftover`，不影响成功；repair 可清理。
3. 目录 fsync（best effort，§5.8）。

为什么 `link` 是主路径：

- `link(2)` 在目标存在时返回 `EEXIST`，是**原子 no-clobber**；
- 链接与临时文件同目录，保证同卷；
- 链接成功后最终文件立即可见且内容完整，不存在“半写最终文件”窗口。

**Fallback：O_EXCL 占位 + rename 覆盖自己的占位**

仅在 `link` 因文件系统/权限不支持时使用：

1. `fd = fs.openSync(final, 'wx', 0o600)`：
   - `EEXIST` → 目标已存在，走“已存在判定”，**绝不**继续；
   - 其他错误 → 重试/失败。
2. `fs.closeSync(fd)`：现在 `final` 是一个由本进程独占创建的**空占位**；其他协作进程看到它存在，不会写。
3. `fs.renameSync(tmp, final)`：
   - 这一步确实会替换目标；但目标是我们刚用 `O_EXCL` 创建的空占位，不是旧归档、不是别人的文件；
   - 崩溃窗口：占位存在、rename 未完成 → 最终文件可能是 0 字节；repair 用“占位 + 同 archiveId 的临时文件”识别并隔离（§7）。
4. 成功后临时文件已不存在（rename 消费）；目录 fsync best effort。

如果 `rename` 返回 `EPERM`/`EBUSY`（Windows 杀软/索引器占用）：有界重试（50/100/200ms，最多 3 次）；仍失败 → `ARCHIVE_PUBLISH_FAILED`，`info.partialFinal = true`，保留占位与临时，交给 repair。

### 5.4 为什么不能直接 rename 覆盖

- POSIX `rename(2)`：目标存在时**静默替换**。
- Windows：Node/libuv 的 `fs.rename` 使用 `MoveFileExW` 且带 `MOVEFILE_REPLACE_EXISTING` 语义，目标存在时同样替换。
- “先 `existsSync(final)` 再 `rename`”是 TOCTOU：两个重试都可能通过检查，后一个覆盖前一个；这正是 TA-9 的根因。
- `rename` 在 Windows 上还可能因目标被打开而 `EPERM/EBUSY`，不能假设“原子且不覆盖”。

因此：

- 绝不对“任意已存在文件”调用 `rename`；
- 只对“本进程用 `O_EXCL` 创建的空占位”调用 `rename`；
- 对普通目标，用 `link` 的 `EEXIST` 作为 no-clobber 判定。

### 5.5 Windows 失败矩阵

| 操作/错误 | 含义 | 处理 |
| --- | --- | --- |
| `link` → `EEXIST` | 目标已存在 | 重读目标；与 intended 一致 → 收养；否则 `ARCHIVE_FILE_TARGET_EXISTS`；删本次临时 |
| `link` → `EPERM` | 文件系统不支持硬链接 / 权限 / 杀软 | 重试 2 次（短退避），再 fallback |
| `link` → `EACCES` | 权限 | 同 `EPERM`；若 fallback 也 `EACCES` → `ARCHIVE_PUBLISH_FAILED` |
| `link` → `EBUSY` | 目标/目录被占用 | 有界重试；再 fallback |
| `link` → `ENOTSUP`/`EMLINK`/`EXDEV` | 不支持/链接数上限/跨卷 | 直接 fallback |
| fallback `open('wx')` → `EEXIST` | 竞态：别人先创建 | 走已存在判定，不写 |
| fallback `rename` → `EPERM`/`EBUSY` | 占位被占用 | 重试 3 次；失败保留占位+临时，报 `ARCHIVE_PUBLISH_FAILED` |
| `unlink(tmp)` → `EPERM`/`EBUSY` | 临时被占用 | 非致命；成功结果 + `warning.tempLeftover` |
| `fsync(dir)` → `EPERM`/`EINVAL` | Windows 不支持目录 fsync | 忽略，记 `durability: 'best-effort'` |
| `fsync(file)` → `EIO`/`ENOSPC` | 磁盘错误 | `ARCHIVE_TEMP_FAILED`；不发布 |

Windows 额外注意：

- 临时文件必须先 `close` 再 `link`/`rename`；Node 默认共享模式允许读，但杀软可能短暂占用；重试即可。
- 不要在 `final` 仍打开时 `rename` 覆盖它；fallback 的顺序是 close 占位 → rename。
- 路径总长度预检（§2.2），避免 `MAX_PATH` 让 `link`/`rename` 返回 `ENAMETOOLONG`。

### 5.6 发布后重读与验证

发布成功后，B 必须**重新打开最终文件**（不是读临时文件）做以下检查，全部通过才允许 UPDATE：

1. `bytes = fs.readFileSync(absPath)`；`actualDigest = sha256Buffer(bytes)`（`hash.mjs:64-71`，按字节，不先 `toString`）。
2. `actualDigest === intendedDigest`。
3. `bytes.length > 0`；UTF-8 解析为 JSON 成功。
4. `parsed.version === 1`；`Array.isArray(parsed.events)`。
5. `parsed.events.length === row.expected_count`。
6. id 集合：排序后的 `parsed.events.map(e => String(e.id))` 与 `items.map(i => i.event_id)` **完全相等**（无重复、无缺失、无多余）。
7. 逐条：`eventHash(ev)`（`hash.mjs:74-87`）等于对应 `item.event_hash`；任何一条不等 → `badIds`。
8. `idsDigest(parsed.events.map(e => e.id)) === row.ids_digest`。
9. 每条事件 `id/fp/at/kind/text` 类型合法；`fp` 等于 `row.fp`（防止清单串 fp）。
10. 可选强化：`fs.statSync(absPath).isFile()` 且不是符号链接（`lstat`）；发布路径不允许 symlink 目标。

验证失败的处理：

- 如果本次是 `link` 新建（`createdFinal=true`）且失败原因是文件内容不匹配：文件是我们刚创建的坏文件，删除它（或隔离，§5.7），防止污染后续收养；返回 `ARCHIVE_FILE_VERIFY_FAILED`。
- 如果本次是 `EEXIST` 后的“收养候选”：**绝不删除**目标；返回冲突。
- 如果本次是 fallback 且占位已 rename：文件是本次创建的，按 `createdFinal` 处理。

### 5.7 与 SQLite 事务无法原子的最终一致性方案

事实：文件系统与 SQLite 没有跨资源两阶段提交。B 选择“**文件先发布、DB 后提交、已发布合法文件永不回滚删除**”：

1. **DB COMMIT 是提交点**。`file_written` 行存在 ⇔ B 已成功验证过文件。
2. 文件先出现、DB 仍 `prepared` 的窗口是**合法的中间态**；`archiveRead` 不会把 prepared 当 completed 读（digest 为空），`archiveInspect` 能看到文件。
3. 崩溃后，下一次 `archiveWriteFile` 或 `repairArchives` 用清单**收养**这个文件：重算 digest/条数/逐条 hash，全部一致才 UPDATE。收养不重写字节。
4. 如果文件与清单不一致：不覆盖、不删除，报冲突。因为无法证明它是“我们上次写的半成品”还是“别人的文件/被篡改的证据”。
5. 如果 DB 更新失败但文件是本次新建且验证通过：**保留文件**（可能是下次收养的对象），只回滚 DB；返回错误里 `filePublished: true`，让调用方知道可以重试。此条只适用于 `archiveWriteFile`（有 prepared 行可收养）；legacy `archiveWrite` 无行，按 §4.4 补偿删除。
6. 只有“本次新建但验证失败”的坏文件才删除/隔离；只删除能证明由本次创建的，不删除既有文件。
7. C/D 在推进前必须再次验证文件 digest（`store.mjs:154-176` 已这么做；C/D 不能用 B 的成功当永久保证），因为 B 返回后文件仍可能被外部修改。

这个方案是 at-least-once + 内容幂等，不是 exactly-once；这是文件系统 + DB 的物理限制下可执行的方案。

### 5.8 目录 fsync 的现实边界

- POSIX 上 `fsync(file)` 只保证内容，目录项持久化需要 `fsync(dir)`；
- Windows 上 Node 打开目录/`fsync` 通常返回 `EPERM`/`EINVAL`，没有可移植的目录 fsync；
- B 做 best-effort 目录 fsync，并把结果记录为 `durability: 'full' | 'best-effort'`；
- 若掉电后目录项丢失：DB 可能已是 `file_written` 而文件不存在。这不是 B 能消除的窗口；`repairArchives`/`archiveWriteFile` 的“缺文件恢复”分支（§7）负责把它变成可见冲突或从热区重建，绝不让 C/D 在缺文件时继续。

## 6. 崩溃恢复矩阵

假设 B 的发布序列是：临时文件 fsync → `link`（或占位+rename）→ 重读验证 → UPDATE → COMMIT。下表覆盖每个崩溃点。所有“重启后”动作都由 `repairArchives` 或下一次 `archiveWriteFile` 执行，且都在 `BEGIN IMMEDIATE` 内。

| # | 崩溃点 | DB 状态 | 最终文件 | 临时/其它 | 重启判定 | 自动动作 | 归类 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | T1 BEGIN 前 | prepared | 无 | 无 | 无发布痕迹 | 重试从头开始 | 自动完成 |
| 2 | BEGIN 后、读源前 | prepared（事务回滚） | 无 | 无 | 同上 | 重试 | 自动完成 |
| 3 | 读源/编码中 | prepared | 无 | 无 | 同上 | 重试 | 自动完成 |
| 4 | 临时文件写入中 | prepared | 无 | 部分临时文件 | 临时文件存在，最终不存在 | 删除临时（见 §7 安全条件），保留 prepared | 自动清理 |
| 5 | 临时 fsync 后、发布前 | prepared | 无 | 完整临时文件 | 同上 | 删除/保留临时，保留 prepared；重试会重新生成（nonce 不同） | 自动清理 |
| 6 | `link` 成功、未 unlink 临时 | prepared | 完整合法文件 | 临时文件（同 inode） | 最终文件通过清单验证 | 收养 → `file_written`；删除临时 | 自动完成 |
| 7 | fallback 占位已建、rename 前 | prepared | 0 字节占位 | 完整临时文件 | 最终为空/不完整，且有同 archiveId 临时 | 隔离占位（改名 `.partial...`），删临时，保留 prepared | 自动清理 |
| 8 | fallback rename 完成 | prepared | 完整合法文件 | 无（rename 消费） | 最终文件通过验证 | 收养 → `file_written` | 自动完成 |
| 9 | 发布后、重读验证前 | prepared | 完整合法文件 | 可能无临时 | 通过验证 | 收养 → `file_written` | 自动完成 |
| 10 | 验证后、UPDATE 前 | prepared | 完整合法文件 | 可能无临时 | 通过验证 | 收养 → `file_written` | 自动完成 |
| 11 | UPDATE 执行后、COMMIT 前（进程被杀） | prepared（回滚） | 完整合法文件 | 可能无临时 | 通过验证 | 收养 → `file_written` | 自动完成 |
| 12 | COMMIT 已返回成功、进程随后崩溃 | file_written | 完整合法文件 | 无 | 行与文件一致 | 无需动作 | 已完成 |
| 13 | COMMIT 结果未知（进程还活着） | prepared 或 file_written | 完整合法文件 | 无 | 只读重读 + 文件验证 | 已提交 → 成功；prepared → 重做条件 UPDATE；仍未知 → 报未知、`safeToRetry` | 自动/报未知 |
| 14 | COMMIT 后掉电、目录项丢失 | file_written | **缺失** | 无 | 行说 file_written，文件不存在 | 不推进；报告 `missing`；若热区仍在且清单 hash 仍匹配，可由显式恢复重建并校验 `row.digest`；否则冲突 | 报冲突/显式恢复 |

不可自动完成的点：

- 最终文件存在但与清单不一致（外来文件、篡改、错误内容）→ 冲突，保留 prepared；
- 占位存在但无法证明是本次创建的（没有同 archiveId 临时文件）→ 冲突，不动；
- `file_written`/`indexed` 文件损坏 → 冲突，不覆盖；
- DB 行与文件 digest 互相矛盾且无法判断哪边是权威 → 冲突，交人工。

禁止规则（必须写进实现与测试）：

1. **禁止**在 `prepared` 没有文件时删除 `archives`/`archive_items`（I-6）。
2. **禁止**用 `rename`/`writeFile` 覆盖任何已存在的最终文件；只有“本次 `O_EXCL` 占位”例外。
3. **禁止**删除验证失败但来源不明的文件；只隔离/删除能证明本次创建的坏文件。
4. **禁止**在 `file_written`/`indexed` 缺文件时直接置 `completed`；C/D 不得跳过 digest 验证。
5. **禁止**把“临时文件存在”当作“归档已成功”；临时文件永远不是权威载荷。
6. **禁止**在 `failed` 行上复用旧文件；重试必须走 A 的新 `archivePrepare`。

## 7. `repairArchives` 规则

### 7.1 现有实现为什么必须改

`store.mjs:531-584` 的 `repairArchives` 把 `prepared` 当“未完成、可丢弃”：

- `:537-544`：prepared + 文件不存在 → 删除 `archive_items` 和 `archives`，action `dropped-empty-prepared`；
- `:546-551`：prepared + 文件存在 → 直接 `markFileWritten`、`indexArchive`、`completeArchive`（跨到 C/D）；
- `:553-565`：file_written/indexed → 直接完成；
- `:567-580`：任何异常 → 置 `failed` 并 `active=0`。

这些行为在 A 之前或许合理（prepared 只是 Adapter 的临时认领），但在 A 之后，**`prepared` 是用户已经确认、必须被落地的持久意图**。删掉它等于静默丢失一次归档请求；跨到 C/D 又违反阶段边界。B 必须修正。

### 7.2 按状态/文件的策略表

下表所有“最终文件存在/缺失”都按 §2.2 判定：**A 行只看新根**；legacy 行先新根、后旧根。**修复写只写新根**，旧根只读；A 行在旧根的同名文件不算“有文件”，只作为 `legacyCandidate` 诊断。`legacyPath` 只属于 legacy 行。

| 状态 | 最终文件 | 临时文件 | 判定 | 动作 | DB |
| --- | --- | --- | --- | --- | --- |
| `prepared` | 无 | 无 | 合法中间态（B 还没跑/还没重试） | 保留；报告 `awaiting-file` | 不改 |
| `prepared` | 无 | 有 | 上次崩溃残留（A 行，新根） | 删除临时（仅当能证明同 archiveId、路径解析到新根且无活跃写锁；§7.3）；报告 `cleaned-temp` | 不改 |
| `prepared` | 存在，通过清单验证（digest、count、ids、逐条 hash） | 任意 | 上次已发布未记账 | 收养：`markFileWritten`；A 行清理同 owner 的残留临时（§7.3 安全条件）；A 行到此为止；legacy 行不碰文件、可继续（§7.7） | `file_written` |
| `prepared` | 存在，0 字节/明显不完整，且有同 archiveId 临时 | 有 | fallback 崩溃占位（仅 A 行） | 把最终文件改名为 `.partial.<archiveId>.<ts>` 隔离；删临时；保留 prepared；legacy 行报 `conflict` 不动旧根 | 不改 |
| `prepared` | 存在，但不是普通文件（目录/符号链接） | 任意 | 目标被占 | 报告 `conflict`; 不删除、不改名 | 不改 |
| `prepared` | 存在，普通文件但不匹配清单 | 任意 | 外来/篡改/坏文件 | 报告 `conflict`；不覆盖、不删除 | 不改 |
| `file_written` | 存在，digest 匹配 | 任意 | 正常 | 报告 `ok`；不推进 | 不改 |
| `file_written` | 不存在（A 行） | 任意 | 文件丢失（目录项丢失/被删） | 若热区仍在且清单 hash 仍匹配：复用内部 `publishArchiveFile` + `verifyAgainstManifest`（不是公共 `archiveWriteFile` 的幂等分支）重建，只补文件、不改状态；新文件 digest 必须等于 `row.digest`。成功报告 `restored-file`；否则 `conflict` | 不改状态 |
| `file_written` | 不存在（legacy 行，`archive_id` 为 NULL） | 任意 | 旧根文件丢失 | 不写旧根、不迁移；报告 `conflict`（旧根只读，B 不替它恢复） | 不改 |
| `file_written` | 存在，digest 不匹配/非法 JSON | 任意 | 损坏/篡改 | 报告 `conflict`；不覆盖、不删除 | 不改 |
| `indexed` | 同 `file_written` 的各行 | 任意 | 同上 | 同上；`indexed` 仍不推进 | 同上 |
| `completed` | 任意 | 任意 | 终态 | **跳过**，不碰文件、不改 DB | 不改 |
| `failed` | 任意 | 任意 | 终态 | 跳过；报告 `stillPending` | 不改 |

`repairArchives` **不修改 `archive_items.active`**：收养、补文件、隔离、冲突都不动 claim；只有 `archiveWriteFile` 的确定性源失败 T2 会把 `active` 置 0（§3.4/§8.6）。这样“prepared 无文件”永远不会被 repair 误释放或误删。

对 legacy 行（`archive_id IS NULL`）额外限制：repair 只做只读检查、DB 状态推进和最终 `completed`，**不创建/移动/删除任何文件，包括旧根里的临时文件**；需要文件修复的 legacy 行一律报告 `conflict`，交人工或 P3。

### 7.3 `repairArchives` 的执行模型

- 外层按 `status <> 'completed'` 列出候选（含 `failed`，但 failed 只报告）。
- **对每个候选单独开 `BEGIN IMMEDIATE`**（不是整个 pass 一个事务）：
  1. 在事务内**重新读行**；状态/`updated_at` 与候选列表不一致 → 跳过（并发已处理）；
  2. 在事务内做文件检查/发布/更新；
  3. COMMIT/ROLLBACK。
- 这样 repair 与 `archiveWriteFile` 在跨进程上互斥（两者都拿写锁），不会被对方在文件写入中途打断；同时不会长时间阻塞全部写者。
- 临时文件删除的安全条件（仅 A 行，且临时/最终路径都解析到新根）：
  - 临时文件名解析出的 `archiveId` 等于当前行；
  - 本次持有 `BEGIN IMMEDIATE`（没有其它协作进程正在写）；
  - 临时文件 `mtime` 早于本次 pass 开始时间，或行状态仍是 `prepared` 且最终文件不存在；
  - 不满足任一条 → 不删，仅报告。
- 占位隔离（仅 A 行，新根）：`fs.renameSync(final, partialName)`，`partialName` 必须唯一且不存在（`fs.linkSync` 检查或 nonce 重试）；隔离失败 → 报冲突，不删占位。

### 7.4 报告形状与 action 名

报告形状固定为 `{ recovered, stillPending, conflicts, errors }`：`conflicts` 放“可判定但不自动修”的冲突（`name/status/code/reason`），`errors` 只放未预期异常（I/O 抛错、报告构造失败等）；不要把冲突混进 `errors` 让调用方靠字符串猜。保留 `{ recovered, stillPending, errors }` 的向后兼容字段。建议 action：

- `awaiting-file`（prepared 无文件，保留）
- `cleaned-temp`
- `adopted-file`（prepared + 合法文件 → `file_written`）
- `restored-file`（file_written/indexed 缺文件重建）
- `quarantined-partial`
- `ok`
- `conflict`
- legacy 行保留：`prepared+file → completed`、`file_written → completed`、`indexed → completed`

`stillPending` 至少包含 `{name,status,reason}`；`errors` 包含 `{name,status,code,message}`。所有 action 不得再出现 `dropped-empty-prepared`。

### 7.5 与 `archiveRead`/`archiveInspect` 的职责边界

| 函数 | 允许读 | 允许写 | 允许删/改名 | 失败语义 |
| --- | --- | --- | --- | --- |
| `archiveRead(name)` | 行 + 文件 | 否 | 否 | `ARCHIVE_NOT_FOUND`、`ARCHIVE_NOT_READY`（digest 为空）、`ARCHIVE_FILE_MISSING`、`ARCHIVE_DIGEST_MISMATCH`、`ARCHIVE_FILE_INVALID` |
| `archiveInspect(name)` | 行 + 文件元数据 | 否 | 否 | 未知 `status: null`；读失败按 A-10 的 `ARCHIVE_READ_FAILED` |
| `repairArchives()` | 行 + 文件 | 仅状态推进/补 digest/补文件 | 仅临时文件与“本次创建的坏文件/占位隔离” | 返回报告，不抛整体失败 |
| `archiveWriteFile(id)` | 行 + 清单 + 热区 + 文件 | 发布文件、推进 `file_written` | 临时文件、可证明本次创建的坏文件 | 抛 `KernelError` |

**legacy 行收窄**：上表是 A 行（`archive_id IS NOT NULL`）的权限。`archive_id IS NULL` 的 legacy 行在 `repairArchives` 中**只能读文件、推进 DB 状态、最终 `completed`**；不得创建/移动/改名/删除任何文件（包括旧根临时文件），缺失/损坏/占位一律 `conflict`（§7.7）。这条收窄优先于上表的“允许写/删”。

`archiveRead` 的修正：

- 解析改用 §2.2；不再直接 `fs.readFileSync(row.path)`（I-5）；
- `row.digest == null` → `ARCHIVE_NOT_READY`（prepared 不能被当历史读）；
- `ENOENT` → `ARCHIVE_FILE_MISSING`（带 `absPath`、`legacyCandidate`）；
- 仍按字节算 digest；不信任 `row.digest` 之外的任何东西。

`archiveInspect` 的扩展（只读）：

- 用统一解析器；
- 增加 `tempExists`、`tempPath`、`targetKind`（file/dir/symlink/missing）供 repair/诊断；
- 不解析 payload、不验证清单（A-10 的“只看文件元数据”语义保持）。

### 7.6 现有测试的预期修改（B 实现时）

- `whale/tests/sqlite-adapter.test.mjs:130-135`（I 崩溃：prepared 无文件 → 删任务）必须改为“保留 prepared，报告 awaiting-file”；
- `:207-220`（indexed 后文件损坏 → repair 置 failed）必须改为“冲突、不覆盖、不改状态”；
- `whale/tests/kernel-init-contract.test.mjs:192-221`（KI-5）改为 `ARCHIVE_NAME_TAKEN`/幂等语义；
- `:292-321`（KI-9）改为“无孤儿最终文件、DB 0 行、stage 仍为 archive”；
- `whale/tests/archive-a.test.mjs:941-960`（A-25）改为 `meta().archiveDir = dir/archive`，并补 `legacyArchiveDir`；
- 新增 `whale/tests/archive-b.test.mjs` 覆盖 §10。

### 7.7 legacy 行的例外

`store.repairArchives` 同时服务 legacy Adapter 行（`archive_id IS NULL`）。这些行没有 A 的 `archive_id`，其 `prepared → completed` 是 Adapter 旧契约的一部分。B 的分阶段规则是：

- `archive_id IS NOT NULL`（A 行）：repair 最多推进到 `file_written`，绝不 `indexArchive`/`completeArchive`；**只写、只收养新根文件**；旧根同名文件只作为诊断，不读、不移动、不复制；
- `archive_id IS NULL`（legacy）：在文件验证通过后，允许沿用现有 `markFileWritten → indexArchive → completeArchive`（这是 legacy 自己的 C/D），但**仍然禁止** prepared 无文件删除、禁止覆盖坏文件；legacy 的文件缺失/占位/临时一律只报告，不写旧根。

这是有意的双轨；如果审查认为 legacy 也不应代 C/D，则 B 需要把 legacy 的 repair 也降为只到 `file_written`，并要求 C/D 接手——这属于 §11 的裁决项。

## 8. 幂等与并发

### 8.1 同 `archive_id` 重复执行

| 调用时状态 | 文件 | 行为 | 返回 |
| --- | --- | --- | --- |
| `prepared` | 无 | 正常发布 → `file_written` | `{ status:'file_written', digest, count, adopted:false }` |
| `prepared` | 有且通过清单 | 收养 → `file_written`（不重写） | `{ status:'file_written', adopted:true }` |
| `prepared` | 有但不匹配 | 冲突，不覆盖 | `ARCHIVE_FILE_TARGET_EXISTS` |
| `file_written` | digest 匹配 | 幂等返回 | `{ status:'file_written', already:true }` |
| `file_written` | 缺失/损坏 | 不重写，报错交 repair | `ARCHIVE_FILE_MISSING` / `ARCHIVE_DIGEST_MISMATCH` |
| `indexed` | digest 匹配 | 幂等返回（B 不推进） | `{ status:'indexed', already:true }` |
| `indexed` | 缺失/损坏 | 同 `file_written`，不重写，报错交 repair | `ARCHIVE_FILE_MISSING` / `ARCHIVE_DIGEST_MISMATCH` |
| `completed` | digest 匹配 | 幂等返回（B 不碰） | `{ status:'completed', already:true }` |
| `completed` | 缺失 | 报错，不重建（终态只读） | `ARCHIVE_FILE_MISSING` |
| `failed` | 任意 | `ARCHIVE_FILE_BAD_STATUS` | 错误 |

### 8.2 不同 `archive_id` 抢同一 path

- 正常情况下，A 的 `archivePrepare` 在写事务内用 `takenName` + `(fp,path)` 已阻止同 path；B 的新 name 规则又消除了大小写变体。
- 手工构造/legacy 绝对行造成的跨形态冲突，由 §2.6 的 `assertNoForeignTarget` 在 T1 内阻止。
- 即使预检被绕过，发布阶段的 `link` `EEXIST` 会让第二个发布者进入“已存在判定”：内容不匹配 → `ARCHIVE_FILE_TARGET_EXISTS`，**不覆盖**；第一个文件保持原样。
- 两个不同 `archive_id` 的清单若恰好内容完全相同（同一批事件），第二个会被“内容收养”吗？**不会**：收养只针对**同一 `archive_id`** 的 prepared 行；不同 `archive_id` 在预检阶段就报 `ARCHIVE_FILE_TARGET_EXISTS`，因为目标文件已有对应行（第一行的行路径解析到同一目标）。收养分支必须先满足“DB 中没有其它行指向该目标”。

### 8.3 两个进程同时写

- **同 `archive_id`**：两个进程各自 `BEGIN IMMEDIATE`。先拿到锁的发布并提交；后拿到锁的看到 `file_written`，走幂等分支（文件 digest 匹配），返回 `already:true`。只有一个最终文件，只有一次状态推进。
- **同 name 的 legacy `archiveWrite`**：同样被写锁串行化；第二个看到 `completed` 行，内容相同 → 幂等，不同 → `ARCHIVE_NAME_TAKEN`。
- **不同 `archive_id` 不同 path**：在 SQLite 写锁上串行，吞吐下降但语义正确；B 不做并行发布（简化正确性）。
- **进程在持有写锁时崩溃**：SQLite 自动回滚/释放锁；文件残留按 §6 处理。
- **进程在 BEGIN 前崩溃**：无任何影响。
- **另一个进程是 C/D**：C/D 的写事务与 B 串行；C 只会在 `file_written` 之后看到行。

### 8.4 DB gate / 唯一索引 / 文件锁的分工

| 机制 | 覆盖范围 | 在 B 中的职责 | 不负责 |
| --- | --- | --- | --- |
| A 的进程内 `gate` | 同一个内核实例 | 串行化同进程的 prepare/write/inspect | 跨进程 |
| SQLite `BEGIN IMMEDIATE` | 同 DB 的所有协作进程 | **跨进程互斥**；覆盖“读清单→写文件→UPDATE→COMMIT”整个窗口 | 非协作进程（手工脚本、外部编辑器） |
| `archives.name` PK / `(fp,path)` / `archive_id` 部分唯一 / claim 唯一 | DB 行 | 身份、claim、raw path 的唯一性 | 绝对 vs 相对、大小写、跨 `fp` 的物理同文件 |
| 写事务内 `assertNoForeignTarget` | DB 行 + 解析后的物理路径 | 补上上一条的缺口 | 非协作进程 |
| `link` no-clobber | 文件系统 | 最后一道“不覆盖”保护 | 半写窗口（fallback 占位方案有，但由 DB 提交点兜底） |
| 文件锁（`*.lock`） | — | **B 不引入** | — |

为什么不用文件锁：

- 文件锁需要处理 stale lock、PID 复用、Windows 共享模式、锁文件本身被 AV 占用等一整套问题；
- SQLite 写锁已经提供跨进程互斥，且进程死亡自动释放；
- `link` 的 `EEXIST` 已经保证即使锁失效也不会覆盖；
- 若未来出现非 SQLite 写入者，再单独评估文件锁，不塞进 B。

代价：B 在 `fsync`/`link` 期间持有 DB 写锁。缓解：

- payload 由 A 的批量上限约束（A 的 prepare 输入规模已有界；B 不放大）；
- 文件写在本地同目录，避免网络盘；
- 其它写者用现有 `busy_timeout`/deadline 重试；B 的错误 `stage` 可区分“等锁”与“写文件”。

### 8.5 返回值

`archiveWriteFile` 成功返回：

```
{
  archiveId, name,
  status: 'file_written' | 'indexed' | 'completed',  // 幂等命中时是实际状态；B 自己推进时是 file_written
  path: row.path,            // A 行=相对路径；B 主入口不接受 legacy 行
  absPath,                   // 实际命中的绝对路径（A 行 = 新根）
  digest, count,
  adopted: boolean,          // 是否复用了已存在文件
  already: boolean,          // 调用前已是 file_written/indexed/completed
  warnings: []               // 例如 tempLeftover、durability best-effort
}
```

`archiveWrite` 成功返回：

```
{ file, digest, count, idempotent?: true, legacyPath?: true, adopted?: true, warnings?: [] }
```

错误一律抛 `KernelError`（`code`、`info`），不返回半成功对象。

### 8.6 确定性失败时的 claim 释放

`ARCHIVE_SOURCE_MISSING` / `ARCHIVE_SOURCE_CHANGED` / `ARCHIVE_SOURCE_COUNT_MISMATCH` 表示“A 固定的清单已经不能代表热区内容”。B 的处理（T2，单独事务）：

1. `UPDATE archives SET status='failed', error=?, updated_at=? WHERE name=? AND status='prepared'`；
2. `UPDATE archive_items SET active=0 WHERE archive_name=?`；
3. COMMIT。

为什么 `active=0`：`ux_archive_items_claim`（`schema.sql:150`）按 `active=1` 阻止同一事件被另一个未完成任务认领；失败的意图不应永久占住事件。置 `failed` + `active=0` 后，A 可以用同一 `archive_id` 重新 prepare（`ux_archives_fp_archive_id` 的条件是 `status <> 'failed'`）。

注意：这**不删除任何热区事件**，也不删除 `archive_items` 行（保留审计），符合“failed 绝不删除热区”（`schema.sql:115`）。

## 9. API / 实现改动清单（不写代码）

### 9.1 拟改文件与函数

| 文件 | 函数/位置 | 改动 | 类型 |
| --- | --- | --- | --- |
| `whale/tools/lib/storage/sqlite-kernel.mjs` | `createSqliteKernel` 的 `archiveDir`（`:98-99`） | 改为 `archiveRootFor(dbPath)`；只 mkdir 新根；记录 `legacyArchiveDir` | 修改 |
| 同上 | `meta()`（`:594`） | `archiveDir` 新根；新增 `legacyArchiveDir` | 修改 |
| 同上 | `archiveWrite`（`:355-393`） | 重写为 §4.3：事务内预检、临时文件、no-clobber、canonical `eventHash`、幂等/冲突、补偿 | 重写 |
| 同上 | 新增 `archiveWriteFile(archiveId)` | §3 的 B 主入口 | 新增 |
| 同上 | `archiveRead`（`:582-593`） | 统一解析器；`ARCHIVE_NOT_READY`/`ARCHIVE_FILE_MISSING`；字节 digest | 修改 |
| 同上 | `archiveInspect`（`:538-581`） | 统一解析器；增加 `tempExists/tempPath/targetKind`（只读） | 修改 |
| 同上 | 内部 helpers | `isSafeArchiveName`、`resolveArchiveAbsPath`、`resolveArchiveCandidates`、`assertNoForeignTarget`、`loadManifest`、`loadSourceEvents`、`encodePayload`、`writeTempArchive`、`publishNoClobber`、`verifyArchiveFile`、`adoptExistingFile`、`advanceToFileWritten`、`reconcileCommit`、`publishArchiveFile`（repair 补文件复用） | 新增 |
| `whale/tools/lib/sqlite/init.mjs` | `archiveRelPath`（`:115-121`） | **保持原样**（A 的 prepare 依赖它；B 不在 A 的输入校验里加严）；新增 `isSafeArchiveName` 由 B 入口调用，保留名/长度/单段规则不反向改变 A 已接受的名字 | 新增 helper |
| 同上 | 新增 `resolveArchiveAbsPath(root, p)` | §2.2 的唯一实现，供 kernel/store 共用 | 新增 |
| `whale/tools/lib/sqlite/store.mjs` | `repairArchives`（`:531-584`） | 按 §7 重写；删除 `dropped-empty-prepared`；A 行止于 `file_written`；逐行事务；占位隔离 | 重写 |
| 同上 | `readArchivePayload`（`:131-151`） / `archivePathFor`（`:125-129`） | 统一解析器；修正 `archivePathFor` 的绝对路径拼接或删除未用函数 | 修改 |
| `whale/tests/archive-b.test.mjs` | 新增 | §10 的 TB 用例 | 新增 |
| `whale/tests/archive-a.test.mjs` 等 | 见 §7.6 | 更新旧行为断言 | 修改（B 实现时） |

### 9.2 不改什么

- **不改** `whale/docs/phase2/schema.sql`：B 不新增列/索引/触发器。现有 `archives` 的字段足够（`status`、`digest`、`count`、`path`、`archive_id`、`expected_count`）；`archive_items` 足够。
- **不改** `whale/tools/lib/sqlite/migrate.mjs`：旧根导入、`verify` 的 `path.join`（`:923`）属于 P3；B 只标注。
- **不改** `whale/tools/lib/storage/port.mjs`：port 没有 `archivePrepare`/`archiveWriteFile` 的暴露；B 不扩 port。
- **不改** `whale/tools/lib/life-archive.mjs`：它写 JSON 状态的 `archive/`，与 SQLite 内核是不同存储；B 不碰。
- **不碰** C/D 的 `indexArchive`/`completeArchive` 语义（除了 `repairArchives` 对 A 行的阶段限制）。
- **不碰** 生产目录、部署、桃桃、`main`。

### 9.3 是否需要 schema 变更

不需要。理由：

- `file_written` 已在 CHECK 中（`schema.sql:121`）；
- `digest`、`count`、`path`、`archive_id`、`expected_count` 已存在；
- `archive_items` 已能表达清单；
- 规范化路径唯一性用应用层预检（§2.6），不引入需要回填的列。

若审查要求 DB 级规范化路径唯一，建议另开“schema vNext”工单（新增 `path_key` + 回填 + 唯一索引），不要混进 B。

## 10. 完整测试矩阵

说明：所有 TB 用例都在临时目录创建独立 DB；涉及真实崩溃的用 `child_process.spawn` 启动子进程，子进程在指定 hook 点被父进程 `kill('SIGKILL')`（Windows 上为 `TerminateProcess`），而不是在进程内 `throw` 模拟。每组都断言 DB 行、最终文件字节、临时文件、以及 `archiveRead` 的可用性。

| ID | 初始状态 | 操作 | 故障注入 | 预期 DB | 预期文件 | 关键断言 |
| --- | --- | --- | --- | --- | --- | --- |
| TB-01 | A prepare 成功，热区完整 | `archiveWriteFile(id)` | 无 | `file_written`，digest/count 正确，`archive_events` 0 行，`events` 仍在 | 新根下文件存在，payload `{version:1,events}`，顺序 `(at,id)` | digest 等于字节 sha256；逐条 hash 等于 items；`archiveRead` 可读；C/D 未发生 |
| TB-02 | TB-01 成功后 | 再次 `archiveWriteFile(id)` | 无 | 仍 `file_written` | 文件字节/mtime 不变 | 返回 `already:true`；无新临时文件 |
| TB-03 | 一个 completed 归档 `a1`，旧文件字节 B | `archiveWrite('a1', 不同payload)` | 无 | 行不变 | 文件字节仍 B、digest 不变 | 抛 `ARCHIVE_NAME_TAKEN`；`archiveRead` 仍成功；无临时文件 |
| TB-04 | 同上 | `archiveWrite('a1', 相同payload)` | 无 | 行不变 | 文件字节不变，未被重写 | 返回 `idempotent:true`；inode/mtime 不变 |
| TB-05 | TB-01 后 | 手工改文件一个字节 | 无 | 行 `file_written` digest 不变 | 被改 | `archiveRead` → `ARCHIVE_DIGEST_MISMATCH`；`archiveInspect` 显示 fileDigest 不同 |
| TB-06 | prepared，无文件 | 子进程在 `BEGIN` 后、临时文件前被杀 | SIGKILL | prepared | 无文件/无临时 | 重试成功；无 failed |
| TB-07 | prepared | 子进程在临时文件写到一半被杀 | SIGKILL | prepared | 部分临时，无最终 | repair 清理临时；prepared 保留；重试成功 |
| TB-08 | prepared | 子进程在临时 fsync 后、发布前被杀 | SIGKILL | prepared | 完整临时，无最终 | repair 清理/保留临时；重试成功 |
| TB-09 | prepared | 子进程在 `link` 成功、`unlink(tmp)` 前被杀 | SIGKILL | prepared | 最终合法 + 临时（同 inode） | 重试收养 → `file_written`；临时被清理；digest 一致 |
| TB-10 | prepared | 子进程在发布后、UPDATE 前被杀 | SIGKILL | prepared | 最终合法 | 重试收养 → `file_written`；不重写文件 |
| TB-11 | prepared | 子进程在 UPDATE 后、COMMIT 前被杀 | SIGKILL | prepared（回滚） | 最终合法 | 重试收养；无重复行 |
| TB-12 | prepared | 注入 COMMIT 未知（父进程在 commit 边界杀/或 fake） | 进程崩溃 | 可能是 prepared 或 file_written | 最终合法 | 重启后只读重读能判定；`safeToRetry`；最终 `archiveRead` 成功 |
| TB-13 | prepared | 两个子进程同时 `archiveWriteFile(同一id)` | 并发 | 一行 `file_written` | 一个最终文件 | 两个结果都成功（一个 `already:true`）；无第二个文件/无临时残留 |
| TB-14 | 手工构造两个 prepared 行指向同一目标（不同 archive_id） | 对第二个调用 | 无 | 两行仍 prepared（或第一行推进） | 第一行文件不动 | 第二个抛 `ARCHIVE_FILE_TARGET_EXISTS`；文件字节不变 |
| TB-15 | 旧 `archiveWrite` 绝对路径行 + 文件在旧根 | `archiveRead`/`archiveInspect` | 无 | 不变 | 旧文件不动 | 读取成功；`legacy:true`；`absPath` 原样 |
| TB-16 | A prepared 行，新根文件 | 把 `process.cwd()` 改到任意目录后 `archiveRead` | 无 | 不变 | 新根文件 | 仍能读；证明不依赖 CWD |
| TB-17 | `completed` 行，相对 path，仅旧根有合法文件（历史内核行） | `archiveRead`/`archiveInspect` | 无 | 不变 | 旧文件不动；新根不创建 | 读取成功且 `legacy:true`；`absPath` 指向旧根；不迁移、不复制 |
| TB-17b | A `prepared` 行，相对 path，新根无文件、旧根有合法同名文件 | `archiveWriteFile(id)` | 无 | `file_written` | 新根生成新文件；旧根文件字节/mtime 不变 | 不从旧根收养（`legacyPath` 不存在）；`archiveRead` 读新根；旧根只作为 `legacyCandidate` 诊断；不迁移 |
| TB-17c | `completed` 行，相对 path，新根有损坏文件、旧根有合法文件 | `archiveRead` | 无 | 不变 | 两处文件都不动 | 报 `ARCHIVE_DIGEST_MISMATCH`/`ARCHIVE_FILE_INVALID`，**不回退旧根**、不覆盖新根 |
| TB-18 | prepared，无文件，无临时 | `repairArchives()` | 无 | 仍 prepared | 无 | 报告 `awaiting-file`；**不得**出现 `dropped-empty-prepared`；行/items 仍在 |
| TB-19 | prepared，文件合法（模拟崩溃后） | `repairArchives()`（A 行） | 无 | `file_written`，不 `indexed`/`completed` | 文件不变 | `archive_events` 0 行；`events` 仍在；action `adopted-file` |
| TB-20 | prepared，文件内容与清单不符（外来） | `repairArchives()` | 无 | 仍 prepared | 文件字节不变 | 报告 `conflict`；不删除/不改名；`archiveRead` 仍报 digest/missing |
| TB-21 | `file_written`，文件被删 | `repairArchives()` | 无 | 状态不变 `file_written` | 从热区重建，digest 等于 `row.digest` | action `restored-file`；不推进 C/D |
| TB-22 | `file_written`，文件被改（digest 不符） | `repairArchives()` | 无 | 状态不变 | 文件不被覆盖 | 报告 `conflict`；`archiveRead` 报 digest mismatch |
| TB-23 | `indexed` 缺文件/坏文件；`completed` 坏文件；`failed` | `repairArchives()` | 无 | indexed 按 TB-21/22；completed/failed 跳过 | 不碰 completed 文件 | completed 文件字节不变；failed 无动作 |
| TB-24 | A prepare 后热区事件被改（hash 变） | `archiveWriteFile(id)` | 无 | `failed`，`error=ARCHIVE_SOURCE_CHANGED`，items `active=0` | 无最终文件 | 热区事件仍在；A 可重新 prepare；`archiveRead` 不返回旧内容 |
| TB-25 | prepared | Windows 真实子进程在四个点分别被 `TerminateProcess` | 4 次 | 按 §6 矩阵 | 按 §6 矩阵 | 每次重启后 `archiveWriteFile` 或 repair 收敛；旧 completed 归档始终可读且 digest 不变 |
| TB-26 | 任意 | `archiveWrite` 传入 `../x`、`C:\x`、`CON`、`A1`（大写）、超长名 | 无 | 无行 | 无文件 | 各 `ARCHIVE_FILE_NAME_INVALID`/`ARCHIVE_PATH_*` code 正确；不产生越界文件；不静默转小写 |
| TB-33 | 两个 A prepared 行：`name='A1'` 与 `name='a1'`（显式大写，手工构造） | `archiveWriteFile(A1)`，再 `archiveWriteFile(a1)` | 无 | A1 推进 `file_written`；a1 保持 prepared | 新根 `A1.json`；无 `a1.json`（大小写同一文件） | 大写被接受；a1 的目标预检报 `ARCHIVE_FILE_TARGET_EXISTS`，不覆盖 |
| TB-34 | 旧 `archiveWrite` completed 行（绝对路径，旧根文件） | `archiveWrite(name, 相同payload)` | 无 | 不变 | 旧文件字节/mtime 不变；新根不出现同名文件 | 返回 `idempotent:true, legacyPath:true`；不迁移、不重写；`archiveRead` 仍读旧文件 |
| TB-27 | prepared，子进程正在写临时 | 另一个进程 `repairArchives()` | 并发 | 等锁后看到 `file_written` 或 prepared | 不删除活跃临时 | repair 不破坏进行中的发布；无重复文件 |
| TB-28 | 新 name，无行 | `archiveWrite` 在 DB 阶段注入失败 | 失败注入 | 无行 | 本次新建最终文件被补偿删除 | 旧归档不受影响；无孤儿（或报告 cleanup 失败） |
| TB-29 | 外部进程持有 SQLite 写锁 | `archiveWrite('a-lock', ...)` | 外部锁 | 0 行 | 新根无 `a-lock.json` | `MEMORY_DB_BUSY` + `stage='archive'`；不再有孤儿（反转 KI-9） |
| TB-30 | prepared | 在发布后、UPDATE 前把最终文件改坏（hook） | 篡改 | prepared | 文件被改 | `ARCHIVE_FILE_VERIFY_FAILED`；不写 digest；坏文件按 §5.7 处理 |
| TB-31 | prepared + 0 字节最终占位 + 同 owner 完整临时 | `repairArchives()` | 模拟 fallback 占位后崩溃 | 仍 prepared | 占位被改名为 `.partial.*`；临时被清理 | action `quarantined-partial`；不删 prepared；不覆盖任何既有文件 |
| TB-32 | `completed` 行 `a1`，文件存在但被改坏 | `archiveWrite('a1', 相同payload)` | 无 | 行不变 | 坏文件字节不变、不被“幂等修复” | 抛 `ARCHIVE_DIGEST_MISMATCH`；不返回幂等成功；不覆盖 |

覆盖检查：

- 正常写入/digest：TB-01/02/05；
- TA-9：TB-03/04；
- 四个崩溃点：TB-06（前）、TB-07/08（临时）、TB-09/10（发布后）、TB-11（UPDATE 后）；
- 重复/并发：TB-02/13/14/27/29；
- 旧/新路径读取：TB-15/16/17/17b/17c（A 行不回退旧根、legacy 行旧根回退、新根损坏不回退）；
- prepared 无文件 repair：TB-18；
- 缺文件/损坏/digest 不匹配：TB-21/22/23/05；
- 占位隔离与幂等前文件验证：TB-31/32；
- A 大写名的写路径与冲突：TB-33；
- 旧根同名幂等（不迁移）：TB-34；
- Windows 真实子进程崩溃：TB-25。

测试纪律：

- 不得用“进程内 throw”替代真实崩溃；至少 TB-06/09/11 必须走子进程 hard kill。
- 每个崩溃用例结束后，除了检查当前操作，还要**先创建一个已完成的旧归档**，断言旧文件字节与 digest 未变（R5 硬约束 6）。
- 断言使用文件原始字节，不用 `fs.readFileSync(path,'utf8')` 后再 hash（`hash.mjs:59-71` 的字节契约）。

## 11. 未决问题（只列需要 ChatGPT/用户裁决的）

1. **根切换的破坏性**：B 计划把 `meta().archiveDir` 和 `archiveWrite` 都切到新根 `<dbDir>/archive`，这会改变 A-25、KI-5、KI-9 与 `sqlite-adapter` 的断言，并让旧调用方拿到的 `file` 路径变化。是否批准这个破坏性切换？若不批准，备选是“`archiveWrite` 继续写旧根、只有 A 行写新根”，但两套写根会长期并存（我不推荐）。
2. **写锁跨文件 I/O 的取舍**：B 为了跨进程互斥，计划在 `BEGIN IMMEDIATE` 内完成 `fsync`/`link`/重读。是否接受写锁被文件 I/O 占用（同 DB 的其它写者在此期间等 `busy_timeout`）？若不可接受，需要改用文件锁方案，并接受 stale-lock/Windows 共享模式的额外复杂度。
3. **prepared 的废弃/GC**：B 明确不删除“prepared 无文件”，但也没有 TTL/abandon API。长期废弃的 prepared 行由谁清理（C/D、运维、还是新增显式 `archiveAbandon`）？B 不在本轮扩权。
4. **repair 对 legacy 行的处理**：§7.7 允许 `archive_id IS NULL` 的 legacy 行继续 `prepared → completed`，而 A 行只到 `file_written`。是否接受这个双轨？还是 legacy 也降为只到 `file_written`、由 C/D 统一推进？
5. **损坏文件的处置**：B 选择“永不覆盖、只报告冲突”，即使热区仍在、理论上可以重建。是否接受“保留证据优先于自动恢复”？若要求自动恢复，需要明确隔离/备份策略（`.corrupt-*`）与操作审计。
6. **payload 契约**：B 计划写 `{version:1, events:[...]}`，事件字段不含 `hash`，`data` 保持原始字符串。C/D 是否同意这是权威文件格式？若 C/D 需要 `archive_id`/`name`/`count` 等元数据，必须现在定，避免 B 写完再改 digest。
7. **大小写/保留名规则**：B 对 `archiveWrite` 的新 name 拒绝大写、拒绝 Windows 保留名；`archiveWriteFile` 接受 A 已持久化的大写名（用预检把大小写变体变成冲突）。A 的 `archivePrepare` 目前不校验这些，是否由 A 后续提交前移校验？现有 legacy 调用方是否有人依赖大写 `archiveWrite` 名称？若有，需要兼容方案，不能静默改名。
8. **DB 级规范化路径唯一索引**：B 用“写事务内全表预检”代替 schema 唯一索引。是否接受？若架构审查要求 DB 级不变量，需要另立 schema 变更（`path_key` + 回填 + 唯一索引）并评估历史数据，不能混入 B。
9. **`archiveRead` 对 prepared 的语义**：B 计划 `digest IS NULL` 时返回 `ARCHIVE_NOT_READY`，而不是尝试读已存在的 prepared 文件。是否同意“历史读取只服务 `file_written` 及之后”？若产品需要“prepare 后立刻可读”，需要单独定义。
10. **B 的调用方**：B 只提供内核方法，不接 port/调度器/生产。谁在 A 之后、C 之前调用 `archiveWriteFile`（定时任务、写路径尾部、还是恢复工具）？若本轮就要确定集成点，需要额外设计；否则默认留给 C/D 集成。

## 12. 本轮不做

- 不实现任何 `.mjs` 改动；
- 不改 `schema.sql`；
- 不改任何测试；
- 不迁移旧文件；
- 不 push `main`、不合并、不部署、不恢复桃桃；
- 不宣称设计已批准。

后续若要进入 B 实现，建议顺序：先做 TB-01/03/18（无崩溃的语义与 TA-9/repair），再做 TB-06/09/11 的真实崩溃，最后做 TB-13/27 的并发与 TB-25 的 Windows 矩阵。
