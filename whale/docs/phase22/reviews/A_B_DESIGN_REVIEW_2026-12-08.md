# A/B 设计第四轮独立审查汇总

- 日期：2026-12-08
- 分支：`impl/archive-state-machine-a`
- A 设计固定 SHA：`ac15dd01afdd50242aaf3d906b36d7e061a511eb`
- B 设计固定 SHA：`925f9cf50fb5e3ef3637949a885b7c19cc35487a`
- 审查方式：四个独立 detached worktree，四名只读审查 Agent；互不共享结论。
- 审查范围：只读设计、现有代码、现有测试；未修改代码，未运行会改仓库的命令，未开始 A/B 实现。
- 文档实际行数（LF）：`A_ARCHIVE_SNAPSHOT_PLAN.md` 896 行；`B_ARCHIVE_FILES_PLAN.md` 1468 行。设计交付消息中的“582/848 行”是错误汇报，本报告及所有行号以实际文件为准。
- 当前仓库：HEAD `925f9cf`，工作区干净，远端同 SHA。审查后未改动仓库。

## 0. 总裁决

| 审查 | 结论 | P0 | P1 | 是否阻断实现 |
| --- | --- | --- | --- | --- |
| A 架构 | 有条件通过 | 0 | 6 | 阻断“A 快照实现验收声明”，不阻断 DDL 主体 |
| A 测试合同 | 阻断 | 7 | 4 | 阻断按现 §9 开始写 A 快照测试/实现 |
| B 架构 | 阻断 | 2 | 9 | 阻断 B 实现 |
| B 测试合同 | 阻断 | 6 | 19 | 阻断按现 §10 开工 |

**合并结论：两份设计都不能作为实现依据；本轮不批准 A 快照实现，也不批准 B 实现。**
设计主体方向没有推翻：A 的“快照表 + 同事务 + 不可变 + 唯一来源”可保留；B 的“hardlink-only + fail-closed + intent + 全局归属 + 独立 deadline”方向可保留。必须先做 docs-only 修订，再重新固定 SHA 审查。

---

## 1. A 架构审查（`ac15dd0`）

结论：有条件通过，无 P0。设计主体在现有代码上可实现；以下 P1 不修，A 的验收声明不成立。

| ID | 位置 | 问题 | 失败场景 | 阻断 |
| --- | --- | --- | --- | --- |
| A-AR-1 | `A_ARCHIVE_SNAPSHOT_PLAN.md:227`、`:597-600`、`:868` | 声称“旧 repair 的 DELETE 会被 schema 挡住”，只对已有快照的行成立；274ebd3 遗留的无快照 prepared 行仍会被 `store.mjs:536-545` 删除 | 升级后被 repair 删掉 prepared 行和 CASCADE items，文件仍在，B 按 archive_id 查不到 | 是（验收声明） |
| A-AR-2 | `store.mjs:536-545`、`:567-579`；设计 `:484`、`:495-496` | 有快照时 DELETE 抛 FK 错误，被 repair 的 catch 吞掉，随后 `markFailed` + `active=0`，成为第二状态出口 | prepared 被 repair 改成 failed，claims 被释放；B 误以为“被放弃” | 是 |
| A-AR-3 | 设计 `:351`、`:359-363` vs 已验收 A 状态机 `:168`、`:507` | recovered 路径要求“全量 items（含 active=0）”，与冻结的 `active=1` claim 校验冲突 | 实现照文档会删掉 active=1 过滤，claims 已释放的行仍可能 recovered 成功 | 否（必须写清） |
| A-AR-4 | 设计 `:767`、`:772-778`；`sqlite-kernel.mjs:517-530` | `beforeCommit` hook 在 `commitOrUnknownDetailed` 内还是外层未定义；若在外层抛 `TXN_UNKNOWN`，catch 不回滚，事务残留 | S-06b 断言“重开无行”失败；连接残留打开事务 | 是（S-06b 不可执行） |
| A-AR-5 | 设计 `:798`、`:817`、`:830`；`sqlite-kernel.mjs:90-106` | `ARCHIVE_SNAPSHOT_MIGRATION_REQUIRED` 需要只读连接，但 `createSqliteKernel` 恒读写，没有 readOnly 入口 | S-09/S-26/S-39 无法构造 | 是 |
| A-AR-6 | 设计 `:554`、`:819`；`sqlite-kernel.mjs` gate 是闭包局部变量 | `archiveAbandonPrepared` 要求“获取 A 的 gate”，但 A 不暴露 gate；B 只能另开连接或复制 gate | S-34/S-35/S-41 依赖不存在的 API | 是 |

另有 P2/P3：S-15/S-16 应断言 `ERR_SQLITE_ERROR` + errcode 1811，不是 `SQLITE_CONSTRAINT`；gate 持有者 ALS 未列入 `§8.1`；交叉引用 B 行号已失效；`archiveReadFile` 的 wire 形状应写 `{producer,wire,version,events}`；快照自身列校验缺失；回填“事件已删”分支未定义；golden 未固定 name；`GUARD_TRIGGERS_SQL` 与 schema.sql 双 DDL 源未说明；两套 archive 根目录未说明；test hook 生产剔除未声明；S-17/S-35/S-41 未标 owner。

---

## 2. A 测试合同审查（`ac15dd0`）

结论：阻断。现有 `archive-a.test.mjs` 30/30 只是 A-0 回归；S-01…S-41 一条都不存在，不能把 30/30 当快照证据。

### 2.1 P0

| ID | 测试 | 问题 |
| --- | --- | --- |
| A-TS-1 | S-06a / S-06d | 同一个 `afterCommitBeforeReturn` 被要求“返回成功”和“抛 TXN_UNKNOWN”两种互斥语义；S-06a 子进程不校验返回值，实现抛错也能过 |
| A-TS-2 | S-06c | 用“插同 archive_id 第二行”造 corrupt 不可达：非 failed 撞唯一索引；failed 行被 `reconcileArchive` 的 `status <> 'failed'` 过滤，只剩 1 行。应改用删除 1 条 item |
| A-TS-3 | S-06b | `beforeCommit` 的注入位置未定义；在 `archivePrepare` 外层抛 `TXN_UNKNOWN` 时 catch 不回滚，事务残留 |
| A-TS-4 | S-20 / S-36 | 快照触发器是 `CREATE TRIGGER IF NOT EXISTS`，`applyWritableContract` 会先自动补建；缺 trigger 永远测不出来；缺列又会先在 contract 阶段失败 |
| A-TS-5 | S-09 / S-26 / S-39 | 没有 readOnly kernel 入口；`createSqliteKernel` 打开即写 schema，只读旧库无法构造 |
| A-TS-6 | 全部 S-01…S-41 | 测试文件、child、fixture、`__testHooks` 均不存在；合同不可执行 |
| A-TS-7 | S-37 | 要求手写 golden bytes，但没有给出固定字节、字段顺序、fixture 文件；只能用实现生成 expected，等于实现当 oracle |
| A-TS-8 | S-22 | 快照不可变 trigger 会直接 ABORT `UPDATE archive_snapshots`，到不了 `DIGEST_MISMATCH`；测试必须用“guards 前”的 raw DB 构造 |

### 2.2 P1

- S-15/S-16 断言对象错：应为 `ERR_SQLITE_ERROR` + errcode 1811。
- S-03 使用未正式定义的 `ARCHIVE_SNAPSHOT_WRITE_FAILED`，且 hook 不能证明真实 INSERT 失败映射。
- S-18 两连接并发无 barrier/重试，第二个可能得到 BUSY，不是 CLAIMED。
- S-21 没有 SQL 代理实现，无法证明“不读 events”。
- S-38 没有 mutation runner，无法施加 4 个变异。
- A-2 用当前 `schema.sql` 反推旧库，快照表会被带进去；必须冻结 pre-A fixture。
- 缺 TA-2 中段失败回滚；A-9 真 kill 不等 close/无超时；KI-1 未断言快照表 3 个 trigger、FK RESTRICT、WITHOUT ROWID。

### 2.3 覆盖结论

- A-0 的 TA-1…TA-10 部分覆盖；TA-2、TA-11 不完整；TA-12/13 在 §11.2 根本没有定义。
- S 组真正可执行且断言充足的比例很低；S-06/S-09/S-20/S-22/S-26/S-36/S-38/S-39 直接不可执行或自相矛盾。
- 建议先补 harness/golden/pre-A fixture/readOnly/hook 状态机，再写实现；否则会出现“实现跟着测试改”的假阳性。

---

## 3. B 架构审查（`925f9cf`）

结论：阻断。方向正确，但两处硬矛盾会让裁决要求的两条“唯一出口”同时失效。

### 3.1 P0

| ID | 位置 | 问题 | 失败场景 |
| --- | --- | --- | --- |
| B-AR-1 | B:278、B:377、B:470、B:475-476 | 自租约死锁：`markPreparedFailed` 的“同 archive_id 未过期 intent”检查、abandon 步骤 2 的“无未过期 intent”检查，都没有排除本 attempt 自己刚插入的 intent | ① 写者拿到自己的 intent 后调 markPreparedFailed → 永远 `WRITER_ACTIVE`，确定性失败落不了库；② abandon 步骤 1 插入自己的 `abandoning` intent → 步骤 2 必命中自己 → 唯一出口永远失败 |
| B-AR-2 | B:376 vs B:332、B:353-355；TB-40/41/43/48 | `markPreparedFailed` 的全局 final 检查把“当前行自己的目标路径”也算进去；目标被 foreign 占用或为目录时，本行 path 有文件 → `FINAL_PRESENT` 拒绝 failed；abandon 又要求“无文件” → 也拒绝 | 整个 archive_id 永久 prepared、active=1、事件 claim 永久占用，无合法出口 |

### 3.2 P1（阻断验收）

- **B-AR-3**：abandon 契约单方面改 A 冻结接口：A 用 `{archiveName}` 入参、`error='ABANDONED: '+reason` 文本、固定返回 `{abandoned,archiveName,previousStatus,active,reason,auditCode}`；B 改成 `{archiveId,reason,actor}`、JSON error、`{status:'failed'}`、错误码改名。必须二选一：B 全照 A，或 A 先修订验收记录。
- **B-AR-4**：T3 只做 `status='prepared' AND digest IS NULL`，不复核 claim；TB-47b 却要求“抢 claim 后 T3 changes=0”，并声称“与 C10 完全一致（+items 复核）”，同一句互斥。必须把 claim 复核写进 C4/C10，或改 TB-47。
- **B-AR-5**：legacy 回归被低估。B 实际改了：同 name 同 payload 从 UNIQUE 失败变幂等成功；legacy 写 `newRoot` 而非 `archives/`；`meta().archiveDir` 改根；repair 对 file_written+digest 篡改不再 failed。这会让 KI-5、KI-9、A-25、sqlite-adapter 的既有断言直接红；B 却写“不得回归”。
- **B-AR-6**：Windows `link` 错误矩阵不完整：`EPERM/EACCES/EINVAL/ENOSYS` 可能出现在 exFAT/SMB，而设计只把 `ENOTSUP/EMLINK/EOPNOTSUPP` 当 fail-closed；`EPERM` 会被归为 BUSY，变成永久重试，永远不出 `PUBLISH_UNSUPPORTED`。
- **B-AR-7**：`archive_file_intents` 表归属三处矛盾：§2.6 说 init.mjs 的 B migration，§9.4 没有该 migration，§9.5 说本轮不写 schema；Q9 又承认需裁决。旧库/只读库缺表时直接 `no such table`，没有 `MIGRATION_REQUIRED`。
- **B-AR-8**：testHooks 契约不够：TB-34/35/37/42/55/61 需要的 `db-fail`、`before-commit`、`commit-unknown`、`slow-fsync`、`afterIntent`、abandon commit-unknown 都没有点位；golden 所需的 BWire 投影字段集也没写。
- **B-AR-9**：同 id partial/corrupt final 永久僵尸：同 id 任意 final 不 failed（合理），abandon 又要求无文件，repair 不删 final，Q6 不提供自动清除 → 没有任何出口。
- **B-AR-10**：legacy `event_hash` 公式三处互斥：I-11 说新 legacy 用 eventHash；§4.4 说仍用 `sha256(JSON.stringify(ev))`；§3.5 等价判定又要求逐条 eventHash。旧行公式与 eventHash 不可比。
- **B-AR-11**：legacy 与 A 行共享 newRoot，但 legacy 仍然“先写文件、后进 DB”，同名/大小写别名冲突时文件会留在 A 行路径上，A 行随后被 foreign 占用而永久 prepared。

### 3.3 P2/P3 摘要

`TXN_UNKNOWN absent` 的“返回 unknown”与“立即收养”冲突；`indexed/completed` 幂等与 `B_ARCHIVE_COMPLETED` 并存；`WRITER_ACTIVE` 与 `INTENT_LOST` 未区分；`ID_FP_MISMATCH` 与 `ARCHIVE_FILE_ID_FP_MISMATCH` 两个码；legacy 目标非普通文件与“legacy 永不 failed”冲突；`ARCHIVE_FILE_EXISTING_UNREADABLE` 无矩阵格子；intent/temp cleanup 口径不一；cleanup API 未登记；全表预检在写事务内 O(n)；TB-40/55/57 期望依赖调度顺序；`changes` 必须等于全量 item 数，历史 active=0 会导致 failed/abandon 回滚；`last_error` 字段不存在。

---

## 4. B 测试合同审查（`925f9cf`）

结论：阻断。64 条 TB 中约 11 条可执行且证明力足够；约 30 条按合同现状不可执行或自相矛盾。仓库没有 `archive-b.test.mjs`/fixture/child，B 合同目前无法被任何 CI 执行。

### 4.1 P0

| ID | 测试 | 问题 |
| --- | --- | --- |
| B-TS-1 | TB-24/25/26/28/29/30/31/32/33/34/35/36/37/42/47b/55/61 | §10.1 只定义 6 个 hook，§10.2 使用另外 14 个 hook 名（before-temp/mid-temp/temp-ready/after-publish/after-update/commit-unknown/before-commit/after-commit/db-fail/slow-fsync/afterIntent 等）；点位没有“事务内/外、link 前/后”定义，30+ 条无法按字面实现 |
| B-TS-2 | TB-38/40/41/55/56/57 | child CLI 没有 `--release/--barrier/--fp/--name/--payload/--intent-age`；`pauseAt` 等 release 但 CLI 无法释放；fixture 没有 `readIntent/listIntents`，intent 断言没有观测面 |
| B-TS-3 | TB-39 | `forcePublishMode('unsupported')` 可在任意点短路；测试只断言返回码和最终文件数 0，没有证明“link 被真实尝试”“未调用 open(final,'wx')”“未产生 partial” |
| B-TS-4 | TB-29/30/31/32 | “committed”是 COMMIT 已成功再抛错；“absent”是 COMMIT 前回滚——两者都不是真正的 COMMIT UNKNOWN。没有 kill-in-COMMIT 测试 |
| B-TS-5 | TB-47 | 47b 注入 `archive_items.active=0`，却期望 T3 changes=0；C10 只按 status/digest，items.active 不影响该 UPDATE。与“T3 条件与 C10 完全一致（+ items 复核）”自相矛盾 |
| B-TS-6 | TB-61 | oracle 是析取的“若 committed → abandoned；若无法确认 → TXN_UNKNOWN；要么 failed+0 要么 prepared+1”，任何 bug 都能落入某个分支；没有真实 kill，abandon 原子性未证明 |

### 4.2 P1 摘要

- TB-43/48B 同 fp 不同 owner 同 path 在 schema 上不可 seed（`ux_archives_fp_path`）；只能跨 fp。
- TB-53 二次调用“幂等”与 §3.10 前置“必须 prepared”矛盾。
- TB-54 用例 C 期望 `PRECONDITION/FINAL_PRESENT`，但 §3.10 第一步会先 `INTENT_CONFLICT`。
- TB-46/50 使用不存在的 `last_error.code`；`archives` 只有 `error`。
- golden 投影字段未定义，无法独立手写；`data:null`/非 ASCII/LegacyWire key 顺序无覆盖。
- TB-04/63 多初始态、多可接受码合一；S-22 类 trigger 会阻止 setup。
- TB-06/09 用 mtime 证明“未重写”，同 tick 重写可假绿。
- TB-57/41/34/19/58 多处析取期望，等于没有 oracle。
- 崩溃用例没有“close + 新 kernel 重开 + integrity_check”硬规则。
- TB-49 的 `olderThanMs:1` 与 §5.7 的 24h 硬下限冲突；无主/published/t3/abandoning 反例未 seed。
- TB-60 gate 占用不可构造；`beforeBegin` 与 `gate.acquire` 的顺序未定义。
- TB-42 无 `slow-fsync` 点位；真实 20s 等待不可取。
- TB-35 无 `--mode fail`；`reconcileFailedArchive` 未导出，结果析取。
- 矩阵称 intent 覆盖跨 fp 同 path 竞态，但 intent 主键是 `(fp,path_key)`，跨 fp 不共享 intent，矩阵自相矛盾。
- ready 文件没有内容 schema，`exitCode===null` 同时表示“还活着”和“被 kill”，不能证明终止。
- TB-16/17/25/26 把“修某文件某行”写成断言，不是运行时断言。
- TB-64 空归档 seed 路径未定义，`ids_digest` 未 pin（应为 `e3b0c442…`）。

### 4.3 覆盖结论

hardlink-only、intent 租约、abandon 原子性、跨 fp 同 path 竞态、COMMIT UNKNOWN 四态、真实 SIGKILL、T3 changes=0 归因、“不读 events”均未被现有合同证明。必须先修测试合同，再实现。

---

## 5. 必须补齐的最小修订

### 5.1 A 设计 v2.1（docs-only）

1. 把“旧 repair 已被 schema 闸住”改成“A 实现必须在 `store.mjs` 删除分支加代码闸”；无快照历史行不得被 DELETE，FK 错误不得被 catch 后 markFailed。
2. 明确 recovered 路径：保留 `active=1` claim 校验，另加全量快照校验；不能二选一含糊。
3. 固定 hook 状态机：`beforeCommit` 必须在 `commitOrUnknownDetailed` 内、`db.exec('COMMIT')` 前；`afterCommitBeforeReturn` 在对账后；每个 hook 定义抛错是否回滚/poison/重放。
4. 增加只读 kernel 入口（或删除 S-09/S-26/S-39）；明确 gate 是否导出，否则把 abandon 改为 B 自己的 gate 并承认不同源。
5. 提供 `DSH_TEST_SCHEMA_MODE` 或等价方式，使“trigger 缺失/缺列”可构造；S-20/S-36 分开断言。
6. 固定 golden bytes、pre-A schema fixture、SQL 代理、mutation runner；S-06c 改为删除 1 条 item；S-22 用 guards 前 raw DB。
7. 修正 S-15/S-16 的 SQLite 错误形状；补 TA-2 中段回滚、TA-10 两个 failed、KI-1 快照触发器/FK 断言。
8. 文档标清 A 自有 vs B-owned 测试（S-12/S-13/S-33/S-34/S-35/S-41 等）。

### 5.2 B 设计 v3.2（docs-only）

1. 修 P0-1：两处 intent 检查显式排除本 `attempt_id`；abandon 自租约写死。
2. 修 P0-2：`markPreparedFailed` 的 final 检查排除当前行路径；当前行路径上的 foreign 文件按 owner 判定，允许 `TARGET_OWNED` failed。
3. 决定 abandon 契约：完全照 A 冻结接口，或先改 A 验收记录；不能 B 单方面改。
4. T3 加 claim 复核，或改 TB-47；不能两套。
5. 裁决 intents 表归属/migration/缺失/只读错误码；补 `ARCHIVE_FILE_MIGRATION_REQUIRED`。
6. 裁决 legacy 四项回归（KI-5/KI-9/A-25/Adapter AA）：保持旧行为，或显式接受测试更新并改 A 验收证据。
7. 补 hook 点位表、child CLI（release/barrier/fp/name/payload/intent-age）、ready JSON、true kill-in-COMMIT。
8. TB-39 加 fs 仪器（link 调用、open(final,'wx') 0 次、rename 0 次、目录项 0）；TB-47 拆三条；TB-61 固定落点。
9. 同 id partial/corrupt final 出口必须三选一：放宽 abandon、提供 force-abandon 运维命令、或明确永久冲突并写运维手册。
10. legacy `event_hash` 统一用旧公式；legacy 写前做 takenName/目标存在性预检，或也走 intent。
11. 补 Windows `EPERM/EINVAL/ENOSYS` 的 fail-closed 矩阵与实测/部署要求。

### 5.3 需要用户/ChatGPT 裁决

1. A recovered 到底保留 `active=1` 还是全量？两者冲突必须选一。
2. A 是否导出 gate/增加 readOnly kernel？不导出则 abandon 只能 B 自建 gate，契约需改。
3. abandon 接口以 A 冻结版为准，还是允许 B 改 A 验收记录？
4. `archive_file_intents` 由 A schema 还是 B migration 建？旧库/只读库缺失返回什么码？
5. legacy 四项可观察行为：保持旧行为，还是接受测试更新？若更新，A 验收记录必须同步。
6. 同 id partial/corrupt final 是否允许 abandon/force-abandon？否则永久僵尸。
7. legacy 新写用哪个 `event_hash` 公式？
8. 生产归档目录是否保证 NTFS/hardlink？exFAT/SMB 是否明确不支持？
9. B 测试合同是否先重写（推荐），还是允许边实现边补测试？

---

## 6. 建议的下一步

1. 先不写 A/B 代码。
2. A 设计 v2.1、B 设计 v3.2 各做 docs-only 修订，分别独立 commit/push。
3. 两个新 SHA 固定后，重新跑 A 架构/A 测试/B 架构/B 测试四路独立审查。
4. 四路都无 P0、P1 有明确处置后，再由 ChatGPT/用户决定是否批准实现。
5. 本轮审查报告提交并 push；不合并 main，不 push 代码，不恢复桃桃生产。

## 7. 证据边界

- 本轮只审查文档、现有代码和现有测试；没有执行 A 快照/B 实现测试（实现不存在）。
- A 的 `archive-a.test.mjs` 30/30 是 A-0 回归，不是快照证据；本报告不把它当 A 快照通过。
- 审查 Agent 均为独立上下文；主协调只做汇总，没有把结论预先交给审查者。
- 审查报告不替代 ChatGPT 最终验收。
