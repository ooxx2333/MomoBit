# 第二轮审查 · 04 飞书进程与 B站进程之间能复用什么

## 现状

| 侧 | 入口 | 与另一侧的关系 |
|---|---|---|
| 飞书 | `feishu/bridge.py`：长连接接收消息，按 `sessions.py` 复用会话（空闲 2 小时重开），通过 **`dsh headless --json` 子进程** 驱动同一个 DSH Agent（`bridge.py:403/511` 附近） | 没有对外 HTTP 服务；`oauth.py` 只在 `localhost:8789` 接飞书 OAuth 回调；单实例锁端口 3005 只防重复启动 |
| B站 | `dsh-bili-whale` 插件：调度器在 DSH 主进程里，会话由 `dsh-bili-whale` 自己的 `sessionId` 驱动 | 只认 `~/.bili-ai/`、`~/.dsh/` 下的文件 |
| 通知 | `tools/commands/notify.mjs` 支持 `none / desktop / webhook / command` 四种，webhook **按域名自动适配**飞书/钉钉/企微/QQ/WorkBuddy 报文 | 飞书机器人 webhook 是现成通路 |
| 飞书发消息 | `feishu/larkcli.py`：走本机 `lark-cli`（绑定 MomoBit 应用 + 你本人身份），子进程 + `--json` | 这是飞书侧现成的「发送器」 |

**关键事实：两边唯一的共享介质就是磁盘**（`~/.dsh`、`~/.bili-ai`）。飞书进程和 B站进程不会互相通知，因为没有任何一个进程在听另一个。

## 可复用的四种通道（按改造成本排序）

| 方案 | 怎么做 | 优点 | 缺点 |
|---|---|---|---|
| ① 共享文件队列 | 约定 `~/.dsh/momobit-events/queue/*.json`（或 SQLite `events.db`），B站写、飞书轮询/`watchdog` 读 | 零新依赖、跨进程天然安全（原子 rename） | 延迟取决于轮询间隔；需要清理与锁 |
| ② 本机 HTTP | 飞书侧起一个 `127.0.0.1:<port>` 小服务（FastAPI，已有 Python 环境），B站 `notify --cmd` 或 fetch POST | 实时、可回执 | 要管端口/启动顺序/鉴权（本机也要 token） |
| ③ 复用 lark-cli | B站侧直接调 `larkcli.py`（或 `lark-cli`）发飞书消息 | 现成、身份正确 | 只解决「B站→飞书」，反向仍要文件/HTTP |
| ④ 复用 DSH 的会话 | 让飞书进程和 B站进程共用同一个 DSH 会话（现在飞书就是 `dsh headless`） | 记忆天然共享 | 会把两套调度耦合死，且 B站调度器在 GUI 主进程里，headless 进程拿不到它的定时器 |

## 建议

**不要合并进程**，按你原话「保留独立进程，建立统一的事件与任务接口」：

1. **事件总线用文件/SQLite**（方案 ①）：`~/.dsh/momobit/events/` 下 `pending/` `done/` `failed/`，事件 JSON 带 `id / type / source / payload / createdAt / attempts`。
2. **发送适配器分两个**：`FeishuSender`（包装 `larkcli.py`）、`BiliSender`（现有 `dm`/`comment`/`notify`）；Event Manager 只决定「这条事件该由谁发」。
3. **飞书侧收到主人消息** → 写一条 `owner_message` 事件；B站调度器下一轮 `wakePrompt` 前读它（只读最近未处理的），就能做到「主人在飞书说的话，桃桃在 B站也知道」。
4. **B站发现宝藏鱼** → 写 `treasure_delivery` 任务（见 03 文档）→ 由 Dispatcher 优先私信（B站 DM 或飞书通知二选一，配置决定），投递结果回写事件。

## 风险

- 文件队列没有事务，多个写者并发会丢事件；用「写临时文件 + rename」+ 单写者（B站调度器是单线程轮询）即可避免。
- 飞书侧现在是 `dsh headless` 子进程，**每次提问都新建/复用一个会话**，如果 Event Manager 也去调它，会和主人对话抢同一个会话；建议事件只走 `larkcli.py` 发送，不经过 Agent。
