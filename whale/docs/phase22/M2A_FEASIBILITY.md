# 阶段 2.2 / M2-A：SqliteStorage 技术可行性验证

> 基线：`impl/storage-port @ ab210ad`（M1 已验收）。
> 分支：`impl/sqlite-storage`。
> 本阶段只做可行性验证与方案说明，**不实现 48 个方法**，不动 M1 契约，不建生产库、不接线业务。

---

## 1. 结论先行

| 问题 | 结论 |
|---|---|
| SQLite 能否承载 48 个 Port 方法？ | **能，但不是「照着方法签名抄 48 个函数」能得到的。** 48 个方法里只有约 12 个是存储原语，其余 36 个是 `life-store` 里的业务规则（投递去重、线程冷却、活动租约、记忆治理、议程状态机……）。 |
| 同步 / 异步会不会撕裂契约？ | **不会。** `node:sqlite` 的 `DatabaseSync` 是同步 API，SQLite 原语可以保持同步实现，Port 层统一 `async` 包装即满足 M1 契约；而 `memory.context()` 本身**根本不读 store**（见 §3.2），原先担心的「同步拼装 vs 异步查询」在现状下不成立。 |
| 最大风险是什么？ | **业务规则双份实现**（JSON 一套、SQL 一套）导致的语义漂移。A–G 测试能抓住大部分，但抓不住「状态机时序」类差异。 |
| 是否必须先改架构？ | **是，建议一次小的分层重构**：把 48 个方法里的「逻辑」抽成引擎无关层，两个实现共用。需要你批准（§6）。 |

**M2-A 的产出就是这份判断 + 映射表 + 风险清单 + 测试方案，等你批准后再进 M2-B。**

---

## 2. 现状测绘（本次实测）

- `life-store.mjs` 暴露 **70 个**方法（行首方法定义统计），Port 只收其中 **48 个**（9 个命名空间），其余 22 个（`attach*`、`getEvent`、`stats`、`close` 等）按设计 §4.5 不进 Port。
- `memory-api.mjs` 对外 6 个函数：`scenePolicy`(同步)、`remember`(async)、`context`(同步)、`runtimeContext`(async)、`memoryStatus`(同步)、`repairMemories`(同步)。
- **`memory-api.mjs` 全文只调用了一次 `store.record`**（在 `remember` 里）；`context()` 根本不碰 store —— 它读的是 `memory/*.md`、`owner.md`、`grow/style.md` 这些**文件**，外加调用方传入的 `snapshot`。
- 「SQLite Adapter」（`tools/lib/sqlite/store.mjs`，M2.1 产物）目前只覆盖 4 组能力：events、memories、mirror 账本、archives；`openStore()` 返回 28 个成员（4 个元信息字段 + 24 个可调用方法），不含 delivery/threads/activity/agenda/legacy/ops。
- 该 Adapter 用的就是 `DatabaseSync`（`store.mjs:28`、`:179`），即**同步驱动**。

---

## 3. 关键接口逐个看

### 3.1 events（6 个）

| 方法 | 性质 | JSON 现在做什么 | SQLite 策略 |
|---|---|---|---|
| `record` | 原语 | 读 state → 去重 → push → 写 state | `INSERT` + 唯一键（`fp,dedupe_key`）+ 触发器维护 checkpoint |
| `search` | 原语（+排序） | 内存过滤 + 排序 + 截断 100 | `events_fts` / `LIKE` + `ORDER BY at DESC, id DESC` + `LIMIT` |
| `allEvents` | 原语 | 合并 archives | `events` ∪ `archive_events` |
| `sources` | 原语 | 读事件取来源 | `SELECT sources` |
| `archive` | **逻辑** | 判断阈值、写 archive 文件、裁剪内存 | 复用 M2.1 的 `beginArchive → indexArchive → completeArchive` 状态机 |
| `rebuildIndex` | 逻辑 | 重算索引 | 同一实现读 SQLite 即可 |

### 3.2 context（5 个）

| 方法 | 性质 | 说明 |
|---|---|---|
| `captureContext` | **逻辑 + 异步** | `cognition.mjs:351` 的 `async` 方法：读 state → 编译快照 → 返回文本。它读 store 的 `compileSnapshot`/`contextSnapshot`，二者都是**纯函数式拼装**。 |
| `compileSnapshot` | 逻辑（同步） | 输入是「state 快照」对象，不碰 IO。 |
| `contextSnapshot` | 逻辑（同步） | `read()` 后调 `compileSnapshot`。 |
| `context` | 逻辑（同步） | `read()` 后拼文本。 |
| `reader` | 逻辑（同步） | 返回一个带 scene 的读函数。 |

**结论**：这一组的关键不是「异步查询」，而是「拿到 state 快照」。只要 SQLite 实现能同步提供等价的快照对象，`captureContext` 保持 async、其余保持 sync，`memory-api.context()` 的同步契约**完全不用改**。

### 3.3 memory（11 个）

`remember`(async，调 `store.record`)、`runtimeContext`(async，调 `context.captureContext`)、`context`(同步，委托 memory-api)、`status`(同步)。
`propose` / `review` / `revoke` / `suppress` / `consolidate` / `preferences` 六个是**记忆治理状态机**：状态转换（proposed→accepted→revoked）、冲突合并、偏好加权。它们操作的是「memories 数组 + 少量标量」，是**逻辑**。
`repair` 显式未实现（M1 契约保留）。

### 3.4 delivery / threads / activity / agenda / legacy / ops（20 个）

- `delivery`：`recordDelivery`/`recordScheduler`/`recordVisibility` 是**追加型原语**；`check`/`reserve`/`settle` 是**投递去重与回执状态机**（逻辑）。
- `threads`：`closeThread`/`reopenThread`/`reviewWake` —— 冷却与唤醒标记（逻辑）。
- `activity`：三种租约（活动 / 定时活动 / 消耗）—— 预算与过期（逻辑）。
- `agenda`：`add`/`done` —— 议程状态（逻辑）。
- `legacy`：`bind`/`legacyRecall`/`legacySource` —— **读旧文件**（`dshHome` 下的 legacy 目录），与存储引擎无关。
- `ops`：`status`/`pause`/`export`/`checkpointStatus`/`replayCheck`/`repair` —— 运维视图（逻辑）。

**统计：48 个方法里，原语约 12 个，逻辑约 36 个。**

---

## 4. 核心风险与方案

### 4.1 风险一：业务规则双份实现（最高）

如果照「48 个方法各写一份 SQLite 版」的做法，`check`/`settle`/`reviewWake`/`beginActivity` 这些**时序敏感**的规则会被翻译成 SQL + 事务，和 JSON 版必然产生细节分叉（浮点时间、数组顺序、并发先后）。A–G 覆盖率再高也测不到「两条并发投递谁先 settle」。

**方案**：把这 36 个逻辑方法抽成 **引擎无关层**（`StorageLogic`），它只依赖一组约 14 个原语：

```
getState() / patchState()        // 读/写一个 JSON 文档（含 checkpoint、cognition、affect…）
appendRow(table, row) / queryRows(table, where)   // events / memories / deliveries / threads / agenda / activity
now()                            // 时间源（便于测试注入）
```

- JSON 侧：`getState/patchState` 就是现在的 `read()/tx()`，`appendRow` 落到数组。
- SQLite 侧：`getState/patchState` 落到 `runtime_state` 的 KV（或一个 `state_doc` 行），`appendRow` 落到对应表。
- **两个实现共用同一份逻辑代码**，语义由构造保证一致，而不是靠测试去追。

代价：`life-store.mjs` 需要拆成「原语 + 逻辑」两层（约 1500 行里的 60% 是逻辑）。这是 M1 契约之外的内部重构，**必须先批准**。

### 4.2 风险二：`memory.context()` 的同步性其实不是问题

前面担心的「SQLite 异步 vs 同步拼装」在现状下不存在：

- `memory-api.context()` 不访问 store；
- `captureContext` 本来就是 `async`；
- `compileSnapshot`/`contextSnapshot`/`context`/`reader` 只吃「快照对象」。

所以 M2 只要保证「SQLite 能同步返回 state 快照」，这 5 个方法就是纯逻辑复用。

### 4.3 风险三：`node:sqlite` 的同步阻塞

`DatabaseSync` 同步执行，会阻塞事件循环。当前规模（321 事件 / 71 记忆 / 5.7MB）下，单次查询在毫秒级；风险在于 FTS 大查询与归档扫描。
**约束**：M2 的 SQLite 实现里，单查询超过 2000 行必须分页；Port 层不提供「全表遍历」的新方法。

### 4.4 风险四：文件型数据仍不在 SQLite 里

`identity.md` / `owner.md` / `diary/*.md` / `tasks/*.md` / `growth/style.md` / persona 都是文件（`memory/*.md`）。M2 **不迁移**它们：`memory.context()` 继续读文件，SQLite 只承载事件、记忆行、投递、线程、租约等结构化数据。这一点要写进交付说明，避免「SQLite 化不全」被误读为遗漏。

### 4.5 风险五：持久化与并发

- 连接：单进程单连接 + `journal_mode=WAL` + `synchronous=FULL`（设计已定）；跨进程写靠 `busy_timeout=5000` + 现有命名管道锁，**不新增数据库依赖**。
- 崩溃：沿用 M2.1 已验证的 `tx()`（BEGIN IMMEDIATE + 回滚 + 不重放 `TXN_UNKNOWN`）。
- 重开：`close()` 后重新 `openStorage()` 必须能读回全部数据（M2-C 用例）。

---

## 5. 接口映射表（48 个方法 → 层级 / SQLite 落点）

| # | 命名空间.方法 | 层级 | SQLite 落点 / 说明 |
|---|---|---|---|
| 1-4 | `events.record/search/allEvents/sources` | 原语 | `events`、`events_fts`、`archive_events`、`archive_fts` |
| 5 | `events.archive` | 逻辑 | 复用 M2.1 归档状态机 |
| 6 | `events.rebuildIndex` | 逻辑 | 重建派生摘要（同一逻辑） |
| 7 | `context.captureContext` | 逻辑(async) | 用原语取快照 → 编译 |
| 8-9 | `context.compileSnapshot/contextSnapshot` | 逻辑 | 纯函数 |
| 10-11 | `context.context/reader` | 逻辑 | 纯函数 |
| 12-13 | `memory.remember/runtimeContext` | 逻辑 | `remember` = 写 memories 行 + 镜像账本（同事务） |
| 14 | `memory.context` | 逻辑 | 委托 memory-api（文件） |
| 15-20 | `memory.propose/review/revoke/suppress/consolidate/preferences` | 逻辑 | `memories` 行 + 状态机 |
| 21 | `memory.status` | 逻辑 | 聚合计数 |
| 22 | `memory.repair` | 未实现 | 保持 rejection |
| 23-25 | `delivery.recordDelivery/recordScheduler/recordVisibility` | 原语 | `deliveries` / `scheduler_state` |
| 26-28 | `delivery.check/reserve/settle` | 逻辑 | 去重与回执状态机 |
| 29-31 | `threads.*` | 逻辑 | `threads` 行 |
| 32-37 | `activity.*` | 逻辑 | `activity_leases` / `activity_budget` |
| 38-39 | `agenda.add/done` | 逻辑 | `agenda` 行 |
| 40-42 | `legacy.*` | 逻辑 | 读旧文件（与引擎无关） |
| 43-47 | `ops.status/pause/export/checkpointStatus/replayCheck` | 逻辑 | 聚合视图 |
| 48 | `ops.repair` | 未实现 | 保持 rejection |

---

## 6. 需要你批准的一件事（M2-B 的前置）

**建议：M2-B 先做分层，再做 SQLite。**

1. 从 `life-store.mjs` 抽出 `StorageLogic`（36 个逻辑方法）+ `StorageKernel` 接口（约 14 个原语）。
2. `JsonStorage` 改成「logic + json kernel」，**行为不变**（A–G 全部保留，跑一遍证明零回归）。
3. 新增 `SqliteStorage`（logic + sqlite kernel），复用 M2.1 的 store.mjs 作为 kernel 底座。
4. A–G 参数化跑两个引擎，逐项比对。

如果你不接受这次分层，替代方案是「48 个方法各写两份」——我可以在交付里把差异清单做出来，但预计 `delivery.settle`、`activity` 两类会不可收敛。

**M2-A 到此停止，等你选：批准分层，或要求我按双份实现继续。**
