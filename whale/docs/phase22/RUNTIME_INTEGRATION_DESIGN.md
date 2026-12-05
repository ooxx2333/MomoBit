# 阶段 2.2：SQLite 与记忆运行时接入（设计稿）

> 状态：**设计，不是实现**。本文件只描述架构、接口、边界与验收条件。
> 基线提交：`395fe5a`（阶段 2.1 迁移工具最终验收版）。
> 本阶段不创建生产库、不改生产 JSON、不部署、不恢复桃桃。

---

## 0. 一句话方案

把「一个 JSON 存储」变成「一个存储接口 + 三个实现」：

```
调用方（CLI / 调度器 / 投递 / 飞书桥 / B站命令）
        │  只认 StoragePort
        ▼
   StoragePort（统一入口）
        ├── JsonStorage      —— 现有 life-store + memory-api 行为，零语义变化（默认）
        ├── ShadowStorage    —— 双读：JSON 为准，同时读 SQLite 并比对差异
        └── DualWriteStorage —— 双写：JSON 权威，SQLite 跟随（失败进 outbox 补偿）
```

阶段目标是**把调用方收敛到一个入口**，再让这个入口能换实现；不是一次性替换存储。

---

## 1. 目标与非目标

### 目标

1. **单一入口**：运行时不再各自 `lifeStore()` / 直接读 `memory/*.json`，统一走 `StoragePort`。
2. **可切换**：`storage.mode = json | shadow | dual | sqlite`，切换只改配置不改代码。
3. **可观测**：影子阶段每天产出差异报告；双写阶段产出六项一致性指标。
4. **可回滚**：任何时刻能回到 JSON 权威，且不丢事件。
5. **不破坏**：行为、推送配置、评论/私信文案、调度节奏都不变。

### 非目标

- 不做迁移工具（已完成，阶段 2.1）。
- 不重新设计记忆语义（不新增记忆类型、不改人设注入）。
- 不引入第二个数据库依赖（继续用 `node:sqlite`）。
- 不改飞书侧 Python 代码，只在桥接层做接口适配。
- 不在本阶段切到 SQLite 权威。

---

## 2. 现状盘点

### 2.1 调用面（实测）

| 层 | 位置 | 现状 |
|---|---|---|
| 插件运行时 | `lib/index.js`（5 处）、`lib/scheduler.js`（1 处） | `lifeStore()` 直接拿单例 |
| 投递 | `lib/session-delivery.js` | 通过 `scheduler.contextGeneration()` 拿记忆文本 |
| CLI 命令 | `tools/commands/*.mjs` 约 30 个文件 | 各自 `lifeStore()` |
| 记忆 API | `tools/lib/memory-api.mjs` | `remember()` 先写 life 事件再写 `memory/*.md` 镜像 |
| 飞书 | `feishu/bridge.py` | 只读 `persona.md`，不读记忆 |

`lifeStore()` 调用点合计 **40+ 处**，`createLifeStore()` 是唯一构造入口（`tools/lib/life-runtime.mjs`）。

### 2.2 两条读路径

- **真实投递路径**：`session-delivery.js → scheduler.contextGeneration() → life.captureContext()`（按 scene 过滤事件，编译成文本）。
- **新统一入口**：`memory.context()`（阶段 1 加入），目前**没有接进投递**，只有 CLI 调用。

阶段 1.1 已经让 `runtimeContext()` = `captureContext()` + `context()` 的包装，但调用方仍是 `captureContext`。

### 2.3 两套写路径

- life 事件：`store.record(kind, data, dedupKey)` → `<dshHome>/whale-life/<fp>/state.json`（单文件 + 进程锁 + checkpoint）。
- 记忆镜像：`memory-api.remember()` → 事件 + `memory/owner.md|diary|tasks|growth/style.md` 追加（带 `<!-- ev:id -->`）。

两边的幂等键不同：事件用 `dedupeKey`，镜像用 marker。

### 2.4 权威与并发

- 权威：`state.json`（单一 JSON，`revision` + `digest`）。
- 并发：`tx()` + Windows 命名管道进程锁（重试 80×50ms≈4s，超时抛错）。
- 归档：`archive/*.json` + digest，超量时热区迁归档。

---

## 3. 架构

### 3.1 分层

```
tools/lib/storage/port.mjs        接口定义（JSDoc + 运行时自检）
tools/lib/storage/json.mjs        JsonStorage：包装现有 life-store + memory-api
tools/lib/storage/sqlite.mjs      SqliteStorage：包装阶段 2.1 的 store.mjs（只用到已验收的方法）
tools/lib/storage/shadow.mjs      ShadowStorage：双读 + 差异比对
tools/lib/storage/dual.mjs        DualWriteStorage：JSON 权威 + SQLite 跟随 + outbox
tools/lib/storage/index.mjs       openStorage(cfg)：按配置返回实现；单例复用
```

`openStorage()` 是唯一构造函数，替换 `tools/lib/life-runtime.mjs` 里的 `lifeStore()`。

### 3.2 为什么不直接在 life-store 里加 SQLite

1. `life-store.mjs` 已经有 1000+ 行、职责很重（事件、记忆、提案、草稿、租约、线程、投递账本）；
2. 迁移工具验收的是「Adapter 语义」，不是「life-store 语义」；
3. 影子/双写需要**同一时刻读两条路径**，只能在上层做；
4. 回滚要求：删掉 `storage/sqlite.mjs` 即可回到纯 JSON。

---

## 4. StoragePort 接口

按「读 / 写 / 维护」三类。所有方法返回 Promise（SQLite 侧天然异步；JSON 侧包一层），调用方统一 `await`。

### 4.1 写

| 方法 | 语义 | 幂等键 |
|---|---|---|
| `record(kind, data, dedupeKey?)` | 追加一条 life 事件 | `dedupeKey`；无则自动生成 `id` |
| `recordWithMirror(event, mirror)` | 事件 + 镜像账本同事务 | `event.id` |
| `remember(input)` | 记忆写入（kind/text/confidence/source/task） | `mem:<kind>:<sha256(text)>` |
| `settle(token, {status, receipt, verified})` | 未确认发送结算 | `token` |
| `reserve(request)` / `check(request)` | 发送预留/检查 | `request.id` |
| `closeThread` / `reopenThread` / `reviewWake` | 线程状态 | `key` |

### 4.2 读

| 方法 | 语义 |
|---|---|
| `search(query, opts)` | 事件检索（保留 100 条上限的性能语义） |
| `allEvents({archives})` | 全量读取（迁移/重建用，不限制 100） |
| `context({scene, query, requestId, excludeEventIds})` | **唯一运行时记忆入口**：返回 `{text, sections, warnings, used}` |
| `checkpoint()` / `checkpointStatus()` / `replayCheck()` | 状态检查点 |
| `sources(ids)` | 按 id 取事件 |
| `mirrorStatus()` / `pendingEntries()` | 镜像账本 |

### 4.3 维护

| 方法 | 语义 |
|---|---|
| `repair(opts)` | 补写未完成镜像 / 重建账本 |
| `prune(opts)` | 归档、裁剪 |
| `stats()` | 计数、大小、模式 |
| `close()` | 释放句柄（进程退出/测试用） |

### 4.4 错误契约

统一前缀，调用方可分支：

| 错误码 | 含义 | 调用方处理 |
|---|---|---|
| `STORAGE_NOT_FOUND` | 存储未初始化 | 降级 + 明确告警 |
| `STORAGE_LOCK_TIMEOUT` | 进程锁超时 | 报错，不静默成功 |
| `STORAGE_CONFLICT` | 幂等键冲突且内容不同 | 报错，绝不覆盖 |
| `STORAGE_CORRUPT` | 文件/库损坏 | 拒绝写入，提示 repair |
| `STORAGE_UNAVAILABLE` | 影子/双写目标不可用 | 主路径继续，记指标 |

---

## 5. 兼容层：谁接到哪

| 调用点 | 现在 | 阶段 2.2 |
|---|---|---|
| `lib/index.js`（设置页/巡检/配额） | `lifeStore()` | `openStorage(cfg)` |
| `lib/scheduler.js` | `getLife()` + `captureContext` | `openStorage(cfg).context(...)` |
| `lib/session-delivery.js` | `contextGeneration()` | 不变（内部走 Port） |
| `tools/commands/*.mjs` | `lifeStore()` | `openStorage(cfg)` |
| `tools/lib/memory-api.mjs` | 直接调 life | 接受 `storage` 参数，由调用方注入 |
| `feishu/bridge.py` | 只读 persona | 不变；若将来读记忆，走 `dsh` 子命令而非新协议 |

原则：**Python 侧不直连 SQLite**。飞书要读记忆时，走 `dsh` 调 CLI（`memory context --scene feishu --json`），保持单一存储进程。

---

## 6. 影子读取（阶段 A）

### 6.1 做什么

`shadow` 模式下：
1. 主读 = JSON（权威），返回结果照常；
2. 副读 = SQLite，同一参数再查一次；
3. 比对两者结果，把差异写 `~/.bili-ai/storage/shadow-diff.jsonl`；
4. 副读失败**不影响**主读，但计入 `shadow.errors`。

### 6.2 比对什么

| 项 | 比对方式 | 容忍 |
|---|---|---|
| 事件集合 | id 集合的对称差 | 必须为 0 |
| 事件内容 | `eventHash` 三元组 | 必须一致 |
| 检索排序 | 前 20 条 id 序列 | 允许位置差 ≤ 2 |
| 记忆文本 | 分区文本 hash | 允许 empty 分区差异 |
| 预算截断 | 是否截断 + 截断点 | 必须一致 |

### 6.3 差异分级

- `P1`：集合差 / 内容 hash 不一致 → 记录并**阻断切读**；
- `P2`：排序/预算差异 → 记录，不阻断；
- `P3`：文本措辞差异（如日期格式）→ 记录，抽样人工看。

### 6.4 产出

`shadow-diff.jsonl` 每条：`{at, scene, op, severity, detail, jsonDigest, sqliteDigest}`；日报汇总到 `storage/reports/shadow-YYYY-MM-DD.json`。

---

## 7. 双写（阶段 B）

### 7.1 顺序

```
JSON tx 提交成功
   → 写 outbox 行（同一进程内，先落盘）
   → 写 SQLite（事件 + 镜像，同事务）
   → 成功：outbox 标记 done
   → 失败：outbox 保留 pending，后台补偿（指数退避，上限 24h）
```

**SQLite 永远不是提交点**：JSON 提交成功即对调用方返回成功。SQLite 失败只影响一致性指标，不影响行为。

### 7.2 为什么要 outbox

- 避免「JSON 成功、SQLite 失败 → 事件丢失」；
- 避免反向依赖（不能先写 SQLite 再写 JSON，否则回滚时 SQLite 有脏数据）；
- 补偿可重放，天然幂等（`event.id` 唯一键）。

### 7.3 事务边界

| 操作 | JSON | SQLite |
|---|---|---|
| `record` | 单次 tx | 单事务（事件 + FTS 由触发器维护） |
| `remember` | 事件 + md 镜像 | 事件 + `mirrors` pending 同事务 |
| `settle` | 单次 tx | 单事务 |
| `prune/归档` | 文件移动 + 状态 | `archives` 状态机（阶段 2.1 协议） |

---

## 8. 一致性指标与切换门槛

沿用 v6 设计，六项每天算一次：

| # | 指标 | 期望 |
|---|---|---|
| 1 | 事件数（JSON vs SQLite） | 差 0 |
| 2 | 事件 id 集合 | 对称差 0 |
| 3 | 事件内容 hash（逐条） | 不一致 0 |
| 4 | 镜像账本（pending/completed 计数与状态） | 差 0 |
| 5 | 池子/兴趣/UP 映射 | 差 0 |
| 6 | 迁移恢复测试（临时库重跑 verify） | 通过 |

**切读条件**：影子 7 天，P1 差异 0、P2 ≤ 3/天且逐条有解释。
**切写条件**：双写 7 天，六项全 0，outbox 积压 0 超过 24h。
**切权威条件**：以上 + 一次「停 JSON 写、只读验证 24h」演练通过。

---

## 9. 切换与回滚

### 9.1 切换顺序

```
json → shadow（只读比对，7 天）
     → dual（写跟随，7 天）
     → sqlite-read（读切 SQLite，JSON 仍写）   ← 可回退点
     → sqlite（读写都在 SQLite，JSON 停止写，保留快照）
```

### 9.2 回滚

| 阶段 | 回滚动作 | 数据风险 |
|---|---|---|
| shadow | 改配置回 `json` | 无 |
| dual | 停 outbox 补偿，回 `json` | SQLite 落后，但 JSON 权威 |
| sqlite-read | 回 `dual` | 读回 JSON，无数据变化 |
| sqlite | 从 SQLite 反导 JSON（提供 `storage export-json`） | 需演练，且只允许在停写窗口做 |

反导工具是阶段 2.2 的**交付物之一**（否则最后一步不可逆）。

---

## 10. 配置

```json
{
  "storage": {
    "mode": "json",            // json | shadow | dual | sqlite-read | sqlite
    "sqlitePath": "",          // 默认 <dshHome>/whale-life/<fp>/momo.sqlite
    "shadow": { "sampleRate": 1, "diffDir": "" },
    "dual": { "outboxFlushMs": 5000, "maxLagSeconds": 300 },
    "report": { "dir": "" }
  }
}
```

所有字段有默认值；缺省即 `json`，行为与今天完全一致。

---

## 11. 故障与降级

| 故障 | shadow | dual | sqlite-read |
|---|---|---|---|
| SQLite 文件被删 | 报 P1，不切读 | 停止跟随，告警 | 回退 JSON 读 + 告警 |
| 库损坏 | 报 P1 | 停止跟随 | 回退 JSON 读 |
| 锁超时 | 跳过本次比对 | 记 outbox 重试 | 重试 3 次后回退 |
| 磁盘满 | 不写 diff | outbox 落盘失败 → 停写并告警 | 报错 |
| JSON 损坏 | 无法读 → 报错 | 停止（权威坏了） | 停止 |

原则：**影子/双写的失败不允许污染主路径**；读写切换的失败必须**显式报错**，不能静默返回空记忆。

---

## 12. 测试计划

| 层 | 测试 |
|---|---|
| 单元 | Port 契约测试：同一组用例跑 JsonStorage 与 SqliteStorage，结果必须一致 |
| 集成 | 42 个 CLI 命令在 `json` / `dual` 两种模式下冒烟（只读命令） |
| 差分 | 影子比对器自身：构造 10 类差异，验证分级正确 |
| 故障 | 锁占用、库损坏、outbox 积压、磁盘满（注入） |
| 长跑 | 临时 HOME 跑 24h 合成事件流，检查指标与内存/文件增长 |
| 回归 | 现有 6 个 memory 测试套件 + 迁移 28 项 |

---

## 13. 风险与未决问题

1. **`captureContext` 的语义在 SQLite 侧难以 1:1 复刻**（它读 events + memories + 派生的 scene 过滤）。影子阶段必须先证明「同一 scene 下文本 hash 一致」，否则切读会改变她的表达。
2. **单 JSON 的原子性 vs SQLite 事务**：JSON 侧一次 `record` 可能触发归档写文件，事务边界比 SQLite 宽。双写只能用 outbox 补偿，不能强求同事务。
3. **进程数**：CLI 子进程与插件宿主进程同时写 SQLite，需要 `busy_timeout` + 单写事务；阶段 2.1 的 Adapter 已支持，但未做多进程压测。
4. **飞书侧**：Python 进程不直连数据库；如果未来要求「飞书里回忆 B站 记忆」，需要新增 CLI 子命令而非 DB 共享。
5. **回导工具**未实现，切权威前必须完成。
6. **性能**：影子读会翻倍 IO；`sampleRate` 需要可调（默认 1，上线前降到 0.2 观察）。

---

## 14. 里程碑

| 阶段 | 内容 | 验收 |
|---|---|---|
| M0 | 本文档 | 用户 + ChatGPT 审阅通过 |
| M1 | `StoragePort` + `JsonStorage`（行为零变化） | 全部现有测试通过；调用点改完但行为不变 |
| M2 | `SqliteStorage` + 契约一致性测试 | 同一用例两种实现输出一致 |
| M3 | `ShadowStorage` + 差异报告 | 影子 7 天 P1=0 |
| M4 | `DualWriteStorage` + outbox + 指标 | 双写 7 天六项全 0 |
| M5 | 切读演练 + 回退演练 | 可一键回 `json` |
| M6 | 切权威（可选，需另行批准） | 停写演练通过 |

---

## 15. 本阶段交付物

1. `tools/lib/storage/port.mjs`（接口 + 契约测试）
2. `tools/lib/storage/{json,sqlite,shadow,dual,index}.mjs`
3. 40+ 调用点改为 `openStorage(cfg)`
4. `shadow-diff.jsonl` + 日报
5. `storage export-json`（回导）
6. `docs/phase22/REPORT.md`

---

## 16. 明确不做

- 不改用户推送配置、评论/私信规则、调度窗口。
- 不部署到生产插件目录。
- 不创建生产 `momo.sqlite`（除非进入 M4 且用户单独批准）。
- 不动 `main`。
- 不恢复桃桃（恢复是另一个独立决定）。
