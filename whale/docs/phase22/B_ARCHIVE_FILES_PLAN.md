# B 阶段设计（修订 v2）：归档文件落地状态机（prepared → file_written）

- 阶段：A 之后、C/D 之前的 B 阶段**设计**（本轮不实现）。
- 仓库：`C:\Users\123\Documents\deepseek-harness\default-workspace\momobit-repo`
- 分支：`impl/archive-state-machine-a`
- 本轮写作前基线：`HEAD = 5e0f3cfb580c4714a22ef7f2a03df3a4b7234a46`（B 设计双审汇总），`git status --short --branch` 干净且与 `origin/impl/archive-state-machine-a` 一致。
- 前一版设计：`d7ab2f94adcce49e720aeb42c2bf62864081b7c0`（1037 行）；本文件是 docs-only 修订，不 amend 旧提交。
- A 固定证据：业务代码 `274ebd32cc4a6abde86059de0ec2a242ef2a75f0`；设计 `2061fe45d68c46b9aca086ab48c735cb94647050`；测试 `45b1a22e2395f49e50122b791f780656f03dd684`；验收记录 `e29d64d72161a1eb8d904e750bcedc9690fbeb7e`。
- 行号基准：以上文件在 `5e0f3cf` 工作树中的行号。若后续提交改动行号，以代码语义为准；本文所有代码事实都给出文件与行为锚点。
- 审查依据：`whale/docs/phase22/reviews/B_DESIGN_REVIEW_d7ab2f9.md`（124 行，B-P0-1、B-P0-2、B-P1-1…B-P1-8）与第一轮独立报告汇总。

> 本文不授权 B 阶段代码，也不表示设计已经通过。它只把 B 的文件层、状态转换、失败出口、修复边界和测试规格写到可被架构审查者逐条挑错的程度。

## 0. 文档定位与证据边界

### 0.1 这份文档回答什么

这份文档只回答一个问题：**A 已经把“要归档哪些事件”持久化成 `prepared` 意图之后，B 如何把这份意图安全地变成磁盘上的归档文件，并把数据库推进到 `file_written`，同时保证崩溃、重试、并发、同名复用、确定性失败都不会破坏已经完成的归档或永久卡住认领。**

它不回答 C/D 如何建 `archive_events`、如何置 `indexed`/`completed`、如何删热区；这些只作为边界出现。

### 0.2 三类事实必须分开

| 类别 | 含义 | 本文标记 |
| --- | --- | --- |
| 已由 A 证明 | A 的测试与验收记录覆盖的行为；B 只能依赖 | “A 已证明” |
| B 要新增 | B 的文件层、路径层、失败层、重试层 | “B 新增” |
| 仍属 C/D | 建 `archive_events`、`indexed`、删热区、`completed` | “C/D” |

A 的验收通过不等于 B 的设计正确；B 的测试通过也不等于设计正确。本文的每个状态转换都要能被独立复核。

### 0.3 关键决定摘要（详细论证见后文）

1. 新写入只允许落到新根 `<dbDir>/archive/`；旧根 `<dbDir>/archives/` 只读兼容，不迁移。
2. A 行的相对 `archives.path` 一律只按新根解析，绝不按进程 CWD；只有 legacy 行（`archive_id IS NULL`）才允许“新根优先、旧根只读回退”，且永不写旧根。
3. 旧绝对路径是 legacy 只读通道；A 行出现绝对路径是非法状态，B 报冲突，不按绝对路径写。
4. B 只用 `archive_id` 定位 A 的 `prepared` 行，不按 `name` 猜；同一 `archive_id` 只允许一条非 failed 行。
5. `prepared → file_written` 的唯一提交点是 SQLite `COMMIT`；文件先发布，DB 后推进；文件发布与 DB 提交之间没有原子事务，靠“发布后重读 + 条件 UPDATE + 专用对账 + repair”闭合。
6. 文件发布主路径是“同目录临时文件 + `fsync` + `link(2)` 语义的 no-clobber 发布”；Windows 上默认**不使用 rename 覆盖任意已存在文件**。没有 hard link 时退化为 `O_EXCL` 直接创建最终文件并写入、`fsync`，接受“崩溃时可能留下部分最终文件”，由 repair 判冲突，绝不覆盖。
7. TA-9 同名语义按身份拆开：同一 `archive_id` + 同 path + 内容等价 = 幂等成功；不同 `archive_id` 指向同一目标 = 冲突，即使内容相同；文件存在但无 DB 行 = A 行冲突，legacy 仅在“旧 wire 内容等价”时可一次性收养。
8. `prepared` 新增确定性失败出口：允许 `prepared → failed`，并在**同一事务**内释放 `archive_items.active = 0`；只有确定性失败可置 failed，暂时性失败保留 prepared 等重试。
9. failed 是终态：旧 failed 行保留（不删、不 GC），A 重试生成新 name/path（显式 `archiveId` 时同一 `archive_id` 会留下多条 attempt 行），B 只认非 failed 行；C/D 不得接手 failed。
10. 新增专用 `reconcileArchiveFile`：COMMIT 未知时只认 `file_written/indexed/completed` + `digest` + `expected_count` + `ids_digest`；`prepared` 只能走 T3 重做条件 UPDATE，绝不判成功；不复用 `commitOrUnknownDetailed` 的 prepare 对账语义。
11. legacy 幂等改为**内容等价**：`legacyWire` 是旧 `JSON.stringify(payload) + '\n'`，`newWire` 是 B 的规范化编码；不得用新 wire 的字节 digest 比较旧文件；按 count + id 集合 + 逐条 `eventHash` 判等价。
12. `repairArchives` 不再删除“prepared 且无文件”的任务；不把 A 行推进到 `indexed/completed`；legacy 行只读，不代 C/D，不删热区。
13. 同一目标文件的第二身份由“路径分配规则 + 写事务内全表目标预检 + no-clobber 发布”阻止；B 不新增 schema 唯一索引。
14. 编码、临时文件写、`fsync` 移出 ConnectionGate 和 SQLite 写锁；锁内只保留目标预检、发布、重读校验、条件 UPDATE、COMMIT。
15. 不修改 schema、不迁移文件、不接 C/D、不接生产入口；本轮只改本文档。

### 0.4 本修订相对 v1 的实质变化

| 变更 | v1 | v2 |
| --- | --- | --- |
| prepared 失败出口 | v1 只允许 C10 类源事件失败，且未在同一事务释放 active | 新增确定性失败分类；`prepared→failed` 与 `active=0` 同一事务；暂时性失败保留 prepared |
| COMMIT 未知对账 | 复用 `commitOrUnknownDetailed`，`prepared` 可能被判 committed | 新增 `reconcileArchiveFile`，只认 file_written+ 且 digest/count/ids 全等；prepared 只走 T3 |
| legacy 幂等 | 用新 wire 字节 digest 比较旧文件 | `legacyWire`/`newWire` 双契约；内容等价；TB-09 重写 |
| legacy repair | 把 legacy prepared/file_written/indexed 推进到 completed | legacy 只读；B 只处理 A 行；legacy 一次性语义单独定义 |
| 锁与 deadline | SQLite 写锁覆盖编码/fsync | 编码/临时/fsync 移出锁；锁内只留预检/发布/重读/T3/COMMIT |
| §10 | 自然语言断言，允许 fake COMMIT UNKNOWN | 可执行测试规格；真实子进程 kill/TerminateProcess；真实 COMMIT 未知；helper/barrier/fixture |
| legacy 泄漏 | 完成后 active 仍为 1；`INSERT OR REPLACE` 抢 archive_name | 完成时 active=0；普通 INSERT + 冲突报错；显式 gate；孤儿协议 |

## 1. 背景、范围与非目标

### 1.1 A 已经做到哪里

A 的 `archivePrepare`（`whale/tools/lib/storage/sqlite-kernel.mjs:394-537`）在**一个写事务**里完成：

- 校验 `ids`、`archiveId`、事件是否存在、`at` 是否合法；
- 读取热区事件并逐条 `resolveEventHash`，发现 `HASH_MISMATCH` 就拒绝（`:490-501`）；
- 检查事件是否已被其它未完成归档 claim（`:479`、`:502-507`）；
- 生成 `archive_id`（`:428`）；
- 写入 `archives` 的 `prepared` 行，`path` 是**相对路径**（`archiveRelPath`，`:475`、`:512-514`）；
- 在 `archive_items` 固定清单（`:515-516`）；
- 用 `commitOrUnknownDetailed('prepare', aid)` 处理 COMMIT 未知（`:517`）。

A 的验收范围明确到 `prepared` 为止；A **没有**写归档文件。A 的测试因此只能证明“意图是持久的、清单是固定的、claim 是唯一的”，不能证明“磁盘上有一个与清单一致的文件”。

A 还留下两个与失败/重试直接相关的事实：

- 指纹恢复查询排除 failed：`sqlite-kernel.mjs:423` 的 `status <> 'failed'`；因此不带显式 `archiveId` 的重试不会命中 failed 死行，会生成新 `archive_id`。
- 显式 `archiveId` 的重试会查出该 id 的 failed 旧行（`:427`、`:454-464`），把旧 failed 清单 `active=0`，但**仍复用同一 `archive_id`**，只是换新 name/path（`:466-474`）。因此同一 `archive_id` 可以有多条 attempt 行；B 必须按“非 failed 且唯一”定位。

### 1.2 B 的唯一职责

B 新增 `archiveWriteFile(archiveId)`（名字是设计选择，见 §9）：

- 输入只有 `archiveId`（可选测试 deadline）；
- 找到该 `archive_id` 在**非 failed 行中的唯一一行**；只有 failed 行时返回 `ARCHIVE_FILE_FAILED`；没有行时 `ARCHIVE_NOT_FOUND`；多条非 failed 行时 `ARCHIVE_FILE_ID_AMBIGUOUS`；
- 只接受 `status = 'prepared'` 推进；对 `file_written/indexed/completed` 做只读幂等返回；对 `failed` 返回终态；
- 按 `archive_items` 清单从热区 `events` 读取事件，生成规范化 payload；
- 以 no-clobber 方式发布到 `archives.path` 解析出的最终路径；
- 重读并验证文件；
- 用一个条件 `UPDATE ... WHERE status = 'prepared'` 把状态推进到 `file_written`，写入 `digest`、`count`；
- 对重复调用、已存在文件、崩溃残留、COMMIT 未知给出确定的幂等/冲突/重试结果；
- 对**确定性失败**用同一事务置 `failed` 并释放 claim。

B **不**写 `archive_events`，**不**删除热区事件，**不**把状态推进到 `indexed`/`completed`；`archive_items.active` 的唯一例外是确定性失败时置 0。

### 1.3 非目标

| 非目标 | 归属 |
| --- | --- |
| `archive_events` 插入、FTS 索引、`indexed` | C |
| 删除热区 `events`、`active = 0`（正常路径）、`completed`、`completed_at` | D |
| 旧文件迁移、旧根退役、`migrate.mjs` 的 archive 目录默认值 | P3 / 独立工单 |
| 多账号/多 `fp` 的归档隔离策略 | 现状之外，独立评估 |
| 加密、压缩、保留期、归档内容裁剪 | 独立需求 |
| 把 B 接入 port / 调度器 / 生产启动路径 | C/D 或集成阶段 |
| 修改 `schema.sql` | 本设计明确不改 |
| 修改 A 的 `archivePrepare` 指纹/重试算法 | 只有“failed 身份”需要 A 侧配合时另立工单，见 §11 |

### 1.4 A 现状与 B 必须解决的真实不一致

下面每一条都是代码事实，不是推测。

| 编号 | 现象 | 代码事实 | B 的处理 |
| --- | --- | --- | --- |
| I-1 | 内核写入根与 A 路径语义不一致 | 内核 `archiveDir = path.join(dir, 'archives')`（`sqlite-kernel.mjs:98`）并 `mkdir`（`:99`），但 A 的 `archiveRelPath` 由 `archiveRootFor` 解析到 `<dbDir>/archive`（`whale/tools/lib/sqlite/init.mjs:104-106`、`:115-121`） | B 把内核 `archiveDir` 改为 `archiveRootFor(dbPath)`，新写入只用新根 |
| I-2 | `meta().archiveDir` 报告旧根 | `sqlite-kernel.mjs:594` 返回 `archiveDir`，A-25 期望旧根（`archive-a.test.mjs:949`） | 改为新根，并额外暴露 `legacyArchiveDir`；A-25 断言在 B 实现时更新 |
| I-3 | `archiveWrite` 先写最终文件、后开事务 | `:362-364` 直接 `writeFileSync` 到最终路径；`:367` 才 `begin` | 重写为“预检 → 临时/直接 no-clobber → DB 条件推进”；legacy 保持一次性语义但不再裸覆盖 |
| I-4 | `archiveWrite` 存绝对路径，A 存相对路径 | `:369-371` 的 `path` 参数是 `file`（绝对）；A 的 `:512-514` 是 `relPath` | 新 `archiveWrite` 行写到新根、存相对路径；旧绝对行只读 |
| I-5 | `archiveRead` 直接用 `row.path` 读 | `:587` `fs.readFileSync(row.path)`；相对路径按进程 CWD 解析 | 统一走路径解析器：A 只新根；legacy 新根优先、旧根只读回退；绝对只读 |
| I-6 | `repairArchives` 把 prepared 无文件当垃圾删掉 | `whale/tools/lib/sqlite/store.mjs:537-544`：文件不存在就 `DELETE archive_items` + `DELETE archives` | 删除这一分支；prepared 保留并报告 `awaiting-file` |
| I-7 | `repairArchives` 用错误根拼路径 | `store.mjs:537` `path.join(archivesDir, t.path)`，对绝对 `t.path` 会拼成 `root\C:\...` 之类的错误路径 | 统一解析器；绝对原样；A 行不读旧根 |
| I-8 | `repairArchives` 代 C/D 推进到 completed | `store.mjs:546-565` 对 prepared/file_written/indexed 都直接 `markFileWritten`、`indexArchive`、`completeArchive` | A 行只允许推进/保持 `file_written`；legacy 行只读；不调用 `indexArchive`/`completeArchive` |
| I-9 | `archiveWrite` 的条目 hash 与 store 规范不一致 | `:375` 用 `sha256(JSON.stringify(ev))`；store 用 `resolveEventHash`/`eventHash`（`whale/tools/lib/sqlite/hash.mjs:74-87`） | 新 legacy 写入改用 `eventHash`；旧文件按内容等价兼容，不按旧 hash 直接覆盖 |
| I-10 | `REPLACE archive_events` 抢旧 completed 行的归属 | `:379-380` `INSERT OR REPLACE INTO archive_events`；旧 archive_name 被静默改成本次 name | 改为普通 `INSERT`；任何 id 冲突先查归属，冲突报错并回滚 |
| I-11 | legacy `archiveWrite` 完成后 `active` 仍为 1 | `:377` 插入 `active=1`，`:382-386` 只改 archives，未释放 items | 完成事务内 `UPDATE archive_items SET active=0 WHERE archive_name=?`；幂等调用也释放 |
| I-12 | legacy 写路径 gate 粒度过粗、无孤儿协议 | `:358` 确实有 gate，但 `:362-364` 的写文件/读回/hash 全在 gate 内（fsync 拖住无关写者），且文件先于 `BEGIN`；硬杀留下无 DB 行的最终文件 | legacy 保留显式 gate 但拆相位（文件写 gate 外、DB 事务 gate 内）；文件 first 的孤儿按 §4.5 收养/报冲突；不静默删除 |
| I-13 | 现有测试固化了错误行为 | `kernel-init-contract.test.mjs:197-201` 期待同 name 触发 `UNIQUE(fp,path)`；`:312` 期待 begin 前留下孤儿；`sqlite-adapter.test.mjs:130-135` 期待 `dropped-empty-prepared`；`archive-a.test.mjs:949` 期待旧根 | B 实现时同步改断言；本轮不改测试 |
| I-14 | 没有 B 阶段代码 | `archivePrepare` 之后没有函数读取 `archive_items` 生成文件；`archiveWrite` 是独立 legacy 通道 | 新增 `archiveWriteFile`、`reconcileArchiveFile`，重写 repair 边界 |

补充事实：`store.mjs:107` 的 Adapter `archivesDir` 已经是 `<dbDir>/archive`，即 Adapter 早就用新根；这与内核 `:98` 的旧根是两套实现的分叉。`migrate.mjs:79`、`:923` 仍把旧根当默认值，属于 P3，不在 B 修。

## 2. 权威路径协议

### 2.1 两个根与三种 path

| 概念 | 值 | 权限 |
| --- | --- | --- |
| 新根 `newRoot` | `<dbDir>/archive/`（`archiveRootFor`，`init.mjs:104-106`） | B 唯一允许写文件的地方 |
| 旧根 `oldRoot` | `<dbDir>/archives/`（`sqlite-kernel.mjs:98-99` 当前创建） | 只读兼容；不写、不删、不迁移 |
| A 相对 path | 例如 `arc-20261207T...-abcd1234.json`；`archives.path` 相对新根 | 只按新根解析 |
| legacy 相对 path | 旧 Adapter/`archiveWrite` 留下的相对 path | 新根优先，旧根回退；只读 |
| legacy 绝对 path | 旧内核 `archiveWrite` 写入的绝对路径 | 原样只读；不拼根、不写 |

`archiveRelPath`（`init.mjs:115-121`）当前返回 `name + '.json'`，不包含 `archive/` 前缀；它的校验允许大写、点、下划线和连字符，拒绝空、路径分隔符和 `..`。B 不改它的返回格式（A 已用），只在 B 写入入口额外收紧**新生成**的名字。

### 2.2 解析优先级（读）

| 行类型 | path 形态 | 候选顺序 | 缺失/冲突行为 |
| --- | --- | --- | --- |
| A 行：`archive_id IS NOT NULL` | 相对 | 仅 `newRoot/path` | 读缺失 → `ARCHIVE_FILE_MISSING`；写目标缺失是正常发布路径；不回落旧根，即使旧根有同名文件 |
| A 行 | 绝对 | 非法 | `ARCHIVE_FILE_PATH_INVALID`；不读、不写 |
| legacy 行：`archive_id IS NULL` | 相对 | `newRoot/path` 存在则用之；否则 `oldRoot/path` | 两者都不存在 → `ARCHIVE_FILE_MISSING`；两者都存在 → 新根优先，旧根不读；只在 `inspect` 报告 `legacyShadowed: true` |
| legacy 行 | 绝对 | 原样 | 不存在 → `ARCHIVE_FILE_MISSING`；不拼根 |

“存在”必须是 `lstat` 成功且是普通文件；目录、符号链接、Windows reparse point、设备文件都算“非普通目标”，不是可读归档。读取时仍要重新 `lstat`，防止 TOCTOU。

比较目标身份时统一：

- 绝对化：`path.resolve`；
- Windows 大小写折叠：`toLowerCase()`；
- 不把 `\\?\`、`\\.\`、UNC、设备名当作可接受新路径；
- 不跟随符号链接去“找到真实文件”；符号链接一律拒绝，避免逃逸与覆盖。

### 2.3 写根与迁移决定

**写新文件只允许新根。** 包括：

- `archiveWriteFile` 的 A 行；
- legacy `archiveWrite` 的新文件（相对 path 落新根）；
- 未来 B 的 repair 不创建任何新文件，只验证/推进。

**旧根不写、不删、不迁移。** 明确决定：

- 不把 `archives/` 的文件复制到 `archive/`；
- 不把旧文件 rename 到新根；
- 不删除旧根文件（即使 legacy 行已 completed）；
- 旧根只在 legacy 读取时回退；A 行永不回退；
- `meta()` 同时报告 `archiveDir = newRoot` 与 `legacyArchiveDir = oldRoot`，让 C/D 和运维知道两套根；
- `migrate.mjs` 的默认值属于 P3，B 不改；如果 P3 要迁移，必须先让 B 的“A 只新根”与 legacy 回退规则同时成立。

迁移不做的理由：旧文件没有 `version`、没有排序、没有 `archive_id`，无法用新 wire 校验；rename 跨根/跨卷不保证原子；迁移会制造“DB path 与物理位置”的第二套真相。B 选择“旧文件原地只读”，把统一性留给 P3 的显式迁移工单。

### 2.4 名字、路径长度与保留名

新生成的 A 名字必须满足：

- 单段，不含 `/`、`\`、`:`、NUL；
- 不以 `.` 开头，不以 `.` 或空格结尾；
- 不是 `.`/`..`；
- 不是 Windows 保留名（`CON`、`PRN`、`AUX`、`NUL`、`COM1..9`、`LPT1..9`，大小写不敏感，含带扩展名形式）；
- 长度：`newRoot + path` 的 UTF-16 长度 `< 240`，避免 Windows `MAX_PATH` 与临时后缀叠加超限；
- 新名字只用小写 `[a-z0-9._-]`，首字符为字母或数字，总长 ≤ 121（`archiveRelPath` 允许更长，B 入口另收紧）。

A 已经持久化的 `prepared` 行可能带大写或更长的 path（`archivePrepare` 只调 `archiveRelPath`）。B 的规则：

- 对**已存在的 A 行**，只要 path 是单段、非保留、长度可接受、可解析到新根，就接受其大小写；不因大写拒绝已持久化意图；
- 对**新生成**的 name（B 不生成 A name；仅 legacy `archiveWrite` 的新 name）强制小写；
- 大写/小写映射到同一 Windows 文件时，按同一目标处理（§2.5）。

A 侧 `archivePrepare` 目前没有保留名/长度检查，这是 A 的已知缺口；B 不能用“拒绝大写”来掩盖它。B 对非法 A path 走确定性失败 `ARCHIVE_FILE_PATH_INVALID`/`ARCHIVE_FILE_NAME_RESERVED`，释放 claim，让 A 重试生成新 name；A 侧补校验另立工单。

### 2.5 不同 `archive_id` 指向同一目标文件的防护

B 不加 schema 唯一索引，理由：

- `ux_archives_fp_path` 已保证同一 `fp` 内 path 唯一；跨 `fp` 的全局唯一索引会与 legacy 绝对 path、旧数据冲突；
- A 的 path 由随机 name 生成，碰撞概率极低；
- 真正的“同一文件”判定必须结合大小写折叠、旧根/绝对路径，单靠 SQLite 索引表达不了。

防护分三层：

1. **路径分配**：A 生成新 name 时检查 `takenName`（`archivePrepare:471-473`）；B 不分配 A path；legacy 新 name 也必须 `takenName` 且目标不存在。
2. **DB 约束**：`archives.name` 主键（`schema.sql:119`）、`ux_archives_fp_path (fp,path)`（`:137`）、`archive_items` 的 claim 唯一索引（`:150`）；它们阻止同一 `fp` 同 path、同一事件重复 claim，但不阻止跨 `fp` 同 path。
3. **写事务内全表预检 `assertNoForeignTarget`**：
   - 目标候选集：A 行 `[newRoot/path]`；legacy 相对 `[newRoot/path, oldRoot/path]`；legacy 绝对 `[path]`；
   - 查询 `archives` 中所有 `path` 归一化后落在候选集的 row（跨所有 `fp`，含 failed 以便报告）；
   - `status='failed'` 且没有任何 active claim 的 row 是**死行**：不参与 owner 判定，不阻止同 path 的新 attempt；其余 row 若 `archive_id` 与当前不同，或 `name` 不同，返回 `ARCHIVE_FILE_TARGET_OWNED`；
   - 若目标文件已存在但没有任何 row，A 行返回 `ARCHIVE_FILE_ORPHAN`；legacy 只在 §4.5 的等价条件下收养；
   - 预检与发布在同一个 gate 临界区，发布用 `link`/`O_EXCL` 的 no-clobber 兜底竞态。

残余风险：两个不同 `fp` 的 A 行恰好生成相同相对 path，且预检与发布之间没有 DB row 插入；`link` 只会让一个成功，另一个得到 `EEXIST` 并走冲突。该风险被记录，不用 schema 索引换兼容性；若用户要求绝对禁止，见 §11 Q6。

## 3. 状态机

### 3.1 状态与职责

| 状态 | 谁推进 | B 的行为 |
| --- | --- | --- |
| `prepared` | A | B 唯一可写的源状态；成功推进 `file_written`；确定性失败推进 `failed` |
| `file_written` | B | B 的终点；重复调用只读幂等；repair 只验证，不再推进 |
| `indexed` | C | B 只读；重复调用返回当前状态，不修改 |
| `completed` | D | B 只读；重复调用返回当前状态，不修改 |
| `failed` | B（确定性失败） | 终态；B 返回 `ARCHIVE_FILE_FAILED`；C/D 跳过；A 可重试新 attempt |

不变量：

1. `prepared` 行在 B 成功前 `digest IS NULL`、`count IS NULL`、`indexed_count = 0`；`archive_items.active = 1`。
2. `file_written` 行 `digest` 非空、`count = expected_count`、`ids_digest` 非空；`active` 仍为 1（C/D 完成后才释放）。
3. B 绝不写 `archive_events`、绝不删 `events`、绝不改 `indexed_count`。
4. `failed` 行 `active = 0`，`error` 非空；不删除任何文件。
5. 同一 `archive_id` 的非 failed 行至多一条；多条即 `ARCHIVE_FILE_ID_AMBIGUOUS`。

### 3.2 B 的精确转换条件

`prepared → file_written` 必须同时满足：

- C1：`archives` 中存在唯一非 failed 行，`archive_id` 匹配（`archive_id IS NULL` 直接 `ARCHIVE_FILE_NOT_A_TASK`），`status='prepared'`；
- C2：`archives.path` 非空、合法、解析到新根（A 行不得绝对/逃逸）；名字不是保留名；长度可接受；
- C3：`archive_items` 清单非空，`COUNT(*) = expected_count`，`event_id` 无重复，`event_hash` 全部非空；
- C4：逐条从 `events` 读源事件存在，`resolveEventHash` 与 `archive_items.event_hash` 一致；`at` 合法；
- C5：本 name 的 `archive_items.active=1` 且 claim 属于本 name；没有其它 active claim（`ux_archive_items_claim` 的自然结果；A 已保证，B 复核）；
- C6：目标路径不存在，或存在且属于同一 `archive_id` 且内容等价（幂等/收养）；不存在冲突文件；
- C7：payload 可规范化为 `newWire`；`eventHash`/`idsDigest` 可计算；无 `CANONICAL_JSON_INVALID`；
- C8：临时文件创建、写入、`fsync` 成功；发布 no-clobber 成功；
- C9：发布后重读字节 digest = 预期 digest；JSON 可解析；`version=1`；条数 = `expected_count`；id 集合 = 清单；逐条 `eventHash` 一致；`ids_digest` 一致；
- C10：条件 `UPDATE ... WHERE status='prepared' AND digest IS NULL` 的 `changes = 1`；
- C11：`COMMIT` 成功，或 COMMIT 未知后 `reconcileArchiveFile` 返回 `committed` 且 digest/count/ids 全等；
- C12：临时文件/占位清理完成（清理失败不回滚已提交状态，只记录 cleanup 错误）。

任一条件失败按 §3.4/§3.5 分类，不得把“文件写了但 DB 没提交”当成成功。

### 3.3 正常路径的阶段划分

B 的 `archiveWriteFile` 分三段，锁边界见 §5.6：

**阶段 A：只读预检（gate 内，短）**

- 获取 `ConnectionGate`（deadline）；
- `BEGIN`（deferred read）或直接查询；读取 row、`archive_items`、`expected_count`、`ids_digest`、`path`；
- 校验 C1/C2/C3；
- 读取源事件（C4）；构建 payload 的内存模型；
- 结束只读事务，释放 gate。

**阶段 B：编码与临时文件（gate 外）**

- 规范化 payload（`newWire`）、算 `digest`、`ids_digest`；
- 在 `newRoot` 同目录创建唯一临时文件（`O_EXCL`），写入、`fsync`、关闭；
- 任何失败：删除自己的临时文件；暂时性错误保留 prepared；不碰最终文件。

**阶段 C：发布 + DB（gate 内，短；持有 `BEGIN IMMEDIATE`）**

- 重新获取 gate；`BEGIN IMMEDIATE`；
- 重新读取 row，确认仍是 `prepared`；重跑 `assertNoForeignTarget`（防止阶段 A 之后有人插入）；
- 检查目标：
  - 不存在 → 发布；
  - 存在且同一 `archive_id` 且内容等价 → 幂等/收养，不覆盖；
  - 存在但不同 → 确定性失败或冲突；
- 发布（`link`/`O_EXCL` 直接创建）→ 重读最终文件校验（C9）；
- 条件 UPDATE（C10）写 `status='file_written'`、`digest`、`count`、`updated_at`；
- `COMMIT`；COMMIT 未知走 `reconcileArchiveFile`；
- 释放 gate 后清理临时文件。

阶段 C 内不做 `fsync` 大写入；发布只是 link/短写。直接 `O_EXCL` 最终文件写入的 fallback 在阶段 B 完成写入与 `fsync`，阶段 C 只重读/推进；崩溃会留下部分最终文件，见 §5.4。

T3（C10）`changes=0` 时必须逐项归因，不得笼统成功/失败：

| 重读结果 | 返回 | 文件/DB 动作 |
| --- | --- | --- |
| 行不存在（被外部删除） | `ARCHIVE_NOT_FOUND` | 不删文件；不猜测；记录 `DB_UPDATE_CONFLICT` |
| `status='prepared'` 且 name 已变/不匹配 | `ARCHIVE_FILE_DB_UPDATE_CONFLICT` | 回滚；文件保留；不 failed |
| `status='file_written'` 且 digest/count/ids 全等 | 幂等 `already:true` | COMMIT 当前事务；不重写 |
| `status='file_written'` 但 digest/count/ids 不等 | `ARCHIVE_FILE_RECONCILE_MISMATCH` | 回滚；不覆盖、不 failed |
| `status='indexed'/'completed'` 且 digest/count/ids 全等 | 幂等返回当前状态 | 不降级；不重写 |
| `status='indexed'/'completed'` 但字段不等 | `ARCHIVE_FILE_RECONCILE_MISMATCH` | 回滚；不 failed |
| `status='failed'` | `ARCHIVE_FILE_FAILED` | 不推进；文件保留 |
| 连接已中毒/无法重读 | `ARCHIVE_FILE_TXN_UNKNOWN` 或 `ARCHIVE_FILE_RECONCILE_UNAVAILABLE` | 不在同一连接重试；交给调用方重新打开/reconcile |

T3 `changes=1` 但 `COMMIT` 抛错/超时，一律按 COMMIT UNKNOWN 走 `reconcileArchiveFile`；不得因为 UPDATE 成功就返回成功。

### 3.4 确定性失败与暂时性失败

**只有确定性失败可以 `prepared → failed`。** 判定必须在发布最终文件之前完成，或在“目标文件属于别人、我们没发布任何东西”的情况下完成。已经由本 attempt 发布最终文件后，任何 DB 失败都**不得**置 failed；保留 prepared + 文件，走收养/对账/repair。

| 类别 | 条件 | 动作 | 错误码 |
| --- | --- | --- | --- |
| 确定性 | 目标存在且内容不等价（不同 archive_id 或同 id 不同内容） | 不覆盖；同事务 failed + active=0 | `ARCHIVE_FILE_TARGET_EXISTS` / `ARCHIVE_FILE_TARGET_OWNED` |
| 确定性 | 目标存在但没有任何 DB 行（A 行的孤儿） | 不覆盖、不收养；同事务 failed + active=0 | `ARCHIVE_FILE_ORPHAN` |
| 确定性 | 目标是非普通文件（目录、symlink、reparse、设备） | 不碰；failed + active=0 | `ARCHIVE_FILE_TARGET_NOT_REGULAR` |
| 确定性 | path 逃逸、绝对、NUL、非法段、保留名、超长 | 不写；failed + active=0 | `ARCHIVE_FILE_PATH_INVALID` / `ARCHIVE_FILE_NAME_RESERVED` / `ARCHIVE_FILE_PATH_TOO_LONG` |
| 确定性 | 清单/源事件不可恢复：事件缺失、hash 不符、`at` 非法、payload 不可规范化 | 不写；failed + active=0 | `ARCHIVE_FILE_SOURCE_INVALID` / `ARCHIVE_FILE_WIRE_INVALID` |
| 确定性 | 无任何可用 no-clobber 发布原语（`link` 与 `O_EXCL` 都不可用） | 不写；failed + active=0 | `ARCHIVE_FILE_PUBLISH_UNSUPPORTED` |
| 暂时性 | gate 超时、SQLite busy、锁等待 | 保留 prepared | `ARCHIVE_FILE_LOCK_TIMEOUT` / `ARCHIVE_FILE_DB_BUSY` |
| 暂时性 | `EPERM`/`EACCES`/`EBUSY`/`EAGAIN` 文件占用、共享冲突 | 保留 prepared | `ARCHIVE_FILE_BUSY` |
| 暂时性 | `EIO`/`ENOSPC`/`EDQUOT`/超时 | 保留 prepared | `ARCHIVE_FILE_IO` / `ARCHIVE_FILE_IO_TIMEOUT` |
| 暂时性 | 发布后校验失败（自己的文件坏了/不可读） | 不删文件；保留 prepared；报冲突，由 repair 判损坏 | `ARCHIVE_FILE_VERIFY_FAILED` |
| 未知 | COMMIT 未知、连接中毒、对账不可用 | 保留 prepared 或按对账结果；绝不 failed | `ARCHIVE_FILE_TXN_UNKNOWN` / `ARCHIVE_FILE_RECONCILE_UNAVAILABLE` |

“不可恢复发布失败”只指**没有安全 no-clobber 原语**且无法完成发布；`ENOSPC`、`EIO`、文件占用都算暂时性，不能借 failed 逃避重试。

### 3.5 失败事务与 failed 身份

`markPreparedFailed` 必须在一个 `BEGIN IMMEDIATE` 里：

1. 按 `archive_id` 读唯一非 failed 行；若已是 failed，幂等返回；
2. 要求 `status='prepared'`；若已 `file_written/indexed/completed`，不得降级，返回 `ARCHIVE_FILE_BAD_STATUS`；
3. 要求本 attempt **没有发布过最终文件**；若目标存在且是本 attempt 发布/收养的合法文件，禁止 failed（返回冲突/走收养）；
4. `UPDATE archives SET status='failed', error=?, updated_at=? WHERE name=? AND status='prepared'`；
5. `UPDATE archive_items SET active=0 WHERE archive_name=?`；
6. 同一事务 `COMMIT`；COMMIT 未知用 `reconcileFailedArchive`（只认 `status='failed'` 且 active 行数为 0），不认 prepared 为成功。

`reconcileFailedArchive` 只读：`failed + active=0` → `failed`；`prepared`（含 active=1）→ `prepared`，调用方重做失败事务；行不存在 → `absent`；failed 但 active>0 或字段异常 → `mismatch`；读失败/连接中毒 → `unavailable`。它绝不把 prepared 当 failed，也不删除任何行/文件。

`error` 持久化格式（schema 只有 `error TEXT`）：

```
<CODE>: <short message> [stage=<stage>; causeCode=<cause>; info=<compact json>]
```

`return` 的 `info` 同时包含 `{ archiveId, name, path, stage, causeCode, errcode, existingDigest, expectedDigest, count, idsDigest, status }`；不写事件正文，避免泄漏。

failed 身份规则：

- failed 行**保留**：不删 archives、不删 archive_items、不删任何文件（本 attempt 没有自己的文件）；
- `archive_id` 不是唯一身份：显式重试可以复用同一 `archive_id` 产生新 name/path；不带显式 id 的重试因 `archivePrepare:423` 排除 failed 会生成新 `archive_id`；
- B 定位“当前 attempt”只看**非 failed** 行；同一 `archive_id` 的非 failed 行必须恰好一条，否则 `ARCHIVE_FILE_ID_AMBIGUOUS`；
- failed 的 path 仍占用 `ux_archives_fp_path`，所以新 attempt 必须生成新 name/path；旧 failed path 不会被复用；
- A 指纹恢复必须继续排除 failed，避免再次命中死行；这是 A 已实现的行为，B 依赖它并在测试中锁定；
- C/D 查询必须排除 failed；B 不负责 C/D 的实现，但把“不得接手 failed”写成边界；
- failed 行不自动 GC；保留用于审计/重试诊断。是否需要 TTL 见 §11 Q2。

### 3.6 错误契约

所有 B 错误都是 `KernelError`（或 store 层等价错误），带 `code`、`stage`、`info`：

| code | stage | 何时 | 可观测 info |
| --- | --- | --- | --- |
| `ARCHIVE_NOT_FOUND` | `locate` | 没有该 `archive_id` 的任何行 | `archiveId` |
| `ARCHIVE_FILE_NOT_A_TASK` | `locate` | 命中的是 legacy 行（`archive_id IS NULL`），B 不推进 | `name`, `archiveId` |
| `ARCHIVE_FILE_ID_AMBIGUOUS` | `locate` | 同一 `archive_id` 多条非 failed 行 | `archiveId`, `names` |
| `ARCHIVE_FILE_BAD_STATUS` | `locate` | 当前状态不允许 B 推进，且不是可幂等返回的 file_written+ | `archiveId`, `status` |
| `ARCHIVE_FILE_FAILED` | `locate` | 只有 failed 行 | `archiveId`, `error` |
| `ARCHIVE_FILE_PATH_INVALID` | `path` | 绝对/逃逸/NUL/非法段 | `path`, `reason` |
| `ARCHIVE_FILE_NAME_RESERVED` | `path` | Windows 保留名 | `path`, `name` |
| `ARCHIVE_FILE_PATH_TOO_LONG` | `path` | 绝对路径超限 | `path`, `length` |
| `ARCHIVE_FILE_TARGET_NOT_REGULAR` | `target` | 目录/symlink/reparse/设备 | `path`, `kind` |
| `ARCHIVE_FILE_TARGET_OWNED` | `target` | 目标被其它 archive_id/name 的 row 占用 | `path`, `ownerArchiveId`, `ownerName` |
| `ARCHIVE_FILE_TARGET_EXISTS` | `target` | 文件存在但内容不等价 | `path`, `existingDigest` |
| `ARCHIVE_FILE_ORPHAN` | `target` | 文件存在但无 DB 行（A 行） | `path`, `digest` |
| `ARCHIVE_FILE_PATH_CHANGED` | `locate` | 已有 row 的 `path` 与按 name 推导的预期 path 不一致（防篡改/旧格式） | `name`, `dbPath`, `expectedPath` |
| `ARCHIVE_FILE_MISSING` | `read`/`verify` | DB 行期望文件但最终文件缺失 | `name`, `path`, `status` |
| `ARCHIVE_FILE_PARTIAL` | `verify` | 最终文件是部分/截断/结构不完整（非完整 wire） | `path`, `size`, `reason` |
| `ARCHIVE_FILE_EXISTING_UNREADABLE` | `target` | 目标已存在但无法读/解析，不能判断等价 | `path`, `causeCode` |
| `ARCHIVE_FILE_TARGET_ABSENT` | `publish` | 发布原语报告目标不存在/已被移除，不能收养 | `path` |
| `ARCHIVE_NOT_READY` | `read` | `prepared` 行不允许读 payload | `archiveId`, `status` |
| `ARCHIVE_NAME_TAKEN` | `legacy` | legacy 同名已 completed 但文件内容不等价 | `name`, `path` |
| `ARCHIVE_EVENT_ALREADY_ARCHIVED` | `legacy` | `archive_events` 中事件 id 已归其它 archive_name | `eventId`, `ownerName` |
| `ARCHIVE_EVENT_DUPLICATE` | `legacy` | `archive_events` 中同一 id 重复（数据异常） | `eventId`, `count` |
| `ARCHIVE_EVENT_CLAIMED` | `legacy` | `archive_items.active=1` 的 claim 被其它 name 持有 | `eventId`, `ownerName` |
| `ARCHIVE_FILE_SOURCE_INVALID` | `manifest` | 源事件缺失/hash 不符/at 非法/清单不一致 | `eventId`, `expectedHash`, `actualHash` |
| `ARCHIVE_FILE_WIRE_INVALID` | `encode` | canonicalJson / newWire 失败 | `causeCode` |
| `ARCHIVE_FILE_BUSY` | `publish` | 文件占用/共享冲突 | `path`, `errcode` |
| `ARCHIVE_FILE_IO` | `temp`/`publish` | EIO/ENOSPC/EDQUOT | `path`, `errcode` |
| `ARCHIVE_FILE_IO_TIMEOUT` | `temp`/`fsync` | 文件阶段超时 | `phase`, `elapsedMs` |
| `ARCHIVE_FILE_LOCK_TIMEOUT` | `gate` | gate 等待超时 | `elapsedMs` |
| `ARCHIVE_FILE_DB_BUSY` | `db` | `BEGIN IMMEDIATE` busy | `elapsedMs` |
| `ARCHIVE_FILE_PUBLISH_TIMEOUT` | `publish` | link/O_EXCL 超时 | `path` |
| `ARCHIVE_FILE_PUBLISH_UNSUPPORTED` | `publish` | 无安全 no-clobber 原语 | `path`, `errcode` |
| `ARCHIVE_FILE_VERIFY_FAILED` | `verify` | 发布后重读 digest/条数/清单不符 | `path`, `expectedDigest`, `actualDigest` |
| `ARCHIVE_FILE_DB_UPDATE_CONFLICT` | `db` | T3 `changes=0` 且无法解释 | `archiveId`, `status` |
| `ARCHIVE_FILE_RECONCILE_MISMATCH` | `reconcile` | DB 状态/digest/count/ids 不一致 | `status`, `expectedDigest`, `actualDigest` |
| `ARCHIVE_FILE_RECONCILE_UNAVAILABLE` | `reconcile` | 连接中毒/读失败 | `causeCode` |
| `ARCHIVE_FILE_TXN_UNKNOWN` | `commit` | COMMIT 未知且对账不能确认 | `outcome`, `reconcileState` |
| `ARCHIVE_FILE_FAILED_MARK_FAILED` | `failed` | 置 failed 的事务失败 | `causeCode` |

### 3.7 `file_written` 与 C/D 的边界

- B 成功返回 `{ status:'file_written', digest, count, idsDigest, path, name, archiveId, already:false }`。
- B 不设置 `indexed_count`、`completed_at`，不插入 `archive_events`，不删除 `events`，不释放 `archive_items.active`（正常路径）。
- C 读到 `file_written` 后才能建索引；C 必须重新验文件 digest，不得信任 B 的返回值。
- D 只能在 `indexed` 后删热区并置 completed，且删除与 completed 同一事务（schema 注释 `schema.sql:110-117`）。
- B 的 `file_written` 不是“归档完成”；对用户/调度器只暴露 `file_written`，不得宣称 completed。
- `archiveRead` 对 `prepared` 返回 `ARCHIVE_NOT_READY`，不读 digest；对 `file_written+` 才读文件校验。A 的测试 `TB-20` 必须按此修正。

## 4. TA-9：同名/同 path 重试

### 4.1 当前 `archiveWrite` 为什么会覆盖旧文件

代码事实（`sqlite-kernel.mjs:355-393`）：

1. `:358` 获取 gate；
2. `:362` 拼接 `archiveDir/name.json`；
3. `:363` **无条件** `fs.writeFileSync(file, ...)`，不检查文件是否存在；同名旧文件在这里被覆盖；
4. `:367` 才 `BEGIN IMMEDIATE`；
5. `:369-371` `INSERT INTO archives(name, ...)`；若同名 row 已存在，主键冲突，事务回滚；
6. 回滚只回滚 DB，**不回滚已经在第 3 步覆盖的文件**，所以旧归档文件已经变成新内容，而 DB 可能仍指向旧 digest/row；
7. 若旧 row 不存在但文件存在，DB 插入成功，旧文件内容被新内容替换且无备份；
8. `:377-380` 还用 `INSERT OR REPLACE` 抢 `archive_items`/`archive_events` 的归属，进一步放大 TA-9 的破坏面。

结论：当前 `archiveWrite` 的“同名”不是幂等，而是“先覆盖文件、再让 DB 冲突/成功”的破坏性写。

### 4.2 新语义（A 行，`archiveWriteFile`）

B 不使用 name 猜身份；输入是 `archiveId`，name/path 来自该行。目标已存在时按身份判定：

| 情形 | 判定 | 动作/返回 |
| --- | --- | --- |
| 同一 `archive_id`，同一归一化 path，文件内容与本次 `newWire` 等价 | 幂等 | 不写文件；若 DB 是 `prepared` 且文件合法 → 收养并 T3；若 `file_written+` → 返回 `already:true` |
| 同一 `archive_id`，同一 path，文件内容不等价 | 冲突 | 不覆盖；`ARCHIVE_FILE_TARGET_EXISTS`；若 DB 是 prepared，确定性 failed + active=0 |
| 同一 `archive_id`，不同 path | 非法状态 | `ARCHIVE_FILE_PATH_CHANGED`（`ARCHIVE_FILE_BAD_STATUS` 子类）；不改文件 |
| 不同 `archive_id`，同一 path，内容相同或不同 | 冲突 | 不共享文件；`ARCHIVE_FILE_TARGET_OWNED`/`ARCHIVE_FILE_TARGET_EXISTS`；prepared 可 failed；绝不收养 |
| 目标存在但没有任何 DB 行 | A 行冲突 | `ARCHIVE_FILE_ORPHAN`；不覆盖、不收养；prepared 可 failed |
| 目标存在，DB 行是 failed | 冲突 | failed 行不拥有文件；A 行不覆盖；报冲突 |

“内容等价”对 A 行使用 **`newWire` 字节 digest + 结构校验**：因为 A 行本来就是 B/C 的 new wire；逐条 `eventHash`、条数、id 集合、`ids_digest` 都要一致。对 legacy 行使用 §4.3 的 `legacyWire`/内容等价，不混用。

### 4.3 两套 wire 契约

| 契约 | 生成者 | 字节定义 | digest 用途 |
| --- | --- | --- | --- |
| `newWire` | B `archiveWriteFile` | `{version:1, events:[...]}` 按 `(at,id)` 排序、字段投影固定、`JSON.stringify` 后加 `\n` | A 行文件 digest、B 重读校验、C 验证 |
| `legacyWire` | legacy `archiveWrite` | 调用者传入的 `payload` 原样 `JSON.stringify(payload) + '\n'`；无 version、无排序、无投影 | legacy 文件 digest；只用于 legacy 通道 |

legacy 幂等**不得**把旧文件按 `newWire` 重编码后比字节；也**不得**用 `legacyWire` 重新序列化新 payload 后把 key 顺序差异当内容差异。判定顺序：

1. 读旧文件字节，解析 JSON；
2. 若解析失败 → `ARCHIVE_FILE_EXISTING_UNREADABLE`（不覆盖）；
3. 取旧 `events` 数组；要求 `Array.isArray`；
4. `count` 相等；
5. 排序后的 id 集合相等（`idsDigest` 相等）；
6. 逐 id，`eventHash(oldEvent) === eventHash(newEvent)`；
7. 旧文件若带顶层 `version`，legacy 通道**忽略**它（旧 wire 本来没有）；若旧文件带 `version:1` 且是 A 的 newWire，legacy 不把它当 legacy 幂等，按“orphan/foreign”处理；
8. 全部相等 → 内容等价；任一不等 → 冲突。

`TB-09` 必须按此改：构造“同一批事件、不同 key 顺序/不同顶层字段”的 legacy payload，旧文件字节与新 `legacyWire` 不同，但内容等价 → 必须幂等成功，不得 `ARCHIVE_NAME_TAKEN`；再构造“同 id 不同 text” → 冲突。

### 4.4 旧 `archiveWrite` 兼容策略

`archiveWrite(name, payload)` 是 legacy 一次性通道，语义独立于 B 的 A 行状态机：

| 情形 | 行为 |
| --- | --- |
| 无 row、无文件 | 写 `legacyWire` 到新根（no-clobber）；同一事务插 `archives`（prepared→file_written→indexed→completed）、`archive_items active=1`、`archive_events`；完成时 `active=0`；返回 `{status:'completed'}` |
| 无 row、文件存在且是 `legacyWire`、内容等价 | 一次性收养：同一事务插所有表、`active=0`、置 completed；不重写文件；返回 `{adopted:true, status:'completed'}` |
| 无 row、文件存在但内容不等价 | `ARCHIVE_FILE_ORPHAN`/`ARCHIVE_NAME_TAKEN`；不覆盖、不删除、不收养 |
| 有 legacy completed row、文件等价 | 幂等成功；确保 `active=0`；不重写 |
| 有 legacy completed row、文件不等价 | `ARCHIVE_NAME_TAKEN`；不覆盖 |
| 有 prepared/file_written/indexed row | `ARCHIVE_NAME_TAKEN`；不推进、不覆盖；legacy 不接管 A/B 状态机 |
| 有 A 行（archive_id 非空）同名 | `ARCHIVE_NAME_TAKEN`；legacy 不碰 A 行 |
| 文件写成功、DB 事务失败 | legacy 可删除**本次新建**的最终文件（确认 inode/字节是本次的，且无 DB row）；A 行路径不删 |
| 文件写成功、DB COMMIT 未知 | 用 legacy 对账：只认 `completed` + digest/count，或“无 row + 文件等价”收养；不得把 prepared 当 completed |
| 硬杀在文件后、DB 前 | 留下无 row 的孤儿最终文件；下次同内容可收养；不同内容报冲突；不自动删除 |

legacy 额外规则：

- **显式 gate**：`gate.acquire(deadline, 'archive-write')`；不得绕过；超时 `ARCHIVE_FILE_LOCK_TIMEOUT`。
- **完成释放 claim**：`UPDATE archive_items SET active=0 WHERE archive_name=?` 必须在 completed 同一事务；幂等路径也要释放历史泄漏。
- **`archive_events` 普通 INSERT**：插入前查 `SELECT archive_name FROM archive_events WHERE id=?`；若存在且不同 name → `ARCHIVE_EVENT_ALREADY_ARCHIVED`，回滚；若同 name → `ARCHIVE_EVENT_DUPLICATE`；禁止 `INSERT OR REPLACE`。
- **item hash 用 `eventHash`**：不再用 `sha256(JSON.stringify(ev))`；旧文件内容等价按 `eventHash` 比较。
- **路径**：legacy 相对 path 写新根；绝对 path 不新写；旧文件只读；不迁移。
- **失败补偿**：仅当文件由**本次调用**以 `O_EXCL`/`link` 创建、且尚未产生任何 DB row 时，可在返回错误前删除自己的文件；崩溃留下的孤儿一律按 §4.5，不自动删。

### 4.5 旧文件存在但无 DB 行的孤儿协议

孤儿来源：旧 `archiveWrite` 在 `writeFileSync` 后、`COMMIT` 前被 hard kill（`:362-367`），或旧进程在 DB 回滚后文件未删。

B 的协议：

1. **不自动删除**任何孤儿最终文件；无法证明它不属于用户/旧进程。
2. A 行 `archiveWriteFile`：目标存在但无 row → `ARCHIVE_FILE_ORPHAN`，不收养；prepared 可 failed（确定性），文件保留。A 的重试会生成新 name，不碰旧文件。
3. legacy `archiveWrite`：仅当文件是 `legacyWire`（无 `version`）且内容与本次 payload 等价、且所有事件未被其它 active claim 时，允许一次性收养；否则 `ARCHIVE_FILE_ORPHAN`。
4. `repairArchives`：只报告 `orphan`，不删除、不收养；legacy 只读。
5. 运维需要清理时，必须显式指定路径并先备份；B 不提供自动 GC。

## 5. 文件发布协议

### 5.1 临时文件

- 根准备：B 在阶段 B（gate 外）先 `fs.mkdirSync(newRoot, { recursive: true })`；`archivePrepare` 不创建新根（`init.mjs:104-106` 只是路径函数，内核 `:98-99` 创建的是旧根）。创建失败按 `ARCHIVE_FILE_IO`/`ARCHIVE_FILE_BUSY` 处理，不创建旧根。
- 位置：最终文件同目录（同卷，保证 link/O_EXCL 不跨卷）；`newRoot` 下。
- 名字：`.<finalBase>.tmp.<pid>.<nonce>`；`nonce` 为 `crypto.randomBytes(8).toString('hex')`；总长度受 §2.4 约束。
- 打开：`fs.openSync(temp, 'wx', 0o600)`；`wx` = `O_CREAT|O_EXCL|O_WRONLY`；已存在则换 nonce 重试（最多 3 次），不覆盖别人的临时文件。
- 写入：循环 `writeSync` 直到全部字节；处理 `EINTR`；短写继续。
- `fsync`：对文件 fd `fs.fsyncSync`；失败按暂时性 `ARCHIVE_FILE_IO` 处理；关闭 fd。
- 临时文件不暴露给 C/D；C/D 只读 `file_written+`。
- 清理：发布成功后 `unlink(temp)`；失败时只删自己的 temp；不删无法识别归属的 temp。

### 5.2 no-clobber 发布

主路径（POSIX 与支持 hard link 的 Windows/NTFS）：

1. `fs.linkSync(temp, final)`；
2. 成功：临时与最终是同一 inode；`unlink(temp)`；最终文件已存在完整字节；
3. `EEXIST`：目标已存在，走 §4.2 的目标判定；不覆盖；
4. `EPERM`/`EACCES`/`EBUSY`：文件占用/权限；暂时性 `ARCHIVE_FILE_BUSY`；保留 prepared；
5. `ENOTSUP`/`EMLINK`/`EOPNOTSUPP`：该文件系统不支持 hard link，走 fallback；
6. `EXDEV`：不应发生（同目录）；若发生，视为配置错误 `ARCHIVE_FILE_PUBLISH_UNSUPPORTED`；
7. 成功后对目录 `fsync` 做 best-effort（Windows 不支持目录 fsync 时忽略，不把成功变失败）。

Fallback（无 hard link）：

1. **不使用 rename 覆盖最终路径**；
2. 在阶段 B（gate 外）用 `fs.openSync(final, 'wx', 0o600)` 直接创建最终文件；`wx` 保证 no-clobber；
3. 写入、`fsync`、关闭；失败时**不删**已出现的最终文件（可能是部分字节），返回 `ARCHIVE_FILE_IO`/`VERIFY_FAILED`，由 repair 判 partial/conflict；
4. 阶段 C 重读/校验；若崩溃在写入中，最终文件可能是部分字节；DB 仍是 prepared；repair 报 `ARCHIVE_FILE_PARTIAL`/`VERIFY_FAILED`，不覆盖；
5. 这是有意的取舍：no-clobber 优先于“最终文件永不部分可见”；C/D 不会读 prepared，外部读者可能看到 partial，文档明确此风险。

**为什么不能直接 rename 覆盖：**

- Windows `MoveFileEx`/`rename` 的覆盖语义、共享锁、杀毒/索引器占用都不可靠；`rename` 覆盖已存在目标不是“只覆盖自己的占位”的 OS 保证；
- 即使先 `O_EXCL` 创建占位，另一个进程仍可能在 rename 前删除/替换占位；lstat/inode 校验与 rename 之间仍有 TOCTOU；
- 覆盖一旦发生，旧归档文件不可恢复，违反 R5“已完成归档不可破坏”；
- 所以 B 只用 `link`（内核原子 no-clobber）或 `O_EXCL` 直接创建；两者都不覆盖已有文件。

### 5.3 Windows 错误矩阵

| 错误 | 含义 | 分类 | 动作 |
| --- | --- | --- | --- |
| `EEXIST` | 目标/临时已存在 | 目标冲突或换 nonce | 目标走 §4.2；临时换 nonce |
| `EPERM` | 共享冲突/权限/重解析点 | 暂时性（共享）或确定性（reparse） | 先 `lstat`；reparse → `TARGET_NOT_REGULAR`；否则 `BUSY` |
| `EACCES` | 权限/只读 | 暂时性 | `BUSY`，保留 prepared |
| `EBUSY` | 文件被占用 | 暂时性 | `BUSY` |
| `ENOTSUP`/`EMLINK` | 不支持 hard link | fallback | 直接 `O_EXCL` 最终文件 |
| `EXDEV` | 跨卷 | 配置错误 | `PUBLISH_UNSUPPORTED` |
| `ENAMETOOLONG` | 路径超长 | 确定性 | `PATH_TOO_LONG` |
| `EISDIR`/`ENOTDIR` | 目标是目录/路径段错误 | 确定性 | `TARGET_NOT_REGULAR`/`PATH_INVALID` |
| `EIO`/`ENOSPC`/`EDQUOT` | I/O/空间 | 暂时性 | `IO`，保留 prepared |

Windows 的 `TerminateProcess` 不会给进程清理机会；临时文件、部分最终文件、打开句柄都由 OS 释放。B 的重启协议必须假设这些残留存在（§6）。

### 5.4 发布后重读与验证

发布成功后，B 必须在阶段 C 内重读最终文件（不是临时文件）：

1. `lstat` 是普通文件，大小 = 预期字节数（可选但推荐）；
2. 读全量 `Buffer`，`fileDigest(bytes)` = 预期 `digest`；
3. UTF-8 解码 + `JSON.parse`；解析失败 → `ARCHIVE_FILE_VERIFY_FAILED`；
4. `version === 1`；`events` 是数组；条数 = `expected_count`；
5. 排序后的 id 集合 = `archive_items` 的 id 集合；无重复/缺失/多余；
6. 逐条 `eventHash(event) === archive_items.event_hash`；
7. `idsDigest(ids) === archives.ids_digest`；
8. 可选：`from_at`/`to_at` 与事件 min/max 一致（B 不从 DB 改这两个字段，A 已写）。

任一失败：

- 文件是**本 attempt 发布的**：保留最终文件（不删）；清理 temp；保留 prepared；返回 `ARCHIVE_FILE_VERIFY_FAILED`（冲突，人工/repair 判定）；
- 文件不是本 attempt 的：不删；返回冲突；
- 不置 failed（已发布过文件，failed 会留下无主文件并释放 claim，风险更大）。

注意：`fileDigest` 必须对字节哈希，禁止 `toString('utf8')` 再哈希（`hash.mjs:59-71`）。

### 5.5 与 SQLite 事务的最终一致性

文件发布与 SQLite COMMIT 无法组成一个原子事务。B 的方案：

1. 文件先发布（完整、已 fsync）；
2. DB 事务内 T3 条件 UPDATE；
3. COMMIT；
4. 若 COMMIT 未知：`reconcileArchiveFile` 只看 DB 是否已到 `file_written+` 且 digest/count/ids 全等；
5. 若 DB 未提交：prepared + 合法文件 → 收养/T3；不重写；
6. 若 DB 提交：file_written；重复调用幂等；
7. 若 DB 已提交但 digest/count 不一致：冲突，不覆盖，不 failed；
8. 若文件发布后 DB 确定性失败：A 行不删文件，保留 prepared+文件，让 repair/重试收养；legacy 可在确认无 row 后删自己的文件；
9. 若进程崩溃：§6 的矩阵判断；没有“必须回滚文件”的假设，文件是不可变对象，DB 是状态机。

不变量：**文件一旦创建，A 行就不因为 DB/校验失败而删除**；删除只允许发生在（a）temp 文件，（b）legacy 本次调用创建、无任何 DB row、且同一调用内确定归属的文件。repair 永不删最终文件。

### 5.6 锁、deadline 与阶段边界

B **不引入跨进程文件锁**。唯一串行化原语是 SQLite `ConnectionGate` + `BEGIN IMMEDIATE`（`sqlite-kernel.mjs:54-88`）；文件层的 no-clobber 由 `link`/`O_EXCL` 提供，不靠锁。理由是：文件锁在 Windows 上受共享/删除语义、进程被杀后的锁释放、网络盘影响，无法给出比 no-clobber 更强的保证；引入第二把锁会制造新的死锁面。

| 阶段 | 持 gate？ | 允许的阻塞 I/O | 单项 deadline | 超时错误 |
| --- | --- | --- | --- | --- |
| A locate/validate | 仅 DB 读时短暂持有 | 无文件 I/O | gate 5000ms；DB 5000ms | `ARCHIVE_FILE_LOCK_TIMEOUT` / `ARCHIVE_FILE_DB_BUSY` |
| B encode/temp/fsync | **否** | 编码、临时文件写、`fsync` | 文件阶段 20000ms；单次 `fsync` 15000ms | `ARCHIVE_FILE_IO_TIMEOUT` |
| C precheck/publish/verify/T3/COMMIT | **是**，一次 acquire 覆盖 | 目标预检、`link`/`O_EXCL`、重读校验、条件 UPDATE、COMMIT | gate 5000ms；publish 5000ms；verify 10000ms；DB 5000ms | `ARCHIVE_FILE_LOCK_TIMEOUT` / `ARCHIVE_FILE_PUBLISH_TIMEOUT` / `ARCHIVE_FILE_IO_TIMEOUT` / `ARCHIVE_FILE_DB_BUSY` |
| reconcile | 是 | 只读 DB + 至多一次文件 `lstat`/读 | 5000ms | `ARCHIVE_FILE_RECONCILE_UNAVAILABLE` |
| legacy archiveWrite | 文件写时**否**；DB 事务时是 | 同上 | 总 30000ms | 按阶段复用 |

整个 `archiveWriteFile`/`archiveWrite` 有**一个** 30000ms 的单调 deadline，从 API 入口开始计时；各阶段只能使用剩余预算，**不得在重试时重置**。测试可用显式配置缩短，生产固定值不暴露给调用方。超时后的状态语义：

- gate 等待超时：无任何副作用，prepared；
- 编码/临时写入/`fsync` 超时：清理自己的 temp，prepared；
- 发布超时：若最终文件可能已出现，不删除、不 failed；prepared + 文件，交给 repair/下一次收养；
- DB busy/T3 超时：若 final 已发布，prepared + 文件；不得 failed；
- COMMIT 超时：**一律视为 COMMIT UNKNOWN**，走 `reconcileArchiveFile`，不得猜成功/失败；
- 清理 temp 有独立的 2000ms 上限；清理失败只记录，不改变主结果。

锁内**禁止**：编码/规范化、算 hash、写 temp、`fsync`、等待用户回调、重试 gate。锁内允许的重读校验必须受 10000ms 上限约束；超时按“发布后未确认”处理（保留 prepared + 文件）。`ConnectionGate` 的等待者按 FIFO/超时退出，不无限重试；SQLite busy timeout 与 gate deadline 分别计时，不能互相抵扣。

崩溃后的锁语义：进程死亡由 OS 释放文件句柄，SQLite 回滚未提交事务；**没有需要恢复的文件锁**。可能残留的是 temp 和（fallback 直接写时的）部分 final，二者都由 §6/§7 的命名与内容规则判断；不允许用“锁文件”或 PID 文件推断所有权。legacy 路径同样遵守“文件写不持 gate、DB 事务持 gate”，不得因为兼容路径绕过 gate。

## 6. 崩溃恢复矩阵

### 6.1 崩溃点与判断

| 崩溃点 | DB 状态 | 文件状态 | 重启后判断 | 允许动作 | 禁止 |
| --- | --- | --- | --- | --- | --- |
| CP1 写文件前 | prepared，digest NULL | 无最终、可能有旧 temp | 无本 attempt 产物 | 直接重试 | 删 prepared、置 failed |
| CP2 临时写入中 | prepared | 部分 temp | temp 是部分字节，不能发布 | 删自己的 temp；重试 | 发布部分 temp、删最终 |
| CP3 临时完成、发布前 | prepared | 完整 temp，无最终 | temp 完整但仍不可信 | 删自己的 temp；重试 | 把 temp 当最终、rename 覆盖 |
| CP4 发布后、DB 更新前 | prepared，digest NULL | 完整最终 | 合法文件 + prepared | 收养：重读校验 → T3 → file_written | 重写文件、置 failed、删文件 |
| CP5 DB UPDATE 后、COMMIT 前 | SQLite 回滚为 prepared | 完整最终 | 同 CP4（事务未提交） | 收养/T3 | 认为已提交、重复发布 |
| CP6 COMMIT 未知（可能已提交） | prepared 或 file_written | 完整最终 | 用 `reconcileArchiveFile` 判定 | 已提交 → 幂等；未提交 → 收养/T3 | 只看 prepared 判成功、只看文件判成功 |
| CP7 COMMIT 成功后、清理前 | file_written+ | 完整最终 + 可能 temp | 已提交 | 幂等返回；清 temp | 回滚状态、重写文件 |
| CP8 发布后 DB 确定性失败 | prepared | 完整最终 | 合法文件；发布后不再置 failed | 保留文件，返回冲突；repair 仅在 items 仍全部热区且 T3 可归属时收养 | 删文件、置 failed、无条件收养 |
| CP9 置 failed 事务中崩溃 | prepared 或 failed | 无本 attempt 最终 | 查 failed+active | 已 failed → 幂等；prepared → 重做失败事务 | 把 failed 当成功归档、删文件 |
| CP10 legacy 文件后、DB 前 hard kill | 无 row | 孤儿最终 | 内容等价才收养 | 同内容收养；不同内容冲突 | 自动删孤儿、覆盖 |
| CP11 legacy COMMIT 未知 | 可能 completed | 孤儿/最终 | 只认 completed 或等价收养 | 对账/幂等 | 把 prepared 当 completed |

### 6.2 重启后的三类结论

**可自动完成：**

- prepared + 合法最终（CP4/CP5/CP6-未提交/CP8）：`archiveWriteFile` 重试或 `repairArchives` 收养，T3 到 file_written；
- file_written+ 且 digest/count/ids 一致：幂等返回，不改文件；
- COMMIT 已提交但调用方未知：`reconcileArchiveFile` 确认后返回成功；
- 本 attempt 的 temp（可识别）：清理；不影响状态；
- failed + active=0：幂等返回 failed，不重试。

**必须保留 prepared：**

- 无文件、部分 temp、完整 temp 未发布；
- 目标被暂时占用（EBUSY/EPERM/EACCES）；
- I/O 超时/ENOSPC；
- 发布后校验失败且文件已删；
- COMMIT 未知且对账不能确认（`TXN_UNKNOWN`）；
- 目标存在但归属不明（orphan/foreign），且未确定失败分类。

**必须报冲突、不得自动改：**

- prepared + 最终文件内容不匹配（corrupt/partial/foreign）；
- file_written/indexed 缺文件或 digest 不符；
- 同一 `archive_id` 多条非 failed 行；
- 目标被其它 archive_id/name 占用；
- DB 状态与 digest/count/ids 不一致；
- legacy 行被要求推进/完成；
- 任何需要删除/覆盖旧文件的场景。

### 6.3 禁止规则

- 禁止静默覆盖任何已存在最终文件；
- 禁止静默删除任何最终文件（A 行永不删；legacy 只删本 attempt 验证失败的自有文件，且无 DB row）；
- 禁止删除 prepared 行或 archive_items 来“修复”；
- 禁止把 prepared 当 committed；
- 禁止把 file_written 当 completed；
- 禁止 repair 代 C/D 建索引/删热区；
- 禁止用 `INSERT OR REPLACE` 改 archive_events 归属；
- 禁止在未确认文件归属时把 temp/placeholder 发布为最终文件。

## 7. `repairArchives` 规则

### 7.1 目标与总原则

`repairArchives` 是“重启后的观察/收养器”，不是第二个归档器：

- 只处理 A 行（`archive_id IS NOT NULL`）的 `prepared/file_written/indexed`；
- A 行最多推进到 `file_written`；不调用 `indexArchive`/`completeArchive`；
- legacy 行（`archive_id IS NULL`）只读：不推进、不完成、不删热区、不删文件；
- 不删除 prepared 无文件行；不删除任何最终文件；
- 所有状态变更必须条件 UPDATE + 同一事务；所有失败进 `conflicts`/`errors`，不静默；
- 与 `archiveRead`/`archiveInspect` 的职责分开：后两者绝不改状态/文件。

### 7.2 A 行规则

| 初始状态 | 文件 | 动作 | 结果 |
| --- | --- | --- | --- |
| prepared | 无最终、无 temp | 保留；`stillPending: awaiting-file` | 不删、不 failed |
| prepared | 只有本 attempt temp | 删可识别的 temp；保留 prepared | `temp-cleaned`；不发布 |
| prepared | 合法最终（digest/count/ids/eventHash 全等） | 重读校验 → T3 到 file_written | `recovered: prepared+file → file_written`；不 index/complete |
| prepared | 最终存在但内容不等价/损坏/部分 | 报 `conflict`；保留 prepared；不覆盖 | `conflicts: file-mismatch` |
| prepared | 目标非普通/逃逸/保留名 | 报 `conflict`；保留 prepared；不覆盖、不置 failed | `conflicts: target-invalid` |
| file_written | 文件存在且 digest/count/ids 全等 | 只验证；保持 file_written | `verified`；不推进 |
| file_written | 缺文件/坏文件/digest 不符 | 报 `conflict`；保持 file_written；不覆盖、不 failed | `conflicts: file-lost/corrupt` |
| indexed | 文件存在/缺失 | 只读报告；保持 indexed | C/D 边界；不改 |
| completed | 任意 | 跳过 | 不读不删不改 |
| failed | 任意 | 跳过；若 `active=1`，只释放 active（不删行/文件） | `stillPending: failed` |

`file_written` 缺文件/坏文件为什么不自动置 failed：B 已经把文件发布并验证过；之后的丢失/损坏可能是外部删除/磁盘问题，自动 failed 会释放 claim 并让 A 重试，但旧 row/路径/文件仍可能被 C/D 引用。B 选择保留证据、报冲突，由人工/后续工具决定；不静默降级。

### 7.3 legacy 行规则

| 初始状态 | 动作 | 结果 |
| --- | --- | --- |
| prepared，无文件 | 保留；报告 `legacy: awaiting-file` | 绝不删除（修正 `store.mjs:537-544`） |
| prepared，有文件 | 只读检查文件存在/可解析；不改状态 | 报告 `legacy: file-present`；不 markFileWritten |
| file_written | 只读检查；不推进 | 报告 |
| indexed | 只读检查；不完成 | 报告 |
| completed | 跳过/只读 | 不删、不改 |
| failed | 跳过 | 不删 |

legacy 的“一次性完成”只发生在 `archiveWrite` 自己的事务里；`repairArchives` 永不代它完成。

### 7.4 修复动作与数据库状态

- `prepared + 合法最终`：
  - 先确认 `archive_items.active=1` 且 claim 属于该 name；否则报 conflict，不推进；
  - 校验：`fileDigest`、`version=1`、`count`、id 集合、逐条 `eventHash`、`ids_digest`；
  - T3：`UPDATE archives SET status='file_written', digest=?, count=?, updated_at=? WHERE name=? AND status='prepared' AND digest IS NULL`；
  - `changes=1` → 成功；`changes=0` → 重新读 row，若已 file_written+ 且一致则幂等，否则 conflict；
  - 不释放 active；不写 archive_events；不删 events。
- `prepared + temp`：只删匹配 `.<base>.tmp.<pid>.<nonce>` 且能确认属于本归档的 temp；不删最终；不发布 temp。
- `prepared + 无文件`：`stillPending`，不 failed。
- `failed`：若 active=1，`UPDATE archive_items SET active=0`（同一事务），但不改 archives 其他字段；不删。
- 所有写入用 `BEGIN IMMEDIATE` + gate；失败记录 error，不中断其它任务（逐个 try/catch）。
- 返回结构：`{ recovered, stillPending, conflicts, errors, legacy }`；每项含 `name/archiveId/status/action/code/message`。
- `error` 字段只在置 failed 时写；repair 不因暂时性错误置 failed。

### 7.5 与 `archiveRead`/`archiveInspect` 的边界

| API | 允许 | 禁止 |
| --- | --- | --- |
| `archiveWriteFile` | 读 row/manifest/events；发布文件；T3；确定性 failed | 写 archive_events；删热区；推进 C/D |
| `repairArchives` | 读/验证；T3 到 file_written；清自己的 temp；failed 释放 active | 删 prepared/最终文件；index/complete；legacy 推进 |
| `archiveRead` | 读 row；解析路径；读文件；验 digest；返回 payload | 改状态/文件；清 temp；读 prepared digest 当权威 |
| `archiveInspect` | 读 row；报告 status/path/legacy/targetKind/temp/final/digestMatch | 改状态/文件；清理；修复 |
| `archiveWrite` legacy | 一次性写/收养/完成；释放 active | 接管 A/B 状态机；覆盖旧文件；`INSERT OR REPLACE` |

`archiveRead` 对 `prepared` 返回 `ARCHIVE_NOT_READY`（A-18/TB-20 修正）；对 `file_written+` 才读文件并验 digest；对 `failed` 返回 `ARCHIVE_FILE_FAILED`；对缺失文件返回 `ARCHIVE_FILE_MISSING`，不自动 repair。

`archiveInspect` 的 `targetKind`：`absent`/`regular`/`directory`/`symlink`/`reparse`/`other`；`finalExists`、`tempFiles`、`legacy`、`legacyShadowed`、`caseCollision`、`digestMatch`（false/null）；只读，不清理。

## 8. 幂等与并发

### 8.1 同一 `archive_id` 重复执行

| 当前状态 | 第二次调用行为 | 返回 |
| --- | --- | --- |
| prepared，无文件 | 正常执行 | `file_written` |
| prepared，合法文件（上次发布后崩溃） | 收养 + T3，不重写 | `file_written, already:false, recovered:true` |
| file_written | 若文件/digest/count/ids 一致 → 幂等 | `{status:'file_written', already:true}` |
| file_written，文件缺失/坏 | 冲突，不覆盖 | `ARCHIVE_FILE_MISSING`/`ARCHIVE_FILE_VERIFY_FAILED` |
| indexed | 只读幂等（若文件可验） | `{status:'indexed', already:true}` |
| completed | 只读幂等（若文件可验） | `{status:'completed', already:true}` |
| failed | 终态 | `ARCHIVE_FILE_FAILED` |
| 多条非 failed | 冲突 | `ARCHIVE_FILE_ID_AMBIGUOUS` |

幂等返回必须包含 `digest`、`count`、`idsDigest`、`path`、`name`；调用方不能用“返回成功”推断 C/D 已完成。

### 8.2 不同 `archive_id` 抢同一 path

- DB 层：同一 `fp` 由 `ux_archives_fp_path` 阻止；跨 `fp` 由 `assertNoForeignTarget` 阻止；
- 文件层：`link`/`O_EXCL` 只有一个成功；另一个 `EEXIST`；
- 失败方：若自己的 row 是 prepared 且目标被占，确定性 `ARCHIVE_FILE_TARGET_OWNED` → failed + active=0；不得收养、不得删对方文件；
- 两个都 prepared 的 case-alias：gate 内串行。先到者把对方视为 owner，failed；后到者重查时前者已是 failed 死行，允许发布。最终恰好一个 file_written，另一个 failed；若先到者尚未提交 failed，后到者会被预检挡住并重试，不会两个都成功；
- 若目标文件与自己的 payload 内容相同：仍**不共享**，不同 archive_id 一律冲突（避免两个归档元数据指向一个文件）；
- 大小写变体：归一化后同一目标，同上；`archiveInspect` 报告 `caseCollision:true`。

### 8.3 两个进程同时写

| 场景 | 结果 |
| --- | --- |
| 同 archive_id，同 path | 一个 T3 成功；另一个 T3 `changes=0` → 重读，已 file_written 且一致 → 幂等；只有一个文件 |
| 同 archive_id，一个先发布未提交 | 另一个阶段 C 重读 row 仍 prepared；目标已存在且内容等价 → 收养/T3；若第一个随后提交，T3 changes=0 → 幂等 |
| 不同 archive_id，同 path | 一个 link 成功；另一个 EEXIST → 冲突；DB 唯一索引/预检兜底 |
| 不同 archive_id，不同 path | 独立；gate/DB busy 只影响时延 |
| legacy 与 A 同 path | `assertNoForeignTarget` 查所有 row；legacy 无 row 的孤儿按 §4.5；不共享 |

分工：

- `ConnectionGate`：进程内连接互斥/事务栅栏；不跨进程；
- SQLite `BEGIN IMMEDIATE` + busy_timeout：跨进程 DB 写互斥；只覆盖阶段 C；
- `ux_archives_fp_path`、`archives.name` PK、`ux_archive_items_claim`：DB 身份/认领；
- 文件系统 `link`/`O_EXCL`：跨进程 no-clobber 的最终仲裁；
- 不新增文件锁：目标级锁会引入死锁/孤儿锁；`link` 已足够。若未来需要，必须独立设计锁文件生命周期（§11 Q6）。

### 8.4 返回值与错误

- 成功：`{ ok:true, status:'file_written', name, archiveId, path, digest, count, idsDigest, already }`；
- 幂等：`already:true`；`recovered:true` 表示从 prepared+文件收养；
- 暂时性：抛 `KernelError`，`retryable:true`（或 `info.retryable`），DB 仍 prepared；
- 确定性失败：抛 `KernelError`，`info.status='failed'`，DB failed/active=0；
- 冲突：抛 `KernelError`，`info.conflict=true`，DB 不变（除非确定性 failed）；
- 未知：`ARCHIVE_FILE_TXN_UNKNOWN`，调用方必须重试/查询，不得当成功或失败。

### 8.5 failed 重试与 A 指纹

- 不带 `archiveId`：A 的指纹查询排除 failed，生成新 `archive_id`/name/path；B 看不到旧 failed，旧行保留；
- 带 `archiveId`：A 复用同一 `archive_id`，但生成新 name/path（`archivePrepare:454-473` 已实现 failed 行让位与新 name；B 不新增 A 逻辑）；B 查到多条 row 时只取非 failed 的唯一一条；旧 failed 不被 B 推进；
- 若旧 failed 的 path 仍被 `ux_archives_fp_path` 占用，新 attempt 必须新 path；A 的 `newArchiveName` 保证；
- 若 A 侧未来允许“复用 failed name/path”，B 会因 `assertNoForeignTarget` 与唯一索引拒绝；该变更需另立设计。

## 9. API/实现改动清单（不写代码）

### 9.1 内核 `whale/tools/lib/storage/sqlite-kernel.mjs`

| 项 | 改动 |
| --- | --- |
| `archiveDir` | `path.join(dir,'archives')`（`:98`）改为 `archiveRootFor(dbPath)`；新增 `legacyArchiveDir = path.join(dir,'archives')` |
| `meta()` | `archiveDir` 返回新根；新增 `legacyArchiveDir`；保留 `dir/db/fp` |
| `archiveWriteFile` | 新增；签名 `async ({ archiveId, deadline } = {})`；返回 §8.4；只处理 A 行 |
| `reconcileArchiveFile` | 新增；签名 `async ({ archiveId, name, path, digest, count, idsDigest, stage })`；只读，返回 `committed|prepared|failed|absent|mismatch|unavailable` |
| `commitArchiveFileOrUnknown` | 新增；COMMIT 未知时调用 `reconcileArchiveFile`；不复用 `commitOrUnknownDetailed` 的 prepare 语义 |
| `archiveWrite` | 重写 legacy：显式 gate、双 wire、内容等价、普通 INSERT、active=0、孤儿收养/冲突、legacy 对账；不接管 A 行 |
| `archiveRead` | 统一路径解析：A 只新根；legacy 新→旧；绝对只读；prepared 返回 `ARCHIVE_NOT_READY`；不读 prepared digest |
| `archiveInspect` | 报告 `legacy`、`legacyShadowed`、`targetKind`、`tempFiles`、`digestMatch`；不清理、不修复 |
| `markPreparedFailed` | 新增内部 helper；同一事务 failed + active=0；只允许无自有最终文件 |
| `reconcileFailedArchive` | 新增内部 helper；只认 failed + active=0 |
| `assertNoForeignTarget` | 新增内部 helper；跨 fp、跨根、大小写归一化 |
| `archiveFileName` | 保持 `store.mjs` 的 legacy 命名；A 不用它分配；B 新 legacy name 若需要则走 `newArchiveName` |

### 9.2 store `whale/tools/lib/sqlite/store.mjs`

| 项 | 改动 |
| --- | --- |
| `archivePathFor`（`:125-129`） | 绝对 path 原样；A 相对只新根；legacy 相对新→旧；不得把绝对拼到根后 |
| `readArchivePayload`（`:131-151`） | 同上；返回 `{bytes,digest,payload,path,legacy}`；不读 prepared digest |
| `verifyArchive`（`:154-176`） | prepared 不允许 `requireDigest:true`；file_written+ 必须 digest/count/ids；失败抛明确 code |
| `repairArchives`（`:531-584`） | 重写：A 行只到 file_written；legacy 只读；不删 prepared；不 index/complete；清自己的 temp；failed 释放 active；返回 `recovered/stillPending/conflicts/errors/legacy` |
| `openStore`（`:104-107`） | 保留新根；新增 `legacyArchivesDir`；`archivesDir` 不再作为 legacy 根 |
| 其他 store API | 不碰；不改 record/mirror/memory |

### 9.3 路径/哈希 helper

| 文件 | 改动 |
| --- | --- |
| `init.mjs` | `archiveRootFor`/`archiveAbsPath`/`archiveRelPath` 保持返回格式；新增 `legacyArchiveRootFor`、`isSafeArchiveName`、`resolveArchiveAbsPath`（A/legacy 两套优先级）；`archiveRelPath` 的宽校验不改（A 兼容），B 入口另收紧 |
| 新 `archive-wire.mjs`（建议） | `newWire(payload)`、`legacyWire(payload)`、`newWireDigest`、`legacyContentEquivalent`、`projectEvents`；只依赖 `hash.mjs` |
| `hash.mjs` | 不改算法；`sha256Buffer`/`fileDigest` 已是字节级；B 只用不改 |

### 9.4 测试与工具（未来实现，本轮不写）

- 新增 `whale/tests/archive-b.test.mjs`；
- 新增 `whale/tests/helpers/archive-b-fixture.mjs`；
- 新增 `whale/tests/helpers/archive-b-child.mjs`；
- 更新 `archive-a.test.mjs:949`、`kernel-init-contract.test.mjs:197-201/:312`、`sqlite-adapter.test.mjs:130-135` 的旧断言；
- 修复 `sqlite-adapter.test.mjs:18` 的 `new URL(import.meta.url).pathname`，改用 `fileURLToPath(import.meta.url)`；`:507` 不再二次 `pathToFileURL` 编码；这是非 ASCII/空格工作区回归的独立修复建议，本轮不改代码。

### 9.5 明确不碰

- 不改 `schema.sql`；不加唯一索引/列；
- 不改 `migrate.mjs` 默认根（P3）；
- 不改 `life-archive`、port、调度器、生产目录；
- 不改 C/D 实现；不改 A 的 `archivePrepare`（failed 身份若需 A 配合，见 §11 Q1）；
- 不合并、不部署、不恢复桃桃、不开始 B 代码。

## 10. 可执行测试规格

### 10.1 测试 harness 契约

未来实现必须提供以下文件/接口；本节只写规格，不写实现。

**`whale/tests/helpers/archive-b-fixture.mjs`**

- `makeTempDb()`：创建临时目录（含空格/中文路径变体）、init schema、返回 `{dir, dbPath, newRoot, oldRoot, store, kernel}`；
- `seedEvents(kernel, fp, events)`：插入热区事件，返回 ids；
- `prepareArchive(kernel, {fp, ids, name?, archiveId?})`：调用 A 的 `archivePrepare`，返回 row；
- `readRow(db, archiveId)`、`readItems(db, name)`、`readArchiveEvents(db, name)`；
- `listFiles(root)`：返回相对路径/大小/digest；
- `fileBytes(path)`、`fileDigest(path)`；
- `assertRow(db, name, expected)`、`assertFiles(root, expected)`。

**`whale/tests/helpers/archive-b-child.mjs`**

- CLI：`node archive-b-child.mjs --db <path> --archive-id <id> [--mode write|legacy] [--hook <point>]`；
- 环境：`ARCHIVE_B_READY_FILE`、`ARCHIVE_B_HOOK`、`ARCHIVE_B_SELF_KILL`；
- 启动后执行 B/legacy 写；在 hook 点写 ready 文件并 `fs.fsyncSync`，然后：
  - 默认等待父进程 `TerminateProcess`/`SIGKILL`；
  - `ARCHIVE_B_SELF_KILL=after-commit` 时，在 COMMIT 返回后立即 `process.kill(process.pid,'SIGKILL')`，父进程只能看到异常退出，不能看到返回值；
- 退出码：0 成功；非 0/信号 表示崩溃；父进程 5s 超时视为失败；
- **禁止**在 child 内 monkey-patch `db.commit`/`COMMIT` 来伪造未知；未知必须由真实进程终止产生。

**hook 点（未来 B 实现必须可注入，生产默认关闭）**

| hook | 位置 | 用途 |
| --- | --- | --- |
| `before-temp` | 创建 temp 前 | CP1 |
| `mid-temp` | 写入一半、未 fsync | CP2 |
| `temp-ready` | temp 写完/fsync/close 后、发布前 | CP3 |
| `after-publish` | link/O_EXCL 成功后、T3 前 | CP4 |
| `after-update` | T3 UPDATE 后、COMMIT 前 | CP5 |
| `before-commit` | COMMIT 前 | 未提交的 unknown |
| `after-commit` | COMMIT 返回后、函数返回前 | 已提交的 unknown；child 自杀 |

### 10.2 测试矩阵

字段固定：**初始 DB / 初始文件 / 操作 / 故障/ready/exit / 预期 DB / 预期文件 / 断言**。所有测试用独立临时库，互不共享。为避免重复：纯 API 测试若未单列“故障/exit”，表示“无故障注入；同步返回或退出码 0”；若未单列“初始文件”，表示“无最终文件、无 temp”。涉及真实子进程的条目**不得**省略 ready hook 与退出条件。

#### A. 正常写与 digest

**TB-01 正常 A 行写文件**

- 初始 DB：A `prepared` 行，`digest NULL`，`count NULL`，items active=1；热区事件 N 条。
- 初始文件：无。
- 操作：`archiveWriteFile(archiveId)`。
- 故障/exit：无；返回 0。
- 预期 DB：`file_written`，`digest=sha256(file)`，`count=N`，`ids_digest` 不变，`active=1`，`archive_events=0`，`events=N`。
- 预期文件：`newRoot/<name>.json` 存在；`newWire` 字节；无 temp。
- 断言：digest 对字节；JSON `version=1`；排序 `(at,id)`；逐条 `eventHash`；`idsDigest`；无旧根写入；C/D 字段未变。

**TB-02 写根与新/旧根隔离**

- 初始 DB：同 TB-01；旧根预置一个同名文件。
- 初始文件：`oldRoot/<name>.json` 旧内容。
- 操作：`archiveWriteFile`。
- 预期：新根新文件；旧根字节不变；A 行不读旧根；`meta.archiveDir=newRoot`。
- 断言：旧根 digest 前后一致；新根文件存在；`archiveRead` 读新根。

**TB-03 同 archive_id 幂等**

- 初始 DB：TB-01 成功后。
- 初始文件：新根完整文件。
- 操作：再次 `archiveWriteFile`。
- 预期 DB：不变；`already:true`；`digest/count` 不变。
- 预期文件：字节不变；mtime 不变（可选）；无 temp。
- 断言：返回值 `already:true`；文件 digest 不变；不重复写。

**TB-04 file_written 缺文件**

- 初始 DB：`file_written` + digest/count。
- 初始文件：删掉最终文件。
- 操作：`archiveWriteFile`。
- 预期 DB：不变；抛 `ARCHIVE_FILE_MISSING`/`ARCHIVE_FILE_VERIFY_FAILED`；不 failed。
- 预期文件：仍缺；不创建。
- 断言：错误 `retryable?` 按设计；不覆盖、不收养。

**TB-05 file_written 坏文件/digest 不符**

- 初始 DB：同 TB-04；文件存在但改一个字节/改 digest 列。
- 操作：`archiveWriteFile`。
- 预期：`ARCHIVE_FILE_VERIFY_FAILED`/`ARCHIVE_FILE_RECONCILE_MISMATCH`；DB 不变；文件不被覆盖。
- 断言：错误含 `expectedDigest/actualDigest`；文件字节不变。

**TB-06 prepared + 孤儿文件（确定性失败）**

- 初始 DB：A prepared；`active=1`；目标 path 没有任何 DB 行（`ux_archives_fp_path` 也允许）。
- 初始文件：目标 path 有旧内容，digest 不同（来源是旧进程 hard kill 或外部放置）。
- 操作：`archiveWriteFile`。
- 预期 DB：`failed`，`error` 含 `ARCHIVE_FILE_ORPHAN`，`active=0`；`archive_items` 保留；`count/digest NULL`。
- 预期文件：旧文件字节不变；无新文件。
- 断言：失败事务同一 `COMMIT`；`archive_items.active=0`；旧文件不被删/覆盖；C/D 不接手。

**TB-07 目标非普通文件**

- 初始 DB：A prepared。
- 初始文件：目标为目录/符号链接/reparse。
- 操作：`archiveWriteFile`。
- 预期：`ARCHIVE_FILE_TARGET_NOT_REGULAR` → failed + active=0；不跟随链接、不写链接目标。
- 断言：链接目标未被写；目录未变。

**TB-08 非法 path/保留名/超长**

- 初始 DB：A prepared，path 为 `../x`、绝对路径、`CON`、超长。
- 操作：`archiveWriteFile`。
- 预期：`ARCHIVE_FILE_PATH_INVALID`/`NAME_RESERVED`/`PATH_TOO_LONG` → failed + active=0；无文件。
- 断言：错误含 path/reason；不碰根外。

#### B. TA-9 与 legacy 一次性

**TB-09 legacy 同名同内容幂等**

- 初始 DB：legacy completed row（archive_id NULL），digest/count；items active=1（模拟旧泄漏）。
- 初始文件：旧 `legacyWire` 文件。
- 操作：`archiveWrite(name, samePayload)`（payload 的 key 顺序可不同）。
- 预期 DB：仍 completed；`active=0`；无新 row；不重复 archive_events。
- 预期文件：字节不变；不覆盖；mtime 不变。
- 断言：返回 `already:true`；内容等价按 count+ids+eventHash，不按 newWire digest。

**TB-10 legacy 同名不同内容**

- 初始 DB/file：同 TB-09；payload 改一条 text。
- 操作：`archiveWrite`。
- 预期：`ARCHIVE_NAME_TAKEN`；DB 不变；文件不变；不 failed（legacy 一次性通道）。
- 断言：旧 digest/内容不变；不 `INSERT OR REPLACE`。

**TB-11 legacy 无 row、无文件**

- 初始 DB：无 row；events 热区。
- 操作：`archiveWrite` 新 name。
- 预期 DB：completed row，`digest/count`，items active=0，archive_events=N；events 删除（legacy 一次性语义，非 B A 行）。
- 预期文件：新根 `legacyWire`；无 temp。
- 断言：`archive_items.active=0`；`archive_events.archive_name=name`；无覆盖。

**TB-12 legacy 无 row、文件等价收养**

- 初始 DB：无 row；文件存在、是 `legacyWire`、内容等价。
- 操作：`archiveWrite`。
- 预期 DB：completed row；items active=0；archive_events 插入；文件不重写。
- 预期文件：字节不变。
- 断言：`adopted:true`；若文件带 `version:1`（A 的 newWire）不收养；若事件已被其它 active claim → `ARCHIVE_EVENT_CLAIMED`，不收养。

**TB-13 legacy 无 row、文件不等价/孤儿**

- 初始 DB：无 row；文件存在不同内容。
- 操作：`archiveWrite`。
- 预期：`ARCHIVE_FILE_ORPHAN`/`ARCHIVE_NAME_TAKEN`；DB 无 row；文件不删/不改。
- 断言：冲突；不自动清理。

**TB-14 legacy `archive_events` 归属保护**

- 初始 DB：`archive_events` 已有 id=event1，archive_name=other；无 row。
- 初始文件：无。
- 操作：`archiveWrite` 包含 event1。
- 预期：`ARCHIVE_EVENT_ALREADY_ARCHIVED`；事务回滚；新文件（若已写）删除；other 行不变。
- 断言：`other.archive_name` 不变；无 `REPLACE` 痕迹。

**TB-15 legacy 完成释放 claim**

- 初始 DB：legacy row completed，items active=1；文件存在。
- 操作：`archiveWrite` 同内容。
- 预期：`active=0`；completed 不变。
- 断言：`ux_archive_items_claim` 不再泄漏；同事件可被新归档 claim。

**TB-16 legacy gate 超时**

- 初始 DB：另一连接/任务持有 gate 超过 deadline。
- 操作：`archiveWrite`。
- 预期：`ARCHIVE_FILE_LOCK_TIMEOUT`；无文件/DB 变化。
- 断言：legacy 显式 acquire；不绕过。

**TB-17 legacy hard kill 孤儿**

- 初始 DB：无 row。
- 操作：child 调 `archiveWrite`，hook 在文件发布后、DB 前；父 TerminateProcess。
- 预期 DB：无 row；文件存在（孤儿）。
- 重启：同内容 `archiveWrite` → 收养 completed；不同内容 → 冲突；不删除。
- 断言：退出异常；孤儿字节完整；收养只一次。

#### C. 路径读取

**TB-18 legacy 相对 path 新根优先**

- 初始 DB：legacy completed，path 相对；新根与旧根都有文件（内容不同）。
- 操作：`archiveRead`/`inspect`。
- 预期：读新根；`legacyShadowed:true`；旧根不读。
- 断言：返回新根内容；旧根字节不变。

**TB-19 legacy 旧根回退与绝对路径**

- 初始 DB：legacy row，相对 path 仅旧根有文件；另一 row 绝对 path。
- 操作：`archiveRead`。
- 预期：相对回退旧根；绝对原样；不拼根。
- 断言：digest 匹配；绝对路径不变。

**TB-20 A 行不回落旧根**

- 初始 DB：A prepared/file_written，path 相对；仅旧根有同名文件。
- 操作：`archiveRead` 与 `archiveWriteFile` 分别执行。
- 预期：`archiveRead` 只查新根 → `ARCHIVE_FILE_MISSING`；`archiveWriteFile` 在新根正常发布/幂等，不读/不收养旧根；旧根文件永不参与 A 行。
- 断言：旧根文件字节不变；A 行成功路径只产生新根文件；prepared 不因旧根文件成功。

**TB-21 prepared 读取不读 digest**

- 初始 DB：A prepared，digest NULL。
- 操作：`archiveRead`。
- 预期：`ARCHIVE_NOT_READY`；不读文件、不返回 digest。
- 断言：不把 NULL 当 mismatch；不触发文件访问。

#### D. 修复

**TB-22 prepared 无文件 repair**

- 初始 DB：A prepared；无文件/temp。
- 操作：`repairArchives`。
- 预期 DB：仍 prepared；items 保留；`stillPending: awaiting-file`。
- 预期文件：无。
- 断言：不 DELETE；不 failed；不完成。

**TB-23 prepared + temp repair**

- 初始 DB：A prepared；temp 存在（部分/完整）。
- 操作：`repairArchives`。
- 预期 DB：仍 prepared；temp 被删（仅自己的）；无最终。
- 断言：不发布 temp；不删最终；报告 `temp-cleaned`。

**TB-24 prepared + 合法最终 repair**

- 初始 DB：A prepared，digest NULL；最终文件完整合法。
- 操作：`repairArchives`。
- 预期 DB：`file_written`，digest/count 写入；active=1；`archive_events=0`；events 未删。
- 预期文件：字节不变。
- 断言：只到 file_written；不 index/complete；T3 changes=1；不重写。

**TB-25 prepared + 损坏最终 repair**

- 初始 DB：A prepared；最终文件 partial/corrupt。
- 操作：`repairArchives`。
- 预期 DB：仍 prepared；`conflicts: file-mismatch`；不 failed、不删。
- 预期文件：损坏文件保留。
- 断言：不覆盖、不删除、不完成。

**TB-26 file_written/indexed 缺文件/坏文件 repair**

- 初始 DB：file_written（缺/坏）、indexed（缺/坏）；completed 正常。
- 操作：`repairArchives`。
- 预期 DB：file_written/indexed 不变；conflicts；completed 跳过。
- 预期文件：不创建/不覆盖。
- 断言：不 failed、不降级、不删。

**TB-27 legacy prepared 无文件 repair**

- 初始 DB：legacy prepared；无文件。
- 操作：`repairArchives`。
- 预期 DB：仍 prepared；不删；报告 `legacy: awaiting-file`。
- 预期文件：无。
- 断言：修正 `store.mjs:537-544`；legacy 只读。

**TB-28 legacy prepared/file_written/indexed 不被完成**

- 初始 DB：三种 legacy 状态；文件合法。
- 操作：`repairArchives`。
- 预期 DB：状态不变；不 index/complete；不删 events。
- 断言：legacy 只读；无 `completeArchive` 调用。

#### E. 崩溃（真实子进程）

**TB-29 CP1 写文件前 kill**

- 初始 DB：A prepared；无文件。
- 操作：child `archiveWriteFile`，hook `before-temp` ready → 父 TerminateProcess。
- 预期 DB：prepared；digest NULL；active=1。
- 预期文件：无最终/temp。
- 断言：退出异常；重启重试成功；无 failed。

**TB-30 CP2 临时写入中 kill**

- 初始 DB：同 TB-29。
- 操作：hook `mid-temp` ready → 父 kill。
- 预期 DB：prepared；temp 部分。
- 预期文件：部分 temp，无最终。
- 断言：重试删自己 temp；不发布 partial；最终只在新一次写完。

**TB-31 CP3 临时完成、发布前 kill**

- 初始 DB：同 TB-29。
- 操作：hook `temp-ready` ready → 父 kill。
- 预期 DB：prepared；temp 完整；无最终。
- 预期文件：完整 temp；无最终。
- 断言：重试不把 temp 当最终；清理后重新写。

**TB-32 CP4 发布后、DB 前 kill**

- 初始 DB：A prepared；无文件。
- 操作：hook `after-publish` ready → 父 kill（Windows TerminateProcess）。
- 预期 DB：prepared；digest NULL；active=1。
- 预期文件：完整最终；无 temp。
- 断言：重启 `archiveWriteFile` 收养 → file_written；文件不重写；digest 正确；只有一份文件。

**TB-33 CP5 UPDATE 后、COMMIT 前 kill**

- 初始 DB：A prepared。
- 操作：hook `after-update` ready → 父 kill。
- 预期 DB：prepared（SQLite 回滚）；digest NULL；active=1。
- 预期文件：完整最终。
- 断言：同 TB-32；恢复后 file_written；不重复发布。

**TB-34 CP6 COMMIT 已提交、调用方未知**

- 初始 DB：A prepared。
- 操作：child 写；hook `after-commit`；child `process.kill(pid,'SIGKILL')`；父看到异常退出。
- 预期 DB：`file_written`；digest/count/ids 正确。
- 预期文件：完整最终；无 temp。
- 断言：父调 `reconcileArchiveFile` → `committed`；`archiveWriteFile` 幂等；真实 COMMIT 未知，不用 fake。

**TB-35 CP6 COMMIT 未提交、调用方未知**

- 初始 DB：A prepared。
- 操作：hook `before-commit`；child self-kill。
- 预期 DB：prepared；digest NULL。
- 预期文件：完整最终（发布已完成）。
- 断言：`reconcileArchiveFile` → `prepared`（不判成功）；T3 重做 → file_written；不 failed。

**TB-36 发布后 DB 失败**

- 初始 DB：A prepared。
- 操作：hook 在 T3 前注入一个 DB 错误（非 COMMIT），让事务回滚；不 fake COMMIT。
- 预期 DB：prepared；digest NULL；active=1。
- 预期文件：完整最终。
- 断言：文件不删（A 行）；返回冲突/暂时性；重试收养；不 failed。

#### F. 并发与幂等

**TB-37 两进程同 archive_id**

- 初始 DB：A prepared。
- 操作：两个 child 同时 `archiveWriteFile`（不同连接）。
- 预期 DB：file_written；只有一行；digest 一致；无 archive_events。
- 预期文件：只有一份；无 temp。
- 断言：一个成功、一个幂等/重试；无重复写；无 `SQLITE_BUSY` 泄漏。

**TB-38 两进程不同 archive_id、大小写别名同目标**

- 初始 DB：两 A prepared，同一 fp，path 分别为 `name.json` 与 `NAME.json`（DB 字符串不同，唯一索引允许；Windows 文件系统上是同一目标）。
- 操作：两个 child 同时 `archiveWriteFile`（不同连接）。
- 预期 DB：恰好一个 `file_written`；另一个确定性 `failed`（`ARCHIVE_FILE_TARGET_OWNED`/`TARGET_EXISTS`，active=0）；不共享；失败方不得被重试成第二个 file_written，除非新 attempt 换 path。
- 预期文件：Windows 下只有一个文件；内容属于胜者；不覆盖；另一行不得指向同一文件。
- 断言：大小写归一化预检 + `link`/`O_EXCL` 兜底；失败方不删文件；POSIX 用例跳过或按两个不同文件断言（平台分支显式）。

**TB-39 大小写变体**

- 初始 DB：A prepared path `Arc-X.json`；另一 row `arc-x.json`/旧根同文件。
- 操作：写/读。
- 预期：归一化同一目标；冲突；不产生两个文件。
- 断言：`caseCollision`；Windows 下只有一个文件。

**TB-40 锁/deadline 隔离**

- 初始 DB：A prepared；另一无关写者。
- 操作：hook 让 fsync 慢于 `B_DEADLINE_MS`（模拟慢 I/O），同时另一连接写 events。
- 预期：B 超时 `ARCHIVE_FILE_IO_TIMEOUT`；无关写者成功；DB 仍 prepared；无文件/只 temp。
- 断言：编码/fsync 不在 gate/DB 写锁内；不把 30s 总 deadline 拖垮无关写。

#### G. 确定性失败与重试身份

**TB-41 prepared→failed + active 释放**

- 初始 DB：A prepared；目标 path 存在孤儿文件（无 DB 行）且内容不同。
- 操作：`archiveWriteFile`。
- 预期 DB：failed + error（`ARCHIVE_FILE_ORPHAN`）+ active=0；items 保留；同一事务。
- 断言：`archive_items.active=0` 与 failed 同 COMMIT；文件不变。

**TB-42 failed 后 A 重试新 attempt**

- 初始 DB：TB-41 后 failed。
- 操作：A `archivePrepare` 同 ids（不带 archiveId / 带 archiveId 两种）。
- 预期：不带 id → 新 archive_id/name/path；带 id → 同 archive_id 新 name/path；旧 failed 保留；指纹查询不命中 failed。
- 断言：B 只认非 failed 新行；旧 failed 不被推进；新 path 不撞旧 path。

**TB-43 failed COMMIT 未知**

- 初始 DB：A prepared，确定性失败条件。
- 操作：`markPreparedFailed` 后 hook `before-commit` kill（真实）。
- 预期：DB 仍 prepared（未提交）或 failed（已提交但未知）；重启 `reconcileFailedArchive` 只认 failed+active=0；未提交则重做失败事务。
- 断言：不把 prepared 当 failed；不删文件。

#### H. Windows 与非 ASCII

**TB-44 Windows 真实 TerminateProcess**

- 初始 DB：A prepared。
- 操作：child 在 `after-publish`/`after-commit` 被父 TerminateProcess；父用 Windows API/Node `process.kill`（真实进程终止）。
- 预期：无僵尸锁；临时文件可清理；最终文件完整或缺失；DB 状态按 CP4/CP6；重试/repair 成功。
- 断言：不假设“进程会清理”；不留下无法识别的占位；文件句柄释放后 retry 成功。

**TB-45 非 ASCII/空格工作区回归**

- 初始 DB：临时目录含中文/空格；`sqlite-adapter.test.mjs` 用 `fileURLToPath`。
- 操作：跑 `archive-b.test.mjs` + 现有 N/X/AF/AG。
- 预期：路径解析正确；B 文件路径可写；无双重编码。
- 断言：`new URL(...).pathname` 已替换；`:507` 不二次编码；测试在非 ASCII 路径通过。

**TB-46 repair 孤儿/legacy 只读**

- 初始 DB：legacy 各状态 + A 各状态；孤儿文件。
- 操作：`repairArchives`。
- 预期：A prepared 无文件保留；A prepared+合法 → file_written；A file_written/indexed 不变；legacy 全不变；孤儿只报；completed 跳过。
- 断言：无删除、无 complete、无 index；报告结构完整。

### 10.3 覆盖映射

| 用户要求 | 测试 |
| --- | --- |
| TA-9 同名 | TB-06、TB-09、TB-10、TB-12、TB-13、TB-39 |
| 正常写入/digest | TB-01、TB-02、TB-03 |
| 四个崩溃点 | TB-29（CP1）、TB-32（CP4）、TB-33（CP5）、TB-34（CP6） |
| 重复/并发 | TB-03、TB-37、TB-38、TB-39 |
| 旧/新路径读取 | TB-18、TB-19、TB-20、TB-21 |
| prepared 无文件 repair | TB-22、TB-27 |
| 缺文件/损坏/digest 不匹配 | TB-04、TB-05、TB-25、TB-26 |
| Windows 真实子进程崩溃 | TB-32、TB-34、TB-44 |
| 确定性失败 | TB-06、TB-07、TB-08、TB-41、TB-42、TB-43 |
| legacy 泄漏/归属/gate/孤儿 | TB-11、TB-14、TB-15、TB-16、TB-17 |
| 锁/deadline | TB-40 |

## 11. 未决问题（只列需要裁决的）

以下问题本文已给出默认决定；如果用户/ChatGPT 不裁决，按“默认”执行，但必须在实现前确认。

| 编号 | 问题 | 本文默认 | 需要谁裁决 |
| --- | --- | --- | --- |
| Q1 | B 是否可以在 B 阶段就把内核 `archiveDir`/`meta().archiveDir` 从旧根切到新根，并同步改 A-25 断言？ | 可以；B 不改 C/D，但内核根切换是 B 的前置；A-25 断言在 B 测试更新 | 用户/架构 |
| Q2 | failed 行保留多久？是否要 TTL/GC？ | 永久保留，不自动 GC；审计/重试诊断优先 | 用户/运维 |
| Q3 | prepared + 损坏/部分最终文件：repair 应保留 prepared 报冲突，还是自动置 failed 释放 claim？ | 保留 prepared + conflict；只有发布前确定性错误才 failed | 用户/架构 |
| Q4 | legacy 无 row 的孤儿文件，是否允许 `archiveWrite` 自动收养同内容文件？ | 允许，仅 legacyWire 内容等价且无 active claim；A 行一律不收养 | 用户/安全 |
| Q5 | `archive_events` 已存在同 id、不同 archive_name 时，legacy 写应失败还是静默跳过？ | 失败 `ARCHIVE_EVENT_ALREADY_ARCHIVED`，回滚，不抢归属 | 用户/数据一致性 |
| Q6 | 是否加全局 `UNIQUE(path)` 索引/文件锁来彻底禁止跨 fp 同目标？ | 不加；路径随机 + 全表预检 + no-clobber；残余竞态记录在案 | 用户/架构 |
| Q7 | Windows 无 hard link 时，是否接受 `O_EXCL` 直接写最终文件（崩溃可能留下 partial 最终文件）？ | 接受；no-clobber 优先；repair 报冲突不覆盖 | 用户/Windows 负责人 |
| Q8 | C/D 对 `file_written` 的读取是否必须重新验 digest，还是信任 B？ | 必须重验；B 的返回值不作为 C/D 的信任凭证 | C/D 设计者 |

## 12. 边界与交付声明

- 本文只改设计文档；不新增/修改任何 `.mjs`、`.sql`、测试、schema、init、store、main、生产目录、`plugins-src`。
- 不启动 B 代码，不建库，不合并，不部署，不恢复桃桃。
- 本文不宣称设计已通过；它只是待架构审查的修订稿。
- 本轮提交信息：`docs(phase22): revise B archive file design after dual review`。
- 实现顺序建议：先 TB-01/02/03/22/24，再 TB-06/07/08/41/42，再 TB-29…35，再 TB-37…40，最后 TB-44/45。
