# A 阶段归档状态机设计双审完整报告

> 审查对象：`3f8cc69d9b46db6b3f1e9c5437a4faf529fa0ede`（`docs(phase22): 修订 A 阶段归档状态机方案（裁决对齐与实现前置）`，单文件 +147/−35，docs-only）
> 审查文档：`whale/docs/phase22/A_ARCHIVE_STATE_MACHINE_PLAN.md`（595 行）
> 审查方式：两个独立只读 Agent，各自在固定 SHA 的 detached worktree 中阅读源码/测试/设计，不参考开发总结；报告中的“实测”均为审查者用真实 `node:sqlite`（Node v24.21.0，Windows）在临时目录跑出的结果。
> 工作区：`review-arch-a-3f8cc69`、`review-test-a-3f8cc69`；两处 HEAD 均为 `3f8cc69`，`git status` 干净，未修改、未提交、未实现。
> **总裁决：不批准 A 代码实现。** 架构审查为“有条件通过”，测试审查为“不通过”；两者都要求在修订并重新审查前保持 A 代码冻结。

---

## 0. 本轮用户裁决（审查之后）

- **TA-9（同名 `archiveWrite` 的 digest 修复）移到 B 轮**；A 验收明确写“R5 约束 6 由 B 的 TB-1 证明”，A 不宣称已满足。
- **Q1 批准最小 schema 变更**：`archives.archive_id TEXT` + 部分唯一索引 `(fp,archive_id) WHERE archive_id IS NOT NULL AND status <> 'failed'`，旧库在 `ensureSchema` 中幂等 `ALTER`；实现前仍需单独审查 `schema.sql` / `init.mjs` 的 diff，且**仍不批准 A 代码**。
- **旧绝对 path / `repairArchives` 在 A 轮冻结并记录**：A 不改 `store.mjs`；A/B 之间不得运行会把 prepared 无文件行当孤儿删除的 repair，留到 B 前解决。
- 用户选择“先交我/ChatGPT 看完整报告”，因此本文只提交审查材料，**尚未授权开发修订**。

---

# A. 架构审查报告

## A.1 结论

**有条件通过。** 设计方向正确（prepared + 完整清单单事务、`archive_id` 与 `name` 分离、禁 `INSERT OR REPLACE`、A 不写文件/不删热区、COMMIT 未知禁止重放、相对 path），但**当前版本不可按字面实现**：

- **阻断 A 代码实现**：`§2.3` 的迁移事务机制在真实 SQLite 上必然报错（P0-1），失败路径会留下悬挂事务与泄漏句柄（P0-2）。
- **同批必须修订**：P1-3/4/5/6 会让“合法重试”在正常数据上抛未映射的唯一约束或误报冲突（TA-3/TA-9/TA-10 按现方案跑不过）；P1-7/8 是接口自相矛盾。
- 修订完成前，不批准 A 代码实现；设计继续修订不阻断。

## A.2 问题表

| ID | 等级 | 位置 | 失败场景 | 影响 | 修复建议 | 阻断 |
|---|---|---|---|---|---|---|
| P0-1 | **P0** | 方案 `:139` + `schema.sql:13` | 旧库首次打开：`BEGIN IMMEDIATE` 内执行 `db.exec(schema.sql)`，第 13 行 `PRAGMA synchronous = FULL` 在事务内必报 `Safety level may not be changed inside a transaction`（实测，一条 DDL 都没执行） | `ensureSchema` 迁移整体失败 → 旧库全量 `KERNEL_INIT_FAILED`；TA-11、8 进程首建、旧库升级全部挂 | schema 在事务外 exec，只把 `table_info`+`ALTER`+`CREATE UNIQUE INDEX` 包进 `BEGIN IMMEDIATE`（推荐）；或把 schema.sql 的 4 条 PRAGMA 移进 `init.mjs` | **是** |
| P0-2 | **P0** | 方案 `:126-142`；`init.mjs:91-94`；`sqlite-kernel.mjs:110-140` | 迁移中任一步抛错（ALTER 成功、CREATE INDEX 失败/磁盘满）后没有 try/finally ROLLBACK；`initWithRetry` 非 retryable 直接 throw 且不 close 句柄（`:132-134`）。下次 open 报 `cannot start a transaction within a transaction` 或 `database is locked`，重试到 `INIT_RETRY_EXHAUSTED` | 一次迁移失败 → 该库长时间打不开；是 R5 遗留“初始化失败句柄泄漏”的放大器 | 迁移用 `try { ...; COMMIT } catch { ROLLBACK; throw }`；失败路径 `db.close()`；`initFailure` 前统一收尾 | **是** |
| P1-3 | P1 | 方案 `:150`、`:180` vs `:154` | 指纹 SQL 没有 `archive_id IS NOT NULL`；`store.mjs:414-419`（Adapter `beginArchive`）恰好写 `ids_digest`、`archive_id` 为 NULL | Kernel 会命中 Adapter 留下的 prepared/completed 行并返回 `recovered:true`，但 `archiveId=null`；B/C/D 只认 archiveId → 无法续做；与 `:154`“旧行不参与指纹恢复”矛盾 | SQL 加 `AND archive_id IS NOT NULL`；若确需接管 Adapter 行，另设显式迁移接口 | 是（同批） |
| P1-4 | P1 | 方案 `:176`、`:184`、`:187` | `failed` 与非 failed 行可同 `archive_id` 共存（部分索引排除 failed，实测），`SELECT * WHERE fp=? AND archive_id=?` 无 ORDER BY → 3a 可能取到旧 failed 行 → 走“新 attempt” → 插入 prepared 撞 `UNIQUE constraint failed: archives.fp, archives.archive_id`（原始错误未映射）。§5 对账同样可能误判 corrupt | 正常重试失败；对账误报 corrupt | 3a/对账显式 `ORDER BY (status='failed') ASC, created_at DESC LIMIT 1`，规定“非 failed 优先”；对账按非 failed 行判定 | 是（同批） |
| P1-5 | P1 | 方案 `:187`、`:234` | 调用方按推荐形态 `{archiveId, name}` 重试上一次 failed 归档：旧 failed 行仍占着该 `name`（`archives.name` 全局 PK），步骤 5 直接用显式 name → `UNIQUE constraint failed: archives.name`；`:234` 的 `ARCHIVE_NAME_TAKEN` 只覆盖“同 name 不同 archive_id” | 最常见的重试调用形态直接抛未映射错误 | 同一 archive_id 的 failed 行重试时忽略/改写显式 name（或先把旧行 name 加后缀），写进 §3.3 失败表 | 是（同批） |
| P1-6 | P1 | 方案 `:184-185` vs `:236` | 步骤 4 要求命中任意状态都“event_id 与 event_hash 逐条相等”；completed 的 D 已删热区事件，无法从 `events` 重算 hash | 每次 completed 幂等重试 → `ARCHIVE_ID_CONFLICT`，与 `:236`“直接返回不新建 attempt”冲突 | completed 只校验 `expected_count`/`ids_digest`/清单行数与 event_id 集合；event_hash 校验只用于 events 仍存在的状态 | 是（同批） |
| P1-7 | P1 | 方案 `:277`；`sqlite-kernel.mjs:166-173` | §5 规则 7 要求“`rollbackQuiet()` 失败即 poisoned、不得再用”，但 `commitOrUnknown` 内部 `rollbackQuiet()`（`:170`）吞掉所有异常，`archivePrepare` 无从得知 | 规则 7 不可实现 | 改 `commitOrUnknown` 返回 `{committed:false, rolledBack:boolean}`；或删掉规则 7，明确“一律新连接对账” | 否（可先文档降级） |
| P1-8 | P1 | 方案 `:412` vs `:466` | legacy 行命中返回 `legacy:true` 且不写 archive_id（`archiveId=null`），但 `:466` 规定 A→B 的输入只有 archiveId | 旧行无法进入 B/C/D，B 会 `ARCHIVE_NOT_FOUND`；TA-9 只验证 A 命中，没验证续做 | 明确 legacy 归档的后续路径：A 为 legacy 行补写 archive_id（需 Q5 授权），或冻结 legacy 只读 | 是（同批） |
| P2-9 | P2 | `store.mjs:537-544`；方案 `:430` | Adapter `repairArchives` 的 prepared 分支：文件不存在 → 删除 items + archives 行。A/B 之间“prepared 且无文件”是合法中间态，此时 repair 会把 A 的成果当孤儿删掉，B 再调 `archiveBeginFile` → `ARCHIVE_NOT_FOUND` | A/B/C/D 分阶段后与现有 repair 语义冲突；方案只提绝对 path，没提这一条 | A 轮给出 repair 对 prepared 的白名单/停用策略，或明确“B 之前不得跑 repair”并加测试 | 否（B 前解决） |
| P2-10 | P2 | `sqlite-kernel.mjs:304` | `archiveRead` 对 prepared 行裸 `readFileSync`，A 之后 prepared 无文件是常态 → 原始 `ENOENT` | 调用方无法区分“未写文件”与“文件被删” | 映射为 `ARCHIVE_NOT_WRITTEN`（带 status=prepared） | 否 |
| P2-11 | P2 | 方案 `:276` | 对账用 `new DatabaseSync(dbPath)` 默认读写；库文件缺失但父目录存在时会新建 0 表空库（实测） | 查询报 `no such table: archives` → 落 `unknown`（语义安全），但留垃圾文件、掩盖真实缺失 | 用 `{readOnly:true}`；`SQLITE_CANTOPEN`/无表一律 `unknown` | 否 |
| P2-12 | P2 | 方案 `:447` vs `:554`、`:530` | `:447` 列 A 轮要改 `:97`（archiveDir 常量）、`:267`（archiveWrite 文件名）、`:276`（path 值）、`:304`（read 路径）——全在 `archiveWrite` 体内；而 `:554`“不改 archiveWrite 的 file-first/REPLACE”、`:530`“init.mjs/schema.sql 不改（未授权则不得开工）” | A 的实际 diff 范围没有权威定义，评审无法验收；“A 不写文件”与“A 改 archiveWrite 落盘路径”读起来打架 | 单独给“A 允许修改的精确行清单 + 不改清单”；把 `:97/:267/:276/:304` 明确标成 A 或 B，并同步 §10/§13 措辞 | 否（会卡评审） |
| P2-13 | P2 | `sqlite-kernel.mjs:14`；方案 `:485-486` | `OP_DEADLINE_MS=4096`；8 进程 TA-4/TA-5，每进程 N 条 events（每条一次 `SELECT events`），写锁排队时 `begin()` 只以 100ms busy_timeout 轮询 | 并发测试可能 `OP_DEADLINE` 抖动；R5 已因“attempts 与机器速度绑定”留过 P3 | §11.2 固定 N（建议 ≤20）与 deadline，或并发用例单独放宽 deadline 并说明 | 否 |
| P3-14 | P3 | 方案 `:282-287` | 正文写 `reconciled:'absent'`，代码块字段写 `recovered?: 'committed'|'absent'|...` | 实现/测试对不上 | 统一字段名 | 否 |
| P3-15 | P3 | 方案 `:139` 末句 | “并发第二个进程遇 duplicate column name 按已迁移处理”——只要 ALTER 真在 `BEGIN IMMEDIATE` 内，后到进程重读 `table_info` 就不会撞列（实测语义），该兜底多余 | 可能掩盖“半迁移/手工改库”状态 | 删掉该兜底，改为“重读 table_info 后仍缺列则报错” | 否 |
| P3-16 | P3 | 方案 `:446-447`；`migrate.mjs:28` | `meta().archiveDir` 改为 `dir/archive` 后，旧文件仍在 `dir/archives`；`migrate.mjs:28` 默认仍是 `archives` | 备份/清理按 meta 会漏旧文件 | A 轮在 meta/文档标注双目录，或 P3 单列 | 否 |

## A.3 对 10 个审查点的逐项判断

1. **事务边界——部分成立。** `INSERT archives(prepared)`（`:196`）与 N 条纯 `INSERT archive_items`（`:198`）确实在同一个 `BEGIN IMMEDIATE` 内，COMMIT 前崩溃 → 整体回滚（“A 阶段不存在半份清单”成立，实测 WAL 未提交行对新连接不可见）。`commitOrUnknown` + `TXN_UNKNOWN` 覆盖“看起来成功但未提交”，§5 禁止重放、absent 才可重试，方向对的。但合法重试路径（3a 取到 failed 旧行、显式 name）会撞唯一约束（P1-4/5），“可恢复”在数据层成立、在 API 层被自己的查询/插入顺序破坏。
2. **schema 迁移——不成立（P0）。** “索引不进 schema.sql、由 ALTER 后补建”正确且必要。`PRAGMA table_info` 幂等、`ALTER` 可空列、事务内 ALTER + 部分唯一索引均实测可行。但 `:139` 把 `db.exec(schema.sql)` 也放进 `BEGIN IMMEDIATE`，而 schema.sql 第 12–15 行是 PRAGMA：`synchronous` 在事务内直接抛错、`journal_mode` 在事务内静默 no-op（实测）。这不是并发问题，是单进程旧库首开就必挂。旧库/半初始化库的失败回滚与句柄关闭完全没写（P0-2）。
3. **幂等与 archive_id——部分成立。** 分开 id/name 与 R5 P2-2 根因对得上；`archiveId = 'arcid-' + randomUUID()` 的生成点、`archiveAbandon` 释放 claim 的顺序都对。但指纹查询会把 Adapter 行当自己的（P1-3，`store.mjs:414-419` 确实写 `ids_digest` 且不写 archive_id）；failed + 非 failed 共存时 3a 无序（P1-4）；failed 重试带显式 name 撞 PK（P1-5）；completed 命中后的 hash 校验无法计算（P1-6）。这四条覆盖用户点名的“completed/prepared 同事件集、>1 命中、显式 name、failed 重试、archiveAbandon 误复用”，现方案每一条都有可复现失败形态。
4. **COMMIT 未知——基本成立，规则 7 落不了地。** “新连接只读对账”可行性实测确认（WAL 下未提交行对另一连接不可见）；absent（可重试）与 corrupt（不可重试）区分安全；unknown 交人工、不自动重放，正确。问题：`:276` 默认读写连接可能建空库（P2-11，建议 readOnly）；`:277` poisoned 规则依赖 `rollbackQuiet` 返回值，而它是 `catch {}`（P1-7）；§5 对账在“failed+非 failed 两行”时行为未定义（P1-4）。
5. **并发——基本成立。** 同进程 Gate 串行 + 跨进程 `BEGIN IMMEDIATE` 够用；`begin()` 的 busy_timeout 100ms + 50ms 退避 + `OP_DEADLINE` 会在锁释放后重试，第二个进程会在第一个提交后重读，命中 prepared 返回 recovered。`ux_archive_items_claim(event_id) WHERE active=1` 让“同事件被两个归档抢”变成确定性 `ARCHIVE_EVENT_CLAIMED`。但 8 进程 × N 条 events 在 4096ms deadline 下有抖动风险（P2-13）；迁移路径 8 进程首建因 P0-1 目前必挂（修掉后靠 `BEGIN IMMEDIATE` + 重读 table_info 可成立，`:139` 的 duplicate-column 兜底应删）。
6. **路径与旧数据——部分成立，且有跨组件冲突。** 相对名 + `archiveAbsPath` 双读设计正确，`archiveRelPath` 白名单能挡 `..`、`/`、空格；旧 Kernel 绝对 path 读得到、新行只写相对名，与 R5“不迁移旧数据”一致。但 `repairArchives` 的 prepared 分支会删“无文件”行（`store.mjs:537-544`），而 A/B 之间 prepared 无文件是合法态——P2-9 是最容易漏的互操作坑；`UNIQUE(fp,path)` 在相对 vs 绝对字符串上不会误撞；`archiveWrite` 的改动范围与 §13 矛盾（P2-12）。
7. **guard/claim——部分成立。** 禁 `INSERT OR REPLACE` 是核心正确决策：实测 `recursive_triggers=0` 时 REPLACE 会绕过 immutable 静默改 `event_hash`/抢 `archive_name`；`active=0` 释放路径不被 immutable 拦。`archive_items` 的 no_delete 只覆盖 `file_written/indexed/completed`，prepared 清单可被裸 DELETE——本身不是 A 的 bug，但配合 P2-9 的 repair 就是真实删除路径。
8. **错误面——部分成立。** 五个错误码语义可区分、TXN_UNKNOWN 有 absent/unknown/corrupt 三态、都不误报成功。漏洞：`UNIQUE constraint failed: archives.name`（P1-5）、`UNIQUE constraint failed: archives.fp, archives.archive_id`（P1-4）、`cannot start a transaction`（P0-2）、`ENOENT`（P2-10）都会以原始错误逃逸；`ARCHIVE_ID_AMBIGUOUS` 在“failed+prepared 共存”时甚至不会触发（带 archive_id 时走 3a）。
9. **A/B/C/D 边界——基本成立，legacy 是例外。** 状态准入与三接口能落地；`:466`“B 的输入只有 archiveId”在 A 存了 path 的前提下可行。例外：legacy 行 `archiveId=null`（P1-8）；`:447` 让 A 同时改 archiveWrite 落盘路径，使“A 不写文件”需要重新表述（P2-12）。
10. **文档断言与代码一致性——部分成立。** 大部分行号准确：`schema.sql:118-136/141-150/53/119/149`、`init.mjs:7/91-94/19-35/104-121`、`sqlite-kernel.mjs:97/268/272/274/276/282/304/311` 都对得上；`:116`“索引不进 schema.sql 否则旧库缺列失败”是对的；`:352` 同名 digest 错配根因也对。但 `:139`（事务包 schema）与真实 SQLite 行为冲突，`:139` 末句 duplicate-column 兜底是伪问题，`:154` 与 `:150` 自相矛盾，`:447` 与 `:554`/§10 冲突，`:282-287` 字段名不一致——“已核实”里混进至少 3 条未核实/写反的断言（`:139` 最严重，被写成既定实现顺序）。

## A.4 架构审查实测证据

| 探针 | 结果 |
|---|---|
| 事务内 `PRAGMA synchronous=FULL` / `db.exec(schema.sql)` | `ERR_SQLITE_ERROR: Safety level may not be changed inside a transaction`；schema 一条 DDL 未执行 |
| 事务内 `journal_mode=WAL` | 静默 no-op（仍为 delete） |
| 事务内 `ALTER TABLE archives ADD COLUMN archive_id TEXT` + 部分唯一索引 | 成功；COMMIT 后索引存在 |
| 部分唯一索引 `(fp, archive_id) WHERE status<>'failed'` | prepared 重复 → `UNIQUE constraint failed: archives.fp, archives.archive_id`；先置 failed 后可再插 prepared（failed+非 failed 共存） |
| 事务内失败后 | 事务仍打开（ROLLBACK 成功而非 “no transaction”） |
| `recursive_triggers` 默认值 / guard | 0；immutable 拦 UPDATE hash；`active=0` 放行；REPLACE 绕过 guard 并改 hash（changes=1）；prepared items 可 DELETE |
| WAL 可见性 | 未提交事务对第二连接不可见（c=0），COMMIT 后 c=1 |
| `new DatabaseSync(缺失文件)` | 父目录不存在 → unable to open；父目录存在 → 建 0 表空库 |
| 失败后重试 BEGIN | `cannot start a transaction within a transaction`（非 retryable）→ `KERNEL_INIT_FAILED`；ROLLBACK 可恢复 |

## A.5 架构审查需裁决

1. **Q1（P0-1 修法）**：选 (A) 把 schema.sql:12-15 的 PRAGMA 移进 `init.mjs`（彻底，但要改 schema.sql，全仓只有 `init.mjs:92` 读它，安全），还是 (B) schema 在事务外执行、只把 `table_info`+`ALTER`+`CREATE UNIQUE INDEX` 放进 `BEGIN IMMEDIATE`（不动 schema.sql，最小改动）？推荐 B。
2. **Q2（P1-3）**：指纹恢复默认加 `archive_id IS NOT NULL`（推荐）。是否需要主动接管 Adapter 的 prepared 行？若需要，必须是显式迁移接口，不能靠指纹隐式命中。
3. **Q3（P1-4/5）**：failed 重试同时给 `{archiveId, name}` 时的语义：忽略 name 用生成名 / 旧 failed 行改名腾位 / 明确回 `ARCHIVE_NAME_TAKEN`？三选一，写进 §3.3。
4. **Q4（P1-6）**：completed 幂等返回的校验集合是否定为“expected_count + ids_digest + 清单行数 + event_id 集合”？（不重算 event_hash）
5. **Q5（P1-8）**：legacy 行（archive_id NULL）是否允许进入 B/C/D？不允许则 A 必须写明“legacy 只能走旧 archiveWrite / 只读”，并撤回 `:412` 的 legacy:true 续做暗示。
6. **Q6（P2-9）**：A 提交后、B 之前是否允许 `repairArchives` 运行？若允许，必须给 prepared 加白名单（A 与 B 之间 repair 不得删除 prepared 无文件行），需改 `store.mjs`——是否纳入 Q1 授权？
7. **Q7（P2-11）**：对账连接是否统一 `{readOnly:true}` 并把 CANTOPEN/无表映射为 unknown？
8. **Q8（P2-13）**：TA-4/TA-5 的 N 与 deadline 取值，是否允许给并发用例单独放宽 `OP_DEADLINE_MS`？
9. **Q9（P2-12）**：A 的精确 diff 清单——`:97/:267/:276/:304` 到底在 A 还是 B？这决定“A 不写文件”的验收口径，也决定 TA-8 的断言对象。

---

# B. 测试审查报告

## B.1 结论

**不通过，阻断 A 代码实现。** 不是“测试数量不够”，而是有四处属于设计层面不可满足或必然失败：

1. **TA-9 与 A 的边界、R5 约束直接冲突，且不可满足**：A 明确“不改 archiveWrite 的 file-first/REPLACE”（`:553-554`、`:13`），当前同名第二次 archiveWrite 在 `sqlite-kernel.mjs:274-276` 必然撞 `UNIQUE(archives.fp, path)` 抛错；因此 TA-9 声称的“再次 archiveWrite 同名 → 幂等返回”在 A 轮不可能成立。同时 R5 审查 `R5_REVIEW_RECORD.md:35,84` 要求“同名 digest 错配在 A 阶段接线前必须修复并加测试”，而本计划把它留给 B。三者不能同时成立。
2. **TA-11 按 §2.3 的顺序必然失败**：`db.exec(schema.sql)` 被包在 `BEGIN IMMEDIATE` 内，schema.sql:12-15 含 `PRAGMA synchronous = FULL;`。实测事务内执行 schema 直接抛 `Safety level may not be changed inside a transaction`；全新库回滚后 0 张表。任何 `createSqliteKernel` 都会 `KERNEL_INIT_FAILED`，TA-11 不是环境假失败，是设计顺序错误。
3. **§5 TXN_UNKNOWN / poisoned 连接 / 禁止盲目重放——用户硬约束，TA-1…TA-11 零覆盖**。A 的验收门槛没有任何用例能证明“COMMIT 未知时不重放、能对账”。
4. **`archive_id` 指纹恢复（无 ID、0/1/>1 命中、completed 同事件集）——零覆盖**，而这是 Kernel 首次生成 ID、崩溃在返回前恢复的核心设计（`:150`）。

测试设计方向是对的：真实 SQLite、真实子进程、查 DB 而非只看返回值、§7.3 主动列假阳性风险；但当前版本不能作为 A 实现轮的验收门槛。

## B.2 覆盖矩阵（TA-1…TA-11）

| 用例 | 声称性质 | 判定 | 缺口 / 假阳性风险 |
|---|---|---|---|
| TA-1 `:482` | A 写集正确：prepared + 完整清单、相对 path、无文件 | 有条件合格 | 未断言 `active=1`、`event_hash` 等于 `resolveEventHash` 重算；未断言 `events` 仍在、`archive_events` 0 行、`meta().archiveDir` 已变 `dir/archive`；未断言返回 ID 由 Kernel 生成（`arcid-`）、`recovered`/`committed`、`attempt=1`、`digest/count/completed_at/error` 为 NULL。只 INSERT 不校验 hash 仍可绿。 |
| TA-2 `:483` | 异常注入后两表 0 行，别的归档不变 | 有条件合格 | 未要求重开数据库再查；未要求精确错误码；种子 event 的 hash 必须用 `hash.mjs` 的 `eventHash` 语义，不能手写 `sha256(JSON.stringify)`（否则与实现共享同一错误假设）；claim 冲突种子必须用不同 archive_id，否则会命中步骤 4 返回既有；未断言失败后无文件、busy_timeout 恢复。只断言 reject 不看 code，任何错误都通过。 |
| TA-3 `:484` | 同 ID 内容同幂等、内容不同 `ARCHIVE_ID_CONFLICT`、两次都在事务内 | 有条件合格 | “两次都在事务内”外部不可观测，是无意义断言；必须测三种“内容不同”轴：ids 集合变、同 ids 但热区 text 变（逐条 hash 变）、expected_count 变；须断言第二次不新增行、attempt 不增、无新文件、recovered 语义。“内容不同”只测 count 会漏掉 hash-only 冲突。 |
| TA-4 `:485` | 8 进程同 archive_id 同 ids → 全成功、同一 name、1 行、N 清单 | 有条件合格 | 父须先建库/种 events 再 spawn（否则 8 路 init 竞态混入）；须有同时起跑 barrier；断言 8 个返回 name 全等、attempt=1、archives 恰 1 行、items 恰 N 且 active=1。只查“≥1 行”会掩盖。 |
| TA-5 `:486` | 8 进程不同 archive_id 同事件 → 恰 1 成功、7 个 `ARCHIVE_EVENT_CLAIMED`、库 1 条 claim | 有条件合格 | 须 barrier；须断言 7 个失败者各自 archives/archive_items 均 0 行（回滚）；成功者 N 条 items；失败错误带 eventId；须断言失败者没有把成功者 items 改成 active=0。若实现用 REPLACE，第二个会“成功”并偷走 claim，此测试能抓（设计意图正确）。 |
| TA-6 `:487` / §7.1 `:304-320` | COMMIT 后被杀，prepared + 完整清单存活 | 不合格（P1） | 子进程 `await new Promise(()=>{})` 不保活：TLA 形态 61ms exit 13，async main 形态 105ms exit 0（实测）；`signal===null` 对父 `child.kill()` 不成立（实测 `signal='SIGTERM'`, `code=null`），§7.1 `:320` 误用了 S2-4 的“子进程自杀”形态；只断言 `status!==0` 会被 TLA exit 13 误满足。须改 keepalive、断言 kill 前 `exitCode===null`、`kill()` 返回 true、15s 内 exit、每轮独立 dir、3 轮都读到 PREPARED、父在子 exit 后才开新连接。 |
| TA-7 `:488` / §7.2 `:322-335` | COMMIT 前被杀，两表 0 行 | 合格但范围有限 | `:335` 已清楚标注只证明“SQLite 事务原子性 + WAL 未提交回滚”，不证明 archivePrepare 代码路径——这一点合格。但同样有保活/signal 问题；MID 必须在两条 INSERT 之后、COMMIT 之前；子进程须先经 init/migration，否则新库无 archives 表；须断言 kill 前仍存活。不能把它算作“COMMIT 前 archivePrepare 被杀”的主证明。 |
| TA-8 `:489` | 旧绝对 path completed 行新代码 archiveRead 仍成功；新 prepare 相对 path；无 UNIQUE 冲突 | 有条件合格 | 旧行必须用 fixture/raw 种子（A 改 archiveWrite 根目录后，新 archiveWrite 不会再产生旧绝对 path 行）；未测 repairArchives 对旧绝对 path 的删除缺陷（`store.mjs:537`，R5 P1）；若 Q5 冻结，须明示为残留风险，不能宣称“旧路径兼容”；未测新相对 path 的 archiveRead（B 才写文件，可延后）；未断言 meta().archiveDir。 |
| TA-9 `:490` | 旧 archiveWrite 行再次同名 archiveWrite 幂等、文件/digest 不变；archivePrepare({name}) 按名命中、不报 NAME_TAKEN | 不通过（P0） | 三重不可满足：A 不改 archiveWrite → 第二次必抛错；同 payload 字节不变无法证明“未覆盖”；不同 payload 则暴露 R5 P2-2 永久 digest 错配；旧行 `ids_digest=NULL`、events 0 行、items hash 非 eventHash、items 仍 active=1，archivePrepare({name}) 按 §3.2 步骤 4/7 无法校验；且接口 ids 必填，TA-9 的 `{name}` 调用缺 ids。 |
| TA-10 `:491` | failed 后重试：旧清单 active=0、旧行仍 failed、新行 prepared、新清单 N、无 claim 冲突 | 有条件合格 | A 没有创建 failed 的公开路径（archiveAbandon 待 Q11；repair 只会把 file_written/indexed 置 failed，A 不产生这些状态），只能用 raw fixture；必须标注“forward-compat 测试”，并断言旧行/旧 items 仍存在且仅 active 变化、旧 name/path 不变、新 attempt=2/name 不同/path 不同、无新文件；须确保同 ID 无 live completed 行（否则部分唯一索引会撞）。 |
| TA-11 `:492` | 旧库补列、部分唯一索引、旧行 NULL、再开幂等、8 进程并发首建 | 不通过（P0） | §2.3 事务内 exec schema 必失败（实测）；duplicate column 竞态取决于 table_info 是否在事务内（实测事务外 5 轮 1 次）；只断言列/索引/NULL，缺 guard triggers、integrity_check、foreign_key_check、PRAGMA 契约、旧数据未丢、半迁移、8 子进程各自能 prepare。 |

## B.3 测试问题表

| ID | 等级 | 位置 | 失败场景 | 影响 | 需要补的测试 | 阻断 |
|---|---|---|---|---|---|---|
| P0-1 | P0 | 方案 `:490`、`:553-554`、`:13`；`sqlite-kernel.mjs:268-276`；`R5_REVIEW_RECORD.md:35,84` | TA-9 要求 A 轮同名 archiveWrite 幂等、文件不变；A 明确不改 file-first/REPLACE，第二次必抛 UNIQUE；同 payload 字节不变无法证明未覆盖，不同 payload 则暴露永久 digest 错配；旧行还因 ids_digest=NULL、无 events、hash 非 canonical、items active=1 无法被 archivePrepare 校验 | TA-9 要么必红，要么被改成“只断言不报 NAME_TAKEN”的假绿；A 无法满足 R5 约束 6；实现者被迫在“违反 A 边界”与“写假测试”之间选 | 把 TA-9 移到 B（TB-1 用不同 payload 证明旧文件/旧 digest 不变）；A 验收明确写“R5 约束 6 由 B 证明”；若坚持 A 修，则单独授权并重写 §13 | **是** |
| P0-2 | P0 | 方案 `:133,139`；`schema.sql:12-15`；`init.mjs:91-94` | §2.3 在 BEGIN IMMEDIATE 内 db.exec(schema.sql)，schema 含 `PRAGMA synchronous=FULL`，事务内必抛错误；实测新库 rollback 后 0 表 | 按设计实现则所有 createSqliteKernel 失败，TA-11 无法通过，A 无法开工 | 明确把 schema exec 移出事务（或拆 PRAGMA）；TA-11 先断言基本 open 成功，再测迁移；补“新库/旧库两条路径” | **是** |
| P0-3 | P0 | 方案 `:253-287`；TA 表 `:482-492` | §5 TXN_UNKNOWN/poisoned/禁止重放的规则没有任何 TA；无测试能证明 COMMIT 未知时不会重放、能对账 | 用户硬约束未验收；A 的 COMMIT 未知路径可能带着重复归档上线 | 新增 TA-TXN：注入 COMMIT 失败，断言 TXN_UNKNOWN、新连接对账四态、poisoned 不复用、absent 才可重试；明确 driver 故障注入边界 | **是** |
| P0-4 | P0 | 方案 `:150`；TA 表 `:482-492` | 指纹恢复无任何用例：无 ID、0/1/>1 命中、completed 同事件集、ids 乱序 | Kernel 首次生成 ID + 崩溃返回前恢复的核心设计未证明；ARCHIVE_ID_AMBIGUOUS 分支可能从未执行 | 新增 TA-FP 组：无 ID 新生成、同 ids 无 ID 复用、0 命中、1 命中 completed、2 行 raw fixture → ARCHIVE_ID_AMBIGUOUS、乱序同 digest | **是** |
| P1-1 | P1 | 方案 `:310,320,330,343`；`kernel-sqlite.test.mjs:53-59` | child `await new Promise(()=>{})` 不保活（TLA exit 13 / async exit 0）；父杀实测 signal='SIGTERM' 不是 null；只断言 status!==0 会被 exit 13 误满足 | A-KILL-1/2 可能没杀到也绿；或错误照抄 S2-4 的自杀断言 | child 改 setInterval 不 unref；kill 前断言 exitCode===null、kill()===true；不断言 signal===null；15s exit、3 轮、独立目录、父先 close | 是（修前不能验收崩溃测试） |
| P1-2 | P1 | 方案 `:490`；`sqlite-kernel.mjs:268` | TA-9 用同 payload 断言“文件字节与 digest 不变”，覆盖与否字节相同，无法证明未覆盖 | 假阳性：P2-2 覆盖旧文件的 bug 被“通过”掩盖 | 用不同 payload，断言第二次被拒 + 旧文件字节/旧 digest/archiveRead 全不变（这是 B 的 TB-1） | 是（随 P0-1） |
| P1-3 | P1 | 方案 `:492`；`init.mjs:19-35,91-94` | TA-11 只查列/索引/NULL/幂等，未查 guard triggers、integrity_check、foreign_key_check、PRAGMA 契约、旧数据完整性、半迁移 | 迁移可能“列在、trigger 丢/数据丢”仍绿；旧库读/写保护失效 | 补 triggers、integrity/FK、PRAGMA、旧行全列/items/events、迁移失败重开、8 子进程各能 prepare | 是 |
| P1-4 | P1 | `schema.sql:149`；`sqlite-kernel.mjs:282`；TA-9/TA-10 | 旧 archiveWrite completed items 仍 active=1，永久占 claim；新 prepare 同事件 ARCHIVE_EVENT_CLAIMED（实测） | 旧库升级后无法重新归档这些事件；TA-9/TA-10 都没覆盖 | 新增：旧 completed 行 + 新 archive_id 同事件 → 断言明确错误/或设计决定释放 claim；写清 A 是否修 archiveWrite 的 active 语义 | 是（需设计裁决） |
| P1-5 | P1 | 方案 `:489`；`store.mjs:537` | TA-8 只测 archiveRead，未测 repairArchives 对旧绝对 path 的 path.join 删除 | A 宣称“旧路径兼容”，但 repair 会删旧任务；R5 P1 残留 | Q5 若冻结：测试显式断言该删除为“已知缺陷”并禁止把 TA-8 当兼容证明；否则修 Adapter + 加“旧行不被删”测试 | 是（验收口径） |
| P1-6 | P1 | 方案 `:483-484` | TA-2 未要求精确错误码/重开 DB/种子 hash 契约；TA-3 “两次都在事务内”不可观测，且缺 hash-only 冲突 | 错误码错、状态残留、hash 变更被漏判都可能绿 | TA-2 重开 DB + code+info+零残留+种子用 eventHash；TA-3 补三种内容差异、recovered、attempt/行数/文件 | 否（应在 A 验收前修） |
| P2-1 | P2 | 方案 `:491` | TA-10 的 failed 状态在 A 无公开路径（abandon 待 Q11，repair 不产生该状态），只能用 raw fixture | 测试可能造出真实流程不可达的状态，证明力被高估 | 标注 forward-compat；断言旧行/旧 items 保留、仅 active 变化、新 attempt=2/name/path、无文件、无 live completed 冲突 | 否 |
| P2-2 | P2 | 方案 `:485-486` | TA-4/5 缺 barrier、父预初始化、失败者零残留、成功者 items 数 | 顺序执行也能“1 成功”，并发性未被证明 | 加起跑 barrier；断言 8 个都尝试、7 个失败者 0 行、成功者 N 行、库 1 个 archive_name | 否 |
| P2-3 | P2 | 方案 `:482,489` | 缺 ARCHIVE_NAME_TAKEN（同 name 不同 ID、跨 fp）、ARCHIVE_NAME_INVALID/path、meta().archiveDir、空/重复 ids、同进程并发 | 错误面与路径语义未验收 | 新增对应小用例；meta() 断言 dir/archive；archiveRelPath 非法名零残留 | 否 |
| P2-4 | P2 | 方案 `:482` | TA-1 缺 active=1/canonical event_hash/events 不变/archive_events 0/meta 断言 | 实现只插行不校验 hash 也能绿 | 补 DB 断言 + 重开一次确认 committed | 否 |
| P3-1 | P3 | 方案 `:116,120` | `:120` 说“schema.sql 加列/索引（新库）”，`:116` 说“索引不要放进 schema.sql” | 实现者可能把索引写进 schema.sql，旧库缺列即失败 | 统一措辞：schema.sql 只加列，索引由步骤 4 建 | 否 |
| P3-2 | P3 | 方案 `:320`；§7.2 `:327` | `signal===null` 依据误用 S2-4（自杀 vs 父杀）；A-KILL-2 `_raw` 未写 init 前提 | 断言照抄会红/误导 | 改断言说明；补子进程先 init | 否 |

## B.4 特别检查一：TA-9 与 A 边界不自洽

四个独立矛盾：

1. **“幂等返回”不可能**：`sqlite-kernel.mjs:268` 先 `fs.writeFileSync` 覆盖最终文件，`:274-276` 才 `INSERT archives`；同名第二次必在 `UNIQUE(fp,path)`（或 name PK）失败。KI-5 `kernel-init-contract.test.mjs:198-201` 已实测断言第二次 reject。A 不改 archiveWrite，就不可能“幂等返回”。
2. **“文件字节与 digest 不变”是假阳性**：若测试用相同 payload，文件被覆盖后字节仍相同，digest 也相同——“不变”无法区分“没写”和“重写同字节”。若用不同 payload 才能真正检测覆盖，但当前实现会先覆盖、后回滚，旧文件被毁、DB 留旧 digest，archiveRead 永久 `ARCHIVE_DIGEST_MISMATCH`（R5 P2-2 原样仍在）。两种写法要么假通过，要么必失败。
3. **旧 archiveWrite 行无法按 §3.2 校验**：实测旧行 `archive_id=NULL`、`ids_digest=NULL`、path 绝对、events 表 0 行（archiveWrite 不写热区）、`archive_items.event_hash=sha256(JSON.stringify(ev))` 而 resolveEventHash 得到不同值、items active=1。archivePrepare 步骤 4 要求 expected_count/ids_digest/逐条 hash 全一致，步骤 7 要求热区事件存在；旧行三项都不满足。若实现没有显式 `archive_id IS NULL` legacy 分支，必然 `ARCHIVE_ID_CONFLICT` 或 `ARCHIVE_EVENT_MISSING`；而计划 §3.2 步骤 4 写“命中任意状态都校验”，§8.4 却假设“按名回退”，两处没有对齐。
4. **`archivePrepare({name})` 调用形状不合法**：接口 `:161-163` 是 `{archiveId?, ids, name?}`，ids 必填非空；TA-9 只传 `{name}`。即使实现容忍缺 ids，也无法完成步骤 4 的清单校验。

与 R5 的冲突：
- `R5_REVIEW_RECORD.md:35`：P2-2“未修，移交 A 阶段，接线前必修，否则升 P1”。
- `R5_REVIEW_RECORD.md:84`：“同名重试的 digest 错配是数据损坏路径，A 阶段接线前必须修复并加测试。”
- `R5_ACCEPTANCE_RECORD.md:29`：约束 6“必须有测试证明：重试失败后旧归档仍然可读、digest 不变。”

结论只有两条路：
- **把 TA-9 移到 B 轮**，A 验收明确写“R5 约束 6 由 B 轮 TB-1 证明，A 不宣称”；
- 或 **A 破例修 archiveWrite**（临时文件+rename 或先查后写），但这与 `:553-554`、`:13` 的边界冲突，需要单独授权并重写 §13。

## B.5 特别检查二：SIGKILL 设计

计划伪代码：

```js
fs.writeSync(1, 'PREPARED ...\n')
await new Promise(() => {})   // 永不退出，等父杀
```

实测（Node v24.21.0 / Windows）：
- ESM 顶层 await 未决 → 61ms 内 exit code 13，stderr `Detected unsettled top-level await`；
- 包在 async main() 里 → 105ms 内 exit code 0；
- 只有 `setInterval(...)` 不 `.unref()`（或 ref 的 `setTimeout`）才保持存活。

因此 A-KILL-1/2 的 child 会在父杀之前自己退出。若测试只断言 status!==0，TLA 形态的 exit 13 会让“没杀到也通过”；若 child 写成 async main，exit 0 会让测试失败，作者可能误以为“杀失败”而改断言，反而降低标准。

Windows 退出码/信号断言写错：§7.1 `:320` 说“子进程 signal===null、status!==0，S2-4 已用同一形态”。但 S2-4（`kernel-sqlite.test.mjs:44-63`）是子进程自己 `process.kill(process.pid,'SIGKILL')`；A-KILL-1 是父进程 `child.kill()`。实测父杀时 Node 的 `'exit'` 事件是 `code=null, signal='SIGTERM'`，不是 signal===null。

正确断言至少应包含：
- kill 前 `child.exitCode === null`（确实还活着）；
- `child.kill()` 返回 true；
- kill 后 15s 内收到 exit；
- 记录 signal/code 原始值，但不要断言 signal===null，也不要把 status!==0 当作唯一证据（status 可能是 null）；
- 父进程在子 exit 之后才 `new DatabaseSync`/`createSqliteKernel`；
- 每轮独立 tmp 目录、连跑 3 轮、每轮都读到 PREPARED/MID；
- 种 events 的父 kernel 在 spawn 前 close()。

A-KILL-2 的证明范围：§7.2 `:335` 已明确标注“只证明 SQLite 事务原子性 + WAL 未提交回滚，不证明 archivePrepare 代码路径”——这点合格。但同样有保活/signal 问题；`_raw` 子进程要先经过 init/migration（否则新库没有 archives 表）；MID 必须在两条 INSERT 之后、COMMIT 之前打印；kill 前断言仍存活。不能把它算作“COMMIT 前 archivePrepare 被杀”的主证明。

## B.6 特别检查三：TA-11 迁移测试

按 §2.3 必然失败（实测）：
- 已有 WAL 库，BEGIN IMMEDIATE 后 db.exec(schema) → `ERR_SQLITE_ERROR Safety level may not be changed inside a transaction`；
- 单独在事务内执行 `PRAGMA synchronous = FULL`，即使当前值已是 FULL，也报同错；
- 全新空库，事务内 exec schema → 同样失败，rollback 后 0 张表；
- 旧库先 ALTER 再 exec schema → ALTER 随事务回滚，列也不会留下。

因此 TA-11 不是“实现前因环境假失败”，而是实现顺序错误。修复只有几种：
1. 把 db.exec(schema.sql) 移到 BEGIN IMMEDIATE 之外（只把 ALTER + index 放事务内）；
2. 或把 PRAGMA synchronous 从 schema.sql 拆出去，由 applyWritableContract 单独执行（需 Q1 授权，影响全局）；
3. 或迁移不包事务（靠 table_info/IF NOT EXISTS 幂等），但这样 duplicate column 竞态会回来。

duplicate column 的可测性（实测 8 进程 ×5）：
- table_info 在 BEGIN 之外读，再 BEGIN+ALTER：5 轮中 1 轮出现 `duplicate column name: archive_id`，列/index 最终都在；
- table_info 在 BEGIN IMMEDIATE 之内：5 轮 0 失败。

所以“8 子进程并发首建不因 duplicate column 失败”是否可测，取决于实现把 table_info 放哪里：
- 放事务内 → 没有 duplicate 竞态，但会撞 5.1 的 schema PRAGMA 错误；
- 放事务外 → 有真实竞态，测试可能间歇性红；作者若为了绿而吞掉 duplicate column，必须吞后复查列存在，否则会掩盖缺列。
测试必须区分“duplicate column 是良性竞态”与“ALTER 真的失败但被吞”。建议子进程在 catch 后重新 `PRAGMA table_info`，只有列存在才继续；TA-11 结束后统一断言列、索引、triggers 都在。

TA-11 断言不完整，至少还应断言：
- `sqlite_master` 里两个 guard triggers（trg_archive_items_immutable、trg_archive_items_no_delete）仍在；
- `PRAGMA integrity_check` = ok，`PRAGMA foreign_key_check` 为空；
- `PRAGMA journal_mode/synchronous/foreign_keys/busy_timeout` 仍是 wal/2/1/5000；
- 旧行的所有列、archive_items、events 数据一条不少；
- 迁移中途失败后重开，不留下“有列无索引/无 trigger”的半迁移状态；
- 8 个子进程不仅 init 成功，还能各自完成一次 archivePrepare；
- 旧绝对 path 行在迁移后仍可 archiveRead（与 TA-8 联动）。

## B.7 缺失场景清单

| 场景 | 现状 | 缺什么 |
|---|---|---|
| COMMIT 未知 / 禁止盲目重放 / poisoned 连接 | 完全缺失 | §5 的 committed/absent/unknown/corrupt 四态、新连接对账、rollbackQuiet 失败后连接不得复用、不得自动重放。建议把对账逻辑抽成可注入“COMMIT 抛错”的纯函数，用真实 SQLite + 受控 driver 故障测，明确标注 mock 边界。 |
| archive_id 指纹恢复 | 完全缺失 | 无 ID 首次 prepare 生成新 ID；同 ids 再 prepare（无 ID）recovered:true 复用同一行；0 命中新 ID；1 命中复用；>1 命中 ARCHIVE_ID_AMBIGUOUS；completed 同事件集（D 未实现，可用 raw/fixture）；ids 顺序打乱仍同 ids_digest。 |
| archiveAbandon | 缺失 | Q11 未决。若随 A 实现，必须测：同事务置 failed + 旧 items active=0、旧文件不动、之后新操作生成新 ID；若不做，计划里明确写“A 不实现、无测试”。 |
| 同 name 不同 archive_id → ARCHIVE_NAME_TAKEN | 缺失 | 包括跨 fp 的全局 PK 碰撞；测试断言不 REPLACE、不误命中。 |
| ARCHIVE_NAME_INVALID / path 校验 | 缺失 | 显式 name 含 ../、/、空格、非 ASCII、空串；archiveRelPath 拒绝；失败后两表 0 行、无文件。 |
| meta().archiveDir | 缺失 | A 把根从 dir/archives 改为 dir/archive，TA-1/TA-8 应断言。 |
| budget / deadline / 锁超时 | 缺失 | 外部持锁 > OP_DEADLINE_MS 时 archivePrepare 返回 MEMORY_DB_BUSY{stage:'archive-prepare'}、两表 0 行、busy_timeout 恢复 5000（KI-9 只覆盖 archiveWrite）。 |
| poisoned 连接 | 缺失 | rollbackQuiet() 失败后不得再用原连接；需故障注入并断言后续查询走新连接。 |
| 失败后零残留 | 部分 | TA-2 只断言两表 0 行；未断言文件、events、archive_events、别的归档的行/文件不变；TA-3 第二次冲突、TA-10 新 attempt 失败路径也未断言。 |
| 同进程并发（Gate） | 缺失 | Promise.all 两个 archivePrepare 同 archive_id；Gate 串行、无死锁、结果一致。 |
| 空 ids / 重复 ids | 部分 | TA-2 提了“重复 id”，未提空 ids 的 ARCHIVE_EMPTY/ARCHIVE_IDS_DUPLICATE 精确错误与零残留。 |
| 旧 archiveWrite completed items 永久 active=1 | 缺失 | 实测旧行 items 仍 active=1，占 ux_archive_items_claim，新 prepare 同事件会 ARCHIVE_EVENT_CLAIMED；TA-9/TA-10 均未覆盖。 |
| repairArchives 旧绝对 path | 缺失 | store.mjs:537 用 path.join，实测拼出非法路径并当“缺失”删任务；Q5 冻结则必须作为已知残留写明，不能由 TA-8 宣称兼容。 |
| 迁移的 triggers / integrity / FK / 半迁移 | 缺失 | 见 B.6。 |
| A 的 no-write 不变式 | 部分 | TA-1/TA-6 断言文件不存在；TA-2/TA-3/TA-10 失败/重试路径未断言无新文件、无 archive_events、events 不变。 |

## B.8 假阳性风险清单

1. TA-9 同 payload 断言“文件不变”：字节相同，覆盖与否不可区分；必须用不同 payload。
2. TA-9 只断言“不报 ARCHIVE_NAME_TAKEN”：返回 ARCHIVE_ID_CONFLICT 也能通过；必须断言精确结果（legacy:true、status、行数、path）。
3. A-KILL 只断言 status!==0：TLA exit 13 满足；必须断言 kill 前仍存活、kill() 返回 true、确实收到 exit。
4. TA-3“两次都在事务内”：外部不可观测；应改为“失败注入后重开 0 行”或“第二次失败不新增行”。
5. TA-2 只断言 reject：任何错误都过；必须 code + info + 重开 DB + 零残留。
6. TA-5 顺序执行也“恰好 1 成功”：没有 barrier，不能证明并发；必须同时起跑并断言 7 个失败。
7. TA-11 只查终态：迁移可以“有列无 trigger/丢数据”仍绿；必须查 triggers/integrity/FK/旧数据。
8. TA-11 吞 duplicate column：若吞后不复查列存在，会掩盖缺列；必须复查。
9. TA-1 只查行数：实现只 INSERT 不校验 hash 也能绿；必须查 event_hash 等于 resolveEventHash。
10. TA-10 只看“新行 prepared”：实现可以删旧行再建新行；必须断言旧行/旧 items 仍在、仅 active 变化。

“失败后数据库零残留”目前只在 TA-2 有两表 0 行，没有覆盖文件、events、archive_events、别的归档行/文件；TA-3 第二次冲突、TA-10 新 attempt 失败也未断言。需要统一加一个“失败后零残留”断言助手：重开 DB 查目标行、关联 items、events、archive_events、目录文件清单、别的归档 digest。

## B.9 测试审查实测证据

| 实验 | 结果 |
|---|---|
| BEGIN IMMEDIATE 内 db.exec(schema.sql)（已有 WAL 库） | ERR_SQLITE_ERROR Safety level may not be changed inside a transaction |
| 事务内单独 PRAGMA synchronous = FULL | 同错，即使当前值已是 FULL |
| 全新空库，事务内 exec schema 后 rollback | 0 张表 |
| child await new Promise(()=>{})（TLA） | 61ms 内 exit code 13，stderr 有 unsettled TLA |
| child 同上包在 async main | 105ms 内 exit code 0 |
| 父进程 child.kill() 存活子进程 | code=null, signal='SIGTERM'（非 null） |
| 部分唯一索引（旧库 ALTER + WHERE archive_id IS NOT NULL AND status <> 'failed'） | 同 ID completed 重复被拒；completed+failed 可共存；两 failed 可共存；failed→prepared 且 completed 同在则被拒 |
| 旧 archiveWrite 行 | archive_id=NULL、ids_digest=NULL、path 绝对、events 0 行、items active=1、hash ≠ resolveEventHash |
| 旧 completed items 占 claim | 新 raw claim 同 event_id 撞 UNIQUE constraint failed: archive_items.event_id |
| 迁移竞态 8 进程 ×5（table_info 在事务外） | 1/5 轮 duplicate column name: archive_id；列/index 最终都在 |
| 迁移竞态 8 进程 ×5（table_info 在事务内） | 0/5 失败 |
| 基线 node --test kernel-sqlite.test.mjs | 15 项全过（约 11.5s） |
| 基线 node --test kernel-init-contract.test.mjs | 11 项全过（约 35.9s） |
| path.join('C:\\root\\archives','C:\\root\\archives\\a.json') | 拼出 C:\root\archives\C:\root\archives\a.json，path.isAbsolute 为 true |

未运行：任何 TA 用例（测试文件不存在）；未修改工作区；未提交/push。

## B.10 测试审查建议的最小修复顺序

1. **裁决 TA-9**：移到 B，或单独授权 A 修 archiveWrite；同步更新 R5 约束 6 的归属。A 验收不能再写 TA-9 全过。
2. **修 §2.3**：schema exec 移出事务（或拆 PRAGMA）；明确 table_info 在事务内/外与 duplicate column 的处理；TA-11 补 triggers/integrity/FK/旧数据/半迁移断言。
3. **补 §5 测试**：TXN_UNKNOWN 四态 + poisoned + 禁止重放；允许受控 driver 故障注入，但明确标注边界。
4. **补指纹恢复、legacy claim、archiveAbandon 决策**；ARCHIVE_NAME_TAKEN/ARCHIVE_NAME_INVALID/meta().archiveDir/budget/同进程并发。
5. **修 A-KILL child 保活与 Windows 断言**：kill 前存活、kill()===true、不断言 signal===null、3 轮独立目录。
6. **补 TA-1/2/3/4/5/10 的 DB 真状态断言与零残留**：active、canonical event_hash、events/archive_events、文件、别的归档不变。
7. 修完后重审；在 P0 关闭前，A 代码实现不应开工。

---

# C. 主协调合并

## C.1 两个审查的共同 P0（必须先修）

1. **迁移事务不可执行**：`BEGIN IMMEDIATE` 内 `db.exec(schema.sql)` 会撞 `PRAGMA synchronous=FULL`；这是单进程旧库首开必挂，不是并发边界。修法：schema 在事务外执行，只把 `table_info`+`ALTER`+`CREATE UNIQUE INDEX` 放事务内；失败路径 `ROLLBACK` + `close()`。
2. **TA-9 不可满足**：A 不改 `archiveWrite` file-first/REPLACE，却要求同名第二次幂等且文件不变；与 R5 约束 6 冲突。用户已裁决移到 B；A 文档必须明确“R5 约束 6 由 B 证明”，并删除/改写 TA-9。
3. **缺少 TXN_UNKNOWN 测试**：用户硬约束，TA-1…TA-11 零覆盖；必须新增四态对账、poisoned、禁止重放用例。
4. **缺少 archive_id 指纹恢复测试**：无 ID 生成/复用/0/1/>1、completed 同事件集、乱序 ids 均无覆盖；必须新增。
5. **TA-11 迁移测试不完整**：除列/索引/NULL 外，还要 triggers、integrity_check、foreign_key_check、PRAGMA、旧数据、半迁移、8 进程各能 prepare。

## C.2 两个审查的分歧

- 架构审查把“测试缺口”判为 P3（F9），测试审查判为 P1/P0；按“验收必须由证据证明”的标准，主协调采用测试审查的阻断口径：缺少关键测试 = 不能验收。
- 架构审查认为设计“有条件通过”，测试审查“不通过”；合并结论：**设计方向可保留，但当前 SHA 不能进入实现**。

## C.3 建议的修订顺序

1. 修 §2.3 迁移顺序 + 失败回滚/句柄关闭；补 TA-11 断言。
2. 修 §3.2 的 3a/failed 查询排序、显式 name failed 重试、completed 校验集合、指纹 SQL `archive_id IS NOT NULL`。
3. 明确 legacy 行能否进入 B/C/D（用户已选 A 冻结，需在文档写死“legacy 只读/只走旧 archiveWrite”）。
4. 把 TA-9 移到 B，A 验收写“R5 约束 6 由 B 的 TB-1 证明”；删除 A 的 TA-9。
5. 补 TXN_UNKNOWN、指纹恢复、TA-11、A-KILL 保活/Windows 断言、TA-1/2/3/4/5/10 的 DB 真状态断言。
6. 修 A 的精确 diff 清单（`:97/:267/:276/:304` 归 A 还是 B），避免“A 不写文件”与“A 改 archiveWrite 落盘”自相矛盾。
7. 修订为新 docs-only SHA，重新双审；通过后才谈 A 代码授权。

## C.4 当前状态

- 分支 `impl/archive-state-machine-a`，HEAD `3f8cc69`；远端 tip `8186757`，本地领先 3 个 commit；未 push、未合并。
- A 代码实现：**未授权、未开始**；B/C/D：未开始。
- 本轮用户已裁决：TA-9 → B；Q1 最小 schema 变更批准；旧 path/repair 在 A 冻结并记录；设计修订尚未授权（先看完整报告）。
- 任何 Agent 不得自行宣布 A 阶段关闭；下一步由用户/ChatGPT 决定是否让开发修订设计。

---

## 附：审查者证据边界

- 架构审查：全文逐行读 595 行设计、R5 两份记录、schema.sql、init.mjs、sqlite-kernel.mjs、store.mjs、两份 Kernel 测试、hash.mjs；用真实 node:sqlite 做 3 组探针；未实现 A，未运行 TA。
- 测试审查：静态读设计/代码/测试；用真实 node:sqlite 做迁移、索引、旧行、SIGKILL/keepalive、duplicate column、WAL 可见性探针；确认 `archive-a.test.mjs`/`archive-a-child.mjs` 不存在，未运行 TA。
- 两处 review worktree 均 `git status` 干净，HEAD 未变。
