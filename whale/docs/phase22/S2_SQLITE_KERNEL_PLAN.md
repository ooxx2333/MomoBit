# S2：SQLite Kernel 实现方案与接口映射（待审查，未实现）

> 状态：设计稿 v2（按审查意见修订）。基线 `1fa5428`（S1 关闭）。本文件只描述方案，不含实现代码。
>
> 修订记录：v1 `abf09bf` → v2 补充连接级调度、统一 lock 租约、重算等待预算、明确 checkpoint/投影边界、增加隔离与持锁测试。
> 授权边界：只在本分支开发；不改 StoragePort 契约、不改 main、不碰生产/`plugins-src`、不建生产库、不恢复桃桃。

## 1. 目标与不变量

S2 交付 `createSqliteKernel()`，与 `createJsonKernel()` **同一套接口、同一套语义**，使 StorageLogic 与 StoragePort 无需感知底层引擎。

不变量（沿用 S1 已验证的行为）：
1. 事务内状态只在 `tx()` 内变化；失败不得提交。
2. `checkpoint` 先于 `state` 落盘；checkpoint 是权威读源。
3. `digest = sha256(JSON.stringify(state))`（与 S1 的 `digestOf` 完全一致）。
4. `afterMutate` 在 checkpoint 之前、事务内执行；抛错则整体回滚。
5. `archiveWrite` 写完即计算 `digest`；`archiveRead` 校验 digest。
6. 锁语义：`lock()` 返回的租约必须覆盖整个事务；重试 80×50ms、每次重试前调用 `checkOperation()`。

## 2. SQLite Kernel 原语映射

| S1 原语 | JSON 实现 | SQLite 实现 | 说明 |
|---|---|---|---|
| `read()` | `readState()` 读 state.json | gate 内读 `meta['kernel.checkpoint']` 并校验 digest，投影只读不修复 | 字段集合与 JSON 完全一致；见 §4.4 |
| `tx(fn)` | 进程锁 + 读改写 + 原子写 | `BEGIN IMMEDIATE` … `COMMIT` / `ROLLBACK` | 见 §3 |
| `now()` | `Date.now()` | 同 | 注入时钟，测试可固定 |
| `id()` | `randomUUID()` | 同 | — |
| `str(v)` | 字符串规整 | 同 | — |
| `archiveWrite(name, payload)` | 写文件 + digest | 写 `archives`+`archive_items`+`archive_events` + 文件 | 文件仍是权威副本，DB 是索引 |
| `archiveRead(name)` | 读文件 + 校验 | 读行 + 读文件 + 校验 digest | — |
| `checkpoint(state)` | `atomicWriteJson(checkpoint.json)` | `meta('checkpoint')` 行 + `runtime_state` 快照 | digest 算法不变 |
| `lock()` | 命名管道租约 | gate 内 `BEGIN IMMEDIATE` 并返回同形状租约 `{ acquired, release }` | 与 JSON 同形状；见 §4.2 |
| `project(state)` | 写 state.json | 写 `runtime_state` 各分区 | 仅投影，权威仍是 checkpoint |
| `meta()` | 路径对象 | `{db, dir}` | 保持字段名兼容 |

## 3. 事务边界

```
lock()            ← SQLite: BEGIN IMMEDIATE（忙等由 busy_timeout 处理）
read()            ← 事务内读，快照一致
mutator(state)    ← 同步函数，禁止 async（沿用 TX_ASYNC_CALLBACK 守卫）
hooks.afterMutate ← 事务内、checkpoint 之前（归档等）
checkpoint(state) ← 写 checkpoint（meta + runtime_state 的权威副本）
project(state)    ← 投影（失败可降级，沿用 projectionOptional）
COMMIT
hooks.afterCommit ← 事务外（outbox 标记等）
```

失败路径：任意步骤抛错 → `ROLLBACK` → 原错误上抛；`COMMIT` 失败 → 抛 `TXN_UNKNOWN`，**不重放**（与 JSON Kernel 一致）。

## 4. 并发、锁与等待预算

### 4.1 连接级调度（解决异步 hook 隔离）

`DatabaseSync` 是同步 API，但 `await afterMutate` 会让出事件循环；若此时另一处代码用同一连接读取，就可能读到未提交事务。因此 Kernel 内部只有一个 `ConnectionGate`（promise 链互斥），**所有**数据库访问都经过它：

```
op = gate.run(async () => { ... })   // read / tx / checkpoint / project / lock 全部走这里
tx: gate.run(async () => { BEGIN IMMEDIATE ... COMMIT })
```

规则：
1. `tx()` 在整个事务期间（含异步 `afterMutate`）持有 gate，期间其他调用排队，**不会**用同一连接读未提交状态。
2. `read()`、`checkpoint()`、`project()`、`lock()` 不允许绕过 gate 直接开 statement。
3. gate 之外不持有任何连接级状态；gate 内抛错必须保证 `ROLLBACK`。
4. 若将来引入第二个连接（只读连接），必须用 WAL + 独立 gate，不得复用同一 gate 假设。

### 4.2 `lock()` 租约语义（与 JSON 统一）

JSON Kernel：`lock()` 异步返回租约，调用方负责 `release()`。SQLite 保持相同的**形状**：

```js
lock(): Promise<{ acquired: true, release: async () => void }>
```

- 在 `tx()` 内部调用：返回「事务已持有」的租约，`release()` 是幂等 no-op（事务结束自动释放）。
- 在 `tx()` 外部调用：经 gate 执行 `BEGIN IMMEDIATE`，返回租约；`release()` 执行 `COMMIT`（无写入时语义等同结束事务）。
- 外部必须 `release()`，否则后续所有写入会阻塞到 `MEMORY_DB_BUSY`（契约测试显式覆盖）。
- 不返回只有 `acquired` 的裸标记对象——形状与 JSON 一致，只是底层不是命名管道。

### 4.3 统一的等待预算（替代 busy_timeout 5s + 80×50ms）

只保留一套预算，总上限 **4 秒**：

| 项 | 值 |
|---|---|
| 每次 `BEGIN IMMEDIATE` 的 `busy_timeout` | 100ms |
| 重试次数 | 最多 40 次（40×100ms = 4s） |
| 重试间隔 | 异步退避 50ms（不阻塞事件循环） |
| 超时错误 | `MEMORY_DB_BUSY`（含 attempts、最后错误） |
| COMMIT 失败 | `TXN_UNKNOWN`，**绝不重放** |

`read()` 不加锁重试，遇到 `SQLITE_BUSY` 直接抛 `MEMORY_DB_BUSY`（读不应长时间阻塞）。

### 4.4 checkpoint 与 runtime_state 的存储边界

| 位置 | 职责 |
|---|---|
| `meta['kernel.checkpoint']` | **权威**快照：`{ state, digest, account, owner, at }`，digest 与 JSON Kernel 的 `digestOf` 完全一致 |
| `runtime_state` | 仅**投影**：`state.<分区>` 的当前值，可随时重建 |
| `read()` | 只读 checkpoint 并校验 digest；投影缺失/过期时**只标记** `projectionStale`，不在读路径修复 |
| `checkpoint()` | 先写 checkpoint（权威），再写投影；投影失败不改变权威 |
| `project()` | 只更新投影，绝不修改 checkpoint |
| 修复 | `tx()` 或显式 repair 调用里重建投影 |

因此删除 `runtime_state` 全部行后，`read()` 仍必须返回正确状态。

## 5. 共用契约测试

同一套 case 以参数化方式跑两个 Kernel（`kernel-contract-suite.mjs` 导出 `runContractSuite(createKernel)`）：

- S2-1 读写往返：固定状态 → tx 修改 → read 得到同值。
- S2-2 事务原子性：mutator 抛错 → 库内状态与调用前字节一致。
- S2-3 多进程并发：6 个子进程同时 `tx` 累加 → 最终计数 = 6（SQLite 用 `BEGIN IMMEDIATE` 串行化）。
- S2-4 崩溃恢复：`SIGKILL` 于 COMMIT 前 → 重启后读到「上一次已提交状态」，无半截数据。
- S2-5 归档完整性：写入 3 个归档 → digest 与文件字节一致；篡改文件 → `ARCHIVE_DIGEST_MISMATCH`。
- S2-6 checkpoint 权威：删掉 `runtime_state` 投影 → `read()` 仍能从 checkpoint 恢复。
- S2-7 no-op 投影：无变化的 tx 不重写投影文件/行。
- S2-8 契约对齐：同一序列在两个 Kernel 上产出的**逻辑状态**（规范化 JSON）逐字节一致。
- S2-9 连接隔离：A 在 `tx` 内进入异步 `afterMutate`（延时 300ms），并发调用 `read()` → 必须排队，读到的是提交前状态（A 未提交值不可见）。
- S2-10 长时间持锁：外部 `lock()` 后不释放，另一进程 `tx` 在 4 秒内以 `MEMORY_DB_BUSY` 失败，而不是无限等待；释放后下一次写入成功。
- S2-11 租约形状：两个 Kernel 的 `lock()` 都返回 `{ acquired: true, release() }`，且 `release()` 幂等。

## 6. 故障恢复矩阵

| 崩溃点 | JSON Kernel 期望 | SQLite Kernel 期望 |
|---|---|---|
| mutator 抛错 | state.json 不变 | ROLLBACK，行不变 |
| checkpoint 写一半 | 临时文件残留、真相未变 | 事务未提交，行不变 |
| checkpoint 已写、投影未写 | read 走 checkpoint，正确 | 同 |
| COMMIT 前 SIGKILL | 旧状态 + 临时文件 | WAL 未提交，旧状态 |
| 归档文件写完、DB 未写 | 文件在、索引缺 | 下次 `repair archives` 补 |
| 归档文件写完、DB 事务失败后立即崩溃 | 文件在、无索引 | 复用 Adapter 的 `prepared→file_written→indexed→completed` 状态机 + `repairArchives()` 识别并按文件重建索引 |

## 7. 预计文件清单

- 新增 `whale/tools/lib/storage/sqlite-kernel.mjs`（本阶段主体，~400 行）
- 新增 `whale/tests/kernel-contract-suite.mjs`（参数化契约套件）
- 新增 `whale/tests/kernel-sqlite.test.mjs`（S2-1…S2-8）
- 新增 `whale/docs/phase22/S2_REPORT.md`（实测结果、diff 说明）
- 复用 `whale/tools/lib/sqlite/store.mjs` 的 `openStore`（严格 PRAGMA、只读模式、tx 封装）——**不复制** DDL，仍从 `docs/phase2/schema.sql` 读取
- 不改：`tools/lib/storage/port.mjs`、`json.mjs`、`json-kernel.mjs`、`life-store.mjs`、`schema.sql`

## 8. 与现网 schema 的关系

`schema.sql` 现有 24 张表（`schema_migrations/namespace/meta/runtime_state/events/archive_events/archives/archive_items/event_keywords/mirrors/memories/diary/task_logs/style_notes/pending_ops/threads/proposals/drafts/agenda/leases/pool_items/ups/interest_topics/interest_events`）。S2 **不新增表**；`runtime_state` 的 key 用 `state.<分区>` 命名，`meta` 用 `kernel.*` 前缀，避免与迁移工具的 `migration.*` 冲突。

## 9. 风险与未决

1. `node:sqlite` 在 Node 24 仍标 experimental，需在 S2 报告里记录实际版本与告警。
2. `BEGIN IMMEDIATE` 的长事务会阻塞其他进程；契约测试需覆盖「持锁 300ms」场景。
3. 归档文件 + DB 行是双写，崩溃点需 `repair archives` 兜底（S2-5 覆盖）。
4. 若 StorageLogic 需要跨引擎读取 checkpoint 的字段顺序，需在契约测试里固定 `JSON.stringify` 的 key 顺序。

## 10. 下一步

本文件提交后**停止**，等独立审查；审查通过再按 §7 清单实现，不提前铺开代码。
