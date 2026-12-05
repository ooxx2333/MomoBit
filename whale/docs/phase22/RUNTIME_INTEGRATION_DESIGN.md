# 阶段 2.2：SQLite 与记忆运行时接入（设计稿）

> 状态：**设计，不是实现**。本文件只描述架构、接口、边界与验收条件。
> 基线提交：`395fe5a`（阶段 2.1 迁移工具最终验收版）。
> 本阶段不创建生产库、不改生产 JSON、不部署、不恢复桃桃。

> **修订 v2（2026-12-05，针对审查意见）**：修复 outbox 崩溃窗口（改为「outbox 与事件同处 state.json 同一事务」）；
> 补全 StoragePort 接口清单（按命名空间分组，覆盖 life-store 全部公开方法）；影子比对升级为「最终 context 文本
> SHA-256 必须一致」的 P1 门槛；新增 DualWrite 逐操作契约与 outbox 故障矩阵；确定 staging HOME 验收与采样率策略。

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

### 4.5 完整接口清单（life-store 全部公开方法 → Port）

原则：**任何持久化数据都必须从 Port 进出**。下表按 life-store 的公开方法逐项归类；「不进 Port」的项必须写明理由。

| 命名空间 | 覆盖能力 | 对应 life-store / memory-api 方法 |
|---|---|---|
| `events` | 事件读写与检索 | `record`、`search`、`allEvents`、`sources`、`archive`、`rebuildIndex` |
| `context` | 运行时记忆读取（唯一入口） | `captureContext`、`compileSnapshot`、`contextSnapshot`、`context`、`reader` |
| `memory` | 记忆写入与治理 | `remember`（memory-api）、`propose`、`review`、`revoke`、`suppress`、`consolidate`、`preferences` |
| `delivery` | 投递账本与发送状态 | `recordDelivery`、`recordScheduler`、`recordVisibility`、`check`、`reserve`、`settle` |
| `threads` | 线程状态 | `closeThread`、`reviewWake`、`reopenThread` |
| `activity` | 租约与活动预算 | `beginActivity`、`consumeActivity`、`endActivity`、`scheduleActivity`、`beginScheduledActivity`、`finishScheduledActivity` |
| `agenda` | 议程 | `agendaAdd`、`agendaDone` |
| `legacy` | 旧来源绑定与召回 | `bindLegacy`、`legacyRecall`、`legacySource` |
| `ops` | 运维与一致性 | `checkpointStatus`、`replayCheck`、`export`、`status`、`pause`、`repair` |
| **不进 Port** | `attachAffect` / `attachDiary` / `attachDynamicMemory` / `attachCognition` | 理由：它们是**装配**（把子 API 挂到 store 上），不是持久化原语；由 `openStorage()` 内部完成 |

审计要求（实现阶段的验收项）：

1. 用脚本统计 `lifeStore(` / `createLifeStore(` 的调用点，迁移后必须为 0（测试与 Port 内部实现除外）。
2. 任何 `readFileSync/JSON.parse` 直接读 `state.json`、`memory/*.json`、`content-pool.json` 的代码，必须改为 Port 方法或标注 `// storage-bypass: <理由>` 并在报告中列出。
3. `lib/index.js`、`lib/scheduler.js`、`lib/session-delivery.js`、`tools/commands/*.mjs` 逐个走查，产出「调用点 → Port 方法」对照表附在实现报告里。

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

### 6.2 比对什么（切读 P1 门槛）

切读验收以**最终输出**为准，不以底层数据为准。以下任一项不一致即为 **P1**，阻断切读：

| 比对项 | 要求 |
|---|---|
| 事件 ID 集合 | 完全一致 |
| 事件内容 hash（逐条） | 完全一致 |
| scene 过滤结果（纳入/排除的事件与记忆 ID） | 完全一致；`bili` 不得读入 private-only 记忆，`public-reply` 不得读入主人档案与私人经历 |
| 记忆分区内容与顺序 | 完全一致（含 `extras`、`life-diary` 分区） |
| 预算截断位置 | 完全一致（SQLite 不得比 JSON 多塞或少塞） |
| warnings 类型与数量 | 完全一致；唯一例外：明确标注为「环境差异」的条目，且必须在报告里逐条解释 |
| `used` 引用 | 事件/记忆来源完全一致 |
| 检索排序（影响文本时） | 完全一致 |
| **最终 context 文本 SHA-256** | **完全一致（P1 硬门槛）** |

> 上一版把「记忆文本 hash 分区差异」列为可容忍的 P3 —— 该口径作废。只要最终文本 hash 不同，就是 P1。排序差异本身可以记为 P2 供定位，但**一旦导致文本 hash 不同就升级为 P1**。

影子失败（SQLite 打不开/查询报错）不计入 P1，但必须计入 `shadow.errors` 并在日报里单列；连续 3 天有 error 视为未通过。

### 6.3 差异分级

- `P1`：集合差 / 内容 hash 不一致 → 记录并**阻断切读**；
- `P2`：排序/预算差异 → 记录，不阻断；
- `P3`：文本措辞差异（如日期格式）→ 记录，抽样人工看。

### 6.4 产出

`shadow-diff.jsonl` 每条：`{at, scene, op, severity, detail, jsonDigest, sqliteDigest}`；日报汇总到 `storage/reports/shadow-YYYY-MM-DD.json`。

---

## 7. 双写（阶段 B）

### 7.0 结论先说：outbox 与事件同处一个 JSON 事务（方案 A）

`state.json` 本身就是 JSON 存储的提交点，所以 outbox **不需要独立的文件**：

```
JSON tx 开始（同一份 state.json）
   ├── s.events.push(event)
   └── s.outbox.push({ id, op, payload, status: 'pending', attempts: 0 })
JSON tx 提交（tmp + rename）
   ↓
后台消费者（同进程定时 + 启动时各一次）
   取 pending → 写 SQLite（幂等）→ 成功则 JSON tx 里标记 done
```

这样「事件写入成功但 outbox 没落盘」这个窗口**在结构上不存在**：两者是同一次 rename。

为什么可行：`life-store.tx()` 已经是「读 → 改 → tmp 写 → rename」的原子提交，outbox 只是同一对象里的一个新分区（`state.schema` 升 2，老文件读入时补 `outbox: []`）。

### 7.1 消费者（SQLite 侧）

| 步骤 | 行为 |
|---|---|
| 取任务 | `outbox` 中 `status='pending'` 且 `nextAttemptAt<=now` 的前 N 条（默认 50） |
| 执行 | 按 `op` 分派到 SQLite 语句（见 §7.2） |
| 成功 | JSON tx：`status='done'`、`doneAt`；SQLite 侧写入与标记同事务 |
| 失败 | JSON tx：`attempts++`、`lastError`、`nextAttemptAt = now + 2^n*5s`（上限 10 分钟） |
| 超限 | `attempts>=10` → `status='failed'`，写入告警事件 `storage-outbox-failed`，指标置红 |
| 启动 | 先跑一次消费，再启动定时器（5s） |

**幂等**：SQLite 侧一律 `INSERT ... ON CONFLICT(id) DO UPDATE`（事件）或 `INSERT OR IGNORE` + 内容比对（镜像/账本）；重复执行不改变结果。

**顺序**：同一账号的 outbox 必须**串行**消费（单进程、单写事务），避免事件先于其依赖（如 `memory` 先于 `mirror`）乱序。

### 7.2 逐操作契约（不允许一个通用任务类型糊过去）

| op | payload | 幂等键 | JSON 事务内动作 | SQLite 动作 | 失败重试 |
|---|---|---|---|---|---|
| `event` | 完整事件对象（含 data） | `event.id` | 事件 + outbox 同 tx | `upsert events`（hash 由 Adapter 重算校验） | 指数退避，重算 hash 后重试 |
| `memory` | `{id, kind, text, confidence, source, task, eventId}` | `mem:<kind>:<sha256(text)>` | 事件 + memory 引用 + outbox 同 tx | `upsert memories` + `mirrors` pending | 同 event；镜像失败不撤事件（阶段 1.1 语义） |
| `settle` | `{token, status, receipt, verified, at}` | `token` | pending 状态变更 + outbox 同 tx | `upsert mirrors`（completed/failed） | 只重试 SQLite 侧，不改 JSON |
| `reserve` | `{requestId, channel, target, textHash, at}` | `requestId` | reserve + outbox 同 tx | `upsert deliveries` | 同上 |
| `prune` | `{movedEventIds, archiveName, digest, path}` | `archiveName` | 归档状态 + outbox 同 tx | 走阶段 2.1 `beginArchive` 状态机 | 状态机恢复，不重放文件复制 |

补充规则：

- `remember()` 的 Markdown 镜像**仍由 JSON 侧完成**（它就是 JSON 权威的一部分）；SQLite 只记 `mirrors` 账本，不重写 md。
- `prune/archive` 的 outbox 最小：SQLite 侧的归档由阶段 2.1 协议的 `repair archives` 兜底，不靠 outbox 重放文件。
- 任何 op 的 payload 必须是**不可变快照**（深拷贝 + `canonicalJson` 后存），避免后续修改原对象导致重放不一致。

### 7.3 崩溃恢复矩阵（P1 修复的核心）

| 崩溃点 | JSON 状态 | SQLite 状态 | 恢复行为 |
|---|---|---|---|
| JSON tx 提交前 | 无事件、无 outbox | 无 | 调用方收到失败，无残留 |
| JSON 提交后、SQLite 写入前 | 事件 + outbox pending | 无 | 消费者重放；事件不丢 |
| SQLite 写入中（事务未提交） | outbox pending | 无（回滚） | 消费者重放；幂等 |
| SQLite 提交后、JSON 标记 done 前 | outbox pending | 已有 | 重放时 upsert 命中，内容一致 → 标记 done |
| 标记 done 时崩溃 | 可能 pending | 已有 | 同上，重复消费幂等 |
| outbox 自身损坏 | — | — | JSON tx 是原子写，不存在半份；若人工改坏 → `STORAGE_CORRUPT`，拒绝启动，提示 repair |

**兜底扫描（方案 B，作为安全网而非主路径）**：`storage repair --scan-outbox` 从 `allEvents({archives:true})` 反查「SQLite 里没有的事件 id」，按 id 补建 outbox 行（幂等）。它覆盖归档事件、覆盖「state 被人工回滚」的极端情况；因为主路径已原子，它平时应为 0 条。

### 7.4 outbox 容量

- `done` 行保留 7 天 / 最多 5000 条，超出在 tx 里裁剪；
- `failed` 行不自动删，等人工 `storage repair --outbox`；
- 指标：`outbox.pending`、`outbox.oldestPendingSeconds`、`outbox.failed`。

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

### 9.0 已确定的环境决策（v2）

| 决策 | 内容 |
|---|---|
| 影子采样率 | 开发/验收 **1.0 全量**；0.2 只用于性能观察，不能作为验收依据 |
| 切读验收 | 连续 7 天、全量、最终 context 文本 SHA-256 全部一致 |
| M4 双写环境 | **只允许 staging HOME**：生产 JSON 只读快照 → 复制到独立 HOME → 在 staging 初始化 SQLite → 真实数据迁移与回放 → 双写 + 多进程模拟 |
| 生产库写入 | 需要用户**单独批准**；M4 不自动获得生产写权限 |
| 切权威 | 可选里程碑，另行批准 |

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
| 磁盘满（写 diff/写库） | 不写 diff，记 error | JSON 事务写不动 → **调用方直接失败**，不得返回成功 | 报错 |
| **JSON 提交成功但 outbox 落盘失败** | — | 不可能（同一事务）；若 state.json 写失败则整个操作失败 | 同左 |
| **进程被强杀（任意时刻）** | — | 消费者重启后重放 pending；事件不丢 | 见 §7.3 |
| **outbox 积压超过 24h** | — | 指标置红，暂停切写流程并告警 | 阻断切权威 |
| **outbox 单条 attempts≥10** | — | 标 failed + 告警事件；不阻塞其它条目 | 阻断 |
| JSON 损坏 | 无法读 → 报错 | 停止（权威坏了） | 停止 |

原则：

1. 影子/双写的失败**不允许污染主路径**（主路径已提交的返回成功就是成功）。
2. 但「主路径自己写不进去」（磁盘满、state.json 损坏）必须**显式失败**，不能静默。
3. 任何切换（读或写）的失败必须报错并给明确恢复指引，**绝不能返回空记忆冒充没有历史**。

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
