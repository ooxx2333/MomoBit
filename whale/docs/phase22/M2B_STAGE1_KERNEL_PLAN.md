# M2-B / 阶段 1：StorageLogic + StorageKernel 抽取方案（第一提交）

> 基线：`impl/sqlite-storage @ 3e79dfb`。本提交**只交方案**，不含代码抽取。
> 原因写在第 1 节：直接搬函数会在 `tx()` 这一层撕裂语义，先把边界钉死。

---

## 1. 为什么先交方案

`life-store.mjs` 的 70 个方法几乎全部长这样：

```js
agendaAdd(text){ return tx(s => { ...改 s.agenda...; return item }) }
```

也就是说「逻辑」与「事务」通过闭包 `tx(fn)` 绑死，而 `tx()` 本身（`life-store.mjs:45`）承担了：加载 state → 深拷贝 → 执行 →
写回 state → 更新 revision/checkpoint → **投影到 state.md** → 失败回滚。它还返回 `Promise`。

所以「把逻辑抽出来」等价于先回答三个问题：

1. `tx(fn)` 属于 kernel 还是 logic？（结论：**kernel**，因为它是持久化原语）
2. `tx` 的同步/异步边界在哪？（结论：`tx` 是 `async`，但内部回调 `fn` 必须保持同步——现有 70 个方法都这么用）
3. `event()` / `changeRevision()` / `str()` / `id()` / `now()` 是逻辑辅助还是原语？（结论：`event` 与 `changeRevision` 是**纯函数**，放 logic 侧工具集；`str/id/now` 是纯工具）

如果跳过这一步直接搬，`SqliteKernel` 的 `tx` 会出现「async 回调里再 await 查询」的写法，和 JSON 版的「同步改内存对象」语义必然分叉，而且测不出来。

---

## 2. 具体的内核原语（不是抽象动词）

下表是 `StorageKernel` 的**全部**原语，共 11 个。每行都给了真实签名与 JSON 侧的实现位置。

| # | 原语 | 签名 | JSON 实现 | SQLite 落点 |
|---|---|---|---|---|
| K1 | `read` | `async read(): State` | `loadState()`（深拷贝，含迁移与校验） | 从表组装 State（M2-B 先由 `state_doc` 行反序列化，同构） |
| K2 | `tx` | `async tx(mutator: (state) => T): T` | 现 `tx()`：加锁 → read → 深拷贝 → mutator → 写回 → revision/checkpoint → 投影 |
| K3 | `now` | `now(): number` | `Date.now()`（测试可注入） | 同 |
| K4 | `id` | `id(): string` | `crypto.randomUUID()` | 同 |
| K5 | `str` | `str(v, n=4000): string` | `String(v??'').slice(0,n)` | 同 |
| K6 | `archiveWrite` | `async archiveWrite(name, payload): {digest,path}` | 写 `archive/<name>` + 算 digest | 文件 + `archives` 行（复用 M2.1 状态机） |
| K7 | `archiveRead` | `async archiveRead(name): {payload,digest,verified}` | 读文件 + `archiveDigest()` 校验 | 同（文件是归档的权威载体，DB 只存索引） |
| K8 | `checkpoint` | `async checkpoint(): State` | 读 `checkpoint.json`（缺失则 read） | `runtime_state('checkpoint')` |
| K9 | `lock` | `async lock(): release` | `acquireProcessLock()`（命名管道） | 同（跨进程仍是文件锁，不引入 DB 锁） |
| K10 | `project` | `async project(state): void` | 写 `state.md` 投影 | 投影仍写文件（模型读的是 md） |
| K11 | `meta` | `meta(): {dir, fp, cfg}` | 目录/指纹/配置快照 | 同 |

不进 kernel 的东西（写清楚，避免以后偷偷混进来）：`memory/*.md`（identity/owner/diary/tasks/style）、persona、pool、ups、interest、traffic ——它们**不是** life state 的一部分，M2 不迁。

---

## 3. 逻辑层的职责

`StorageLogic` = 36 个业务方法，只依赖 K1–K11，规则原样搬运：

| 命名空间 | 方法 | 用到的原语 |
|---|---|---|
| events | `archive` | K1 K2 K6 K3 |
| events | `rebuildIndex` | K1 K2 |
| context | `captureContext` / `compileSnapshot` / `contextSnapshot` / `context` / `reader` | K1（快照）+ 纯函数编译 |
| memory | `remember` / `runtimeContext` / `context` | K1 K2 K7（镜像）+ memory-api 纯逻辑 |
| memory | `propose` `review` `revoke` `suppress` `consolidate` `preferences` | K1 K2 |
| delivery | `check` `reserve` `settle` | K1 K2 + `threads` 规则 |
| threads | `closeThread` `reviewWake` `reopenThread` | K1 K2 |
| activity | `begin/consume/end/schedule/beginScheduled/finishScheduled` | K1 K2 K3 |
| agenda | `add` `done` | K1 K2 K3 K4 K5 |
| legacy | `bind` `legacyRecall` `legacySource` | K11（读旧文件，与引擎无关） |
| ops | `status` `pause` `export` `checkpointStatus` `replayCheck` | K1 K2 K8 K10 |

`events.rebuildIndex` 与 `context.*` 是**纯计算**，可以做成 `logic/pure.mjs`，两个引擎共用，无法分叉。

---

## 4. 事务边界（写进契约的硬约束）

1. `tx(fn)` 的 `fn` **必须同步**：可以读改 `state` 对象，但不能 `await`。需要异步 IO（归档文件）时，先 `read()` 算好，再在 `tx` 里只做内存变更。
2. `tx` 内部不得再调 `tx`（现有代码通过 `api.xxx()` 组合，提取时改为直接操作 `state`）。
3. 跨进程一致性靠 K9 的锁；SQLite kernel 的 `tx` = `BEGIN IMMEDIATE` + 同步语句 + `COMMIT`，`busy_timeout=5000`，失败重试策略与 M2.1 `tx()` 相同（COMMIT 失败抛 `TXN_UNKNOWN` 不重放）。
4. 归档写入是「文件 + 索引」两段式，必须沿用 M2.1 的 `prepared → file_written → indexed → completed` 状态机，不允许回退到「先改 DB 再写文件」。

---

## 5. 抽取顺序与验收门

| 步 | 内容 | 验收 |
|---|---|---|
| S1 | 把 `life-store.mjs` 的 `read/tx/now/str/id/changeRevision/project/checkpoint` 暴露成 `createKernel()`（JSON），`life-store` 改为内部调用它 | A–G 全绿；`state.json` 字节级对比（同一操作序列前后一致） |
| S2 | 抽 `agenda` + `ops.pause/status/export`（低风险，验证 seam） | 新增 `logic-agenda.test.mjs`：与旧实现逐字段对比（归一化 id/at） |
| S3 | 抽 `events.archive` + `rebuildIndex` + `threads` | 归档状态机回归；A–G 全绿 |
| S4 | 抽 `delivery` + `activity`（高风险时序） | 并发/时序用例；与旧实现逐场景对比 |
| S5 | 抽 `memory.*` + `context.*`（纯计算挪 `logic/pure.mjs`） | `memory.context` 文本哈希与旧实现一致 |
| S6 | 抽 `legacy` + `ops` 其余 | A–G 全绿；`status()` 输出逐字段对比 |

每一步独立提交、独立跑 A–G；**S1–S6 全部完成后**才写 `SqliteKernel`。

---

## 6. SqliteKernel 计划（S6 之后）

- 复用 M2.1 `openStore()` 作为底座（events/memories/mirror/archives 表已验收）。
- K1 `read`：先由 `state_doc`（`runtime_state('life.state')`）反序列化整份 State；表级拆解（events/memories/deliveries…）放到 M2-D 之后再评估——**先保证语义一致，再谈表级优化**。
- K2 `tx`：`BEGIN IMMEDIATE` → 反序列化 → mutator → 序列化回写 → `COMMIT`；投影 K10 仍写 `state.md`。
- K6/K7：直接调用 Adapter 的 `beginArchive/indexArchive/completeArchive/verifyArchive`。
- K9：沿用命名管道锁，不用 SQLite 锁替代。

这个「整份 state_doc 落 SQLite」的形态会被明确标注为**过渡态**：它保证语义零漂移，但不提供表级并发与部分更新收益；表级化是 M3 的事，不在 M2 承诺。
