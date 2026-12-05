# R5/R6/R7/R8：Kernel 共享初始化接入——实现报告

- 日期：2026-12-06
- 分支：`impl/archive-state-machine-a`
- 提交：`69a7a8f`（R5 实现，父 `b88448d`）→ `863f3eb`（R6 补测，只改测试与本文档）→ `09d6e8f`（R7 收口修正，只改本文档与测试）→ R8 证据边界修正（docs-only）
- 授权来源：用户 R5 正式授权 + R4 裁决（Q1–Q7）；R6「先补测再验收」；R7 架构复审修正
- 范围：**只接入初始化**。A 阶段（归档状态机 / `archive_id` 语义 / 归档 path 相对化）未触碰。

## 1. 交付物与授权核对

| 文件 | 变更 | 授权 |
| --- | --- | --- |
| `whale/tools/lib/storage/sqlite-kernel.mjs` | R5 修改（+90/−29）；R6 **零行为改动** | ✅ 授权内 |
| `whale/tests/kernel-init-contract.test.mjs` | 新增（KI-1…KI-10，11 项） | ✅ 授权内 |
| `whale/tests/kernel-init-child.mjs` | 新增（真实子进程辅助，无测试断言；R6 仅让其多 emit `info.cause`） | ✅ 授权内（子进程辅助） |
| `whale/docs/phase22/KERNEL_INIT_INTEGRATION_REPORT.md` | 新增（本文件） | ✅ 授权内 |
| `init.mjs` / `store.mjs` / Adapter / `StoragePort` / `JsonStorage` / `schema.sql` / 归档状态机 / `repairArchives` | **零改动** | 禁止项，已核对 `git status` 与 `git diff --stat` |

`kernel-sqlite.test.mjs` 的 15 项未改动，只做回归（见 §5）。临时探测脚本全部在系统临时目录，未入库。

## 2. 实现摘要（对照 R4 裁决逐条落实）

1. **唯一初始化权威**（`sqlite-kernel.mjs:127` 调用 `applyWritableContract(db)`）：删除 `SCHEMA_FILE`、内联 DDL 与 40×100ms DDL 重试块、`fileURLToPath`；改为 `applyWritableContract(db)`（来自 `../sqlite/init.mjs`）负责 WAL / `synchronous=FULL` / `foreign_keys=ON` / `busy_timeout=5000` + 读回断言 + 正式 schema + 两个 guard 触发器。Kernel 不再保留第二份 PRAGMA 权威（`db.exec('PRAGMA busy_timeout=5000')` 仅出现在 `begin` 的恢复语句与 `init.mjs` 内）。
2. **Q1 预算**：`INIT_BUDGET_MS=10000`（`:16`），从 `createSqliteKernel` 初始化入口（`initStartedAt = clock()`，`:101`）开始计时，open + 契约 + schema + namespace 共用同一预算；重试不重置计时。预算耗尽抛 `KERNEL_INIT_FAILED`，`info.causeCode='INIT_BUDGET_EXCEEDED'`，`stage` 取最后一次失败阶段，不伪装成功。40 次上限保留为第二道闸（`INIT_ATTEMPTS=40`、`INIT_RETRY_MS=100`），触发时 `causeCode='INIT_RETRY_EXHAUSTED'`。
3. **Q3/Q4 错误包装**：`new DatabaseSync` 失败 → `stage='open'`；契约或 schema 失败 → `stage='contract'`；namespace 失败 → `stage='namespace'`。顶层统一 `code='KERNEL_INIT_FAILED'`，原始码在 `info.causeCode`，原始错误文本在 `info.cause`（`initFailure`，`:38`）。
4. **Q7 deadline**：`begin(deadline, stage)` 的 `finally` 恢复 `PRAGMA busy_timeout=5000`（`:190-194`），覆盖成功 / 超时 / 抛错三路径；`checkpoint()`（`:248`）与 `archiveWrite()`（`:272`）从裸 `BEGIN IMMEDIATE` 改为 `begin(deadline, …)`，`deadline` 在 `gate.acquire` 前只算一次，gate 等待与 SQLite busy 等待共享。`COMMIT` 失败仍走 `commitOrUnknown` → `TXN_UNKNOWN`，不重放（未改）。
5. **Q5**：不设 `recursive_triggers`；Kernel 继续依赖其默认值 0。KI-5 显式断言该值为 0，并验证 `=ON` 时 `INSERT OR REPLACE archive_items` 会被 `trg_archive_items_no_delete` 拦截（§7 遗留风险）。
6. **Q6**：同 name `archiveWrite` 重试失败未处理（超出本提交）。
7. **Q2**：未新增 `db.close()`/句柄释放。

## 3. 关键事实（实测，决定设计）

以下均为 Node v24.21.0 / Windows 真实子进程实测，不是静态推断：

1. **完整 schema 的 DDL 是 no-op**：当库已完整初始化、另一进程持写锁时，`db.exec(schema)` 仅耗时约 5ms 就成功——`CREATE TABLE IF NOT EXISTS` 对已存在表不取写锁。真正阻塞的是随后 `namespace` 的 `INSERT OR IGNORE`（等满 `busy_timeout=5000`）。因此「WAL 完整库 + 他进程 `BEGIN IMMEDIATE`」的预算耗尽路径落在 `stage='namespace'`，而不是 DDL。
2. 只有**缺表**的 WAL 库才会在 schema 的 DDL 处 busy（探测中删表后，DDL `busy` 5.5s）。
3. **预算不能中断在飞的 busy 等待**：`applyWritableContract` 内部固定 `busy_timeout=5000`，不可注入；一轮失败最长耗时约 5.5s，预算 10s 在第二轮失败后判定，实测总耗时约 11.2s（超出约 1.2s）。这是软上界，已写入 §7。
4. **空闲持锁进程的锁稳定性来自强引用，不是 WAL/shm 竞态**（架构复审实测，R7/R8 修正）：`hold-lock` 子进程里若 `DatabaseSync` 没有强引用，V8 GC 会回收并 finalize 连接，把它持有的 `BEGIN IMMEDIATE` 写锁释放掉——在一次 GC 发生时（本次观测约 8s）父进程就能写入，这不是跨进程锁异常；8s 只是观测到的时刻，GC 时机本身不确定。helper 稳定的真实来源是 `setInterval` 回调闭包**强引用了 `db`**；周期写 `hold.tick` 只是让事务有实际写入，并非锁存续的原因。控制实验（同一 9s 等待，**未使用 `--expose-gc`**，GC 由分配压力触发；本报告不声称带该 flag 复现）：不引用 `db` → 另一连接 `BEGIN IMMEDIATE` 成功（FREE）；强引用 `db` → 9s 后仍 HELD，且 Kernel 以 `stage='begin'` 阻塞约 4.1s（op deadline）。强引用进程存活期间 `fs.rmSync` 目录报 `EPERM`，说明目录仍被某句柄占用、与连接未关闭一致，但不能唯一定位到该连接。

## 4. 与 `b88448d` 方案的偏差

| # | 方案原设计 | 实际实现 | 理由 |
| --- | --- | --- | --- |
| D1 | namespace 在契约循环之后单独执行、失败即抛（`stage='namespace'`） | namespace 纳入同一重试循环，与契约共享预算 | 完整库并发初始化时阻塞点是 namespace 写入（§3-1）；否则「初始化总预算」在 namespace 处失效，KI-4b 无法成立 |
| D2 | 失败形态预期为 `stage='contract'`（DDL busy 两轮） | WAL 完整库场景实测 `stage='namespace'` | 同上，是事实修正而非放宽 |
| D3 | 预算即最长耗时 10s | 10s 为**决策上界**，最坏约 11.2s（在飞 busy 不可抢占） | SQLite 同步 API 无法注入 per-statement deadline；不改为自定义 SQL 重写以免重造契约 |
| D4 | — | 编辑工具曾去掉文件首 UTF-8 BOM，提交前已写回 | 避免无意义的 BOM diff 噪声 |
| D5 | — | 测试 helper 的 `setInterval` 闭包强引用 `db`，并在事务内周期写 `hold.tick` | 强引用防止 GC finalize 连接释放写锁（§3-4 的控制实验）；tick 只保证事务有实际写入、并让未提交行可被断言不可见 |

## 5. 测试证据

环境：Node `v24.21.0`（`C:\Users\123\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`）。

新增测试（`cwd=whale/`）：

```
node tests/kernel-init-contract.test.mjs
```

| 用例 | 证明的性质 | 结果 |
| --- | --- | --- |
| KI-1 | 打开后 `journal_mode=wal` / `synchronous=2` / `foreign_keys=1` / `busy_timeout=5000`；2 个 guard 触发器存在 | 通过 |
| KI-2 | `tx` / `archiveWrite` / `lock` / `checkpoint` 成功后 `busy_timeout` 恢复 5000；gate 超时（外部租约占 gate）断言 `stage='gate'` 且耗时 ≥3000ms、≤`OP_DEADLINE_MS`+1500ms（不是 gate 立即拒绝）；begin 路径改由 KI-7 覆盖，不再用 `k.lock()` 冒充 | 通过 |
| KI-3 | 8 个真实子进程并发首建 × 3 轮：全部成功、8 次自增全落盘、namespace 仅 1 行、PRAGMA/guard 达标 | 通过 |
| KI-4a | delete 旧库 + 子进程 `BEGIN EXCLUSIVE`：WAL 切换在预算内失败（`stage=contract`、`INIT_RETRY_EXHAUSTED`、attempts=40、elapsed≈5.5s，并断言 `elapsedMs≥3000` 证明 40×100ms 不是立即失败）；释放后重开成功、数据 42 不变、guard 补齐、checkpoint digest 保留 | 通过 |
| KI-4b | `assert.equal(INIT_BUDGET_MS, 10000)` 钉住预算；WAL 完整库 + 子进程 `BEGIN IMMEDIATE`：预算耗尽（`stage=namespace`、`INIT_BUDGET_EXCEEDED`、attempts≥2、elapsed≈11.2s，窗口 9.5–16s 含在途 busy 等待），释放后重开成功、数据 7 完整、持锁进程未提交行不可见 | 通过 |
| KI-5 | guard 不阻断 `archiveWrite`（首写）；同 name 重试失败于 `UNIQUE(archives.fp, path)` 而非 guard；篡改 hash / 删除已完成清单被 guard 拒绝；`recursive_triggers=0` 断言与 `=ON` 时的 REPLACE 拦截 | 通过 |
| KI-6 | 确定性坏库：`KERNEL_INIT_FAILED`、`stage=contract`、attempts=1、`causeCode==='ERR_SQLITE_ERROR'`、`info.cause` 为原始文本（匹配 `no such column`，且不以「初始化失败」开头，避免把包装 message 当 cause）、耗时 < 3000ms | 通过 |
| KI-7 | **begin 争用**：真实外部进程持 `BEGIN IMMEDIATE`、gate 空闲，`tx` reject `MEMORY_DB_BUSY` 且 `stage='begin'`、耗时 3.5–6s、失败后 `busy_timeout=5000`；释放后 `tx` 成功 | 通过 |
| KI-8 | **checkpoint deadline**：同外部锁、gate 空闲，`checkpoint()` reject `MEMORY_DB_BUSY`、`stage='checkpoint'`、3.5–6s、恢复 5000；释放后可 checkpoint（count=9） | 通过 |
| KI-9 | **archiveWrite deadline**：同外部锁，`archiveWrite('a-lock')` reject `MEMORY_DB_BUSY`、`stage='archive'`、3.5–6s、恢复 5000；失败态断言 `archives`/`archive_items` 中 `a-lock` 行数均为 0，且孤儿文件 `archives/a-lock.json` 存在（当前已知行为，A 阶段改临时文件/rename）；释放后可成功归档另一 name | 通过 |
| KI-10 | **open stage**：`momo.sqlite` 建成目录后初始化抛 `KERNEL_INIT_FAILED`、`stage='open'`、`causeCode='ERR_SQLITE_ERROR'`、`info.cause` 含 `unable to open database file` | 通过 |

实际输出：`Kernel 初始化契约全部通过：11 项（KI-1…KI-10）`，退出码 0，整轮墙钟约 36s（KI-4a ≈5.6s、KI-4b ≈11.3s、KI-7/8/9 各 ≈4.1s、KI-2 gate 用例 ≈4.1s）。

回归（全部实际执行，非静态审查）：

| 命令（cwd） | 结果 | 退出码 / 墙钟 |
| --- | --- | --- |
| `node tests/kernel-sqlite.test.mjs`（whale/） | `S2 全部通过：15 项` | 0 / 12s |
| `node tests/storage-contract.test.mjs`（whale/） | 7 项断言通过，`storage 契约测试通过` | 0 / <1s |
| `node tests/kernel-atomic-parity.test.mjs`（whale/） | `kernel 字节级对照通过` | 0 / 1s |
| `node tests/kernel-s1-acceptance.test.mjs`（whale/） | `S1 验收通过（S1-1…S1-8）` | 0 / 1s |
| `node tests/kernel-s1-legacy-parity.test.mjs`（whale/） | `S1-8 旧版/新版字节一致` | 0 / <1s |
| `node tests/memory-phase1.test.mjs`（whale/） | `21 passed, 0 failed` | 0 / <1s |
| `node --test tests/memory-phase11.test.mjs`（whale/） | `tests 11 / pass 11 / fail 0` | 0 / 5s |
| `node tests/sqlite-migrate.test.mjs`（whale/） | `28/28 通过` | 0 / 4s |
| `node whale/tests/sqlite-adapter.test.mjs`（仓库根） | 38 项断言通过（ASCII 路径，无 `:18` URL 编码问题） | 0 / 2s |

未出现失败；并发首建与锁冲突路径的重试行为已由 KI-3 / KI-4 覆盖（KI-4 中 40 次重试与 2 轮预算均为真实发生）；begin / checkpoint / archiveWrite 的 deadline 与 open 阶段由 KI-7…KI-10 用真实外部进程补齐。所有持锁子进程都在 `finally` 中 `stopChild`（SIGTERM + 等待 exit），无残留进程。

**环境前提（R7 更正，不得省略）**：上表 9 套回归是在 **ASCII 路径**（本 workspace `...\momobit-repo`）下全过。同一提交 `863f3eb` 在**中文 worktree**（`C:\Users\123\Desktop\哔鱼\review-test-863f3eb`）下，`sqlite-migrate` 与 `sqlite-adapter` 会 **exit 1**：`sqlite-migrate.test.mjs:462` 与 `sqlite-adapter.test.mjs:18` 用 `new URL(import.meta.url).pathname` 拼路径且未 `decodeURIComponent`，非 ASCII 目录被转成 `%E5%93%94%E9%B1%BC`，于是子进程 `Cannot find module ...\%E5%93%94...` / `ERR_MODULE_NOT_FOUND`（migrate 表现为子进程没到 `afterEventsCommit`，断在 `:468`）。这是**预存**问题，不是 R5/R6/R7 引入的回归；因此本报告只声明「ASCII 路径下 9 套全过」，不声明中文路径全过。

## 6. 静态审查 vs 真实执行

- 「Kernel 初始化后四项 PRAGMA 达标」：静态看旧代码缺断言、`begin` 会降级；真实执行 KI-1/KI-2 证明达标且运行期恒定。
- 「guard 已存在」：静态看旧代码从不创建 guard；真实执行 KI-1 证明本次初始化补齐 2 个。
- 「并发首建 8×3」：静态不可判定；真实子进程 3 轮全过（方案附录 A 曾测旧实现 8 进程 58/64 失败）。
- 「预算耗尽」：真实执行证明 11.2s 内确定失败且 error shape 可观测；**未**证明严格 ≤10s（见 §4-D3，用户已接受软上界）。
- 「旧库升级」：真实执行 KI-4a 证明失败不落半成品、重开补齐 guard、数据与 checkpoint 完整。
- 「begin / checkpoint / archiveWrite 的 deadline」：静态看只改了调用点；真实执行 KI-7/8/9 分别断言 `stage='begin'|'checkpoint'|'archive'`、3.5–6s、失败后 busy_timeout=5000、释放后成功——证明 gate 与 SQLite busy 共享同一 deadline 且错误确定。
- 「open 失败包装」：静态看 `new DatabaseSync` 已被 try/catch；真实执行 KI-10 证明 `stage='open'`、`causeCode='ERR_SQLITE_ERROR'`、`info.cause` 可观测。

## 7. 遗留风险与后续

- **Q2 句柄泄漏（暂缓，未修）**：初始化失败时 `DatabaseSync` 句柄不关闭，Windows 上会锁住目录（`fs.rmSync` 报 `EPERM`）。本提交的「预算耗尽」不涉及额外等待/定时器，但**句柄仍在**，需单独工单。风险：失败后调用方无法立刻删除库目录；不影响后续重开（同一路径可再打开）。
- **Q5 `recursive_triggers` 依赖**：Kernel 的 `INSERT OR REPLACE INTO archive_items` 依赖 `recursive_triggers=OFF`（默认）才不触发 guard 的隐式 DELETE。A 阶段必须移除该隐式 DELETE 依赖（改为显式 upsert / 先删后插受控路径），否则任何打开 `recursive_triggers` 的进程都会让归档失败。KI-5 已固化该依赖的测试证据。
- **预算软上界（F1，用户已接受）**：10s 是决策上界，典型失败观测 11.2s、最坏约 15s（多一个在途 `busy_timeout=5000` 窗口）。用户已明确接受该软上界，KI-4b 窗口 9.5–16s 与注释固化。若未来要硬 10s，需给 `applyWritableContract` 注入预算参数（改 `init.mjs`，本提交禁止）。
- **`begin()` 恢复 5000 的副作用**：`begin` 降级到 ≤100ms 只发生在等待写锁期间，`finally` 恢复；`TXN_UNKNOWN` 路径（`commitOrUnknown` 抛错）不经过 `begin`，因此恢复不受影响；`archiveWrite` 的 commit 失败同样在 `begin` 之外，恢复已先发生。
- **A 阶段接口约束（本提交只留约束、不实现）**：归档 path 必须走 `init.mjs` 的 `archiveRootFor` / `archiveAbsPath` / `archiveRelPath`，与 Adapter 的 `dirname(file)/archive` 布局对齐；Kernel 现在仍写绝对 `file` 路径（`archiveWrite` 未改），A 阶段需改为相对路径并处理 `archives.path` 的 `UNIQUE(fp, path)` 语义（F12）。
- **A 阶段硬约束（F5）**：`INSERT OR REPLACE INTO archive_items` 的 `event_id` 部分唯一索引会让跨归档 REPLACE 静默抢认领（探测已复现：a2 覆盖 a1 的 claim）。A 阶段必须改为显式 `active=0` + 受控 upsert，不得依赖 REPLACE 的隐式删除。
- **同名 `archiveWrite` 重试的 digest 错配（P2；A 阶段接线前必修，否则升 P1）**：重试时 `fs.writeFileSync` 在 `begin`/INSERT 之前就覆盖了同名归档文件，随后撞 `UNIQUE(archives.fp, path)` 回滚——DB 里保留旧的 `archives.digest`，文件内容已是新的，`archiveRead` 会永久报 `ARCHIVE_DIGEST_MISMATCH`。KI-5 固化了该 `UNIQUE` 拒绝；digest 错配的后果由代码路径与复审推理确认（未单独跑 `archiveRead` 复现）。修复方向：先写临时文件、事务成功后再 rename，或重试前比较/清理旧记录。
- **孤儿归档文件（P3）**：`begin` 超时/失败（如 KI-9）会在 `archives/` 留下没有 `archives` 行的文件；`repairArchives` 只扫描 DB 行、不扫描孤儿文件，故不会被自动清理。A 阶段的临时文件/rename 方案可一并解决。
- **构造期边界（Q4 的范围声明）**：本次只包装 `new DatabaseSync` 失败（`stage='open'`）。`createSqliteKernel` 里两次 `fs.mkdirSync`（库目录与 `archives/`）失败仍抛原生 `EEXIST`/`EACCES`/`ENOSPC`，没有 `KERNEL_INIT_FAILED`；如需构造期统一错误形状，必须把 mkdir 也纳入 try/catch（属实现改动，本提交未做）。
- **转后续（R7/A 阶段）的测试审查项**：F2 `project()` 无 deadline/无写锁（当前仅 gate）；F4 初始化失败不 close 句柄（Q2 暂缓）；F6 `causeErrcode` 字段命名（当前用 `causeCode`，与 `sqlite-adapter` 的 `errInfo` 约定待统一）；F11 非 ASCII 路径（`sqlite-migrate.test.mjs:462` 与 `sqlite-adapter.test.mjs:18` 的 `new URL(import.meta.url).pathname` 未 decode，中文 worktree 下已复现 exit 1，与 R5–R7 改动无关）。
- 未 push、未合并 `main`、未触碰生产目录 / `plugins-src` / 桃桃。

## 8. 结论

本前置提交（R5）达成唯一目标：Kernel 复用已验收的初始化契约（WAL、`synchronous=FULL`、`foreign_keys=ON`、`busy_timeout=5000`、正式 schema、guard 触发器），不再自建 DDL/PRAGMA 权威；保留并扩大并发首建重试语义，补齐 10s 初始化预算（软上界已由用户接受）与确定错误形状，修复 `begin` 对 `busy_timeout` 的永久降级。

R6 补测（不改实现行为）把证据补到 11 项：新增 begin / checkpoint / archiveWrite 三条 gate 空闲、真实外部进程持锁的 deadline 用例，以及 open 阶段失败用例；KI-6 强化为断言 `causeCode==='ERR_SQLITE_ERROR'` + `info.cause` 文本；KI-4b 钉住 `INIT_BUDGET_MS===10000`，KI-4a 增加 `elapsedMs≥3000` 下界。9 套回归在 ASCII 路径下全部通过，`git status` 干净，未 push、未合并。

R7 收口（只改文档与测试断言）：修正持锁稳定性机理为 GC finalize（§3-4，附控制实验）；KI-9 失败态补 DB 零行 + 孤儿文件断言，KI-2 gate 补耗时下界，KI-6 cause 断言排除包装文本；报告补同名重试 digest 错配（P2）、孤儿文件（P3）、构造期 mkdir 边界，以及中文路径回归失败的环境前提。仍不宣布验收通过，等待架构审查与用户裁决。

R8（docs-only）按架构复审修正证据边界：控制实验未使用 `--expose-gc`，GC 由分配压力触发；「约 8s」改为「一次 GC 发生时（本次观测约 8s）」，不把 GC 时机写成固定周期；`EPERM` 只说明目录被某句柄占用，不唯一定位到该连接；「KI-5 已固化 digest 错配」改为「KI-5 固化 UNIQUE 拒绝，错配后果由代码路径与复审推理确认」。
