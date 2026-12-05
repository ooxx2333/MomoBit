# R5 前置初始化接入：双审与收口记录

- 日期：2026-12-06
- 分支：`impl/archive-state-machine-a`
- 审查对象：`69a7a8f`（实现）→ `863f3eb`（R6 补测）→ `09d6e8f`（R7 收口）→ `b9851da`（R8 文档边界）
- 范围：只接入 Kernel 初始化契约。A 阶段（归档状态机 / `archive_id` / 归档 path 相对化）未开始。
- 本记录不是最终验收结论；是否通过由用户与 ChatGPT 裁决。

## 1. 提交链

| 提交 | 内容 |
| --- | --- |
| `b88448d` | Kernel 初始化接入前置方案（设计） |
| `69a7a8f` | 实现：复用 `init.mjs` 契约、10s 初始化预算、busy_timeout 恢复、checkpoint/archiveWrite deadline |
| `863f3eb` | R6 补测：KI-7/8/9/10（真实外部进程持锁）与 KI-6 强化 |
| `09d6e8f` | R7：报告机理修正、已知风险记录、KI-2/KI-6/KI-9 断言补强 |
| `b9851da` | R8：GC 时机与证据边界措辞修正（docs-only） |

`sqlite-kernel.mjs` 在 `69a7a8f` 之后逐字节未变；R6–R8 只改测试与报告。`main` / `origin/main` 仍为 `d8ed781`；分支已 push 到 `origin/impl/archive-state-machine-a`，未合并。

## 2. 审查方式

- 两个独立子 Agent：架构审查、测试审查。
- 各自使用 detached worktree，固定 SHA；审查期间不得改仓库、不得提交。
- 审查任务书要求“开发报告只是待验证声明”，审查者自行阅读源码、测试、设计文档并独立运行。
- 两轮：`863f3eb` 全量审查；`09d6e8f` 聚焦复审；`b9851da` 由架构审查确认仅文档措辞。

## 3. 架构审查结论

**P0=0，P1=0，P2=1，P3 若干；建议提交用户最终验收。**

已解决 / 已记录：

- **P2-1（已修正）**：报告 §3-4 原把“空闲持锁进程约 8s 后锁消失”写成“疑似 WAL/shm 竞态”。控制实验表明真实机理是 `DatabaseSync` 无强引用被 GC finalize、连接关闭后释放 `BEGIN IMMEDIATE` 写锁；helper 的稳定性来自 `setInterval` 闭包强引用 `db`，周期写 `hold.tick` 只保证事务有实际写入。R7/R8 已改写，并明确未使用 `--expose-gc`、8s 只是观测时刻。
- **P2-2（未修，移交 A 阶段，接线前必修，否则升 P1）**：同名 `archiveWrite` 重试时，`fs.writeFileSync` 在 `begin`/INSERT 之前覆盖旧文件，随后撞 `UNIQUE(archives.fp, path)` 回滚；DB 保留旧 `digest`，文件已是新内容，`archiveRead` 永久报 `ARCHIVE_DIGEST_MISMATCH`。当前无生产调用方。修复方向：临时文件 + 成功后 rename，或重试前比较/清理旧记录。
- **P3-1（已记录）**：`begin` 超时/失败会留下无 `archives` 行的孤儿归档文件；`repairArchives` 不扫描孤儿文件。KI-9 已显式断言该已知行为，A 阶段修复时需同步更新测试。
- **P3-5（已记录边界）**：Q4 只包装 `new DatabaseSync` 失败（`stage='open'`）；两次 `fs.mkdirSync` 失败仍抛原生 `EEXIST`/`EACCES`/`ENOSPC`。
- **P3-7（已修正）**：报告 `sqlite-kernel.mjs:107` 改为 `:127`；“转 R6”改为“转后续（R7/A 阶段）”。

仍然存在但不阻断：

- `project()` 无 deadline、无事务（F2）。
- 初始化失败不 `db.close()`，Windows 下目录可能暂时无法删除（F4/Q2，暂缓）。
- 事务体内写语句与 COMMIT 的 busy 等待不受 per-op deadline 约束（F3，Q7 已接受 COMMIT 未知语义）。
- 非 ASCII 路径下既有测试失败（见 §5）。

## 4. 测试审查结论

**P0=0，P1=0；上一轮两个 P1 已真实修复，建议提交用户最终验收。**

修复验证：

- KI-2 不再用 `k.lock()` 冒充 begin 超时；gate 超时断言 `stage='gate'` 且耗时 ≥3000ms。
- KI-7/8/9 用真实外部子进程 `BEGIN IMMEDIATE` 持写锁、gate 空闲，分别验证 `tx`/`checkpoint`/`archiveWrite` 以 `stage='begin'|'checkpoint'|'archive'` 在 3.5–6s 内失败、失败后 `busy_timeout=5000`、释放后操作成功。
- KI-10 用 `momo.sqlite` 为目录制造真实 open 失败，断言 `KERNEL_INIT_FAILED`、`stage='open'`、`causeCode='ERR_SQLITE_ERROR'`、`info.cause` 文案。
- KI-6 断言 `info.cause` 为原始文本，不以“初始化失败”开头；KI-4b 钉住 `INIT_BUDGET_MS=10000`；KI-4a 增加耗时下界。

变异测试均能捕获：删除 `begin` 的 busy_timeout 恢复、把 checkpoint/archiveWrite 改回裸 BEGIN、删除 open 包装、把预算改成 11000、删除 `info.cause`、让 gate 立即拒绝、让 `info.cause` 混入包装文本、在 begin 前写入 a-lock 行、删除孤儿文件，测试均失败。

## 5. 测试证据与环境

| 测试（cwd=`whale/`，除注明） | 结果 |
| --- | --- |
| `node tests/kernel-init-contract.test.mjs` | 11/11，exit 0，约 36s |
| `node tests/kernel-sqlite.test.mjs` | 15/15，exit 0 |
| `node tests/storage-contract.test.mjs` | 7 项通过，exit 0 |
| `node tests/kernel-atomic-parity.test.mjs` | 通过，exit 0 |
| `node tests/kernel-s1-acceptance.test.mjs` | S1-1…S1-8 通过，exit 0 |
| `node tests/kernel-s1-legacy-parity.test.mjs` | 通过，exit 0 |
| `node tests/memory-phase1.test.mjs` | 21 passed / 0 failed，exit 0 |
| `node --test tests/memory-phase11.test.mjs` | 11/11，exit 0 |
| `node tests/sqlite-migrate.test.mjs` | 28/28，exit 0（ASCII 路径） |
| `node whale/tests/sqlite-adapter.test.mjs`（仓库根） | 38 项通过，exit 0（ASCII 路径） |

环境：Node `v24.21.0`，Windows。

**非 ASCII 路径的既有缺陷**：在中文 worktree 下，`sqlite-migrate.test.mjs:462` 与 `sqlite-adapter.test.mjs:18` 使用 `new URL(import.meta.url).pathname` 未 `decodeURIComponent`，子进程路径出现 `%E5%93%94%E9%B1%BC`，两套测试 exit 1。该问题不是 R5–R8 引入；ASCII 路径副本复跑均通过。

## 6. A 阶段硬约束（从本轮审查带入）

1. 移除 `INSERT OR REPLACE INTO archive_items` 的隐式 DELETE 依赖：`recursive_triggers=0` 时 guard 不拦，`=ON` 时会拦；且 REPLACE 会抢跨归档 claim。改为显式 `active=0` + 受控 upsert。
2. 归档 path 统一相对名，走 `archiveRootFor` / `archiveAbsPath` / `archiveRelPath`；处理 `archives.path` 的 `UNIQUE(fp, path)` 语义与旧绝对路径记录。
3. 同名重试不得先覆盖旧文件；先写临时文件、事务成功后再 rename，或等价补偿。
4. 同名重试的 digest 错配是数据损坏路径，A 阶段接线前必须修复并加测试。
5. `archive_id` 语义、prepared + 清单同事务、COMMIT 未知不重放等，按已批准 A 阶段设计执行。

## 7. 当前状态

- R5/R6/R7/R8 代码与证据已固定到 `b9851da`。
- 双审建议提交用户最终验收；本记录不代替最终裁决。
- 分支已 push 到 `origin/impl/archive-state-machine-a`；未合并 `main`、未触碰生产目录 / `plugins-src` / 桃桃。
