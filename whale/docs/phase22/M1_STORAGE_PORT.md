# 阶段 2.2 / M1：StoragePort + JsonStorage

> 基线：`design/sqlite-runtime` 的 `c14b330`（阶段 2.2 设计 v3，已通过）。
> 分支：`impl/storage-port`。
> 本阶段只做「唯一入口 + JSON 实现 + 契约测试 + 旁路审计」，不改任何业务语义、不部署、不建库。
> 方法计数以 `PORT_METHODS` 源码为准：9 个命名空间、**48 个方法**（events 6 · context 5 · memory 11 · delivery 6 · threads 3 · activity 6 · agenda 2 · legacy 3 · ops 6）。

## 1. 交付物

| 文件 | 作用 |
|---|---|
| `whale/tools/lib/storage/errors.mjs` | 错误契约：`StorageError` + 固定 `code` |
| `whale/tools/lib/storage/port.mjs` | `PORT_METHODS` 接口清单、`openStorage()` 唯一构造入口、`assertPortShape()` |
| `whale/tools/lib/storage/json.mjs` | `JsonStorage`：把现有 `life-store` / `memory-api` 包成 Port |
| `whale/tests/storage-contract.test.mjs` | 契约测试 A–G |
| `whale/tests/storage-contract-child.mjs` | 独立 HOME 子进程，用于「Port vs 直连」对照 |

## 2. 接口（M1 版本）

`openStorage({ engine: 'json', cfg, dshHome?, account?, owner?, life? })` 返回：

| 命名空间 | 方法 |
|---|---|
| `events` | `record(kind, data, dedupKey)` · `search(q, opts)` · `allEvents(opts)` · `sources(ids)` · `archive()` · `rebuildIndex()` |
| `context` | `captureContext(taskId, query, scene, sessionId, opts)` · `compileSnapshot(state, query, scene, options)` · `contextSnapshot(query, scene, options)` · `context(query, scene)` · `reader(scene)` |
| `memory` | `remember(entry)` · `runtimeContext(opts)` · `context(opts)` · `propose(input)` · `review(id, action, opts)` · `revoke(id)` · `suppress(id, value)` · `consolidate(input)` · `preferences(candidate, scene, snapshot)` · `status()` · `repair()`（显式未实现） |
| `delivery` | `recordDelivery(record)` · `recordScheduler(kind, data)` · `recordVisibility(receipt, result)` · `check(request)` · `reserve(request)` · `settle(token, opts)` |
| `threads` | `closeThread(key, reason)` · `reviewWake(key)` · `reopenThread(key, eventId, opts)` |
| `activity` | `beginActivity()` · `consumeActivity(leaseId)` · `endActivity(leaseId)` · `scheduleActivity(trigger, dueAt)` · `beginScheduledActivity()` · `finishScheduledActivity(activityId, delivered)` |
| `agenda` | `add(text)` · `done(id, result)` |
| `legacy` | `bind(name, visibility)` · `legacyRecall(scene, query)` · `legacySource(scene, ref)` |
| `ops` | `checkpointStatus()` · `replayCheck()` · `export()` · `status()` · `pause(value)` · `repair()`（显式未实现） |

设计 §4.5 明确「不进 Port」的装配方法：`attachAffect` / `attachDiary` / `attachDynamicMemory` / `attachCognition`（由 `openStorage()` 内部完成，不是持久化原语），在 `port.mjs` 里以 `NOT_IN_PORT` 常量列出。

**统一 Promise 契约（M1 修订 2）**：所有公开方法都返回 Promise。原本同步的 life-store 方法由 `JsonStorage` 用 `async` 包装；原本异步的（`memory.remember` / `memory.runtimeContext` / `context.captureContext`）保持异步。返回值内容不变，底层错误原样透传（不吞错）。未实现方法以 **Promise rejection** 形式抛 `STORAGE_NOT_IMPLEMENTED`。

## 3. 错误契约

| code | 含义 |
|---|---|
| `STORAGE_PORT_INCOMPLETE` | 实现缺少契约方法（`assertPortShape` 在 `openStorage` 内强制） |
| `STORAGE_UNKNOWN_ENGINE` | `engine` 不是已知实现 |
| `STORAGE_NOT_IMPLEMENTED` | M1 刻意未实现，带 `method` 明细 |
| `STORAGE_INVALID_ARGUMENT` / `STORAGE_READ_FAILED` / `STORAGE_WRITE_FAILED` / `STORAGE_LOCK_TIMEOUT` / `STORAGE_CORRUPT` | 预留：M2/M4 实现使用 |

调用方可以按 `code` 分支，**不得依赖 message 文案**。

## 4. JsonStorage 的语义承诺

每个方法都是**直接转发**，不做参数归一化、不补默认值、不转换异常 —— 唯一例外是 `memory.repair` / `ops.repair` 显式抛 `STORAGE_NOT_IMPLEMENTED`。

`_life` 字段暴露底层 store，**仅供 Port 内部与审计脚本**（跨进程锁、目录指纹）；业务代码读取它即视为旁路，审计会失败。

## 5. 契约测试结果（M1 验收 1–4）

| 用例 | 断言 | 结果 |
|---|---|---|
| A 形状 | `openStorage` 返回的命名空间与方法集合与 `PORT_METHODS` 完全一致 | ✅ |
| B 形状缺失 | 缺方法时 `STORAGE_PORT_INCOMPLETE` | ✅ |
| C 未知引擎 | `engine:'sqlite'` → `STORAGE_UNKNOWN_ENGINE` | ✅ |
| D 未实现 | `memory.repair` / `ops.repair` 显式抛错，不静默 | ✅ |
| E 零语义变化 | 同一脚本、**各自独立 HOME 的子进程**，`port` 与 `legacy` 输出逐字节相同（事件、记忆、context、status 计数、归档） | ✅ |
| F 记忆一致性 | `port.memory.context` 的 `text` 与 `sections` 与 `memory-api.context` 完全一致 | ✅ |
| G 接口覆盖 | 遍历 `PORT_METHODS`：命名空间/方法齐全、每个方法 `constructor.name === 'AsyncFunction'`、`ops.status()` 真调用返回 Promise；未实现的 `memory.repair` / `ops.repair` 以 rejection 带 `STORAGE_NOT_IMPLEMENTED` | ✅ |

运行：

```bash
node tests/storage-contract.test.mjs
# 预期：6 项全过，最后一行 "storage 契约测试通过"
```

E 必须用子进程的原因：`memory` / `life` 模块在 import 时就把 HOME/DSH_HOME 解析成常量，进程内切 env 无效；同进程对照会读到同一份 owner.md 并产生重复写入。

## 6. 旁路审计（M1 验收 4）

直接 import 存储模块的文件（不含 `tools/lib/storage/`）：

| 文件 | 引用 | 处置 |
|---|---|---|
| `whale/lib/scheduler.js:13` | `memory-api.runtimeContext` | M1 期间保留（唤醒链路已验证）；M2 改为 `openStorage(...).memory.runtimeContext` |
| `whale/tools/lib/memory.mjs:20` | `memory-api`（remember/context/status/repair） | 属于「记忆命令层」，不是业务旁路；M2 起改走 Port |
| `whale/tools/lib/expression.mjs:3` | `fingerprint` | 纯工具函数，不访问存储；不迁 |
| `whale/tools/lib/expression-eval.mjs:3` | `fingerprint` | 同上 |
| `whale/tools/lib/life-migration.mjs:3` | `fingerprint` / `archiveDigest` | 同上 |
| `whale/tools/lib/life-runtime.mjs:2` | `createLifeStore` | 当前工厂；M2 之后由 `openStorage` 取代，保留为兼容层 |

间接入口 `lifeStore()`：21 个文件、34 处（`lib/index.js` 5、`tools/commands/*.mjs` 24、`tools/lib/life-runtime.mjs` 3、`tools/lib/memory-api.mjs` 4）。M1 不批量改这些调用点 —— 按设计，迁移动的是「构造入口」，调用点保留 `lifeStore()` 也能工作，M2 再逐个换成 `openStorage().<ns>`。

**审计规则（M1 起执行）**：新增代码里出现 `createLifeStore(` 或直接 import `life-store.mjs`，即判旁路失败。

## 7. M1 明确的未实现与限制

1. `memory.repair` / `ops.repair`：M1 抛 `STORAGE_NOT_IMPLEMENTED`。它们属于运维通道（设计 §7.5 非持久化），与 M4 的 outbox/镜像修复一起接。
2. 业务调用点尚未迁移：M1 只提供入口与契约，`lib/index.js`、`tools/commands/*.mjs` 仍走 `lifeStore()`。这是有意的最小改动。
3. 没有 SQLite：`engine` 只有 `json`，`sqlite` 直接 `STORAGE_UNKNOWN_ENGINE`。
4. 未新增任何存储文件、未改 JSON 结构、未改 schema。

## 8. 边界确认

- `main` 未动（仍 `d8ed781`）。
- 未创建 `momo.sqlite`、未改生产 JSON、未部署、未恢复桃桃（windows=0 / skipChance=1 / dm=false / comment=false）。
- 生产 `plugins-src` 目录未被写入。

## 9. 下一步（需单独批准）

M2：`SqliteStorage` + 契约测试（同一组 A–G 用在 SQLite 实现上），仍不接线业务、不建生产库。


## 10. 修订 2（评审 m05743 后）：接口对齐 + 统一 Promise 契约

评审指出三处偏离批准的契约，已在同一个 M1 补丁内修掉，**没有迁移任何业务调用点，也没有接入 SQLite**。

### 10.1 接口对齐设计 §4.5（P1）

以 `design/sqlite-runtime @ c14b330` 的 §4.5 为准，补齐并恢复独立命名空间：

| 变化 | 说明 |
|---|---|
| 新增 `context` 命名空间 | `captureContext` / `compileSnapshot` / `contextSnapshot` / `context` / `reader`。原先 `context` 只有一个方法且挂在 `memory` 下，与设计不符。 |
| `events.sources` | 补上（`store.sources(ids)`）。 |
| `delivery.check` | 补上（`store.check(request)`）。 |
| `activity.beginScheduledActivity` / `finishScheduledActivity` | 补上（定时活动租约，参数 `(activityId, delivered)`）。 |
| `legacy.legacyRecall` / `legacy.legacySource` | 补上（`(scene, query)` / `(scene, ref)`）。 |

参数与返回值逐一按 `life-store.mjs` 的真实签名对齐，不是空函数；`captureContext` 的实际定义在 `lib/cognition.mjs:351`
（`async captureContext(taskId, query, scene, sessionId, {excludeEventIds, sessionRole, migrateFailedLegacy})`），`memory-context` 的读取链路保持原样。

### 10.2 统一 Promise 契约（P1）

- **所有公开方法都返回 Promise**：原本同步的 life-store 方法由 `JsonStorage` 用 `async` 包装；原本异步的（`memory.remember` / `memory.runtimeContext` / `context.captureContext`）保持异步。
- 返回值内容不变（同步方法的 `undefined` 仍是 `undefined`，对象仍是同一个对象引用），底层异常原样透传，不做包装或吞错。
- 未实现方法（`memory.repair` / `ops.repair`）改为 **async 函数内 throw**，因此以 Promise rejection 形式出现，错误码仍是 `STORAGE_NOT_IMPLEMENTED`（`detail.method` 标出方法名）。

代价与补偿：`compileSnapshot` / `context` 这类原本同步的读方法在 Port 层多一次微任务；M1 不迁移业务调用点，所以尚无调用方受影响。M3 接线时会评估这些读路径（每轮 context 编译）的开销，必要时在 Port 内部保留同步的 `*Sync` 供内部使用（不进公开契约）。

### 10.3 G 接口覆盖测试

新增 G 用例：遍历 `PORT_METHODS` 断言 9 个命名空间、48 个方法全部存在且 `constructor.name === 'AsyncFunction'`；再真调用 `ops.status()` 断言返回 Promise 且能 resolve；`memory.repair` / `ops.repair` 用 D 用例断言 rejection 码。A–F 回归全部保留，7/7 通过。

### 10.4 旁路审计复核

新增的 `sources` / `check` / `beginScheduledActivity` / `finishScheduledActivity` / `legacyRecall` / `legacySource` 都只是转发 life-store 已有的公开方法，**没有新增任何直接文件访问**；`json.mjs` 仍然只 `import` `../life-store.mjs` 与 `../memory-api.mjs`。业务代码仍不在本补丁内，因此「业务侧 34 处 `lifeStore()` 调用点」清单不变。
