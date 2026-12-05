# AUTOMATION_AUDIT — 调度与事件机制审查

> 只读审查。所有定时器、状态文件、失败语义均回溯到代码。

## 0. 结论摘要

| 能力 | 现状 | 判定 |
|---|---|---|
| 定时器 | 进程内 `setInterval`（多个），无持久队列 | 部分实现 |
| 任务持久化 | 计划/投递/健康各一个 JSON 文件；无统一任务表 | 部分实现 |
| 重启恢复 | 启动 8s/15s/25s 补跑 + `armPlanTimer()` 按已有计划挂定时器 | 已实现（尽力而为） |
| 事件监听 | 无事件总线；评论/私信靠 30s/20s 轮询 | 未实现（总线） |
| 消息队列 | 无 outbox；投递失败只记 `unconfirmed`，不重试 | 未实现 |
| 重试/退避 | 监听失败仅计数，无指数退避；投递失败不重发（防重） | 部分实现 |
| 幂等 | 投递账本 `requestId` + 会话状态防重 | 已实现 |
| 日志 | `whale-scheduler.json` 健康状态 + 局部错误日志 | 部分实现 |

## 1. whale 定时器清单

| 定时器 | 周期/延迟 | 代码 | 作用 |
|---|---|---|---|
| 主 tick | 60s（`TICK_MS`） | `lib/scheduler.js:781` | 算作息、叫醒、投递、写计划 |
| 启动补跑 | +8s | `:782` | 启动后先 tick 一次 |
| 手动触发轮询 | 5s | `:773-780` | 消费 `whale-night-trigger.json` |
| 评论监听 | 30s | `:784` | `listenTick()` 拉 @/回复 |
| 评论监听补跑 | +15s | `:785` | 启动后首拉 |
| B站私信 | 20s | `:786` | `dmTick()` |
| 私信补跑 | +25s | `:787` | 启动后首拉 |
| 后台 worker | 60s | `:772`/`:781` | affect / social / diary / formation |
| 计划定时器 | 一次 | `:790 armPlanTimer()` | 到点唤醒（不用等 60s tick） |

卸载：`stop()`（`:820`）清全部 timer 并 `lifecycle.abort()`。

## 2. 一次「叫醒」的完整流程（`executeWake`，`:253-330`）

```
tick()
 └─ consumeNightTrigger()            // 手动触发优先（:255）
 └─ makePlan(夜间配置, 状态)          // night-plan.mjs:86
 └─ writeState(plan)                 // ~/.dsh/whale-night.json（:126）
 └─ if 未到点/不动作 → 可能布置「附加开放活动」（:267-296）
 └─ 组装 wakePrompt（含 memory boot、behavior、deps、ups feed、feed）
 └─ delivery.send({ requestId, sessionId, mode:'queue', content })  // :303
 └─ settlePlan(run, plan, 'accepted')  // 写状态 + 冷却（:312）
 └─ queueReport('wake')               // 10 分钟后延迟结算小结（:316, :704）
 └─ social.wake(...) / life.scheduleActivity(...)
```

关键语义：
- **投递成功 ≠ 模型执行成功**：`delivery.send` 只保证宿主接受 prompt（`session-delivery.js:136-138`）。
- **未确认（unconfirmed）不重发**：`isUnconfirmedDelivery` 分支（`:304-310`）释放等待但保留防重记录。
- **冷却**：`busyUntil = now + COOLDOWN_MS`。

## 3. 计划与状态文件

| 文件 | 写入者 | 用途 |
|---|---|---|
| `~/.dsh/whale-night.json` | `scheduler.js:126` `writeState` | 下一次唤醒时间、当日已醒次数、窗口完成情况 |
| `~/.dsh/whale-night-trigger.json` | `lib/night-trigger.js:11` | 手动「现在叫醒」请求（5s 轮询消费） |
| `~/.dsh/whale-delivery.json` | `lib/delivery-state.js:8/33` | 投递账本（accepted/dispatching/unconfirmed，上限 768） |
| `~/.dsh/whale-scheduler.json` | `lib/scheduler-health.js:10` | 健康/最后 tick/错误摘要 |
| `~/.dsh/whale-work/whale-session*.json` | `session-delivery.js:23/102` | 会话 id、轮换起点、pendingRequest |

## 4. 重启后如何恢复

1. 插件激活 → `startScheduler()`（`lib/index.js:33`），构造时读取上述文件；
2. `armPlanTimer()`（`:790`）按 `whale-night.json` 里已有的 `atMs` 设置一次性 setTimeout；
3. 8/15/25 秒后分别补跑 tick / listenTick / dmTick；
4. `whale-delivery.json` 里 `dispatching`/`unconfirmed` 的 requestId 会被拒绝重投（防重）。

**局限**：如果重启时计划的 `atMs` 已过期，`tick()` 会按 `makePlan` 重算（可能直接进入下一个窗口），不会补发错过的唤醒；当日已醒次数从状态文件续读。

## 5. 事件监听机制

- **没有事件总线/订阅器**。所有「事件」都是轮询 + 游标：
  - 评论：`listenTick` 用 `lastSeen` 时间戳 + `lastIds` 去重（`scheduler.js:602-621`）
  - 私信：`dmTick` 用 `dm-await --once --peek` + `--ack`（`:455` 附近）
- 失败处理：`commentFailures`/`dmFailures` 计数，连续失败只记诊断，无退避曲线（`:687-695`）。

## 6. 消息队列 / Outbox

- **不存在**。投递只有「会话 prompt」一条路；推送类（私信、桌面、webhook）是同步调用：
  - `tools/commands/notify.mjs`（桌面自绘弹窗 / webhook）
  - `tools/commands/dm.mjs`（B站私信）
- 失败即失败，没有重试队列、没有补偿任务；`delivery-state` 只保证「不重复投递」，不保证「最终送达」。

## 7. 权限与写操作预算（自动化必须经过的闸门）

- `tools/lib/traffic.mjs:10` `RISK_DEFAULTS = {minGapMs:1500, readHourly:600, readDaily:3000, writeHourly:12, writeDaily:30, writeGapSec:120, dmGapSec:60}`
- 写预算检查：`traffic.mjs:152` —— 超限抛 `TrafficError('已达到本地写操作预算，本次不发送')`
- 状态：`~/.bili-ai/traffic-state.json`（`:44`），文件锁 `.lock`
- 账号需人工处理时：`traffic resume --go`（`commands/traffic.mjs`）

## 8. feishu 侧调度

| 机制 | 位置 | 说明 |
|---|---|---|
| 长连接事件 | `bridge.py:2838-2846` | `lark.ws.Client`，断线 5s 重连 |
| 定时任务 | `jobs.py`（`fire_at` 队列）+ `bridge.py:2795 _job_loop` | 到期执行；失败 `defer` 顺延；`mark` 记录结果 |
| 单例 | `bridge.py:2999 _acquire_singleton` | 防多开 |
| 日志归档 | `session_log.py` + `bridge.py:2806 _daily_log_loop` | 每日把会话日志写飞书文档 |

**与 whale 的关系**：两个进程完全独立；飞书的「定时」不会触发 B站 巡查，B站的巡查也不会写飞书。

## 9. 主要风险

1. **软定时**：周报、宝藏鱼直发、日记整理都只写在提示词里，模型不照做就丢失。
2. **无重试**：通知/私信/评论失败即丢，只有 `unconfirmed` 防重，没有补偿。
3. **单进程内定时器**：DSH 关闭即全部停止；多实例会双跑（无跨进程互斥）。
4. **状态文件各自为政**：5+ 个 JSON，无统一事务，异常中断可能留下半写状态（有原子写，但跨文件不一致）。
5. **轮询成本**：评论 30s、私信 20s 常驻请求，依赖 `traffic` 预算约束。
