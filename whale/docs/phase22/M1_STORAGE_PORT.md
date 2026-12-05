# 阶段 2.2 / M1：StoragePort + JsonStorage

> 基线：`design/sqlite-runtime` 的 `c14b330`（阶段 2.2 设计 v3，已通过）。
> 分支：`impl/storage-port`。
> 本阶段只做「唯一入口 + JSON 实现 + 契约测试 + 旁路审计」，不改任何业务语义、不部署、不建库。

## 1. 交付物

| 文件 | 作用 |
|---|---|
| `whale/tools/lib/storage/errors.mjs` | 错误契约：`StorageError` + 固定 `code` |
| `whale/tools/lib/storage/port.mjs` | `PORT_METHODS` 接口清单、`openStorage()` 唯一构造入口、`assertPortShape()` |
| `whale/tools/lib/storage/json.mjs` | `JsonStorage`：把现有 `life-store` / `memory-api` 包成 Port |
| `whale/tests/storage-contract.test.mjs` | 契约测试 A–F |
| `whale/tests/storage-contract-child.mjs` | 独立 HOME 子进程，用于「Port vs 直连」对照 |

## 2. 接口（M1 版本）

`openStorage({ engine: 'json', cfg, dshHome?, account?, owner?, life? })` 返回：

| 命名空间 | 方法 |
|---|---|
| `events` | `record(kind, data, dedupKey)` · `archive()` · `allEvents({archives})` · `search(q, {limit, archives, scene})` · `rebuildIndex()` |
| `memory` | `remember(entry)` · `runtimeContext(opts)` · `context(opts)` · `propose(input)` · `review(id, action, opts)` · `revoke(id)` · `suppress(id, value)` · `consolidate(input)` · `preferences(candidate, scene, snapshot)` · `status()` · `repair()`（显式未实现） |
| `delivery` | `reserve(request)` · `settle(token, opts)` · `recordDelivery(record)` · `recordScheduler(kind, data)` · `recordVisibility(receipt, result)` |
| `threads` | `closeThread(key, reason)` · `reviewWake(key)` · `reopenThread(key, eventId, opts)` |
| `activity` | `beginActivity()` · `scheduleActivity(trigger, dueAt)` · `consumeActivity(leaseId)` · `endActivity(leaseId)` |
| `agenda` | `add(text)` · `done(id, result)` |
| `legacy` | `bind(name, visibility)` |
| `ops` | `pause(value)` · `status()` · `export()` · `checkpointStatus()` · `replayCheck()` · `repair()`（显式未实现） |

同步/异步：除 `memory.remember` / `memory.runtimeContext` 保持 Promise（与 `memory-api` 一致），其余全部同步。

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

M2：`SqliteStorage` + 契约测试（同一组 A–F 用在 SQLite 实现上），仍不接线业务、不建生产库。
