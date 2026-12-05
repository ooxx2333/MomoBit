# A 阶段设计完整审查报告（固定 SHA `af62694`）

- 审查对象：`whale/docs/phase22/A_ARCHIVE_STATE_MACHINE_PLAN.md`（532 行，docs-only）
- 固定 SHA：`af6269471189d9619d31ae5e4934d8b7bd75f395`
- 分支：`impl/archive-state-machine-a`
- 审查方式：两个独立只读 Agent，各自在 detached worktree 中阅读同一 SHA；未采信开发摘要
- 审查者：
  - 架构审查 Agent：`arch-a2`
  - 测试审查 Agent：`test-a2`
- 结论：
  - 架构：**BLOCK**（当前文本不可直接实现；修订后可转 CONDITIONAL）
  - 测试：**CONDITIONAL**（测试矩阵不足以支撑 A 验收）
  - 主协调合并：**A 代码实现继续冻结；先做第二轮 docs-only 修订，再重新双审**

---

## 一、总体判断

A 设计的方向是可执行的：`schema.sql` 事务外执行 → `BEGIN IMMEDIATE` → 事务内 `table_info`/必要时 `ALTER`/部分唯一索引 → prepared + 完整清单同事务；COMMIT 未知采用四态只读对账。没有发现 P0 级数据损坏路径。

但按当前文本直接实现，会撞四类硬问题：

1. **既有测试必然变红**：迁移放在 namespace 之前，KI-4b 的 `stage='namespace'` 会变成 `stage='migration'`；设计又声明“既有测试零改动”。
2. **8 进程同 ID 幂等不可靠**：name/attempt 判定在 `BEGIN` 之外，存在“3a 查无行 → 步骤 6 看到别人刚提交的同名”窗口，TA-4 会偶发失败。
3. **可能静默丢写**：旧 `commitOrUnknown` 的“签名不变”没有写死“COMMIT 失败仍抛 `TXN_UNKNOWN`”；若共享 helper 返回 `{committed:false}` 而旧 wrapper 不抛，`archiveWrite`/`tx` 会把失败当成功。
4. **测试会绿着放行错误实现**：completed 幂等与事件校验顺序矛盾；unknown/corrupt 后“禁止盲目重放”没有尝试次数观测；TA-6/7 没有证明子进程真的被 kill；M6/M9/M10 变异会存活；TA-MIG-3 本身不可构造。

因此当前 SHA **不能作为 A 代码实现依据**。

---

## 二、必须修复的阻断项（合并两份报告）

### P0 / P1（阻断 A 代码）

| # | 等级 | 位置 | 问题 | 失败场景 / 影响 | 建议 |
|---|---|---|---|---|---|
| 1 | P1（架构） | 设计 `:86–94`；`kernel-init-contract.test.mjs:173` | `migrateArchiveId` 放在 namespace **之前**，且每次 open 无条件 `BEGIN IMMEDIATE` | KI-4b：外部进程持写锁时，初始化先卡在 migration，`stage` 变 `migration`，既有断言 `namespace` 必红；设计又要求既有测试零改动 | 把 migration 移到 namespace 之后（仍满足 schema 事务外、预算内）；或明确授权改 KI-4b 的 stage 断言。推荐前者 |
| 2 | P1（架构） | 设计 `:224–231`；`sqlite-kernel.mjs:166–173,291` | “旧 `commitOrUnknown` 签名不变”与“共享内部实现”未写死旧 wrapper 的失败必须仍抛 | 若共享 helper 在 COMMIT 失败时返回 `{committed:false}` 而旧 wrapper 不抛，`archiveWrite`/`tx` 会把回滚当成功；`archiveWrite` 还会留孤儿文件 | 旧 wrapper 保持原实现，或共享 helper + 旧 wrapper 显式抛 `TXN_UNKNOWN`；补一条旧 `tx`/`archiveWrite` 的 COMMIT 失败注入测试 |
| 3 | P1（架构） | 设计 `:226–228`、`:247`、`:251–254`、`:375–379` | poisoned 判据与收尾三处不一致：rollbackQuiet 失败一律 poison；poison 后不要求 close；`absent` 可重试与 poisoned 冲突 | TA-TXN-1（COMMIT 实际成功、注入层随后抛）：`ROLLBACK` 报 “no transaction is active” → 被判 poison，但测试要求返回成功；poison 连接仍可能持写锁；`rolledBack:false` + absent 重试会在脏连接上 `BEGIN` 报错 | 区分“no transaction（干净）”与“连接脏”；poison 时 best-effort close；`rolledBack:false` 一律不重试、直接 `TXN_UNKNOWN(reconcile)`；定义 poisoned 的可观测错误形状 |
| 4 | P1（架构） | 设计 `:164–167`、`:368` | name/attempt 判定在 `BEGIN` 之外；事务内只重查 ID，没有重查 name/重算 attempt | 8 进程同 ID：P2 看到无行，P1 在 P2 执行步骤 6 前提交；P2 步骤 6 看到同名 → `ARCHIVE_NAME_TAKEN` 而非 recovered，TA-4 flaky；不同 ID 同显式 name 并发漏检，抛原始 `UNIQUE archives.name`；legacy 占 name PK 却被排除 | 把步骤 5/6 整体移入 `BEGIN`、在 ID 二次确认之后执行；ID 命中优先于 name；legacy 必须参与 name 冲突检查 |
| 5 | P1（架构/测试） | 设计 `:388` | TA-MIG-3 “有索引无列（手工坏库）→ 明确失败可重开”不可满足 | 正常 SQL 不能构造“索引存在、列不存在”；SQLite 打开即 malformed，失败在 schema/contract 而非 migration；若索引名被别的列占用，`IF NOT EXISTS` 静默 no-op，唯一约束实际不存在 | 删除该子用例，或改成“有列无索引 → 补；索引存在但 `PRAGMA index_list/index_info` 不是 unique `(fp, archive_id)` → 确定性 `KERNEL_INIT_FAILED`” |
| 6 | P0（测试） | 设计 `:136`、`:160`、`:383` | completed 幂等与事件校验顺序矛盾：步骤 2 先校验 `events` 存在/属于 fp，步骤 3/4 才判定 completed；D 后热区已删 | TA-FP-4 若保留热区事件则通过但掩盖真实 post-D 场景；若删事件则设计预期无法成立；Q4 的“completed 不重算 hash”没有真实用例 | 步骤 2 只校验 ids 形状；事件存在/hash 校验放到“新建 attempt”路径，并在事务内重新 SELECT；completed 只按 `archive_items` 的 expected_count/ids_digest/行数/event_id 集合判定 |
| 7 | P0（测试） | 设计 `:375–379` | “禁止盲目重放”没有任何尝试次数观测 | 实现 unknown/corrupt 后盲目重放，最终仍可能只有 1 行，测试全绿 | 用 `_raw.exec` 包装计数 `BEGIN IMMEDIATE`/INSERT；断言 unknown/corrupt 恰 1 次、absent 首调 `TXN_UNKNOWN`+`reconcile='absent'`、重试恰 2 次；断言 `info.reconcile` |
| 8 | P1（测试） | 设计 `:274–280`、`:285–287` | TA-6/7 没有证明子进程真的被 kill | child 打印 PREPARED/MID 后自退 code 0，父 `kill()` 返回 true 也可能满足 DB 断言；未等 300–500ms 确认仍存活；未断言 exit 发生在 kill 后 | keepalive 在 prepare 前建立；PREPARED/MID 后等 300–500ms 断言 `exitCode===null` 且无 exit；`kill()` true；exit 后断言 `code===null`（Windows signal=SIGTERM）或 signal 非空；TA-7 child 打印 MID 后阻塞在 COMMIT 前（stdin/信号 hook） |
| 9 | P1（测试） | 设计 `:366–367`、`:160`、`:166`、`:263` | TA-2/3 的“失败零残留”会被 `close()` 隐式回滚掩盖 | 注入的缺失/重复/空/claim 多数在 BEGIN 前或第一条就失败；没有“部分 INSERT 后 ROLLBACK”的证明 | claim 冲突放到第 2+ 条（或测试 trigger 在第 2 条 ABORT）；失败后先在**同一连接**查 0 行/无 open transaction，再 close+reopen；补 `foreign_key_check`/`integrity_check`、events/archive_events/别的归档不变 |
| 10 | P1（测试） | 设计 `:407–411`；`:367`、`:383`、`:372`、`:386` | M6/M9/M10 变异会存活 | M6 completed 不查集合/ids_digest；M9 指纹去掉 `archive_id IS NOT NULL`；M10 幂等不比较 expected_count；现有用例都不会红 | 加 completed 负例（ids_digest/expected_count/event 集合）；加 legacy NULL + 有 ID 同指纹混合；加 raw expected_count/ids_digest 篡改 |
| 11 | P1（架构/测试） | 设计 `:256–259`、`:377–379`、`:389` | TXN/迁移注入与观测 seam 不存在 | `createSqliteKernel` 内部 `new DatabaseSync`，migration 在 `_raw` 暴露前跑；`reconcile` 未导出；poisoned 无公开标记；TA-TXN-3/4/5、TA-MIG-4 可能写不出来或只能 monkey-patch 原型 | 明确测试替身：测试进程 patch `DatabaseSync.prototype.exec`（finally 恢复）；或经用户批准导出 `reconcile`/test-only hook；定义 poisoned 形状 |
| 12 | P1（架构） | 设计 `:160`、`:167`；`store.mjs:507–528` | 事件存在/hash 在 `BEGIN` 前校验，事务内只重查 archives | 旧 `completeArchive` 在步骤 2 之后删热区事件；步骤 9 仍用之前抓取的 event 对象，提交出指向已删事件的 prepared 清单 | 事务内按 id 重新 SELECT 事件并算 hash（N≤20）；或明确写“A 不保证事件存活、D 负责处理” |
| 13 | P1（测试） | 设计 `:374`、`:133`、`:168` | TA-10 只造 1 个 failed 行；两个 failed attempt 时是否释放两个旧 name 的 items 未测；failed+prepared 共存排序未测 | 实现只释放最新/第一个 failed name，单 failed 用例不会红 | 造两个 failed 行各带 items → attempt=3、两旧行不变、两组 items 均 active=0；再测 prepared+failed |
| 14 | P1（测试） | 设计 `:390`、`:368–369` | TA-MIG-5 的“旧库”若用 `createSqliteKernel` 造会先被 A migrate；TA-4/5 barrier 未具体化 | 父预建/迁移时序、disjoint events、barrier 任一不对，测试会因错误原因红/绿 | 父用 frozen pre-A DDL + raw `DatabaseSync` 建旧库；TA-MIG-5 用 8 个 disjoint event 集；TA-4 父用 A schema 预建；明确 stdin/file barrier |
| 15 | P1（测试） | 设计 `:391`、`:141`、`:165` | legacy 行同名占全局 PK，但设计说“legacy 不参与”；只测同 fp、无并发 | 新 prepare 撞原始 `UNIQUE archives.name`；跨 fp 同名、legacy 同名、并发同名都可能漏 | legacy 同名 → `ARCHIVE_NAME_TAKEN`；跨 fp 同名；并发同名不同 ID → 1 成功 1 `ARCHIVE_NAME_TAKEN`（不能 raw UNIQUE） |
| 16 | P1（测试） | 设计 `:324–331` 与 `:258–259` | 设计要求“可注入 driver 包装”，但 §9.3 只允许新增 `archivePrepare`/迁移调用/`commitOrUnknownDetailed`；`createSqliteKernel` 无 driver/execHook | TA-TXN/TA-MIG-4/TA-7 注入没有落地方式，除非加生产 seam（与用户边界冲突） | 明确“测试进程 patch `_raw.exec`，finally 还原”的方案；不要偷偷加生产选项；若确需导出 reconcile，单独向用户申请 |

### P2（应在修订中处理）

| 等级 | 位置 | 问题 | 建议 |
|---|---|---|---|
| P2-1 | 设计 `:160`、`:167` | 事件校验在事务外，A 独立不炸，接线旧 `completeArchive` 后可能提交指向已删事件的清单 | 见上 #12；事务内重查 |
| P2-2 | 设计 `:140`、`:164` | recovered 行的 attempt 公式未写死：§2.4 说按已有行数派生，§3.2 新 attempt 用 count+1 | 写成 `recovered ? existing.attempt : count+1`；或从 name 后缀派生；否则 TA-4 可能红 |
| P2-3 | 设计 `:86–94`、`:322–332` | `migrateArchiveId` 调用点未定死：Kernel 序列 vs `ensureSchema`/`applyWritableContract` | 定死为 `createSqliteKernel` 内、schema 之后（namespace 前后按 #1 定）；声明 Adapter-only 库的保证边界 |
| P2-4 | 设计 `:109`、`:117`；`sqlite-kernel.mjs:38–48,134` | 迁移内抛 `KERNEL_INIT_FAILED` 会被 `initWithRetry` 再包一层，`causeCode` 变成 `KERNEL_INIT_FAILED` | 迁移抛原始 error 让 `initWithRetry` 包；或 `initFailure` 透传已有 `KERNEL_INIT_FAILED` |
| P2-5 | 设计 `:388–390` | 没有“旧 schema 库”的构造方案；A 后 `schema.sql` 已含 archive_id，用 `applyWritableContract` 造不出旧库 | 在测试里固定一份旧 schema DDL/fixture，与当轮 schema.sql 解耦 |
| P2-6 | 设计 `:153`、`:136–138` | 接口写 `status:'prepared'`，但 completed 幂等命中会返回 completed | 返回 `row.status` 并注明 |
| P2-7 | 设计 `:157–170` | `fromAt/toAt` 类型/枚举未定义 | 复用 `resolveEventAt` 合法集合并校验 |
| P2-8 | 设计 `:103` | `CREATE UNIQUE INDEX IF NOT EXISTS` 只按名字判断，同名索引存在但非 unique/列不对会静默接受 | 建后 `PRAGMA index_list/index_info` 校验 unique + `(fp, archive_id)` |
| P2-9 | 设计 `:73`；`schema.sql:118–136` | 新库列位置与旧库 `ALTER ADD COLUMN` 列序不同 | `archive_id` 放在 `CREATE TABLE` 末尾，与 ALTER 一致 |

### P3（文档/流程）

- `§11.4:421` 仍写“P0-5 TA-11”，矩阵无 TA-11；应改为 TA-MIG-1…5 或补别名。
- `:361` 的“真实子进程”清单漏了 TA-BUDGET-1（标“是”）。
- “8×N≤20”含糊，固定 N 并写入断言。
- 注入/临时目录/child 清理要 `finally` 还原；child 要有超时 kill。

---

## 三、架构审查摘要（`arch-a2`，BLOCK）

实际读过：设计全文 532 行；`schema.sql:84–158`；`init.mjs:1–121`；`sqlite-kernel.mjs:30–315`；`store.mjs:1–611` 分段；`hash.mjs:74–119`；`kernel-init-contract.test.mjs:1–338`；`kernel-init-child.mjs:1–40`；上一轮完整报告仅作线索。

结论：迁移事务主体可执行；旧库半迁移可回滚；8 进程首开在 `table_info` 位于事务内时闭合；A/B 边界没有把 `archiveWrite` 偷塞进 A。不能直接实现的是五个 P1：迁移顺序、旧 wrapper 抛错契约、poisoned 收尾、name/attempt 事务外、TA-MIG-3 不可满足。

架构师列出的“实现前必须定死的 5 个问题”：

1. migration 与 namespace 的顺序；busy 时 stage/causeCode 是什么。
2. 旧 `commitOrUnknown` 是否允许与 detailed 共享实现；若共享，COMMIT 失败必须仍抛 `TXN_UNKNOWN`，并补旧调用者注入测试。
3. poisoned 判据：rollbackQuiet 失败是否一律 poison；“no transaction is active”是否算干净；poison 是否 close；`rolledBack:false` + absent 是否允许重试。
4. name/attempt 判定是否整体移入 `BEGIN`、在 ID 二次确认后；legacy 是否参与 name 冲突检查。
5. 事务内是否重新 SELECT 事件并重算 hash；还是明确 A 不保证事件存活。

---

## 四、测试审查摘要（`test-a2`，CONDITIONAL）

覆盖矩阵（简表）：

| 范围 | 判定 | 主要缺口 |
|---|---|---|
| TA-1 | 有条件 | 未断言 item 集合==ids、fp、recovered/committed、两个根无文件、events 全行不变 |
| TA-2 | 有条件 | 多数错误在 BEGIN 前；未证明部分 INSERT 后 ROLLBACK；close 可掩盖 |
| TA-3 | 不合格 | expected_count 不能经 API 改变；completed 分支没测；M6/M10 存活 |
| TA-4 | 有条件 | barrier 未具体化；父预建/schema 未定；item 集合未断言；name 事务外导致 flaky |
| TA-5 | 有条件 | barrier、按各自 ID 查 0 行、eventId 未断言 |
| TA-6/7 | 不合格 | 未证明子进程真被 kill；自退 code 0 可满足；TA-7 未定义 COMMIT 前阻塞 |
| TA-8 | 有条件 | 未说明 legacy 行必须是 Adapter 式；不同 events 则 M9 测不到 |
| TA-9 | B | 用户已移 B，正确 |
| TA-10 | 有条件 | 只造 1 个 failed；两个 failed/共存排序未测 |
| TA-11 | 缺 | 性质由 TA-MIG-1…5 承接，追溯表仍写 TA-11 |
| TA-TXN-1 | 不合格 | 注入语义自相矛盾；无重放计数；poison/committed 优先级未定 |
| TA-TXN-2 | 不合格 | 未定义谁重试；未断言首调 `TXN_UNKNOWN`/reconcile absent；无计数 |
| TA-TXN-3 | 不合格 | Windows 上 writer 连接未关不能 unlink；无 reconcile seam；缺库不可构造 |
| TA-TXN-4 | 有条件 | corrupt 形状未定义；构造需 COMMIT 后删 item；无计数 |
| TA-TXN-5 | 不合格 | poisoned 形状未定义；新建 kernel 就能“通过”；旧连接可能持锁 |
| TA-FP-1/2/6 | 合格 | 可达；建议补返回形状 |
| TA-FP-3 | 有条件 | 未说 ids 必须与第一个归档不相交，否则 claim 冲突 |
| TA-FP-4 | 不合格 | 与 §3.2 步骤 2 冲突；D 后热区已删，先抛 `ARCHIVE_EVENT_MISSING`；保留事件则掩盖真实场景 |
| TA-FP-5 | 有条件 | 两行都有 ID 时，去掉 NULL 过滤仍 AMBIGUOUS；需混合 legacy NULL |
| TA-MIG-1 | 有条件 | 旧库 fixture 未指定；未断言旧行 archive_id NULL/不 backfill、guard body、全表快照 |
| TA-MIG-2 | 合格 | 可构造 |
| TA-MIG-3 | 不合格 | “有索引无列”不可构造；需改为有列无索引/重复值 |
| TA-MIG-4 | 有条件 | “重开成功”不能证明 ROLLBACK/close；需 raw 查无列/无索引、目录可 rename/delete |
| TA-MIG-5 | 有条件 | 旧库若用 A schema 造会先迁移；8 个 prepare 若同事件会 claim；barrier 未定 |
| TA-NAME-1 | 有条件 | 与“legacy 不参与”矛盾；只测同 fp、无并发 |
| TA-NAME-2/3 | 合格 | 可补反斜杠/`..` |
| TA-BUDGET-1 | 有条件 | stage 析取不精确；未断言 elapsed；holder ready 未定 |
| TA-GATE-1 | 有条件 | 只测并发，不测 gate 超时 |
| TA-LEGACY-1 | 有条件 | 只“记录”，未断言 legacy 行/claim 不变、新归档零写入、错误映射 |

测试审查的 P0：

- **P0-1 completed 幂等测不到真实 post-D 状态**，且与 §3.2 步骤 2 自相矛盾（TA-FP-4）。
- **P0-2 “禁止盲目重放”没有尝试次数观测**，unknown/corrupt 后重放仍可能全绿（TA-TXN-1…5）。

测试审查的 P1：TA-6/7 未证明真 kill；TA-2/3 close 掩盖回滚；M6/M9/M10 存活；TXN 注入不可构造；缺库不可构造；poisoned 形状未定义；TA-MIG-3 不可满足；TA-MIG-4 不能证明 close；TA-10 只造 1 个 failed；TA-MIG-5 旧库时序；legacy 同名；注入 seam 与 §9.3 冲突。

---

## 五、主协调合并判断

1. 两份报告不冲突，且互相补强：架构的 P1-1/P1-4/P1-5 与测试的 P0-1/P1-7/P1-10 指向同一批设计缺陷。
2. 当前 SHA **不具备 A 代码实现条件**；不能因为“方向对”就跳过。
3. 不建议把 P0/P1 降级为“实现时注意”；其中 #1、#2、#4、#6、#7 都会导致既有测试红、8 进程 flaky、静默丢写或测试假阳性。
4. A 代码仍未授权；B/C/D 不得启动；`schema.sql`/`init.mjs`/`sqlite-kernel.mjs` 的实现 diff 仍需单独审查。

**建议**：授权第二轮 docs-only 修订（只改 `A_ARCHIVE_STATE_MACHINE_PLAN.md`），修完产生新 SHA，重建两个 detached worktree，再做第三轮双审；通过后才讨论 A 代码授权。

---

## 六、第二轮修订必须写入设计的内容

1. **迁移顺序**：`migrateArchiveId` 放到 namespace 之后（推荐），并写清 busy 时 `stage`/`causeCode`；或明确授权改 KI-4b 的 stage 断言。
2. **旧 `commitOrUnknown`**：写死“COMMIT 失败仍抛 `TXN_UNKNOWN`”；共享 helper 时旧 wrapper 显式抛；补旧 `tx`/`archiveWrite` 注入测试。
3. **poisoned**：区分“no transaction”与脏连接；poison 时 close；`rolledBack:false` 不重试；定义可观测错误形状；TA-TXN-1 明确 kernel 是否仍可用。
4. **name/attempt**：步骤 5/6 移入 `BEGIN`，ID 二次确认后执行；ID 命中优先于 name；legacy 参与 name 冲突；recovered attempt 从命中行 name 后缀派生，新 attempt 用 count+1。
5. **completed 幂等**：步骤 2 只校验 ids 形状；completed 先按 items 集合判定；事件存在/hash 校验只用于新建 attempt，并在事务内重新 SELECT。
6. **TA-MIG-3**：删除“有索引无列”不可构造用例；改为“有列无索引补索引”“索引存在但 index_info 不匹配 → 明确失败”。
7. **重放观测**：TA-TXN 增加 `BEGIN IMMEDIATE`/INSERT 计数、`info.reconcile`、首调/重试次数断言；明确 absent 才重试一次。
8. **真 kill**：PREPARED/MID 后等 300–500ms 断言仍存活；kill 后断言 exit 来自 kill；TA-7 child 在 COMMIT 前阻塞。
9. **回滚证明**：TA-2/3 增加事务中段失败（第 2 条 claim/trigger），失败后同一连接查 0 行/无 open transaction，再 close+reopen。
10. **变异测试**：补 completed 负例、指纹 NULL 过滤、expected_count 篡改，确保 M6/M9/M10 会红。
11. **测试 seam**：明确 `_raw.exec` patch + finally 还原；或经用户批准导出 `reconcile`/test-only hook；不要偷偷加生产选项。
12. **旧库 fixture**：固定一份 pre-A schema DDL/fixture；TA-MIG-1/5 不能先用 A schema 建库。
13. **TA-10**：两个 failed attempt + prepared/failed 共存排序。
14. **legacy name**：legacy 同名/跨 fp/并发同名。
15. **P2**：`attempt` recovered 公式、migration 调用点、`KERNEL_INIT_FAILED` 二次包装、`status` 返回、fromAt/toAt 校验、索引 index_info 校验、列序。

---

## 七、需要用户/ChatGPT 裁决的事项

1. **是否授权第二轮 docs-only 修订**（推荐：授权；只改设计文档，不写代码）。
2. **迁移顺序**：推荐“migration 移到 namespace 之后”，保持既有 KI-4b 测试不变；备选是改 KI-4b 的 stage 断言（需要修改既有测试，需单独授权）。
3. **测试 seam**：是否允许为了 TA-TXN-3/4/5 导出 `reconcile` 或加 test-only hook？若不允许，需接受这些用例只能通过子进程/原型 patch 构造，设计要写清。
4. **A 代码**：继续冻结，直到第三轮双审通过并由用户明确授权。

---

## 附录：送审 SHA 与工作区

- `af6269471189d9619d31ae5e4934d8b7bd75f395`
- 架构 worktree：`C:\Users\123\Desktop\哔鱼\review-arch-a-af62694`
- 测试 worktree：`C:\Users\123\Desktop\哔鱼\review-test-a-af62694`
- 审查期间未修改仓库；两个 Agent 均只读。
