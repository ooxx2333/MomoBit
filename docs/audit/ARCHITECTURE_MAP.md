# ARCHITECTURE_MAP — 核心模块与调用链

> 只读审查。所有结论均回溯到代码行；设计文档不作为实现证据。

## 0. 总览图

```mermaid
flowchart TB
  subgraph DSH["DSH 宿主（桌面端）"]
    SC["sessionController<br/>create / prompt"]
    LLM["ctx.llm（宿主模型）"]
    ROUTER["ctx.router（设置页 /dsh-bili/*）"]
  end

  subgraph WHALE["whale 插件（Node ESM）"]
    IDX["lib/index.js<br/>设置页 + API + 启动调度"]
    SCH["lib/scheduler.js<br/>tick / listenTick / dmTick"]
    SD["lib/session-delivery.js<br/>会话创建 · 轮换 · 投递"]
    SCOPE["lib/scoped-delivery.js<br/>按 scope 独立会话"]
    DL["lib/delivery-state.js<br/>whale-delivery.json 账本"]
    WORKERS["affect / social / diary / formation<br/>后台 LLM 工作器"]
    CLI["tools/bili.mjs<br/>~60 个子命令"]
    NP["tools/lib/night-plan.mjs<br/>作息计划"]
    MEM["tools/lib/memory.mjs<br/>身份/档案/日记/状态/任务"]
    LIFE["tools/lib/life-store.mjs<br/>事件·记忆·线程·偏好"]
    IDXDB[("node:sqlite<br/>search.sqlite FTS5")]
    POOL["tools/lib/pool.mjs<br/>content-pool.json"]
    UPS["tools/lib/ups.mjs<br/>up-pool.json"]
    INT["tools/lib/interest.mjs<br/>interest-profile.json"]
    TRAF["tools/lib/traffic.mjs<br/>traffic-state.json 预算"]
    BILI["B站 Web API"]
  end

  subgraph FEISHU["feishu 机器人（Python）"]
    BR["bridge.py<br/>lark 长连接 → on_message"]
    HEADLESS["dsh headless --json 子进程"]
    SESS["sessions.py / memory.py / jobs.py"]
  end

  ROUTER --> IDX
  IDX --> SCH
  SCH --> NP
  SCH --> SD
  SD --> SCOPE
  SD --> DL
  SD --> SC
  SCH --> WORKERS
  WORKERS --> LLM
  SCH -->|execFile| CLI
  CLI --> BILI
  CLI --> TRAF
  CLI --> MEM
  CLI --> LIFE
  LIFE --> IDXDB
  CLI --> POOL
  CLI --> UPS
  CLI --> INT
  BR --> HEADLESS
  HEADLESS --> LLM
  BR --> SESS
```

---

## 1. 桃桃的人格提示词如何加载

| 环节 | 位置 | 说明 |
|---|---|---|
| 人格摘要生成 | `whale/lib/scheduler.js:405-420` | `personaBlock()` 返回「［她的人设］」块：`identityDigest()`（`tools/lib/memory.mjs:76`）+ 「［长期记忆］」引导一句，**不再全文注入 persona.md** |
| 拼装进提示词 | `whale/lib/session-delivery.js:106-126` | 取 `persona()` 文本 → 计算 sha256 指纹 → `include=!once||bootFirst||hash 变化` 决定是否附带完整块，否则只给一行「人设依据：<path>」 |
| 缓存与指纹 | `whale/lib/scheduler.js:451-453` | 读取 `personaPath` 文本参与 `sessionBoundaryFingerprint(...)`，用于判断上下文代际是否变化 |
| 人设文件 | `~/.bili-ai/persona.md`（`tools/lib/paths.mjs` 的 `personaPath`） | 设置页 `GET/POST /dsh-bili/api/persona`（`lib/index.js:431`）可读写 |
| 场景规范 | `whale/behavior/*.md` | 按 `memoryScene` 选择章节，`session-delivery.js:114` 注入「［规范 xx］」，每轮重读 |

**当前实现方式**：人格 = 摘要 + 路径 + 场景规范；完整人设只在「新会话第一轮」或「指纹变化」时注入。这同时带来一个副作用：`identityDigest()` 只读新的 `memory/identity.md`，而 `persona.md` 全文只在设置页和首次注入时可见，两处内容可能漂移。

---

## 2. 每次苏醒如何创建 Conversation

| 环节 | 位置 | 说明 |
|---|---|---|
| 固定会话 id | `whale/lib/scheduler.js:122` | 默认 `sessionId='bili-whale'` |
| 创建/复用 | `whale/lib/session-delivery.js:65-104` | `controller.create({sessionId: next.id, cwd})`；是否新建由 `rotating` 决定 |
| 轮换条件 | 同上 `:69` | `contextGeneration` 变化（权限代际）或 `sessionRotateDays` 到期且空闲 |
| scope 化会话 | `whale/lib/scoped-delivery.js:26` | 每个 role/scope 各自 `crypto.randomUUID()` 作为会话 id，状态存 `whale-session-<key>.json` |
| 会话状态持久化 | `session-delivery.js:23`（读）/`:102 save()` | 文件 `~/.dsh/whale-work/whale-session.json` 及 scope 变体 |

**为什么看起来每次都是新 Conversation**：
1. `sessionRotateDays`（可配置）+ 权限代际变化会主动轮换（`:69`、日志「会话轮换：… 原因=permission-generation」）；
2. `scoped-delivery` 为每个 scope 生成随机 uuid；
3. DSH 侧会话被删除/清理后，`create()` 会重新落一个新 id（代码里 `:100` 会采纳宿主返回的 `created.sessionId`）。
固定 id + 持久化状态文件保证「尽量续用」，但**不是不变量**。

---

## 3. 新 Conversation 如何获取之前的记忆

| 环节 | 位置 | 说明 |
|---|---|---|
| 提示词入口 | `whale/lib/scheduler.js:418`、`behavior/memory.md` | 每轮提示她「醒来先跑 `bili memory boot`，只看摘要」 |
| 记忆摘要 | `whale/tools/lib/memory.mjs:219-235` | `boot()` 拼 identityDigest + 主人档案有效事实 + 最近日记 + 任务日志 + 当前状态 |
| 有界上下文 | `whale/lib/session-delivery.js:109-111` | `memoryContext` 回调（`scheduler.js:453` → `life.captureContext`）按场景/预算检索上游 life 记忆 |
| 上游记忆检索 | `whale/tools/lib/memory-index.mjs:11-27`、`dynamic-memory.mjs` | `node:sqlite` FTS5（中文 bigram）索引，按 query 取候选再由 `life-store` 组装 |
| 衰减/生命周期 | `whale/tools/lib/memory-lifecycle.mjs`、`life-archive.mjs` | 记忆条目有 retention/归档策略（见 MEMORY_AUDIT） |

**当前实现方式**：两套记忆并行——「新 memory 文件系统（人读）」+「上游 life 事件库（机器检索）」，前者靠提示词驱动读写，后者由 `captureContext` 在投递时自动注入。

---

## 4. B站视频如何采集、筛选、分类和推送

| 环节 | 位置 | 说明 |
|---|---|---|
| 采集 | `whale/tools/commands/feed.mjs:92-144` | 搜索（WBI 签名 `:100`）+ 热门 `:118` + 排行 `:126` + 关注 `:143`；带 `feed-search-cache.json` 缓存 |
| 关键词 | `feed.mjs:83` | 按 10 分钟槽位轮转兴趣关键词，每轮取 6 个 |
| 过滤 | `feed.mjs:224` | 排除 dislike、已看/已评（life）、刷屏垃圾、自己的账号 |
| 打分 | `feed.mjs:241` | `弹幕密度×3 + 标题命中偏好×4 + life 偏好 boost + 兴趣画像 boost` |
| 分类 | `feed.mjs:254-262`（兴趣组配额）、`local/pipeline-config.mjs` | 元数据预算、兴趣/探索配额 |
| 深读 | `tools/commands/subtitles.mjs`、`debrief.mjs`、`video-frames` | 字幕 / 画面抽帧 / 结构化解读 |
| 推送 | `scheduler.js` → `delivery.send` → 会话；`notify.mjs` 负责桌面/私信推送 | 见 AUTOMATION_AUDIT |

**当前实现方式**：宿主程序负责「按作息叫醒 + 组装提示词」，具体挑哪条视频由**模型在会话里调用 CLI** 完成；CLI 返回候选与诊断，模型决定深读与分享。

---

## 5. 普通鱼 / 优质鱼 / 宝藏鱼如何存储和调度

| 环节 | 位置 | 说明 |
|---|---|---|
| 存储 | `whale/tools/lib/pool.mjs:17` | `~/.bili-ai/content-pool.json`，结构 `{version, items:{BV:{tier,score,title,up,mid,note,addedAt,updatedAt,pushedAt}}}` |
| 流转 | `pool.mjs:36`（upsert）/`:60`（move）/`:110`（prune） | 普通鱼 7 天过期、优质鱼 3 天未推降级、总量 300 裁旧 |
| 命令 | `whale/tools/commands/pool.mjs` | `add/list/move/push/rm/prune/stats` |
| 写入时机 | `whale/tools/commands/debrief.mjs` | 深读结束后自动 upsert 为 `fish`（未评分） |
| 评分改判 | `behavior/browse.md` | **模型自觉**调用 `pool add ... --tier` |
| 调度 | `whale/lib/scheduler.js` | **没有任何 pool 引用**（全仓库仅 `feed.mjs` 的 `--pool` 是候选池数量参数） |

**结论（关键缺口）**：池子是「数据 + 提示词约定」，**调度器不读池**。「宝藏鱼越过节奏直发」目前**仅靠模型记得去做**，没有任何程序保证。

---

## 6. 周报如何生成和发送

| 环节 | 位置 | 说明 |
|---|---|---|
| 生成命令 | `whale/tools/commands/interest.mjs`（`weekly --save`） | 汇总近 7 天反馈 → `~/.bili-ai/weekly/YYYY-Www.md` |
| 触发 | `whale/lib/scheduler.js:75-90` | `interestWeeklyDue()` 读 `~/.bili-ai/interest-profile.json` 的 `weekly[].at`，到期时**只在提示词里加一句**「今天是兴趣周报日，收工前跑 interest weekly --save」 |
| 发送 | 由模型在提示词约束下自行 `memory/notify/dm` | 无独立任务、无重试、无补执行 |

**结论**：周报是「提示词驱动的软定时」，不是调度器任务。

---

## 7. 飞书私信如何接收和处理

| 环节 | 位置 | 说明 |
|---|---|---|
| 连接 | `feishu/bridge.py:2838-2846` | `lark.ws.Client` 长连接，断开后 5 秒重连循环 |
| 入口 | `feishu/bridge.py:1164 on_message` | 单条消息 → 解析发送者/会话/内容 |
| 会话复用 | `feishu/bridge.py:1758-1788`、`sessions.py` | `SessionStore` 记录 chat → session_id；空闲 7200 秒后重开（`:179`） |
| 调模型 | `feishu/bridge.py:500 run_agent` → `:392 _run_streaming` | 子进程 `dsh headless --json --session-id …`，流式读事件 |
| 记忆 | `feishu/memory.py:17` | `.cache/memory.md`，长期设定（≤40 条），由 `should_capture()` 决定是否入库 |
| 定时任务 | `feishu/jobs.py`、`bridge.py:2795 _job_loop` | `fire_at` 队列，到期执行、失败可 `defer` |

**注意**：这是**飞书**侧，与 B站私信无关。B站私信在 `whale/lib/scheduler.js:dmTick`（见 AUTOMATION_AUDIT）。

---

## 8. B站评论如何读取和发布

| 环节 | 位置 | 说明 |
|---|---|---|
| 读取 | `whale/tools/commands/comments.mjs` | `/x/v2/reply`（含楼中楼），每条带 `root/parent` |
| 发布 | `whale/tools/commands/comment.mjs:149` | `POST /x/v2/reply/add`；**不传 root/parent = 一级评论**，传了 = 二级回复 |
| 分享型 @ | `comment.mjs`（`--share` 分支） | 正文以 `@<owner.name>` 开头，需 `--auto --reason --score --rank` |
| 草稿（回复他人） | `whale/tools/commands/reply-draft.mjs:47` | 必须带 `--root --parent`，否则报错退出 |
| 可见性核查 | `whale/tools/lib/comment-visibility.mjs` | 匿名可读性检查，避免「只在登录态可见」 |
| 监听 | `whale/lib/scheduler.js:listenTick`（:560-699） | 30 秒轮询「有人 @/回复我」→ 生成回复草稿或直接回复主人 |

**当前实现方式**：读接口可可靠区分一级/二级；发接口层没有「禁止回复」的硬限制，只能靠 CLI 参数与提示词约束。

---

## 9. 用户反馈如何保存并影响推荐

| 环节 | 位置 | 说明 |
|---|---|---|
| 显式反馈 | `whale/tools/commands/interest.mjs`（`feedback` / `like-up` / `from-dm`） | 写 `~/.bili-ai/interest-profile.json`：events、topics、ups、weekly |
| 权重 | `whale/tools/lib/interest.mjs` | like +1.0 / treasure +2.0 / dislike −1.2 / skip −1.5 / like_up +0.8；30 天半衰期 |
| 影响排序 | `feed.mjs:235-241` | `interestBoostOf = clamp(topic权重×2 + UP权重×3, −6, +8)` |
| 另一套反馈 | `whale/tools/lib/life-store.mjs` 的 `preferences/boost` | 基于事件流的隐式偏好，与 interest-profile 并行 |
| 入池 | `whale/tools/commands/debrief.mjs` | 深读后自动记入内容池 |

**结论**：反馈链路存在且有实际排序效果；但**兴趣画像与 life 偏好是两套独立数据**，没有合并口径。

---

## 10. DSH 如何执行定时任务、重启后如何恢复

| 环节 | 位置 | 说明 |
|---|---|---|
| 定时器 | `whale/lib/scheduler.js:772-790` | formation 60s、手动触发 5s、主 tick 60s、评论监听 30s、私信 20s；启动后 8/15/25 秒各补跑一次 |
| 计划 | `whale/tools/lib/night-plan.mjs:86 makePlan` | 按窗口（含 `days`）算下一次醒来时间，写入 `whale-night.json`（`scheduler.js:126`） |
| 重启恢复 | `scheduler.js:788-790 armPlanTimer()` | 启动即按已有计划挂定时器；`boot1` 兜底 |
| 投递账本 | `whale/lib/delivery-state.js:8` | `whale-delivery.json`，记录 accepted/dispatching/unconfirmed，防重发 |
| 健康状态 | `whale/lib/scheduler-health.js:10` | `whale-scheduler.json`，设置页展示 |
| 手动叫醒 | `whale/lib/night-trigger.js` | `whale-night-trigger.json`，5 秒轮询消费 |
| 卸载/重载 | `scheduler.js:820 stop()` | 清全部 timer（曾漏 `timerDm`，已修） |

**当前实现方式**：进程内 `setInterval` 驱动 + 文件状态恢复；没有持久队列、没有跨进程锁（`process-lock.mjs` 仅用于个别 CLI 防并发）。
