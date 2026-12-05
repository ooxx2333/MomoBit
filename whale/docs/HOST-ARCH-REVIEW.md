# 宿主层与调度系统：架构审查报告

> 日期：2026-12-05 · 审计对象：`dsh-bili-whale` v1.0.4（`C:\Users\123\Documents\deepseek-harness\default-workspace\plugins-src\dsh-bili-whale`）
> 结论先行：**三个问题里有两个是真缺口，一个前提需要修正**（私信宿主钩子已经存在，缺的是分类与自动写记忆）。
> 本报告只读代码，未做任何修改。

---

## 1. 当前实现情况

### 1.1 运行形态

```
DSH 桌面进程
 └─ cordis 插件 dsh-bili-whale（lib/index.js 注册服务与 UI）
     ├─ lib/scheduler.js   55KB，单例调度器：60s tick + 若干 setInterval
     │    ├─ tick()           生物钟：night-plan 生成窗口计划 → executeWake → delivery.send
     │    ├─ listenTick()     评论区监听（回复我的 / @我的），commentIntervalSec 轮询
     │    ├─ dmTick()         主人私信监听：dm-await --once --peek（默认 60s）
     │    ├─ affectTick()     情绪/状态工作器
     │    └─ formationTick()  人格/养成工作器
     ├─ lib/session-delivery.js  把 prompt 投进指定会话（排队/抢跑/结果确认）
     ├─ lib/delivery-state.js    whale-delivery.json：delivery 账本（requestId/attempt/status）
     ├─ tools/  CLI（bili.mjs <command>），由调度器和 Agent 共用
     └─ 状态文件：~/.dsh/whale-night.json（计划/已唤醒）、~/.dsh/whale-listen.json、
                  ~/.dsh/whale-delivery.json、~/.dsh/whale-session-*.json（会话绑定）
```

### 1.2 三类持久化（都已经是 JSON 文件 + 原子写）

| 位置 | 内容 | 写入方式 |
|---|---|---|
| `~/.dsh/whale-*.json` | 调度计划、投递账本、会话绑定、监听游标 | `writeFileSync(tmp)+renameSync` |
| `~/.bili-ai/*.json` | pool / up-pool / interest-profile / traffic / quota / DM 状态 | 同上，多数经 `json-cache` 读缓存 |
| `~/.bili-ai/memory/` | 长期记忆（identity/owner/state/diary/tasks） | 文本读写 |

已有 `tools/lib/process-lock.mjs`（单实例锁）、`tools/lib/json-cache.mjs`（带 mtime 的缓存）、`lib/scheduler-health.js`（调度健康度 + 诊断）。

### 1.3 通知

`tools/commands/notify.mjs`：`none | desktop | webhook | command` 四种；webhook **按域名自动适配**飞书/钉钉/企微/QQ机器人/WorkBuddy 报文。**没有重试、没有 outbox**：一次 HTTP 失败只打印错误就结束。

### 1.4 周报

`scheduler.js:75 interestWeeklyDue()`：读 `interest-profile.json` 的 `weekly[]`，距上次 >6.5 天返回 true；然后在**唤醒提示词**里加一句「今天是周报日，收工前跑 interest weekly --save」。也就是说：**依赖模型在那一轮里记得执行**。

### 1.5 宝藏鱼

`tools/lib/pool.mjs` 只提供数据层（`upsert/move/list/stats/prune`，三档 fish/tasty/treasure）。`behavior/browse.md` 写了「宝藏鱼可直接私信」。**`scheduler.js` 里没有任何 pool 引用**——没有任何宿主代码读池子。

### 1.6 私信

已经有宿主钩子（`scheduler.js:455 dmTick()`）：

```
dm-await --once --peek  (60s)
  → 命中 → lifeStore().ingestOwnerMessage()   // cognition.mjs:179
  → delivery.send({ memoryScene:'private-reply', taskKind:'private-reply', … })
  → dm-await --ack <receipt> → delivery.confirm()
  → 失败/未确认 → --mark-unconfirmed + health.note + dm-tick-err.log
```

所以「靠模型主动调用 `from-dm`」只对**解析**成立：收信、去重（按 receipt）、回执、未确认结案都在宿主层。

---

## 2. 三个问题的真实根因

### 2.1 宝藏鱼不会自动推送

**根因：调度器与池子之间没有边。** 池子只是「模型写进去的数据」，`tick()` 只按 `night-plan` 的窗口叫醒她，从不检查 `pool.list('treasure')`。
→ 即便她判了 20 分、写进 treasure，也要等下一次窗口、并且那一轮她「想起来」去推。两重依赖模型。

### 2.2 周报不独立

**根因：周报触发写在 prompt 里，不在调度器里。** `interestWeeklyDue()` 只决定「提示词里加不加那句话」；是否生成、是否保存、是否通知，全看她那一轮的行为。没有「本周已生成」的硬状态（`weekly[]` 只在 `--save` 成功后才追加）。

### 2.3 私信解析依赖模型

**根因：宿主只做到「把消息交给模型」，没做到「结构化」和「自动落记忆」。**
- 现在传给她的是原文 + `memoryScene:'private-reply'`，分类（聊天/兴趣/指令/重要记忆）由她临场判断；
- `interest from-dm` 是 CLI 命令，只有她主动调用才会写兴趣画像；
- 主人发 👍 时，如果那一轮她忙/跳过，反馈就丢了。

### 2.4 补充事实（与需求描述不一致的地方）

1. **飞书不是独立通道**：没有飞书 SDK / 事件订阅；只有 webhook 文本适配。所以「支持飞书推送失败重试」= 给 webhook 通道加重试 + outbox，而不是接飞书开放平台。
2. **DSH 关掉时全部不跑**：所有定时器都在 DSH 桌面进程里。要做「关机也执行」，只有两条路：Windows 计划任务跑纯 node 脚本，或常驻后台服务。

---

## 3. 可复用的现有模块

| 能力 | 现成模块 | 复用方式 |
|---|---|---|
| 事件/经历落地 | `lifeStore().ingestOwnerMessage()`、`life-store.mjs` 事件表 | 私信事件已入库，直接当事件源 |
| 投递账本 | `delivery-state.js`（requestId/attempt/status，768 上限，保护未确认记录） | 队列的「执行记录」直接复用，不另造 |
| 会话投递 | `session-delivery.js`（queue/steal、单飞、超时未确认） | 队列执行器只调它 |
| 时间窗口 | `night-plan.mjs`（occurrences/inWindow/makePlan/completePlan） | 周报、静默时段保护都可用 |
| 单实例/并发 | `process-lock.mjs`、`json-cache.mjs` | 队列 worker 抢锁 |
| 健康与诊断 | `scheduler-health.js` | 队列失败计数复用 |
| 兴趣数据 | `interest.mjs`（recordFeedback/weightOf/weeklySummary/saveWeekly/parseFeedbackText） | 周报数据源与解析器 |
| 池子 | `pool.mjs` | 宝藏队列的数据源 |
| 通知 | `notify.mjs`（webhook 自动适配） | 包一层 retry/outbox 即可 |
| 记忆 | `memory.mjs`（remember/correct/log/diary） | 周报写入长期记忆 |

**不需要引入 SQLite**：当前数据量（池子 <300、事件日增 <100、投递 <768）用「append-only JSONL + 原子快照」足够，且与现有 JSON 生态一致；SQLite 会带来 native 依赖与打包问题。

---

## 4. 需要新增 / 修改

### 4.1 新增（建议放 `lib/host/`）

| 模块 | 职责 | 关键接口 |
|---|---|---|
| `host/queue.mjs` | 持久化任务队列 | `enqueue({kind,payload,dedupeKey,dueAt})` / `claimDue(limit)` / `complete(id,result)` / `fail(id,err)` / `recover()` |
| `host/notify-worker.mjs` | 通知 outbox + 重试 | `push({title,text,dedupeKey})` / `tick()`；webhook 失败按 1s/5s/25s 退避，最多 3 次 |
| `host/weekly.mjs` | 周报任务（生成/保存/通知三分离） | `dueWeek(now)` / `runWeek(tag)` |
| `host/inbox.mjs` | 私信分类器 | `classify(text,){type,confidence,signals}` → 交给她 + 自动写兴趣 |
| `host/events.mjs` | 轻量事件总线（可选，P3） | `emit/on`，落盘到 `whale-events.jsonl` |

**队列文件**：`~/.dsh/whale-queue.jsonl`（追加）+ `~/.dsh/whale-queue.json`（快照，原子写）。每条：

```json
{"id":"t-<uuid>","kind":"treasure-push|weekly|notify|dm-reply",
 "dedupeKey":"treasure:BV1xx|weekly:2026-W50|notify:<hash>",
 "payload":{...},"dueAt":1796…,"status":"queued|running|done|failed",
 "attempts":0,"maxAttempts":3,"lastError":"","createdAt":…,"updatedAt":…}
```

幂等：`dedupeKey` 唯一，`enqueue` 时已存在且未完成则跳过（满足「同一视频不重复推送」「同一周期一份周报」）。

### 4.2 修改

| 文件 | 改动 | 影响面 |
|---|---|---|
| `lib/scheduler.js` | tick() 里加 `queue.tick()`；boot 时 `queue.recover()`；宝藏入队钩子（监听 pool 变化或 tick 轮询 treasure） | 大，需 feature flag |
| `tools/commands/pool.mjs` | `move --to treasure` 成功后向队列投一条 `treasure-push`（或由 scheduler 轮询，二选一，建议轮询，避免 CLI 依赖宿主） | 小 |
| `tools/commands/notify.mjs` | 抽出 `send()` 返回 `{ok,retryable}`；调度器侧走 outbox | 中 |
| 周报链路 | 删掉 prompt 里的周报提醒，改由 `host/weekly.mjs` 入队；payload 带 `week` | 小 |
| `dmTick()` | 命中后先 `classify()`，结构化结果作为 prompt 的一段；兴趣类直接 `recordFeedback` | 中 |
| `config.mjs` | 新增 `host:{ enabled, queueMax, notifyRetries, weeklyDay }` | 小 |

---

## 5. 推荐架构与数据流

```
            ┌──────────── 事件源 ────────────┐
            │ 定时窗口(night-plan)  DM 轮询   │
            │ 池子变化(宝藏)        周报到期   │
            └──────────────┬─────────────────┘
                           ▼
                   Event / Enqueue（带 dedupeKey）
                           ▼
                 Persistent Queue（jsonl + 快照）
                           ▼
        ┌──────────── Task Scheduler（每 60s tick）────────────┐
        │  claimDue → 执行器：                              │
        │   · treasure-push → delivery.send（高优先级会话）  │
        │   · weekly        → 收集 → 调模型 → 存记忆 → 通知  │
        │   · notify        → webhook/dm/desktop + 重试      │
        │   · dm-reply      → 分类 → 兴趣落库 → 交给她        │
        └───────────────┬────────────────────────────────────┘
                        ▼
        State Store（whale-queue.json / whale-delivery.json / scheduler-health）
```

**质量判定 vs 调度执行**：她只负责 `pool add --tier treasure --score N`（判定）；调度器只读 `pool.list('treasure')` + 队列（执行）。两者通过池子这个数据契约解耦。

**周报三分离**：
1. 生成：`weekly.runWeek()` 收集 stats → 调她（会话投递）产出分析文本；
2. 保存：写 `~/.bili-ai/weekly/<ISO-W>.md` + `memory log/diary`；
3. 通知：是否发、发给谁，走 `notify` 队列（可配置「只存不发」）。

**私信分类**（规则优先，模型兜底）：

| 输入特征 | 分类 | 动作 |
|---|---|---|
| 只有 👍/⭐/👎/🙈/❤️ 或「喜欢/不喜欢这条」 | 兴趣反馈 | 自动 `recordFeedback` + 交给她闲聊回应 |
| 含「以后/记住/别/以后都」等约定词 | 重要记忆 | 入 prompt，由她用 `memory remember/correct` 落库（不自动改，避免误记） |
| 含「帮我/去看/发一条/查一下」 | 任务指令 | 入 prompt，保留现有权限/预算闸 |
| 其他 | 普通聊天 | 入 prompt |

**权限与预算**：自动写兴趣只写 `interest-profile.json`（本地、无外发）；所有对外写操作仍走 `traffic.mjs` 预算 + `quota` 闸，不变。

---

## 6. 实施顺序（分阶段，每阶段可独立回滚）

| 阶段 | 内容 | 验收 | 预计 |
|---|---|---|---|
| **P0** | 队列 + 通知 outbox + 宝藏入队（flag `host.enabled`，默认关） | 宝藏入池 10s 内出队；重启后未完成恢复；webhook 失败重试 3 次；同 BV 不重复 | 1 天 |
| **P1** | 周报独立调度 + 补跑 + 同周期去重 | 手动改时钟模拟错过 → 启动后补生成；同周只 1 份 | 0.5 天 |
| **P2** | 私信分类器 + 自动兴趣落库 | 👍 私信 5s 内进 interest-profile；指令类仍要审批 | 0.5 天 |
| **P3** | 事件总线收敛 + 队列可视化（可选 UI 状态页） | 不影响功能 | 1 天 |

**开关与回滚**：全部改动挂在 `config.host.enabled`；关闭后行为回到现状（prompt 驱动）。每个阶段前备份 `scheduler.js`/`notify.mjs`，回滚 = 关 flag + 还原文件；队列文件留档不删。

---

## 7. 风险

| 风险 | 说明 | 缓解 |
|---|---|---|
| 双触发 | 队列与 prompt 同时喊她干活 | P0 起把对应 prompt 提醒删掉，只留一条路 |
| 队列膨胀 | 失败任务堆积 | 每 kind 上限 + 过期丢弃 + 健康告警 |
| 崩溃时状态半写 | 快照写一半 | 复用 `writeFileSync(tmp)+rename` + 启动 `recover()` |
| 会话忙 | 宝藏推送时她正在跑 | `session-delivery` 排队；超时转 unconfirmed 不重发 |
| 周报调用模型失败 | 生成阶段失败 | 任务失败重试 3 次；仍失败则退化为「数据摘要 + 存盘不发」 |
| 自动写兴趣误判 | 一句话被当长期偏好 | 只接受明确符号/短句；其余只记 event 不改画像；阈值 ≥2 次才提权 |
| DSH 关闭 | 一切不跑 | 见 §8 |

---

## 8. DSH 关闭时的评估

| 方案 | 能否在 DSH 关闭时运行 | 代价 |
|---|---|---|
| Windows 计划任务 + `node tools/bili.mjs <collect>` | ✅ 能收集数据、能写队列 | 只能做「无模型的确定性任务」；周报分析仍需 DSH |
| Windows 计划任务 + headless `dsh` 进程 | ✅ 能跑模型 | 需独立 profile、常驻 token 成本、两套会话 |
| 常驻后台服务（node） | ✅ | 要写守护/自启/日志，维护成本最高 |

**建议**：P1 先做「DSH 启动时补跑错过的周报」（零额外进程）；确有「关机也要生成」的硬需求，再加一条 Windows 计划任务，只负责把 `weekly` 任务入队，DSH 一启动就执行。

---

## 9. 验收测试对照表

| 用户验收项 | 对应实现 | 测试方法 |
|---|---|---|
| 宝藏入池自动推送 | P0 treasure-push | `pool move BV --to treasure` → 观察 10s 内 delivery |
| 重启恢复未完成推送 | P0 recover | 推送前 kill DSH → 重启 → 队列自动重试 |
| 飞书失败安全重试 | P0 outbox | 配一个 500 的 webhook → 观察 3 次退避后 failed |
| 同视频不重复 | dedupeKey | 连续两次入池同一 BV → 只 1 条任务 |
| 周报独立执行 | P1 | 断开生物钟窗口，仅队列触发 |
| 错过补执行 | P1 catch-up | 改 `lastGeneratedWeek` 为上周 → 启动 → 自动补 |
| 同周期不重复 | dedupeKey | 手动触发两次同周 → 1 份 |
| 私信自动解析 | P2 classify | 发 👍 → interest-profile 自动 +1 |
| 不重复处理 | receipt 去重 | 同一私信重复投递 → 只处理一次 |
| 分类正确 | P2 规则表 | 四类各发一条测试 |
| 权限/预算仍生效 | 不变 | 自动写只碰本地文件；外发仍走 traffic |

---

## 10. 待确认

1. 队列持久化选 **JSONL + 快照**（推荐，零依赖）还是 SQLite？
2. 宝藏推送是否允许**打断当前窗口**（高优先级抢占会话），还是只在空闲时插队？
3. 周报「不强制每周发长篇」——默认策略选「只存不发」还是「存 + 一句话摘要私信」？
4. 私信分类里「任务指令」是否需要**先回一句确认**再执行？
5. P0 是否按我建议的顺序先做（队列+通知 outbox+宝藏），还是先做周报？
