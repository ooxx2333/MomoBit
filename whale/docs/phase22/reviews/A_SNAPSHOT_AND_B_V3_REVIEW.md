# A 快照扩展 + B v3 设计四路独立审查汇总

## 0. 固定审查对象

| 文档 | 固定 SHA | 行数 | 审查 |
|---|---|---|---|
| `whale/docs/phase22/A_ARCHIVE_SNAPSHOT_PLAN.md` | `4a61f7070be2c2ebf0c1fe716fc0bb6d9c0d3336` | 720 | 架构、测试各一名独立 Agent |
| `whale/docs/phase22/B_ARCHIVE_FILES_PLAN.md`（v3） | `fc0e4ec258787691c8650baeb1d2eb3ac13eb21e` | 1281 | 架构、测试各一名独立 Agent |

- 四个审查都在 detached worktree 中进行，只读；`git status --porcelain` 为空。
- 对照 A 代码：`274ebd3`；B v2 基线：`109719b`。
- 本文件只汇总，不改设计、不改代码。

## 1. 四个结论

| 审查 | 结论 | 核心判断 |
|---|---|---|
| A 快照 · 架构 | **有条件通过**（无 P0；5 个 P1，其中 3 个阻断 B） | “prepare 提交后的新行”确实不再依赖 events；但 `active` 过滤、历史 completed、prepared 无文件僵尸、repair 误 failed 四个缺口必须补 |
| A 快照 · 测试 | **有条件通过；若 §9 当验收证据则阻断** | §9 只证明了 `archiveReadFile` 在单条 events 变更后仍返回快照；B 契约、COMMIT unknown、迁移回滚、旧 fixture、变异测试均缺 |
| B v3 · 架构 | **阻断** | 方向正确，但 fallback partial 永久卡死、prepared 缺快照无放弃路径、`markPreparedFailed` 条件与 §3.4/§3.5 冲突 |
| B v3 · 测试 | **阻断** | §10 有 4 个 P0：hook 契约无语义、fallback 无注入、TB-49/50 不可执行、TB-47 与 C10 条件不一致；矩阵 5 处虚标 |

**综合：A 快照设计可作为“有条件通过”的候选，但测试合同不足以验收；B v3 当前不能进入实现。两个固定 SHA 都应先修订，再重新双审。**

## 2. A 快照设计的关键问题

### 2.1 架构审查（4a61f70）

- **P1-1（阻断 B）**：`A_ARCHIVE_SNAPSHOT_PLAN.md:349` 用 `archive_items` 做集合校验，但没有规定 `active` 过滤。现有 `sqlite-kernel.mjs:437-438` 对非 completed 过滤 `active=1`，而 `store.mjs:524` 在 completed 时把所有 items 置 `active=0`；照现有 idiom 实现会在 completed 状态读到空集合，报 `ARCHIVE_SNAPSHOT_METADATA_MISMATCH`。必须钉死“全量行，不过滤 active”，并补 completed 用例。
- **P1-2（阻断 B/D）**：历史 completed 归档不自动回填快照，`archiveReadFile` 永久 `SNAPSHOT_MISSING`；B 又被禁止读 events，等于历史归档无法走 B 的 wire 路径。必须裁决“文件回填”或“明确 fileFallbackAvailable”，不能只写“本期不回填”。
- **P1-3（阻断 B）**：`prepared + snapshot + 无文件` 被 §7.2 定为“不动作”，而 B 要删除 `store.mjs:537-544` 的 prepared 无文件删除分支；此后该行永久 prepared、`archive_items.active=1` 永久占用 claim，同 fp 后续归档会被 `ARCHIVE_EVENT_CLAIMED` 卡住。必须有替代 GC/放弃路径。
- **P1-4（阻断 B）**：§6.2 禁止把冲突 prepared 标 failed，但 `store.mjs:567-580` 的 repair catch 会把 prepared/file_written/indexed 一律标 failed；两个终局（误 failed 或永久卡死）都没被选。B 必须按 error code 分类，并给僵尸行唯一出口。
- **P1-5**：快照不可变（只拦 UPDATE、无 DELETE/重建 API），构建器 bug 或 BLOB 损坏会永久不可读；建议写入前内存自检，或明确接受并写 runbook。
- P2：`MIGRATION_REQUIRED` 不可达（kernel 无 readOnly）；`archiveReadFile` 未要求 gate/poison；只读库缺表不被 `assertReadableContract` 发现；legacy `archiveWrite` 的 `event_hash` 不是 `eventHash`；快照与文件双权威；快照体量无界。

### 2.2 测试审查（4a61f70）

- **P0-1**：S-06/S-07 初始态自相矛盾（已 prepared+snapshot 又要求执行 prepare/snapshot INSERT）；没有 child READY/exit 断言；kill 前后断言不可执行。
- **P0-2**：把“COMMIT 已执行后杀进程”当成 `TXN_UNKNOWN` 是事实错误；杀进程不会让本进程返回 unknown；§5.3 的 unknown 分支无测试。
- **P0-3**：核心命题“prepared 后不依赖 events”只测了 A 的 `archiveReadFile` 单条变更；没有测同 archiveId 重试 recovered、全删 events、B 消费；S-04 的“B wire 一致”没有 B 调用/基线/字节比较。
- **P0-4**：B v3 的 C4 仍逐条读 `events`，与 A §7.3 “B 只读快照”冲突；S-19 只代理 A 的 SQL，无法发现 B 读 events。
- **P0-5**：§4.3 有 11 步校验，§9 只测 digest 与 expected_count；缺 bytes 长度、JSON/结构、name/fp、count、idsDigest、单事件 hash、order、items 完整性。
- **P0-6**：只读 kernel 不存在（S-09/S-24 不可执行）；S-18 的 `stage='migration'` 可能先被 `schema.sql` trigger 打成 contract；“连接关闭”不可观测。
- **P0-7**：旧 prepared/旧文件 fixture 未定义，易用当前实现造“旧数据”自证；必须冻结旧 DDL/旧字节。
- **P0-8**：无变异测试/负向控制。
- **P0-9**：failed/indexed/completed 的 `archiveReadFile`、同 id 多行、深拷贝、FK、重复 INSERT 触发器、CHECK 约束均未覆盖。

## 3. B v3 的关键问题

### 3.1 架构审查（fc0e4ec）

- **P0-1**：无 hardlink 的 fallback 直接 `O_EXCL` 写 final；写到一半崩溃留下 partial final，row 仍 prepared；重试/repair 都只能 conflict，Q5 又没有放弃命令；`active=1` 让该批 event 永久不可再归档。需要 intent 记录/可证明归属，或明确 operator 放弃。
- **P0-2**：prepared 缺快照/快照冲突没有放弃路径；旧库升级和 events 被改都会永久 prepared + active claim；A Q2/B Q5 都把“放弃命令”推给对方，实际无人实现。
- **P0-3**：`markPreparedFailed` 条件与 §3.4/§2.4/§3.5 冲突：
  - 路径非法（保留名/超长/目标非普通）应 failed，但条件 4 要求“不同 owner”才允许 failed；
  - 同 archive_id 的 final 在别的 path 时，条件 3 只看目标 path，可能误 failed，违反 D1。
  - 建议：条件改为“本 owner 任意 path 有 final → 禁止 failed”，并给路径非法显式白名单。
- **P1-1**：legacy `archiveWrite` 新 `file_written` 行没有 C/D 归属；`archive_items.active=1` 与热区 events 永久滞留；现有 `kernel-init-contract.test.mjs:192-203` 期望 completed/第二次 UNIQUE、`kernel-sqlite.test.mjs:67` 解构 `file,digest`，都会回归。
- **P1-2**：`assertNoForeignTarget` 的“纯 failed 死行”未定义（failed+active=1 算不算）。
- **P1-3**：fallback 在阶段 B 先写 final，`assertNoForeignTarget` 在阶段 C 才检查，跨 fp 可能误 failed 先检查者。
- **P1-4**：预算表不一致（FS-total 45000 vs 组件 35000；DB-total 20000 不含 publish 5000+verify 10000）；publish/verify 在 `BEGIN IMMEDIATE` 内，慢 verify 拖住写者，`busy_timeout=5000` 会 busy。D8 未真正解决。
- **P1-5**：C1 读 prepared 后释放 gate，另一 attempt 推进到 file_written，C4 的 status 匹配会报 `BAD_STATUS` 而非幂等。
- **P1-6**：`archiveReadFile({archiveId})` 在同 id 有 failed+prepared 两行时选择未定义。
- **P1-7**：BWire 头没有 `archiveId/owner`，跨 fp 崩溃后文件归属只能靠 DB 行。
- **P1-8**：A 上线后旧 `repairArchives` 仍会删除 prepared 无文件行，B 的白名单没有代码门禁。
- D1/D3/D4/D6/D7/D8 为“部分”或“未解决”；D2/D5/D9 基本解决。

### 3.2 测试审查（fc0e4ec）

- **P0-1**：testHooks 只有名字，没有签名/参数/抛错/继续语义；TB-29–33 对 `after-commit` 有四种互斥解释，C11 组无法执行。
- **P0-2**：TB-39 的 fallback 无注入手段（NTFS 上 `link` 恒可用，无 `forceFallback/noLink` hook）。
- **P0-3a**：TB-49 是空测试；repair 默认不删 temp，且 `archiveCleanupStaleTemps` 不在 §9.2 API。
- **P0-3b**：TB-50 的 cleanup 失败点不存在，且与“final 永不删”冲突。
- **P0-4**：TB-47 断言的 T3 条件（`active=1 AND archive_id=我`）与 §3.2 C10（`status='prepared' AND digest IS NULL`）不一致；按 C10 实现 TB-47 必挂。
- **P1**：矩阵 C1/C2/C7/C9/C10 五处“缺口：无”虚标；kill 语义 `exitCode===null` 在 Windows TerminateProcess 下不成立；child 无 hook 标志文件；TB-35 的 failed 事务 commit hook 归属不明；A 快照前置未写成 B 开工 gate。
- **覆盖**：C1–C12/CP1–CP11 骨架成立，但多处不可执行/不可判；需补 TB-01 系列负路径、fallback partial、跨 fp、snapshot 缺失/损坏、`archiveReadFile` 契约。

## 4. 跨文档冲突（必须由 ChatGPT/用户裁决）

1. **A 的 `archiveReadFile` 是否走 gate**：A 契约未写，B 声称共享 gate；需统一，避免 B 在阶段 C 内调用时嵌套事务。
2. **A 的 completed 历史归档**：永久无快照 vs 文件回填；B 禁止读 events，必须二选一。
3. **legacy `archiveWrite` 的新 `file_written` 行归谁**：A 状态机说 legacy 不属于 B/C/D；B 又只到 file_written，C/D 未确认；这会让 active claim 和热区 events 永久滞留。
4. **BWire 是否带 archiveId/owner**：决定跨 fp 崩溃后的文件归属。
5. **fallback partial 的恢复/放弃**：Q5/Q7 不能同时“接受 partial”且“无放弃命令”。
6. **旧 repair 的迁移门禁**：A 仅“冻结行为”，没有代码检查；B 白名单上线前必须禁止旧 repair。
7. **`meta().archiveDir` 从旧根改新根**：是 A 公共 meta 的 breaking change，需兼容字段/迁移说明。

## 5. 建议

- **不启动 B 实现**；A 快照设计先补 P1-1～P1-4，B v3 先补 P0-1～P0-3 与测试 P0-1～P0-4。
- A 快照可先修订为 A v2，B v3 依赖它；两者分别 commit、分别重新双审，再交 ChatGPT。
- 若 ChatGPT 希望先看“当前固定 SHA + 审查结论”，本文件即为交付；不建议在审查结论未闭合前写任何 `.mjs/.sql`。

## 6. 仓库状态

- A 设计 SHA：`4a61f70`；B v3 SHA：`fc0e4ec`。
- 分支 `impl/archive-state-machine-a`；汇总文件提交并推送到该分支；`main` 未动。
- A 代码 `274ebd3` 未改；B/C/D 未实现；main、生产、桃桃未动。
