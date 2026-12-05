# FEATURE_STATUS — 功能实现状态

> 判定口径：
> - **已实现**：有代码路径，且能在本地/代码层确认行为
> - **部分实现**：有代码，但缺关键环节（无调度、无重试、无持久化、口径分裂等）
> - **仅提示词约束**：只有 `behavior/*.md` 或 wakePrompt 里的一句话，代码不保证
> - **未实现**：没有对应代码
> - **无法确认**：需要运行环境（飞书凭据、线上权限）才能验证
>
> 说明：仓库 `docs/` 下的设计文档不作为实现证据，一律回溯代码。

## 一、身份与记忆

| 功能 | 状态 | 证据 / 说明 |
|---|---|---|
| 人设摘要注入 | 已实现 | `lib/scheduler.js:405-420`；`lib/session-delivery.js:106-126` |
| 完整人设只注入一次/指纹变化时 | 已实现 | `session-delivery.js:107`（`personaHash`） |
| 人设文件设置页读写 | 已实现 | `lib/index.js:431` `/dsh-bili/api/persona` |
| 身份文件 `identity.md` | 已实现 | `tools/lib/memory.mjs:42 initIdentity()` |
| 主人档案事实表 | 部分实现 | 有 `remember/correct/effectiveFacts`（`memory.mjs:93-120`），无自动抽取 |
| 每日日记 | 仅提示词 | `behavior/memory.md` 要求收工写；无调度、无兜底 |
| 任务日志 | 仅提示词 | `memory/tasks/*.md` 只能由模型调 `memory log` 写 |
| 当前状态（上次苏醒/待办） | 部分实现 | `memory/state.json`，更新靠提示词 |
| 五层记忆统一入口 | 未实现 | 新 `memory-*` 与上游 `life-*` 两套并存 |
| 记忆检索 | 部分实现 | `memory recall`（字面）+ `memory-index.mjs`（FTS5），互不相通 |
| 记忆修正保留历史 | 已实现（新系统） | `memory.mjs:103 correctFact` |
| 记忆防膨胀/归档 | 未实现（新系统） | 无清理任务；上游 life 有 `life-archive.mjs` |

## 二、事件与调度

| 功能 | 状态 | 证据 / 说明 |
|---|---|---|
| 作息窗口（含 `days`） | 已实现 | `tools/lib/night-plan.mjs:86 makePlan` |
| 每日唤醒上限 | 已实现 | `lib/index.js:296` 钳到 50 |
| 手动叫醒 | 已实现 | `whale-night-trigger.json` + 5s 轮询（`scheduler.js:773`） |
| 投递账本/幂等 | 已实现 | `lib/delivery-state.js`、`session-delivery.js:60-63` |
| 重启恢复 | 已实现（尽力） | `scheduler.js:788-790 armPlanTimer` |
| 持久任务队列 | 未实现 | 无 |
| 失败重试/补偿 | 未实现 | 失败即丢；`unconfirmed` 只防重不重发 |
| 周报定时任务 | 仅提示词 | `scheduler.js:75-90` 只在提示词加一句 |
| 宝藏鱼越节奏直发 | 仅提示词 | 调度器**不读** `content-pool.json` |
| 事件总线 | 未实现 | 全部轮询 |
| 评论监听（@/回复） | 已实现 | `listenTick` 30s（`scheduler.js:784`） |
| B站私信监听 | 已实现 | `dmTick` 20s（`scheduler.js:786`） |
| 后台 worker（情绪/动态/日记/养成） | 已实现 | `scheduler.js:737-747`，60s tick |

## 三、社区参与（B站）

| 功能 | 状态 | 证据 / 说明 |
|---|---|---|
| 一级评论发布 | 已实现 | `tools/commands/comment.mjs:149`（不带 root/parent） |
| 二级回复 | 已实现 | 同一命令带 `--root/--parent` |
| 「只发一级评论」硬限制 | 未实现 | 接口层无断言；仅参数约定与提示词 |
| 回复草稿审批流 | 已实现 | `reply-draft.mjs:47` + 设置页 `/dsh-bili/api/pending` |
| 评论可见性核查 | 已实现 | `tools/lib/comment-visibility.mjs` |
| 楼中楼读取 | 已实现 | `tools/commands/comments.mjs` |
| 分享型 @ 主人 | 已实现 | `comment.mjs` 的 `--share` 分支 + `quota.shareDaily` |
| 评论质量/语言学习 | 仅提示词 | `behavior/public-comment.md`；无语言知识库 |
| 私信结构化分类 | 未实现 | `dmTick` 只做「收到 → 投递会话」 |

## 四、学习系统

| 功能 | 状态 | 证据 / 说明 |
|---|---|---|
| 兴趣反馈写入 | 已实现 | `tools/commands/interest.mjs`、`tools/lib/interest.mjs` |
| 兴趣影响排序 | 已实现 | `tools/commands/feed.mjs:235-241` |
| UP 主名单 | 已实现 | `tools/lib/ups.mjs` + `ups feed` |
| 三级池数据结构 | 已实现 | `tools/lib/pool.mjs`、`content-pool.json` |
| 三级池调度 | 未实现 | 无 scheduler 引用 |
| 周报生成（命令） | 已实现 | `interest weekly --save` → `~/.bili-ai/weekly/*.md` |
| 周报自动触发/发送 | 仅提示词 | 见调度表 |
| 从私信反馈学习 | 部分实现 | `interest from-dm` 存在，靠提示词调用 |
| 语言知识库（网络用语/梗） | 未实现 | 仅代码注释与规划 |
| 兴趣周分析持久化 | 已实现 | `interest-profile.json` 的 `weekly[]` |

## 五、通知与飞书

| 功能 | 状态 | 证据 / 说明 |
|---|---|---|
| B站私信推送 | 已实现 | `tools/commands/dm.mjs` |
| 桌面通知 | 已实现（自绘窗） | `tools/commands/notify.mjs` 的 `sendDesktop()`（系统 toast 在本机不弹，改自绘窗） |
| Webhook（飞书/钉钉/企微） | 已实现（无重试） | `notify.mjs` 按域名适配 |
| 飞书收发消息 | 已实现（代码） | `feishu/bridge.py:1164 on_message`；**无法确认**线上行为（需凭据） |
| 飞书定时提醒 | 已实现（代码） | `feishu/jobs.py` + `_job_loop` |
| 飞书文档/日历/会议室/邮件 | 已实现（代码） | `feishu/feishu_docx.py`、`meeting.py`、`personal.py`；**无法确认** |
| 飞书会话记忆 | 已实现（代码） | `feishu/memory.py` `.cache/memory.md`（≤40 条） |

## 六、宿主运行时

| 功能 | 状态 | 证据 / 说明 |
|---|---|---|
| DSH 插件注册 | 已实现 | `cordis.patch.yml`、`package.json` `dsh.bundle` |
| 设置页 | 已实现 | `lib/client.js`、`/dsh-bili/` 路由 |
| 依赖体检 | 已实现 | `tools/commands/deps.mjs`、`/dsh-bili/api/deps` |
| 请求保护/写预算 | 已实现 | `tools/lib/traffic.mjs:10/152` |
| 会话创建与轮换 | 已实现 | `lib/session-delivery.js:65-104` |
| 多 scope 会话隔离 | 已实现 | `lib/scoped-delivery.js:26` |
| 后台模型调用 | 已实现 | `lib/host-text-complete.js`（不建会话） |
| 单测覆盖 | 未实现（极少） | `whale/tests/` 仅 2 个解析类测试 |
| 跨进程互斥 | 部分实现 | `tools/lib/process-lock.mjs` 仅个别 CLI 使用 |
| 结构化日志 | 部分实现 | `scheduler-health.js` + 零散 `*.log` |

## 七、按用户问题逐条回答

| 问题 | 回答 |
|---|---|
| SQLite / 数据库 | **有**：`node:sqlite` FTS5，仅用于 life 记忆检索索引（`tools/lib/memory-index.mjs`），不存业务主数据 |
| JSON/YAML 持久化 | 大量：config、content-pool、up-pool、interest-profile、traffic-state、whale-night、whale-delivery、whale-session、memory/*.md、feishu/.cache/* |
| 定时器/调度器 | 有：进程内 setInterval（见 AUTOMATION_AUDIT 第 1 节）；飞书侧 `jobs.py` |
| 事件监听 | 无事件总线；评论/私信轮询 |
| 消息队列 | 无 |
| 日志系统 | 部分：健康 JSON + 局部文件日志，无统一日志组件 |
| 任务状态管理 | 部分：计划/投递/健康三个 JSON，互不关联 |
| API 权限与写预算 | 有：traffic 模块（读/写/私信预算、人工暂停、人工核查恢复） |

## 八、判定为「无法确认」的项（需运行环境）

1. 飞书长连接在真实租户下的行为（群聊 @、私信、权限）。
2. B站各接口在当前风控下的可用性（评论可见性、空间动态）。
3. 线上实际推送到达率（桌面弹窗、webhook）。
4. DSH 宿主在生产 profile 下的会话轮换与权限代际（本地仅见测试数据）。
