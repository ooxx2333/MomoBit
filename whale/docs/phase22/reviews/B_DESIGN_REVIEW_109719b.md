# B 阶段设计双审汇总（固定 SHA `109719b`）

## 0. 范围与结论

- 仓库：`ooxx2333/MomoBit`，分支 `impl/archive-state-machine-a`
- 被审设计：`whale/docs/phase22/B_ARCHIVE_FILES_PLAN.md`
- 固定 SHA：`109719bae97cca8f82f86f581f21aa237c64b9d5`
- 对照 A 代码：`274ebd3ab60b78d408f58c4e4fe89b1b90c50b0e`
- 审查者：独立架构审查 Agent、独立测试审查 Agent；各自 detached worktree，只读，未改仓库文件
- 状态：`git status --porcelain` 为空；HEAD 与远端均为 `109719b`

**综合结论：不批准按 v2 直接进入 B 实现。** 两个审查都判为 CONDITIONAL / 阻断状态机的关键歧义；不是“设计整体错误”，而是失败语义、范围边界和测试合同尚未闭合。需要一次 docs-only 修订（B v3），再交独立双审。

---

## 1. 两份报告的共识

1. **COMMIT UNKNOWN 没有被 B 的代码路径真正处理。** 测试 TB-34/35 是父进程手工调用 `reconcileArchiveFile`；`archiveWriteFile` 从未收到 `TXN_UNKNOWN`，也未走“COMMIT 抛错 → reconcile”。这条正好绕开 B 的核心难点。
2. **失败/冲突语义矩阵自相矛盾。** 同一 `archive_id`、同 path、文件不等价时，§4.2 判确定性 failed，§6.2/§7.2 要求 conflict 保留 prepared，§3.5 又禁止把本 attempt 发布/收养的文件 failed；实现者无法同时满足。
3. **TB-06/TB-41 的 ORPHAN 初始态不可达。** A 的 prepared 行本身拥有 `newRoot/path`；不存在“目标文件存在但无任何 DB 行”的状态（除非删掉 A 行，而那样会先报 `ARCHIVE_NOT_FOUND`）。A 行场景应为 `TARGET_EXISTS`/`PATH_CHANGED`；ORPHAN 只属于 legacy 无行场景。
4. **TB-11 要求 legacy 删热区 events、写 `archive_events`、直接 completed，越过 B 的 C/D 边界。** 与 B 自己的 §1.2/§1.3 和 A 已验收语义冲突；若不实现，TB-11 必挂。
5. **legacy 路径仍不闭合。** `archiveWrite` 的 completed/events 删除、显式 gate 与“文件写不持 gate”的矛盾、`.json` 名字处理、failed 行分支都未钉死。
6. **测试合同缺口大。** C3/C4（manifest/源事件）、C5（claim 归属）、C7（wire 规范化）、C9 负路径、C12（temp 清理失败）、跨 fp 同 path、repair 的 failed+active=1、inspect 字段矩阵、fallback partial、同 archive_id 并发均无真正断言；§10.3 不是 C1–C12 / CP1–CP11 追溯矩阵。
7. **deadline 预算不一致。** 单一 30000ms 与阶段上限之和（约 75s）矛盾；慢 fsync/verify 会把合法归档打成 timeout/TXN_UNKNOWN。

## 2. 两份报告的关键增量

### 架构审查新增的 P0

- **同一 `archive_id` 并发 + fallback 直写 final**：P1 正在 O_EXCL 写 final（未完成），P2 看到不完整文件，按 §4.2 判 `TARGET_EXISTS`，`markPreparedFailed` 因“本 attempt 未发布”而通过，把共享 prepared 行置 failed；P1 写完后 changes=0，完整文件成孤儿。
- **修复方向**：`markPreparedFailed` 必须以 `archive_id` 归属和“final 是否已存在”为硬条件；同一 `archive_id` 的 final 无论完整/部分/损坏，一律不得 failed，只能 conflict/保留 prepared。失败只给“不同 owner 且无本行 final”。

### 架构审查新增的 P1

- `archiveRead` 把 prepared 改成 `ARCHIVE_NOT_READY`，与 A-05“archiveRead 保持不变”冲突；要么用户批准 A-05 修订并同步 A 文档/测试，要么新增 B 专用读取 API。
- `archive_items` 只存 `event_hash` 不存 payload，events 在 prepare 后仍可 UPDATE；B 无法重建 prepared 快照，会永久失败或误 failed。需要 A 侧快照/触发器，或 B 以 `archive_items` 为唯一事实源并检测变化。
- `newWire`/`legacyWire` 的 `version` 判别自相矛盾：同一 `{version:1,events}` 可被解释为 legacy 可收养、orphan、foreign 三种。
- repair 的 T3 未调用 `assertNoForeignTarget`；跨 fp 同 path 可把同一文件收养给两个 `archive_id`。
- temp 名不含 `archive_id/attempt`，repair 可能删活跃写者的 temp。
- 全局 30000ms 与阶段预算之和矛盾；`meta.archiveDir` 从 `archives/` 改 `archive/` 是 A 公共 meta 的 breaking change。

### 测试审查新增的 P0/P1

- TB-06/TB-41 ORPHAN 不可达、预期码与 §3.4 冲突。
- TB-11 legacy 越界。
- TB-20 对 prepared 期望 `MISSING`，与 §3.7/TB-21 的 `NOT_READY` 冲突。
- TB-36/TB-40 的故障注入 hook 不可执行；`createSqliteKernel(opts)` 没有 `hooks` 参数，child 无法传入。
- TB-17/35/43 的 child CLI 参数不足；`reconcileFailedArchive` 未导出，测试无法调用。
- TB-24/09/12 用 B 自己的 `newWire/legacyWire` 造“合法/旧文件”，自证；需独立 golden bytes。
- TB-34 的 “无 temp” 与 CP7“after-commit 可能残留 temp”冲突。
- TB-15 把“可被新归档 claim”当期望，可能固化跨阶段重复归档。

## 3. 需要 v3 先裁决的设计问题

| # | 问题 | 建议 |
|---|---|---|
| D1 | 同 `archive_id` 的 final 已存在（完整/部分/损坏）时如何处置 | 一律不 failed；保留 prepared + conflict/VERIFY_FAILED；失败仅给不同 owner/无本行 final |
| D2 | `archiveRead` 是否改 A-05 | 优先保留 A-05；新增 B 专用 `archiveReadFile`。若必须改，需用户/ChatGPT 明确批准并同步 A 测试 |
| D3 | legacy `archiveWrite` 的边界 | 只到 `file_written`；若必须保留 completed/events 删除，需 C/D 负责人书面例外并单独列兼容开关 |
| D4 | events 在 prepare 后可变的防线 | A 侧快照 payload 或 active claim 期间禁 UPDATE（schema 变更，需 A 负责人批准）；B 不得只假设 |
| D5 | `newWire` vs `legacyWire` 判别 | 顶层加显式 `wire`/`producer` 字段；不再用 `version` 猜 |
| D6 | 失败决策表 | 输出“同/不同 archive_id × 完整/部分/foreign/无行”二维表，替换现有分散条款 |
| D7 | repair 跨 fp 同 path | T3 前调用 `assertNoForeignTarget`，扫描全表 |
| D8 | deadline | 全局预算 ≥ 阶段上限之和，或 A/B/C 独立 deadline；fsync/verify 不计 DB 预算 |
| D9 | temp 所有权 | 名字带 archive_id/attempt，或 repair 不删活跃 temp |

## 4. 测试合同需要补的硬项

- 真实 `COMMIT UNKNOWN`：让 `archiveWriteFile` 自己走 reconcile；三态 committed/absent/mismatch/unavailable 全覆盖，禁止父进程手工调 reconcile 代替。
- 同 archive_id 并发 + fallback partial：两进程 barrier，断言只有一个文件、一个终态，失败者无残留行/claim。
- C3/C4/C5/C7/C9/C12：manifest 数量/重复/null hash、源事件缺失/改写、claim 被抢、wire 不可规范化、发布后校验失败、temp 清理失败。
- 跨 fp 同 path；repair 的 failed+active=1 释放；inspect 的 `targetKind/tempFiles/digestMatch` 全字段矩阵。
- 独立 golden bytes 校验 newWire/legacyWire；不得用实现生成“合法文件”。
- kill 测试强制 `ready` 文件 + `exitCode===null` + hook 标志；TB-34 允许 temp 残留。
- 把 §10.3 重写成 C1–C12 × TB 与 CP1–CP11 × TB 两张矩阵。

## 5. 放行条件

- **P0**：D1（失败/冲突矩阵）、D4（events 不可变）、D5（wire 判别）必须先裁决；D2/D3 需用户明确范围决定。
- **P1**：D7/D8/D9 与测试合同补项在实现前落地；否则“全绿”不能证明 crash/COMMIT-unknown 性质。
- 当前**不启动 B 代码**；A 代码保持 `274ebd3` 不变；C/D、push/main/生产均未动。

## 6. 仓库状态

- `HEAD=109719b`；`origin/impl/archive-state-machine-a=109719b`；工作区干净。
- 本文档为新增汇总，未提交、未 push；如需纳入 Git，由用户确认后单独 docs commit。
