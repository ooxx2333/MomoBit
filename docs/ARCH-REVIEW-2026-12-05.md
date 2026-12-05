# MomoBit 架构审查报告（第一阶段）

- 审查日期：2026-12-05
- 审查对象：`dsh-bili-whale` 插件（Node/DSH 侧）+ `momobit-feishu-bot-main`（Python/飞书侧）
- 分支：`review/arch-v1`　基准 commit：`4d24fa9`
- 本阶段约束：**只做审查与设计，不改生产代码、不改调度配置、不改 B 站巡查频率、不改推送数量与时间、不动 UP 关注、不加自动评论权限/写预算、不删记忆与历史**

---

## 0. 结论摘要

1. **采集、阅读、分享、私信、桌面弹窗是活的**，链路端到端跑通（真实评论 rpid、真实 DM 回执、真实弹窗）。
2. **调度是「提示词驱动」的弱约束**：生物钟只是每 60 秒 tick 一次、按 `night-plan.mjs` 判断窗口，醒来后干什么几乎全靠 `behavior/*.md` 里写的规则；宝藏鱼、周报、写预算之外的所有「必须」都只写在提示词里。
3. **记忆是插件侧磁盘文件**，五层（身份/档案/日记/状态/任务）已落地，但**没有事件层、没有队列、没有 outbox**，跨会话连续性靠「新会话开场先跑 `memory boot`」这一条提示词。
4. **飞书不在链路里**：whale 只有 `notify.mjs` 的 webhook 报文适配；飞书机器人是另一个 Python 进程（`bridge.py`），两者零共享。
5. 一句话根因：**所有「宿主应该保证的事」都被写成了提示词**。

---

## 1. 当前整体架构

```
┌──────────────────────────── DSH 桌面进程 ────────────────────────────┐
│ dsh-bili-whale 插件（lib/index.js）                                  │
│   ├─ scheduler.js  tick 60s ─ night-plan → agent 会话（新建/复用）    │
│   │                  dmTick 60s → owner 私信 → 派活                  │
│   │                  listenTick 30min → 回复草稿                     │
│   │                  morning/affect/formation 三档                   │
│   ├─ tools.register('bili') / ('pool') ... 设置页 /dsh-bili/api/*     │
│   └─ 宿主 LLM（ctx.llm.stream）用于后台文本提炼                      │
│                                                                      │
│ tools/bili.mjs（CLI，60+ 子命令）                                     │
│   ├─ B站 API：feed / subtitles / comments / comment / dm / dynamic   │
│   ├─ 记忆与画像：memory / interest / pool / ups / diary / life       │
│   └─ 风控与账本：traffic / quota / delivery-state / snapshots        │
└───────────────┬───────────────────────────────┬──────────────────────┘
                │ 文件读写（~/.bili-ai）         │ 子进程/HTTP
        ┌───────▼────────┐              ┌───────▼──────────┐
        │ 记忆/画像/池子 │              │ B站 API / 弹窗 / │
        │ 会话侧 JSON    │              │ webhook 通知     │
        └────────────────┘              └──────────────────┘

独立进程：momobit-feishu-bot（Python bridge.py，lark_oapi 长连接）
   └─ 飞书消息 → dsh headless → 回复；自有 memory.md / sessions / jobs
```

Mermaid 版见 `docs/architecture-momobit.mmd`。

---

## 2. 六模块现状

### 2.1 身份与记忆

| 项 | 现状 | 入口/文件 |
|---|---|---|
| 人格提示词 | `~/.bili-ai/persona.md`，由日程注入 | `lib/scheduler.js` `personaBlock()` |
| 身份摘要 | 6 行 digest + 记忆入口，替代整段人设 | `tools/lib/memory.mjs` `identityDigest()` |
| 五层记忆 | identity/owner/diary/state/tasks 全落盘 | `~/.bili-ai/memory/` |
| 苏醒初始化 | 新会话第一跳 `bili memory boot`（≤3000 字） | wakePrompt 固定流程第 0 步 |
| 任务记忆 | `memory/tasks/<task>.md` + `state.json` | `memory.mjs` |
| 修正与历史 | `owner.md` 事实表（编号/来源/时间/置信度/状态） | `memory remember/correct` |

缺口：没有写入时机约束（靠 `bili memory log`）、并发写无锁、检索为字面匹配、没有自动归档与体积上限策略（只有单文件裁剪）。

### 2.2 事件与调度

| 能力 | 现状 |
|---|---|
| 生物钟 | `night-plan.mjs` 按窗口 + `wakes` 次数 + `skipChance` 随机；tick 60s |
| 会话创建 | `sessionBoundaryFingerprint()` 变更即新建会话；否则复用 `whale-session-*.json` |
| 私信事件 | `dmTick()` 60s `dm-await --once` → `ingestOwnerMessage()` → 回信 |
| 评论监听 | `listenTick()` 30min（已改成只读，见 `docs/COMMENT-LANG-PLAN.md`） |
| 定时报告 | morning / affect / formation 三档 + `flushReports()` |
| 队列 | **无**。只有 `delivery-state.json` 账本（投递结果），没有待办队列 |
| 重试 | 只有私信 `--mark-unconfirmed` + 下次 ack 检查；其余无 |
| 幂等 | 靠 life `targetId`、评论账本、`taskId` |

缺口：宝藏鱼不在调度器里（`scheduler.js` 全文搜不到 `pool`）；周报只靠 `interestWeeklyDue()` 往提示词塞一句话；没有失败重试与重启补执行。

### 2.3 B 站社区参与

| 能力 | 现状 |
|---|---|
| 读评论 | `comments <BV> --sort`（`/x/v2/reply`，带 `root/parent`） |
| 发一级评论 | `comment.mjs --oid --bvid --message`，不传 `--root/--parent` 即一级 |
| 回复（应禁） | `comment.mjs --root/--parent`、`reply-draft.mjs`、`scheduler.js:383/668` 草稿提示、设置页发送按钮 |
| 分享型 @ | `--auto --share --reason --score --rank`，正文以 `@Xsxasa` 开头 |
| 预算 | `traffic.mjs:152` writeHourly/writeDaily/writeGapSec（现 200/1000/10）；`quota.mjs` 分享型上限（现 0=不限） |

缺口：层级限制只在命令参数层；没有 HTTP 层断言、没有发前「目标是否视频」强校验；`reply-draft` 仍是可被调用的口子。

### 2.4 学习系统

| 能力 | 现状 |
|---|---|
| 兴趣画像 | `interest.mjs`（events/topics/ups/weekly，30 天半衰期，boost −6…+8） |
| 反馈 | `interest feedback/like-up/from-dm`；主人私信 👍⭐👎🙈 靠提示词识别 |
| UP 名单 | `ups.mjs`（45 天、上限 60、最多 5 个/次查新作） |
| 语言学习 | **未实现**（`lang` 命令不存在） |
| 周报 | `interest weekly --save` 手动触发，无独立调度 |
| 宿主文本提炼 | `host-text-complete.js` 可用（后台 LLM、不建会话） |

缺口：兴趣画像与 `pool` 解耦；反馈解析靠提示词；语言知识库不存在。

### 2.5 通知与飞书

| 通道 | 现状 |
|---|---|
| B 站私信 | `dm --msg --go`，有回执与账本 |
| 桌面弹窗 | `notify.mjs` 自绘 WinForms（同步等待 9s）——系统 toast 在本机整体失效 |
| webhook | `notify.mjs` 按域名适配飞书/钉钉/企微；**无重试、无 outbox** |
| 飞书机器人 | 独立 Python `bridge.py`（lark ws 长连接 + dsh headless）；与 whale 零共享 |

缺口：通知没有持久化队列，失败即丢。

### 2.6 宿主运行时（DSH 侧）

| 项 | 现状 |
|---|---|
| 插件激活 | profile `cordis.patch.yml` 挂载；`plugin_manager` 可 link 安装与热重载 |
| 工具注册 | `ctx.tools.register`（JSON Schema 严格：`output.properties.*.required` 不支持） |
| 会话 | 每次 wake 可新建；会话日志 `session.v4.jsonl.zstd` 可解码 |
| 权限 | 预设 `workspace-write + approval never`；越界直接失败不挂起 |
| 后台 LLM | `ctx.llm.stream` 可直调，不产生会话 |

---

## 3. 核心入口与调用链

| 动作 | 入口 | 调用链 | 落盘 |
|---|---|---|---|
| 定时醒来 | `scheduler.js` tick | night-plan.decide → delivery.send → agent 会话 | `whale-night.json`、`whale-delivery.json` |
| 早起/睡前 | tick | affect.summarize / formation | `whale-affect-state.json` |
| 主人私信 | `scheduler.js:455 dmTick` | dm-await peek → cognition.ingestOwnerMessage → delivery.send → ack | `whale-dm-await-state.json` |
| 评论监听 | `scheduler.js:383 listenTick` | comments → 草稿（改为只读） | `whale-listen-state.json` |
| 手动唤醒 | `bili.mjs night trigger` | 写 request → 宿主 accept | `whale-night.json` |
| 养鱼一轮 | agent 会话 | behavior read → memory boot → deps → ups feed → feed → debrief → pool → comment/dm | `rounds/<id>.json` |
| 兴趣周报 | `bili.mjs interest weekly` | 聚合 events/topics → markdown | `weekly/<ISO-W>.md` |
| 分享评论 | `comment.mjs` | traffic 预算 → 预检 → `/x/v2/reply/add` | 评论账本 + life |
| 记忆修正 | `memory correct` | 追加新事实 + 旧事实标「已被修正」 | `memory/owner.md` |
| 桌面通知 | `notify.mjs` | 自绘弹窗 / webhook | 无（无 outbox） |

---

## 4. 问题与根因

| 症状 | 位置 | 根因 |
|---|---|---|
| 宝藏鱼从不越过节奏 | `lib/scheduler.js` | 池子只是数据，调度器不读 `pool.json` |
| 周报可能整天不发 | `scheduler.js` `interestWeeklyDue()` | 只在提示词里加一句，没有独立定时/重试 |
| 主人私信被当成普通一轮 | `dmTick` → `private-reply` | 没有分类器与自动写记忆 |
| 回复他人评论的口子 | `comment.mjs --root/--parent`、`reply-draft.mjs` | 限制只在参数层，非宿主层 |
| 通知失败即丢 | `notify.mjs` | 无 outbox、无重试 |
| 记忆靠提示词「记得写」 | `behavior/browse.md` | 无宿主钩子强制落盘 |
| 飞书与桃桃脱节 | `bridge.py` 独立进程 | 无共用存储/事件总线 |
| 唤醒播报泛滥 | 早期 `browse.md:3` | 规则而非机制；已改，但仍属提示词约束 |

---

## 5. 可直接复用

- 投递账本：`tools/lib/delivery-state.js`（768 上限、保护未确认）
- 会话投递：`tools/lib/session-delivery.js`
- 窗口计划：`tools/lib/night-plan.mjs`
- 单实例锁：`tools/lib/process-lock.mjs`
- 原子 JSON 缓存：`tools/lib/json-cache.mjs`
- 健康检查：`tools/lib/scheduler-health.js`
- 画像/池/UP：`interest.mjs`、`pool.mjs`、`ups.mjs`
- 记忆：`memory.mjs`
- 宿主 LLM：`host-text-complete.js`
- 通知：`notify.mjs`（通道适配可保留）
- 预算与风控：`traffic.mjs`、`quota.mjs`

## 6. 建议新增

| 组件 | 职责 | 建议位置 |
|---|---|---|
| `event-queue.js` | 持久化 JSONL 队列（append + cursor + retry/backoff + 幂等键） | `tools/lib/` |
| `outbox.js` | 通知投递 outbox（重试、dead-letter） | `tools/lib/` |
| `task-runner.js` | 队列消费者：取任务 → 派给会话/后台 LLM → 写结果 | `tools/lib/` |
| `weekly-scheduler.js` | 周报窗口（ISO 周）判定 + 补执行 | `tools/lib/` |
| `treasure-flow.js` | 宝藏鱼：入池即入队、静默时段、门槛、直发 | `tools/lib/` |
| `lang-store.js` | 语言知识库（knowledge/sections/banned/digest） | `tools/lib/` |
| 统一 `state-store` | 所有状态文件走同一套原子写 + 版本号 + 迁移 | `tools/lib/` |

## 7. 数据结构与持久化

| 文件 | 内容 | 写入方式 |
|---|---|---|
| `$DSH_HOME/bili-whale.config.json` | 全部配置（人设/偏好/额度/作息） | 原子写 |
| `~/.bili-ai/memory/identity.md`、`owner.md`、`state.{json,md}`、`diary/YYYY-MM-DD.md`、`tasks/*.md` | 五层记忆 | 追加/覆盖 |
| `~/.bili-ai/content-pool.json` | 三级池 `{items:{BV:{tier,score,...}}}` | 原子写 |
| `~/.bili-ai/up-pool.json` | UP 名单（45 天、上限 60） | 原子写 |
| `~/.bili-ai/interest-profile.json` | 主题/UP 权重、events、weekly | 原子写 |
| `~/.bili-ai/traffic-state.json` | 读/写预算计数 | 原子写 |
| `~/.dsh/whale-night.json` | 窗口计划与触发请求 | 原子写 |
| `~/.dsh/whale-delivery.json` | 投递账本 | 原子写 |
| `~/.dsh/whale-work/rounds/<id>.json` | 每轮证据 | 追加 |
| **建议新增** `events.jsonl`、`outbox.jsonl`、`tasks/*.json` | 事件/通知/任务队列 | append-only + 快照 |

建议：JSONL + 原子快照，不上 SQLite（数据量小、免原生依赖、与现有工具链一致）。

示例（事件）：

```json
{"id":"evt_20261205_1742","type":"treasure","key":"BV1xx:treasure","bvid":"BV1xx","score":17,
 "createdAt":1796448120000,"status":"pending","attempts":0,"notBefore":1796448180000}
```

## 8. 数据流

1. **巡查**：tick → 窗口判定 → 会话 prompt（boot/behavior/deps/ups/feed）→ 会话内 CLI → rounds 落盘 → 入池 → 通知/分享。
2. **私信**：dm-await → cognition → 分类（新）→ 兴趣写入（新）→ 回信 → ack。
3. **通知**：事件 → outbox（新）→ 通道（私信/弹窗/webhook）→ 结果回写 → 失败重试。

## 9. 分阶段实施

| 阶段 | 范围 | 改动 | 开关 | 回滚 |
|---|---|---|---|---|
| P0 | 事件队列 + 通知 outbox + 宝藏鱼入队 | 新增 3 个 lib + scheduler 消费钩子 | `host.enabled=false` 默认关 | 关开关即回现状 |
| P1 | 独立周报调度（ISO 周 + 补执行） | `weekly-scheduler.js` + tick 钩子 | 同上 | 同上 |
| P2 | 私信结构化分类 + 自动写兴趣 | `cognition` 扩展 + `interest` 写入 | `host.dmClassify=false` | 同上 |
| P3 | 评论一级限制下沉（HTTP 断言 + 下线 reply-draft） | `comment.mjs`、`client.js`、`scheduler.js` | `comment.allowReply=false` | 保留旧参数开关 |
| P4 | 语言学习（lang 知识库 + 周度提炼 + 生成挂载） | 新增 `lang-store.js`、`lang.mjs` | `lang.enabled=false` | 同上 |
| P5 | 飞书并入（Python `feishu/` + 共用 `events.jsonl`） | 目录迁移 + 桥接 | 双通道并存 | 保留独立进程 |

> 说明：P0/P1 解决「宿主该保证的事」，P2 解决私信，P3 解决社区边界，P4 解决语言，P5 解决仓库统一（MomoBit）。

## 10. 兼容性与风险

- **会话仍在新建**：DSH 侧不改；连续身份靠 `memory boot`，属「软件保证」而非「宿主保证」——可接受，但要防止某轮忘记 boot（P0 可把 boot 注入改成宿主拼 prompt 的一部分）。
- **双写**：新队列与旧文件并存期要保证同一事件的幂等键一致，否则会重复发。
- **JSON 并发**：多进程（插件 + CLI + 飞书桥）写同一文件需 `process-lock`。
- **回复口子**：下线 `reply-draft` 前要确认设置页没有残留入口，否则会 404 报错。
- **语言学习成本**：后台 LLM 提炼要限频（每频道每日 1–2 次），否则 token 费用翻倍。
- **飞书并入**：Python 与 Node 同仓库无构建耦合，但 `bridge.py` 的 `.env`/`.cache` 不能入库。
- **仓库重命名**：GitHub 改名会重定向旧链接，但本地 remote 需更新，CI/文档链接要一并改。

## 11. 测试与验收标准

| 阶段 | 验收 |
|---|---|
| P0 | 杀掉进程重启后：未投递通知仍在 outbox 并重试；宝藏鱼入队后一个窗口内被消费；同一事件只处理一次（幂等键） |
| P1 | 周一 00:30 前后生成且只生成一份周报；错过时间后重启能补执行；失败有重试记录 |
| P2 | 主人发「👍」→ 24h 内 `interest-profile` 出现对应 topic +1；分类四类各有日志；误判可回滚 |
| P3 | 任何调用方传 `--root/--parent` 都被拒；HTTP 层无 root/parent 断言；`comments --ps 5` 读不到就拒发 |
| P4 | 语言知识库只含提炼规律（无原文长段落）；生成时挂载不超 1500 字；每周更新有 diff |
| P5 | 一个仓库内可起 Node 插件与 Python 桥；事件文件两进程共读不冲突 |

## 12. Git 交付信息

- 分支：`review/arch-v1`
- 基准 commit：`4d24fa9`（`main`，`[origin/main]`）
- 本分支提交内容：本报告 + `docs/architecture-momobit.mmd`
- 工作区状态：另有 16 个已修改文件与 3 个未跟踪文档（此前功能工作，未纳入本审查提交），`main` 未被改动
- 远端：`https://github.com/Alterssss/dsh-bili-whale.git`（本分支未推送）

### 仓库合并结果（2026-12-05 已完成）

- 仓库：`ooxx2333/MomoBit`（私有），由 `momobit-feishu-bot` 改名而来，旧链接自动重定向
- 分支：`restructure/momobit-v1`（未合 main，等审查）
- 结构：`feishu/`（Python 机器人原样）、`whale/`（B 站插件完整并入）、`docs/`（架构与审查）、根 `README.md`
- 本地检出：`C:\Users\123\Documents\deepseek-harness\default-workspace\momobit-repo`
- 后续 P5：两个进程共用 `~/.bili-ai/events.jsonl` 做事件总线；飞书只作为「一个通道 + 一个入口」，不再自成体系。

## 13. 本阶段未做（遵守约束）

- 未改任何生产代码、未改 `bili-whale.config.json`、未改窗口/频率/推送数量
- 未动 UP 关注、未加评论权限或写预算
- 未删除记忆与历史
- 未推送远端、未动 `main`
