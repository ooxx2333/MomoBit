# R3 前置方案：SQLite Kernel 接入共享初始化 `init.mjs`（设计，未实现）

> 状态：设计稿，**本文件不含任何实现代码**，也未修改任何代码/测试。
> 分支：`impl/archive-state-machine-a`；基线 `ec15a5b`；本方案文档提交为 docs-only 提交，仅新增本文件、未改代码（确切 SHA 见 `git log -1 --format=%h -- whale/docs/phase22/KERNEL_INIT_INTEGRATION_PLAN.md`；文件内不内嵌 SHA，避免 amend 造成的自指失效）。
> 范围：本前置提交只允许改 `whale/tools/lib/storage/sqlite-kernel.mjs` 与必要测试；**不改** `init.mjs`、`store.mjs`、Adapter、`schema.sql`。
> 验收边界：本前置提交与 A 阶段（归档状态机）**分开验收**；归档状态机、`archive_id` 语义、归档 path 相对化不在本方案实现范围内，只在 §11.2 指出为 A 留下的接口约束。
> 方法：通读 §0 列出的 8 份材料；对 Node **v24.21.0**（`node:sqlite`）在系统临时目录做了 6 组行为探测（触发器语义、并发首建、PRAGMA 持久性、旧库升级、句柄释放）。探测脚本未入库，方法见附录 A；正文中「实测」均指该环境下的结果。

## 0. 先读材料与本方案引用位置

| 材料 | 本方案引用 |
|---|---|
| `whale/tools/lib/storage/sqlite-kernel.mjs` | `:62`、`:70-88`、`:113-137`、`:144-168`、`:186-197`、`:202-237`、`:238-249` |
| `whale/tools/lib/sqlite/init.mjs` | `:7`、`:9-14`、`:19-35`、`:37-42`、`:44-64`、`:67-76`、`:91-94`、`:104-121` |
| `whale/tools/lib/sqlite/store.mjs` | `:30`、`:104-120`、`:125-132` |
| `whale/docs/phase2/schema.sql` | `:12-15`、`:118-136`、`:141-150` |
| `whale/docs/phase22/S2_SQLITE_KERNEL_PLAN.md` | §4.3 绝对 deadline、§4.4 投影失败、§7 文件清单 |
| `whale/docs/phase22/S2_SHARED_INIT_RECORD.md` | §2.1 导出契约、§5 暂缓项 1/4 |
| `whale/tests/kernel-sqlite.test.mjs` | `:31-42`（S2-3）、`:65-73`（S2-5）、`:124-135`（S2-10） |
| `whale/docs/phase2/ADAPTER.md` | §2 连接契约、§4 归档状态机 |

## 1. 结论摘要

1. **Kernel 的四项 PRAGMA「事实上」达标，但契约名存实亡**：`schema.sql:12-15` 每次 open 都被 `db.exec(ddl)`（`sqlite-kernel.mjs:82`）整段执行，加上 `:76` 的 `busy_timeout=5000`，打开瞬间读回 `wal/2/1/5000`（实测）；但从不读回断言，且**任一 `tx()` 之后 `busy_timeout` 被永久降到 ≤100ms**（`:127`，实测 100）——契约只在打开那一瞬成立。
2. **guard 触发器完全缺失**：Kernel 只执行 `schema.sql`（`:79`），从不执行 `GUARD_TRIGGERS_SQL`（`init.mjs:19-35`），实测打开后 `trg_archive_items_*` 数量为 0。
3. **接入点唯一且窄**：`new DatabaseSync`（`:75`）之后、`namespace` 初始化（`:87-88`）之前调用一次 `applyWritableContract(db)`；删除 `:62` 的 `SCHEMA_FILE` 与 `:78-86` 的 DDL 重试块，`:10` 的 `fileURLToPath` import 随之删除（仅 `:62` 使用）。
4. **并发首建重试必须保留、且必须包住整个 `applyWritableContract`**：8 进程并发首建时直接调用失败 **58/64**，失败点全部在 `PRAGMA journal_mode = WAL`（`init.mjs:68`）；事先设 `busy_timeout=5000` 仍失败 **43/80**——`journal_mode` 切换不遵守 busy_timeout，只能重试。40×100ms 重试包装实测 **0/64**。
5. **busy_timeout 的恢复点应是 `begin()` 的 `finally`**（覆盖成功与失败两条路径），并让 `checkpoint()`/`archiveWrite()` 的裸 `BEGIN IMMEDIATE`（`:189`、`:211`）改走同一个 `begin(deadline)`；否则恢复成 5000 后这两条路径会无视 S2 plan §4.3 的 4096ms 绝对 deadline。
6. **guard 不阻断现有 `archiveWrite`**：`INSERT OR REPLACE`（`:221`）不触发 `BEFORE UPDATE OF ...`（`init.mjs:21`）；`trg_archive_items_no_delete` 只对 REPLACE 的隐式 DELETE 生效，且仅在 `recursive_triggers=ON` 时（实测：默认 OFF → OK；ON → ABORT）。同 name 重试在更早的 `archives` 唯一约束就失败（`:213`，实测 `UNIQUE constraint failed: archives.fp, archives.path`），与 guard 无关。
7. **旧库无需一次性迁移**：旧 Kernel 库本就是 WAL（`schema.sql:12`），只缺 guard，`CREATE TRIGGER IF NOT EXISTS` 直接补齐（实测补齐 2 个、checkpoint 保留）；`delete` 模式旧库切 WAL 实测成功、持久、数据保留。
8. **初始化失败句柄泄漏默认不在本提交修**（S2 记录 §5.1）：失败场景测试继续用子进程隔离；Windows 目录锁实测复现（EPERM），见 §7。

## 2. 现状差异清单（Kernel vs `init.mjs` 契约）

| # | 维度 | `init.mjs` 契约 | Kernel 现状 | 差异与后果 |
|---|---|---|---|---|
| D1 | `journal_mode` | `applyWritableContract` 显式设置并断言（`:68`、`:72-73`） | 只靠 `schema.sql:12` 在 DDL 里顺带执行（`sqlite-kernel.mjs:82`） | 打开后确为 `wal`（实测）；但失败/未生效时无任何断言，静默降级 |
| D2 | `synchronous=FULL` | 显式设置 + 断言（`:69`、`:9-14` 中 `synchronous:2`） | 只靠 `schema.sql:13` 顺带设置 | 打开后为 2（实测）；契约无守护 |
| D3 | `foreign_keys=ON` | 显式设置 + 断言（`:70`） | 只靠 `schema.sql:14`；`:76` 未设 | 打开后为 1（实测）；若 DDL 在 FK 之前失败则 FK 可能未开（**待验证**，低概率） |
| D4 | `busy_timeout=5000` | 设置 + 断言（`:71`、`:13`） | `:76` 设为 5000；但 `:127` 每次 `begin()` 降到 `min(100, remaining)` 且**从不恢复** | 实测：打开 5000 → 一次 `tx()` 后 100 → `archiveWrite` 后仍 100。运行期契约被破坏（§5） |
| D5 | schema 来源 | `ensureSchema` 读 `SCHEMA_PATH`（`:7`、`:91-94`） | 自带 `SCHEMA_FILE`（`:62`）读同一文件（均指向 `whale/docs/phase2/schema.sql`） | 行为相同，**常量重复**；两份路径解析逻辑（`import.meta.url` vs `fileURLToPath`）易漂移 |
| D6 | guard 触发器 | `ensureSchema` 末尾执行 `GUARD_TRIGGERS_SQL`（`:93`） | **完全没有** | 实测 0 个。归档清单在 Kernel 路径上没有任何保护 |
| D7 | 错误形状 | `storeError` 生成普通 `Error` + `code`（`:37-42`）；PRAGMA 失败带 `{pragma, actual, expected}`（`:57-61`） | 自身抛 `KernelError(code, message, info)`（`:18-22`）；初始化错误直接抛原始 `node:sqlite` 错误（`ERR_SQLITE_ERROR`） | 初始化失败时 Kernel 错误面不统一；调用方无法用 `instanceof KernelError` 统一处理 |
| D8 | 并发首建重试 | **无**（`applyWritableContract` 内部不重试） | `:81-84` 对 `db.exec(ddl)` 做 40×100ms 重试 | 现有保护恰好覆盖并发首建的主要失败点，直接换成 `applyWritableContract` 会**回归**（§3 实测 58/64 失败） |
| D9 | 重试范围 | — | 只包 DDL（`:78-86`）；`:76` 的 PRAGMA、`:87-88` 的 `namespace` 写入不在重试内 | 新方案的重试范围应是「PRAGMA + 断言 + schema + guard」整体（超集） |
| D10 | 目录创建顺序 | `init.mjs` 不建目录（只建 schema） | `:70` 建 `dir`、`:73` 建 `dir/archives`，再 `:75` 开库 | 顺序保持现状即可（`applyWritableContract` 不依赖目录是否存在）；与 Adapter 的差异在 `archive` vs `archives`（§10，A 阶段处理） |
| D11 | 归档目录 | `archiveRootFor` 默认 `dirname(dbFile)/archive`（`:104-106`） | `path.join(dir, 'archives')`（`:72`），且 `archives.path` 存**绝对路径**（`:207`） | 与 Adapter `store.mjs:107` 的 `archive/` + 相对路径（`store.mjs:125-132`）不一致；本提交**不改**，属 A 阶段 |
| D12 | `namespace` 初始化 | 契约外 | `:87-88` `INSERT OR IGNORE` | 保持在 `applyWritableContract` 之后执行（表由 schema 建） |

## 3. 接入点与伪代码

**顺序（保持现有副作用顺序，只替换初始化段）**：

1. `:69-73` 选项校验与目录创建**不动**（`init.mjs` 不建目录，不能把建目录责任推给它）。
2. `:75` `new DatabaseSync(dbPath)` 不动。
3. **删除** `:76` 的 `db.exec('PRAGMA busy_timeout = 5000')`（`applyWritableContract` 第 4 步已设，避免两个权威；它也不能替代重试，见 §3.2）。若审查倾向保守，可保留此行，行为无差异。
4. **替换** `:77-86` 为一次带重试的 `applyWritableContract(db)`。
5. `:87-88` `namespace` 写入保持在其后（依赖 schema 已建表）。
6. **删除** `:62` 的 `SCHEMA_FILE` 常量、`:10` 的 `fileURLToPath` import（`fs`/`path` 仍被 `:208`、`:243`、`:207` 使用，保留）。

**伪代码（不可执行，仅表达结构）**：

```text
import { applyWritableContract } from '../sqlite/init.mjs'   // 新 import；路径从 tools/lib/storage 出发

createSqliteKernel(opts):
    ... 现有 dir/clock/fp 解析与 mkdir 不变 ...
    db = new DatabaseSync(dbPath)
    initWithRetry(() => applyWritableContract(db))           // §3.3：重试 + 错误包装
    db.prepare('INSERT OR IGNORE INTO namespace(...)').run(...)   // 原 :87-88
    ... 其余 gate/语句/prepare 不变 ...
```

**错误包装**：初始化阶段失败统一抛 `KernelError('KERNEL_INIT_FAILED', ...)`，`info = { stage, attempts, elapsedMs, causeCode, cause }`；`causeCode` 保留 `init.mjs` 的 `PRAGMA_CONTRACT_FAILED` 等原始码，避免丢失可观测性。
- 被否决的替代：原样上抛 `init.mjs` 的普通 `Error`（破坏「Kernel 的错误都是 `KernelError`」的不变量，且丢失 attempts/elapsed）；或把 `PRAGMA_CONTRACT_FAILED` 直接当顶层 `code`（与 Kernel 现有 `KERNEL_OPTIONS` 前缀风格不一致）。
- `new DatabaseSync` 构造失败保持原样上抛（发生在任何初始化工作之前，错误已足够明确）；这是**待裁决**的小分歧（§11 Q4）。

## 4. 并发首建：保留现有语义的重试包装

### 4.1 实测（8 子进程、同一全新目录、同时起跑）

| 方案 | 失败数 | 失败信息 |
|---|---|---|
| 直接调用 `applyWritableContract`（8 轮 × 8 进程） | **58/64** | `database is locked` |
| 先 `PRAGMA busy_timeout=5000` 再调用（8×8） | **46/64** | `database is locked` |
| 40×100ms 重试（8×8） | **0/64** | — |
| 40×100ms 重试 + 预备 busy_timeout（8×8） | **0/64** | — |

失败点定位（10 轮 × 8 进程，逐语句打点）：**43/80 全部失败在 `PRAGMA journal_mode = WAL`（`init.mjs:68`），此时 busy_timeout 已是 5000**。即：`journal_mode` 切换不排队等锁、立即返回 `SQLITE_BUSY`，`busy_timeout` 对它无效——这是「必须有重试」的直接证据，也说明 `applyWritableContract` 把 WAL 放在 `busy_timeout` 之前（`:68` 早于 `:71`）不是可依赖的保护。

已预热（库已是 WAL）的库上直接并发调用仍失败 **9/80**（失败点在 DDL 段，具体语句**待验证**），所以重试要覆盖**整个** `applyWritableContract`，不能只包 WAL 切换。

### 4.2 设计

```text
const INIT_ATTEMPTS = 40            // 保留现有 40 次语义
const INIT_RETRY_MS = 100           // 保留现有 100ms 间隔
const INIT_BUDGET_MS = 10_000       // 新增：启动阶段硬上限（理由见下）

initWithRetry(fn):
    started = clock()
    lastErr = null
    for i in 1..INIT_ATTEMPTS:
        if clock() - started > INIT_BUDGET_MS: break
        try { return fn() }
        catch e:
            lastErr = e
            if not retryableInitError(e): throw wrapInitError(e, i, clock()-started)
            sleepSync(min(INIT_RETRY_MS, INIT_BUDGET_MS - (clock()-started)))
    throw wrapInitError(lastErr, attempts, elapsed)

retryableInitError(e):
    msg 命中 /SQLITE_BUSY|database is locked|SQLITE_LOCKED/i      // 与 begin() :130 的正则一致
    或 (e.code === 'PRAGMA_CONTRACT_FAILED' 且 e.pragma === 'journal_mode')   // 唯一共享的持久设置
```

理由与取舍：
- **只重试 busy 族**：非 busy 错误（`no such column`、权限、路径）是确定性失败，重试 40 次只是白等——实测当前 40×100ms 包裹一个确定性 schema 错误时会浪费约 4s 才抛出（附录 A 的句柄探测）。被否决的替代「沿用现在的无条件重试」会把真实原因埋到最后一次。
- **`journal_mode` 契约失败纳入重试**：它是库级持久设置，并发下可能「切换未生效但没抛 busy」；`synchronous/foreign_keys/busy_timeout` 都是连接级、由本连接显式设置，失败即确定性，不重试。该分支**待验证**（实测未出现）。
- **`INIT_BUDGET_MS=10s`（新增）**：`applyWritableContract` 在 `:71` 把 busy_timeout 设成 5000，之后 `ensureSchema` 的 DDL 每次尝试最多可能阻塞 5s，40 次的上限是 ~200s，启动期不可接受。10s 硬上限把最坏情况压到「≤10s + 一次在途阻塞」。这是对现有语义的唯一**收紧**，属小行为变化，建议保留并写进测试（KI-3 只断言成功路径，超时路径不测）。
- **在 `init.mjs` 内加预算参数**是更彻底的做法，但本提交不允许改 `init.mjs`，列为 §11 Q1。
- **被否决**：「失败后重开 `DatabaseSync` 句柄再试」——`node:sqlite` 的语句级错误不会污染连接，重开只会引入句柄泄漏与 WAL 边车文件问题；也不需要。

### 4.3 失败时的错误形状

```
KernelError('KERNEL_INIT_FAILED', `初始化失败：${cause.message}`, {
  stage: 'contract', attempts, elapsedMs, causeCode: cause.code ?? null, cause: String(cause.message)
})
```

`stage` 取值：`'contract'`（`applyWritableContract`）与 `'namespace'`（`:87-88`，可选纳入包装）；构造期失败不包装。调用方可用 `code` 做粗分类、用 `info.causeCode` 做精分类。

## 5. busy_timeout 覆盖问题

### 5.1 事实

`begin()`（`:122-137`）每次进入循环先 `PRAGMA busy_timeout = min(100, remaining)`（`:127`），`BEGIN IMMEDIATE` 成功后（`:128`）直接 `return attempts`，**没有任何恢复路径**；抛错路径（`:126`、`:130` 上抛、`:133`）同样不恢复。实测：打开 5000 → 一次 `tx()` 后 100 → `archiveWrite` 后仍 100。

受影响的下游路径（它们都读「当前连接的 busy_timeout」）：

| 路径 | 代码 | 影响 |
|---|---|---|
| 后续 `tx()` 的 `BEGIN` | `:149` → `:127` | 每次都会重新设成 ≤100，属设计内 |
| `tx()` 的 `COMMIT` | `:159` | 提交时若遇 busy（WAL 下与 checkpoint 竞争等）100ms 就失败 → **误报 `TXN_UNKNOWN`**（语义最重：调用方必须按「结果未知」处理，且不得重放） |
| `lock()` 的 `BEGIN` / `COMMIT` | `:174`、`:181` | 同上；租约释放的 COMMIT 失败 → `TXN_UNKNOWN` |
| `checkpoint()` | `:189` 裸 `BEGIN IMMEDIATE` | 无自己的重试循环，完全依赖 busy_timeout；被前一次 `tx()` 降级后只剩 ≤100ms |
| `archiveWrite()` | `:211` 裸 `BEGIN IMMEDIATE` | 同上；归档是双写路径，失败代价高 |

### 5.2 恢复时机与理由

**结论：恢复点放在 `begin()` 的 `finally`**，即「降级只服务于等锁，离开 `begin()` 就恢复」：

```text
const restoreBusyTimeout = () => { try { db.exec('PRAGMA busy_timeout = 5000') } catch {} }

begin(deadline, stage):
    try:
        for (;;) { ... 降级 → BEGIN → 失败退避 ... }
    finally:
        restoreBusyTimeout()      // 成功返回、deadline 耗尽、抛错，三条路径都恢复
```

理由：
1. 降级的唯一目的是「让 `BEGIN IMMEDIATE` 在剩余预算内失败，而不是在 SQLite 里睡 5s」；锁一旦到手，目的即结束。
2. 若只在 `tx()` 的 `finally` 恢复：事务体与 `COMMIT` 仍跑在 100ms 下，`TXN_UNKNOWN` 误报率不降——问题的一半没修。
3. 若「每次操作前恢复」：`checkpoint()`/`archiveWrite()` 的裸 `BEGIN` 确实能拿到 5000，但 `begin()` 失败路径（deadline 耗尽）仍会把 100ms 留给下一次操作；且多一处分散的恢复逻辑。`finally` 覆盖更完整。
4. 被否决：「干脆不降级、全程 5000」——会让 `BEGIN IMMEDIATE` 在 SQLite 内部阻塞 5s，突破 S2 plan §4.3 的 4096ms 绝对 deadline，S2-10/S2-15 的时延断言失去意义。

**配套（建议同批做，仍在 `sqlite-kernel.mjs` 内）**：`checkpoint()`（`:189`）与 `archiveWrite()`（`:211`）的裸 `BEGIN IMMEDIATE` 改为 `begin(deadline, 'checkpoint'|'archive')`。否则恢复成 5000 后，这两条路径最坏会等 5s，超出 4096ms 预算（反而比现在的 100ms 更差）。被否决的替代「这两条路径保持裸 BEGIN、靠 5000 兜底」：与 S2 plan §4.3 的 deadline 不变量冲突，且在 S2-10 类争用下会产生 5s 级尾延迟。

### 5.3 对 `TXN_UNKNOWN` 路径的影响

- 恢复后，`COMMIT` 在 5s 内等待而不是 100ms 失败 → **`TXN_UNKNOWN` 从「可能因超时误报」变为「真不确定」**，语义更可信。
- `commitOrUnknown`（`:114-121`）的「COMMIT 失败 → `TXN_UNKNOWN` + `rollbackQuiet()`」不变；`tx()` 的 `:165`「非 `TXN_UNKNOWN` 才回滚」不变。
- 需在测试里锁住：`busy_timeout` 在 `tx` 成功、`tx` 因 deadline 失败（S2-10 形态）、`lock`+`release`、`archiveWrite`、`checkpoint` 之后都读回 5000（KI-2）。

## 6. guard 触发器兼容性

`GUARD_TRIGGERS_SQL`（`init.mjs:19-35`）两条：

- `trg_archive_items_immutable`：`BEFORE UPDATE OF archive_name, event_id, event_hash, fp ON archive_items`（`:20-24`）。只对 **UPDATE** 生效，且只对列出的四列生效——`UPDATE ... SET active=0`（释放认领）**不**被阻断。
- `trg_archive_items_no_delete`：`BEFORE DELETE ON archive_items WHEN EXISTS (SELECT 1 FROM archives a WHERE a.name = old.archive_name AND a.status IN ('file_written','indexed','completed'))`（`:26-34`）。

SQLite 语义（**实测**，Node v24.21.0）：`INSERT OR REPLACE` 的冲突解决是「删旧行 + 插新行」，**不触发 UPDATE 触发器**；隐式 DELETE 只在 `PRAGMA recursive_triggers=ON` 时触发，而该 PRAGMA 是连接级、默认 `0`（实测）。

逐情形分析（Kernel `archiveWrite`，`:202-237`）：

| 情形 | 实际执行路径 | 是否被 guard 阻断 | 证据 |
|---|---|---|---|
| ① 首次归档（新 name，库内无该 name 的 item） | `:213` 插 `archives`（prepared）→ `:221` `INSERT OR REPLACE` 插 item，无冲突行 | **否**。immutable 是 UPDATE-only；no_delete 需要 DELETE，且当时 `archives.status='prepared'`，`WHEN` 子句也不成立 | 实测：prepared 状态下 REPLACE OK；直接 `UPDATE event_hash` 被 ABORT（说明触发器确实生效） |
| ② 同 name 重试（上一次已提交成功） | 在 `:213` 就失败：`archives.name` 是 PK（`schema.sql:119`）、`(fp,path)` 唯一（`schema.sql:136`），且 `:207` 的 path 由 name 推导固定 | **否，但会失败**——失败在 `archives` 唯一约束，与 guard 无关（错误码 `ERR_SQLITE_ERROR`，消息 `UNIQUE constraint failed: archives.fp, archives.path`） | 实测（`archiveWrite('a1')` 两次） |
| ②' 同 name 重试（上一次事务已回滚） | 库内无行，等同情形 ① | **否** | 事务回滚不残留行（S2-2/S2-4 已覆盖） |
| ③ 状态已推进（`file_written/indexed/completed`） | 同 ②：同 name 的 `archives` 行必然已提交，`:213` 先失败；若是「删了 archives 行、item 残留」的人为状态，`:221` 的 REPLACE 在 recursive OFF 下仍不触发 no_delete | **否**（在到达 item 写入前就失败，或 REPLACE 不触发 DELETE） | 实测：completed 状态下 REPLACE OK；`DELETE` 清单被 ABORT；`recursive_triggers=ON` 时 REPLACE 才被 ABORT（`已完成/进行中的归档清单不可删除`） |

**结论**：guard 生效后，Kernel 现有 `archiveWrite` 的正常路径不会被阻断，无需改 `archiveWrite`。但有两个**必须记录**的隐藏依赖（属 A 阶段风险，本提交不修）：

1. **`INSERT OR REPLACE` 的可用性依赖 `recursive_triggers=OFF`**（默认值，非持久设置）。任何代码把它打开（进程级、调试、未来 PRAGMA 变更），对已完成归档的 item 做 REPLACE 会直接 `ABORT`。建议在 KI-5 测试里断言其为 0，并把「A 阶段改为显式 `INSERT ... ON CONFLICT DO NOTHING/UPDATE active`」列为约束；**不建议**在本提交里额外 `PRAGMA recursive_triggers=OFF`（契约外的新 PRAGMA，理由见 §11 Q5）。
2. **`INSERT OR REPLACE` 会静默抢走别的归档的认领**：`ux_archive_items_claim` 是 `(event_id) WHERE active=1`（`schema.sql:149`），Kernel 从不把 `active` 置 0（`:221` 永远写 1，`:226-229` 只改 `archives`），所以第二个归档写同一 `event_id` 时，`OR REPLACE` 会把**前一个归档**的 item 行删掉再插入（recursive OFF 下不被 no_delete 拦）。实测：`a1` 认领 `e1` 后，`a2` 写入 `e1` 成功，`archive_items` 只剩 `a2/e1/1`。A 阶段必须按 Adapter 的 `prepared` 清单语义重写，禁止跨归档 REPLACE。

## 7. 旧库迁移

三类「旧库」要区分：

| 旧库来源 | 现状 | 新代码打开时发生什么 | 证据 |
|---|---|---|---|
| 当前 Kernel 创建的库 | `journal_mode=wal`（`schema.sql:12` 每次 open 都执行）、无 guard | `applyWritableContract`：WAL 已是 WAL（no-op）→ 断言通过 → `ensureSchema` 的 `IF NOT EXISTS` 全 no-op → 补建 2 个 guard | 实测：旧库打开前 guard=0，契约调用后 guard=2，`kernel.checkpoint` 行与 digest 原样保留 |
| Adapter 创建的库 | `wal` + guard + `archives.path` 为**相对路径**（`store.mjs:125-132`） | 同上；Kernel 的 `archiveRead` 直接 `fs.readFileSync(row.path)`（`:243`）会把相对路径当 cwd 相对 → 只有 A 阶段统一路径语义后才安全 | 代码事实（`sqlite-kernel.mjs:207` 写绝对路径 vs Adapter 写相对路径）；Kernel 读自己的库不受影响 |
| 回滚日志（`delete`）模式的库 | 非 WAL，可能无 guard | `PRAGMA journal_mode=WAL` 切换**持久生效**（实测重开仍 wal）、数据保留、随后补 guard | 实测：含 `namespace` 行的 delete 库切换后 `wal`，重开仍 `wal`，行数不变 |

要点：
- **不需要一次性迁移脚本**：WAL 是库级持久设置，guard 是 `IF NOT EXISTS` DDL，两者都幂等；每次 open 顺带完成即可。被否决的替代「先跑迁移工具再升级 Kernel」：多一套状态、无收益。
- **锁要求**：`journal_mode` 切换要求没有其它连接以 rollback 模式占用；有则 `SQLITE_BUSY`（且不受 busy_timeout 保护，实测见 §4.1）。这正是 §4 重试要覆盖的窗口。
- **失败回滚**：切换失败时库保持原模式（SQLite 在返回错误前不改文件头）——此为**待验证**项（实测只覆盖成功路径）；若审查要求强保证，可在 KI-4 增加「持锁进程存在时切换失败、释放后成功」的子进程用例。
- **对现有测试/本地库**：Kernel 测试全部用 `os.tmpdir()` 新目录（`kernel-sqlite.test.mjs:12`），无共享库；仓库内无生产库。首次在新分支上跑旧库升级测试才需要人工构造 delete 库。**风险**：旧代码（本提交之前的 Kernel）打开新库时不会关心 guard，行为不变（它只 `INSERT OR REPLACE`，recursive OFF 下不被拦），所以可回退。

## 8. 初始化失败与句柄

S2 记录 §5.1 的暂缓项「初始化失败不关闭句柄」**建议本提交不修**，理由：

1. 本提交的目标单一（复用初始化契约），句柄泄漏是 `openStore`/`createSqliteKernel` **共有**的旧缺陷；只修 Kernel 会造成两边不对称，修两边又超出本提交授权范围。
2. 修法需要 `try/finally` 包住「构造 + 初始化 + namespace」整段，并在抛错时 `db.close()`；这会改变错误路径的可观测行为（close 失败如何处理、是否掩盖原始错误），需要独立设计与测试。
3. 失败场景测试本来就必须放子进程（Windows 下句柄会锁住目录），不修也能测。

风险（已实测复现）：初始化在 schema 中段失败后，`DatabaseSync` 句柄不释放，Windows 上 `fs.rmSync(dir)` 报 `EPERM`；同进程内再次打开同目录也可能失败。缓解：测试用子进程隔离（照 `sqlite-adapter.test.mjs` 的 `probeReadOnlyOpen` 做法），并在文档/工单里记录。建议新开一条「KERNEL/ADAPTER 初始化失败释放句柄」工单（§11 Q2）。

## 9. 测试设计

新增文件 `whale/tests/kernel-init-contract.test.mjs`（KI-1…KI-6），并**不改** `kernel-sqlite.test.mjs` 现有 15 项（回归即证明无行为变化）。测试风格沿用现有「`test(name, fn)` + `console.log('✓')`」（`kernel-sqlite.test.mjs:14-15`）。

| ID | 用例 | 证明的性质 | 真实子进程？ |
|---|---|---|---|
| KI-1 | 打开后读回四项 PRAGMA（经 `k._raw`），断言 `wal/2/1/5000`；并断言 `trg_archive_items_immutable`、`trg_archive_items_no_delete` 存在 | 契约被**断言**（不是顺带设置）且 guard 已建 | 否 |
| KI-2 | 依次执行 `tx`、`archiveWrite`、`lock`+`release`、`checkpoint`；每次后读回 `PRAGMA busy_timeout === 5000`；再复现 S2-10（外部租约 → `tx` 在预算内 `MEMORY_DB_BUSY`）后仍读回 5000 | 降级是局部的、可恢复的；deadline 失败路径也恢复 | 否（租约在本进程内） |
| KI-3 | 同一全新目录，8 个子进程同时 `createSqliteKernel` → 全部 exit 0；父进程再打开，断言 schema 完整、guard=2、四项 PRAGMA、`namespace` 只有一行；连跑 3 轮 | 并发首建重试语义**保留**（无重试时实测 58/64 失败） | **是**（`spawn(process.execPath, [childScript, dir])`，参照 `kernel-sqlite.test.mjs:31-42`） |
| KI-4 | 构造旧库：`DatabaseSync` 直接 exec `schema.sql`（无 guard）→ `PRAGMA journal_mode=delete` → 写 `namespace`/`meta('kernel.checkpoint')` → 关闭；再 `createSqliteKernel({dir})` → 断言 `wal`、guard=2、checkpoint digest 与 `read()` 值不变 | 旧库升级：切换持久、guard 补齐、数据无损；无需迁移脚本 | 否（同进程，句柄先关） |
| KI-5 | guard 存在时 `archiveWrite('a1')` 成功；`archiveWrite('a1')` 第二次以唯一约束失败且库内仍只有一条 completed；断言 `PRAGMA recursive_triggers === 0`；并实测「`recursive_triggers=ON` 时对 completed item 的 REPLACE 被 ABORT」作为**文档化断言**（用 `k._raw` 打开 PRAGMA 后复原，避免污染后续） | guard 不阻断正常路径 + 记录隐藏依赖（§6） | 否 |
| KI-6 | 构造坏库（如 `events` 表列不匹配）使初始化失败：在**子进程**里 `createSqliteKernel` → 断言抛 `KernelError`，`code==='KERNEL_INIT_FAILED'`、`info.stage==='contract'`、`info.causeCode` 为原始码；子进程打印 JSON 后退出 | 错误形状契约 + 句柄泄漏不在本进程扩散（§7） | **是**（同样因为失败后句柄锁目录） |

真实命令（Node **v24.21.0**；除注明外 `cwd = whale/`）：

```bash
node --check tools/lib/storage/sqlite-kernel.mjs
node tests/kernel-init-contract.test.mjs
node tests/kernel-sqlite.test.mjs                 # 既有 15 项必须全过（回归）
node tests/storage-contract.test.mjs
node tests/kernel-atomic-parity.test.mjs
node tests/kernel-s1-acceptance.test.mjs          # 依赖 cwd=whale/（见 S2 记录 §3 注）
node tests/kernel-s1-legacy-parity.test.mjs       # 同上
node tests/memory-phase1.test.mjs
node tests/memory-phase11.test.mjs
node tests/sqlite-migrate.test.mjs
# Adapter 回归：在仓库根执行
node whale/tests/sqlite-adapter.test.mjs
```

## 10. 验收标准与风险清单

### 10.1 通过/不通过判定

| 判定 | 条件 |
|---|---|
| 本**文档**提交 | `git status --short` 只有本文件；`git diff --stat` 为空（未修改已跟踪文件）；commit 内容只有该文档 |
| 后续**实现**提交通过 | KI-1…KI-6 全过且连跑 3 轮一致；`kernel-sqlite` 15/15 不变；`sqlite-adapter`、`storage-contract`、`kernel-atomic-parity`、`kernel-s1-*`、`memory-phase1/11`、`sqlite-migrate` 全过；`grep SCHEMA_FILE sqlite-kernel.mjs` 无命中；`init.mjs`/`store.mjs`/`schema.sql` 零 diff |
| 不通过 | 任何既有测试失败；KI-3 出现 1 次失败；`busy_timeout` 在任一操作后 ≠5000；guard 数 ≠2；`KERNEL_INIT_FAILED` 形状不符；`git status` 出现文档以外的改动 |

### 10.2 风险清单

| 级别 | 风险 | 依据 | 缓解 |
|---|---|---|---|
| **P0** | 去掉现有 DDL 重试而直接调 `applyWritableContract` → 并发首建回归 | 实测 58/64 失败，失败点 `journal_mode`（`init.mjs:68`） | §4 重试包装；KI-3 真实子进程 8×3 轮 |
| **P0** | 重试只包 WAL 切换、不包 DDL → 预热库并发仍失败 | 实测 9/80（warm） | 重试整段 `applyWritableContract`；KI-1/KI-3 |
| **P1** | 恢复 5000 后 `checkpoint`/`archiveWrite` 的裸 `BEGIN` 可等 5s，突破 4096ms deadline | `:189`、`:211` 无重试循环；S2 plan §4.3 | 同批改为 `begin(deadline, stage)`（§5.2 配套） |
| **P1** | `recursive_triggers=ON` 时 REPLACE 被 guard ABORT | 实测 | KI-5 断言 OFF；A 阶段改显式 upsert（§11 Q5） |
| **P1** | 初始化失败句柄泄漏，Windows 目录锁 | 实测 EPERM；S2 记录 §5.1 | 失败用例放子进程；单独工单（§8） |
| **P1** | `KERNEL_INIT_FAILED` 改变现有错误码，若有调用方匹配原始码会断 | 仅测试引用 `createSqliteKernel`（grep 全仓库） | `info.causeCode` 保留原码；本提交只新增测试 |
| **P2** | 10s 启动预算是新语义，慢盘/杀软下可能偏紧 | 设计选择 | 常量集中、可后续调参；测试不覆盖超时路径 |
| **P2** | 旧库切换 WAL 失败时的回滚语义未实测 | **待验证** | KI-4 增加「持锁失败 → 释放后成功」用例（可选） |
| **P3** | `journal_mode=WAL` 在只读目录/网络盘上失败 | SQLite 行为 | 统一报 `KERNEL_INIT_FAILED`，信息含 `cause` |
| **P3** | `synchronous` 读回因平台/编译选项不同（如 `FULL` 与 `EXTRA`） | `init.mjs:9-14` 固定 2 | 不额外放宽；沿用 `assertContract` |

## 11. 不做清单、留给 A 阶段的约束、待裁决

### 11.1 本提交不做

- 归档状态机 A/B/C/D、`archive_id` 语义、`archive_items` 清单生命周期、`repairArchives`、`ids_digest`/`from_at`/`to_at`。
- 归档 path 相对化与目录统一（`archives/` vs `archive/`）。
- `init.mjs`、`store.mjs`、`schema.sql`、Adapter 的任何改动。
- 句柄泄漏修复（§8）、`storeError` 合并（S2 §5.2）。
- 生产目录、`main`、远端、`plugins-src`；不 push。

### 11.2 为 A 阶段留下的接口/约束

1. **路径 API**：Kernel 后续必须改走 `archiveRootFor(dbFile, opts.archiveRoot)`、`archiveRelPath(name)`、`archiveAbsPath(root, rel)`（`init.mjs:104-121`），不得再硬编码 `path.join(dir,'archives')`（`:72`）或把绝对路径写进 `archives.path`（`:207`）。
2. **清单写入方式**：guard 生效后，`archive_items` 只允许「插入新行」与「`UPDATE ... SET active=0`」；禁止 `UPDATE` 四类受保护列、禁止跨归档 `INSERT OR REPLACE`（实测会抢认领）。
3. **状态机字段**：`archives.status` 必须按 `prepared → file_written → indexed → completed`（`schema.sql:118-136`）推进；`insert` 用显式状态而不是 Kernel 现在的一条 INSERT + 三次 UPDATE（`:213-229` 可复用为骨架，但 path/ids_digest 语义要重写）。
4. **读路径**：`archiveRead` 读文件必须经 `archiveAbsPath`（`:243` 现在是裸 `row.path`），否则相对路径库读不到。

### 11.3 待验证（本方案未证实）

| 项 | 现状 | 验证方式 |
|---|---|---|
| `journal_mode` 切换失败时库是否保持原模式 | 只实测成功路径 | KI-4 增强：另一连接持锁 → 切换失败 → 释放后成功 |
| 预热库并发失败的精确语句（§4.1 的 9/80） | 只知在 DDL 段 | 逐语句打点子进程复测 |
| `PRAGMA_CONTRACT_FAILED(pragma=journal_mode)` 在并发下是否真实出现 | 实测未出现 | 加大轮次的压力探测 |
| 旧 Adapter 库被 Kernel 打开后的 `archives.path` 相对路径行为 | 代码推断（`:243`） | A 阶段统一路径后测 |

### 11.4 需裁决（ChatGPT/用户）

| # | 问题 | 本方案默认 | 备选 |
|---|---|---|---|
| Q1 | 是否允许为 `init.mjs` 增加初始化预算/超时参数 | 不改，用 §4 的 10s 硬上限包住 | 改 `applyWritableContract(db, {budgetMs})`（更干净，但超授权） |
| Q2 | 是否顺带修「初始化失败不关闭句柄」 | 不修，单开工单 | 本提交修（需 `try/finally` + 失败路径测试） |
| Q3 | `KERNEL_INIT_FAILED` 是否需要保留 `PRAGMA_CONTRACT_FAILED` 作为顶层 `code` | 保留在 `info.causeCode` | 顶层透传原码（可观测性更强，错误面不统一） |
| Q4 | `new DatabaseSync` 构造失败是否也包装成 `KERNEL_INIT_FAILED` | 不包装，原样上抛 | 全包装（错误面统一） |
| Q5 | 是否显式 `PRAGMA recursive_triggers=OFF`（超出四项契约） | 不设，仅测试断言默认 0 | 显式设（防御，但多一条契约外 PRAGMA） |
| Q6 | 同 name `archiveWrite` 重试失败（`UNIQUE(fp,path)`）是否算预期行为 | 视为既有行为，仅记录 | 在 A 阶段随路径方案一起改 |

## 附录 A：实测记录（Node v24.21.0，Windows）

方法：在系统临时目录建库/子进程，直接 import 仓库内 `init.mjs`、`sqlite-kernel.mjs` 与 `node:sqlite`；脚本未写入仓库，事后删除临时目录。关键数字：

| 探测 | 结果 |
|---|---|
| 并发首建（8 进程 × 8 轮）直接 `applyWritableContract` | 58/64 失败，`database is locked` |
| 同上，先设 `busy_timeout=5000` | 46/64 失败（说明 busy_timeout 无效） |
| 同上，40×100ms 重试 | 0/64 失败 |
| 逐语句打点（8×10） | 43/80 失败，全部在 `PRAGMA journal_mode=WAL` |
| 预热库（已是 WAL）并发直接调用 | 9/80 失败（DDL 段） |
| Kernel 打开瞬间 | `wal / 2 / 1 / 5000`，guard 数 **0** |
| Kernel 一次 `tx()` 后 / `archiveWrite` 后 | `busy_timeout = 100 / 100` |
| `INSERT OR REPLACE`（archives 状态 prepared/completed，recursive OFF） | 均 OK；`UPDATE event_hash` 与 `DELETE completed item` 被 ABORT |
| 打开 `recursive_triggers=ON` 后 REPLACE completed item | ABORT（no_delete 触发） |
| 同 name `archiveWrite` 第二次 | `UNIQUE constraint failed: archives.fp, archives.path` |
| 跨归档 OR REPLACE 抢 claim（a1→a2 同 event） | 成功，`archive_items` 只剩 `a2/e1/1` |
| 旧 Kernel 库（WAL、无 guard）过契约 | guard 0→2，checkpoint digest 原样保留 |
| delete 模式旧库过契约 | 切 WAL 成功；重开仍 WAL；行数不变 |
| 初始化失败后的 `rmSync(dir)` | `EPERM`（句柄未释放，Windows 目录锁） |
