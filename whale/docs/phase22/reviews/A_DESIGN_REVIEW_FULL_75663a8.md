# A 阶段设计第三轮双审完整报告（绑定 75663a8）

> 审查对象：`75663a877b690f3d3bd7c2a5770f2eb1918d4fd7`，`whale/docs/phase22/A_ARCHIVE_STATE_MACHINE_PLAN.md` 587 行。
> 审查方式：两个独立 detached worktree（`review-arch-75663a8` / `review-test-75663a8`），两个独立只读 Agent 各自读源码与测试；未修改仓库、未执行 git 写操作。
> 上游：`A_DESIGN_REVIEW_FULL_af62694.md`（`0cc0d9c`）；用户授权第二轮 docs-only 修订并重新双审；A 代码实现仍冻结。

## 一、总裁决

- **架构审查：CONDITIONAL**。上一轮 5 条阻断项（迁移顺序、旧 `commitOrUnknown` 抛错契约、poisoned 收尾、name/attempt 事务外、TA-MIG-3 不可满足）全部关闭；无 P0，但有 2 条 P1（TA-2 错误码、poisoned 无对账/恢复路径）和 4 条 P2 需实现前闭合。
- **测试审查：BLOCK**。completed 幂等（上轮 P0-1）已真关闭；但重放观测（上轮 P0-2）仍有 2 条 P0：`corrupt` 经公共 API 不可达、`INSERT INTO archives` 计数用 `_raw.exec` patch 抓不到；另有 4 条 P1（unknown 不可构造、TA-2 错误码、M3/M4/M11 映射错误、TA-MIG-4 patch 误伤其他索引）。
- **合并结论：不批准 A 代码实现。** 设计方向与主体结构可保留；需要一次短 docs-only 修订（R-A4）闭合下列问题，再做第四轮双审。

## 二、上轮问题核销

### 2.1 架构侧

| 上轮项 | 状态 | 依据 |
|---|---|---|
| P1-1 迁移在 namespace 之前致 KI-4b 红 | 已关闭 | §0-1/§2.3；`migrateArchiveId` 在 namespace 之后；KI-4b 实跑绿 |
| P1-2 旧 `commitOrUnknown` 抛错契约 | 已关闭 | §5.1；旧实现原样保留、COMMIT 失败无条件抛 `TXN_UNKNOWN`；`sqlite-kernel.mjs:166-173` 一致 |
| P1-3 poisoned 判据三处不一致 | 已关闭 | §5.1 统一 `{committed,rolledBack,poisoned}`；`rollbackOutcome` 只认 `/no transaction is active/i` |
| P1-4 name/attempt 在 BEGIN 外 | 已关闭 | §3.2 步骤 3–7 全在事务内；ID 二次确认在步骤 4；legacy 参与 name 全表检查 |
| P1-5 TA-MIG-3 不可满足 | 已关闭 | §11.2 改为有列无索引/索引定义不符；三档均可构造 |
| P1-6 completed 幂等与事件校验矛盾 | 已关闭 | §2.4 只比 items 全行集合、不读 events；TA-FP-4 |
| P1-7 禁止盲目重放无观测 | 已关闭（设计）/ 测试有洞 | §5.4 + TA-TXN-6；但 INSERT 计数 seam 错，见 P0-B |
| P1-8 TA-6/7 未证明真 kill | 部分关闭 | §7 TA-6 已可执行；TA-7 的“COMMIT 前停点”未写机制（P2-M） |
| P1-9 TA-2/3 close 掩盖回滚 | 已关闭 | §6；TA-2 先同连接 `BEGIN IMMEDIATE` 再 close+reopen |
| P1-10 M6/M9/M10 变异存活 | 部分关闭 | M6/M9/M13 已映射；M3/M4/M11 映射错误（P1-E） |
| P1-11 TXN/迁移注入 seam | 已关闭（设计） | §5.4；但 INSERT 计数仍错（P0-B） |
| P1-12 事件 hash 在 BEGIN 前校验 | 已关闭 | §3.2 步骤 7 事务内重 SELECT |
| P1-13 TA-10 只造 1 个 failed | 已关闭 | §11.2 TA-10 两个 failed + prepared 共存 |
| P1-14 TA-MIG-5 旧库时序 | 已关闭 | frozen pre-A DDL fixture |
| P1-15 legacy 同名/跨 fp | 已关闭 | §2.4 name 全表查、不限 fp、不加 `archive_id IS NOT NULL` |
| P1-16 注入 seam 与 §9.3 冲突 | 部分关闭 | 测试文件边界成立；但 `KERNEL_POISONED` 仍与 §9.3 冲突（P2-J） |
| P2-1…P2-9 | 8 关闭 / 1 部分 | P2-9 列序问题见 P2-H |

### 2.2 测试侧

| 上轮项 | 状态 | 依据 |
|---|---|---|
| P0-1 completed 幂等测不到真实 post-D | 已关闭 | TA-FP-4（items active=0、events 已删）；M6/M13 可红 |
| P0-2 无重放计数 | **未关闭** | BEGIN 计数可观测；INSERT 计数用 `_raw.exec` patch 抓不到（P0-B）；unknown/corrupt 不可达（P0-A） |
| P1-2 旧 commitOrUnknown 仍抛 | 已关闭 | TA-TXN-OLD-1 |
| P1-3 poisoned 三处一致 | 已关闭 | §5.1；TA-TXN-5 |
| P1-4 name/attempt 在事务内 | 已关闭 | TA-NAME-4 |
| P1-6 TA-MIG-3 不可构造 | 已关闭 | 三档实测可构造 |
| P1-8 未证明真 kill | 部分 | TA-6 成立；TA-7 停点未写 |
| P1-9 回滚证明 | 部分 | TA-2 回滚证明够；错误码无（P1-C） |
| P1-10 变异存活 | **未关闭** | M3 不可杀、M4/M11 映射错（P1-E） |
| P1-11 seam 与 §9.3 冲突 | 已关闭 | §5.4；既有测试零改动 |
| P1-12 事件校验在事务内 | 设计关闭 / 测试有洞 | hash 不符分支零用例（P2-N） |
| P1-13 TA-10 只造 1 个 failed | 已关闭 | 两 failed + prepared |
| P1-14 legacy 同名 | 已关闭 | TA-NAME-1 |
| P1-15 legacy 参与 name | 已关闭 | §2.4 |

## 三、本轮问题表

### P0（阻断）

| 编号 | 位置 | 问题 | 具体失败场景 | 修复建议 |
|---|---|---|---|---|
| P0-A | `A_..PLAN.md:414`、`:416`、§5.2 `:277` | `corrupt` 经公共 API 不可达：同一 ID 在步骤 4 就返回 `ARCHIVE_ID_CONFLICT`，走不到 `commitOrUnknownDetailed`；`reconcile` 不导出、无 seam | TA-TXN-4 永远拿 `ARCHIVE_ID_CONFLICT`，不是目标 `TXN_UNKNOWN(corrupt)`；TA-TXN-6 的 corrupt 计数无法执行 | 二选一：① 不导出 `reconcile`，在 TA-TXN-4 明确“patch COMMIT 先真提交、再删 1 条 item、再抛错”，让同一 `commitOrUnknownDetailed` 对账到 corrupt；② 用户批准导出 `reconcile`，直接单测。不能两者都不做 |
| P0-B | `:416` + §5.4 `:291-292` | `INSERT INTO archives` 走 `db.prepare().run()`，`_raw.exec` patch 抓不到 | “0 次重放 INSERT”恒为 0，是假阳性；TA-TXN-6 的计数不成立 | 用 DB trigger 计数到测试表，或 patch `_raw.prepare` 代理 `run`；先证明未 patch 时计数 ≥1（正控） |

### P1（阻断 A 实现）

| 编号 | 位置 | 问题 | 修复建议 |
|---|---|---|---|
| P1-C | `:193`、`:195-209`、`:402` | TA-2 中段 trigger `RAISE(ABORT)` 的错误无业务码；设计又禁止原始 SQLite 错误逃逸 | 增加 `ARCHIVE_TX_FAILED`（`causeCode` 保留原 errcode/message），TA-2 断言该码；或明确包装规则 |
| P1-D | `:413`、`:265-266` | TA-TXN-3 的“对账库文件缺失”在 Windows 上不可构造（writer 持句柄时 unlink=EBUSY/rmdir=EPERM）；“无表”补丁未写 | 只保留“缺表→unknown”并写清：patch COMMIT 先真提交、再 `DROP TABLE archives`、再抛错；或给 reconcile 注入 opener（需用户批准） |
| P1-E | `:444-452`、`:509` | M3 `INSERT OR REPLACE` 的 claim 冲突在步骤 7 预查就拒绝，步骤 9 永不撞唯一索引；M4 应指 TA-1 的 hash 存值断言，不是 TA-2；M11 应指 TA-NAME-4，不是 TA-4（同 ID 走幂等） | 修正变异→用例映射；M3 改为可被 TA-2（同 ID 重复插入/REPLACE 改 hash）或删除并说明不可达 |
| P1-F | `:427` | TA-MIG-4 的 prototype patch 若按 `CREATE UNIQUE INDEX` 泛匹配，会先打中 `schema.sql` 的 `ux_events_dedupe` 等，在 `stage='contract'` 失败 | 明确只匹配索引名 `ux_archives_fp_archive_id`；schema.sql 不含该名 |
| P1-G | `:254-258`、`:281-285` | poisoned 分支无对账：`info.reconcile` 未定义；`rolledBack:false` 又不能重试 → 已提交但 ROLLBACK 抛 IO 的归档永久悬空 | close 后补一次只读 reconcile，把 committed/absent/unknown 写进 `info`；或明文“poisoned → 新 kernel 用 `info.archiveId` 重调，属安全重试，不计入 §5.3 预算” |

### P2（实现前/TA 跑绿前）

| 编号 | 位置 | 问题 | 修复建议 |
|---|---|---|---|
| P2-H | `:77` | 说 `archive_id` 放 `error` 之后，但 `error` 后还有 `created_at/updated_at/completed_at`；ALTER 只能追加到最末 | 改为“追加在 `completed_at` 之后（`schema.sql:133` 后）”；新库/旧库列序一致 |
| P2-I | `:126`、TA-MIG-3b `:426` | `assertIndexShape` 用 `sqlite_master.sql` 子串：过松（后加 `AND 1=0` 仍过）、过严（等价写法被拒） | 保留结构校验，加行为探针：SAVEPOINT 内插两条同 `(fp,archive_id)` prepared，第二条必须被 UNIQUE 拒；文本匹配降为辅助 |
| P2-J | `:258` vs `:363/:367` | `KERNEL_POISONED` 要求“任何方法”都抛，但 §9.3 明写 A 不改 `archiveWrite/archiveRead/meta` | 二选一：允许 7 个公开方法入口各加一行 `assertNotPoisoned()` 并改 §9.3 措辞；或把 `KERNEL_POISONED` 限定 `archivePrepare` |
| P2-K | TA-TXN-2 `:412` | 未写“重试传 `info.archiveId`” | 加断言：重试同一 ID，最终 1 行、attempt=1、总 BEGIN=2 |
| P2-L | TA-8 `:408` vs TA-FP-5 `:422` | legacy 行形状矛盾：TA-8 说 `ids_digest=NULL`，TA-FP-5 依赖非 NULL | 拆两种 fixture：Adapter 旧行（有 digest）与 kernel `archiveWrite` 行（NULL） |
| P2-M | TA-7 `:407` | “COMMIT 前”停点无机制，按字面只能 sleep 成 TA-6 复制品 | 写明子进程 patch `_raw.exec` 拦 COMMIT 后打印 MID 并阻塞；这是子进程侧注入，非生产 seam |
| P2-N | `:200`、TA-1 | `ARCHIVE_HASH_MISMATCH` 无用例 | TA-1 加：raw 改一行 `events.hash` → 期望该码、零残留、不重试 |

### P3（清理）

- TA-1b：raw name 要写完整 `arc-<8hex>-<16hex>-a7`，否则 `parseNameSuffix` 返回 null。
- TA-4：“8 个 name 全等”恒真；M11 由 TA-NAME-4 杀。
- TA-MIG-2：“第二次 0 变更”需 `PRAGMA schema_version` 或 patch 计数观测。
- `archiveId` 入口 `String()` 规范化并校验 `arcid-` 前缀，避免 number/对象误判新 ID。
- `:289` 仍写“待验证 exec 可 patch”，与附录 `:566` 实测矛盾；删“待验证”。
- 迁移竞态证据“未在本轮复跑”，结论应只依赖 `BEGIN IMMEDIATE` 串行化。
- `ARCHIVE_EVENT_INVALID` 实际不可达（`at` 非有限数字由 `resolveEventHash`/event 读取先抛），需确认是否保留。

## 四、用户需裁决的两点

1. **`reconcile` 是否导出用于测试？**
   - 推荐：**不导出**。在 TA-TXN-4 写清“patch COMMIT 先提交、再删 item、再抛错”，同一 detailed 路径即可对账到 corrupt；避免扩大生产 API。
   - 若审查坚持直接单测，再单独批准导出或 test-only seam。

2. **`KERNEL_POISONED` 覆盖范围？**
   - 推荐：**所有公开方法入口**加一行 guard（含 `tx/lock/checkpoint/archiveWrite/archiveRead/meta`），并在 §9.3 把这项列为允许的入口 guard；理由是 poisoned 连接上任何调用都不该静默复用。
   - 替代：只让 `archivePrepare` 抛 `KERNEL_POISONED`，其他方法保持原始错误；边界更窄但可观测性差。

## 五、修订顺序建议（R-A4，仅文档）

1. 先定 P0-A/P0-B 的测试 seam 与计数方案（决定是否导出 reconcile）。
2. 再修 P1-C…P1-G（错误码、unknown、变异映射、MIG-4 匹配、poisoned 对账）。
3. 再修 P2-H…P2-N 与 P3。
4. 更新 TA 矩阵、变异表、§14 待裁决；保持 A 代码冻结。

## 六、结论

- `75663a8` 比 `af62694` 明显更接近可实现；架构主体（迁移、事务、幂等、completed、A/B 边界）已通过。
- 但测试证据仍有 2 个 P0 假阳性/不可达，不能据此批准 A 代码。
- 建议用户授权一次短 docs-only 修订（R-A4），修订后第四轮双审；A 代码继续冻结。
- 本报告绑定 `75663a8`；两位审查 Agent 均未修改仓库文件。
