# MEMORY_AUDIT — 记忆机制审查

> 只读审查。结论按「已实现 / 部分实现 / 仅提示词 / 未实现 / 无法确认」标注，并附代码位置。

## 0. 结论摘要

| 层 | 期望 | 现状 | 判定 |
|---|---|---|---|
| 核心身份记忆 | 独立、稳定、不因一次对话改变 | `~/.bili-ai/memory/identity.md` 由代码生成（非模型改写）；注入时只给 6 行摘要 | **部分实现**（有存储与摘要，但无版本、无变更审计，且与 `persona.md` 两处并存） |
| 主人档案 | 逐步积累、区分事实/推测、可修正 | `memory/owner.md` 事实表 `[f001] 事实｜主题｜来源｜时间｜置信度｜状态`；`remember/correct` 命令 | **已实现（基础）**，缺自动抽取 |
| 共同经历与日记 | 任务日志 + 每日日记，主动整理 | `memory/diary/YYYY-MM-DD.md`、`memory/tasks/<task>.md` | **仅提示词**（写不写、写多少全靠模型自觉，无调度） |
| 当前状态 | 上次苏醒/进度/待办 | `memory/state.json` → `state.md`，`boot` 摘要里带出 | **已实现（基础）**，更新靠提示词 |
| 任务记忆 | 各任务独立空间 | `memory/tasks/*.md` + `content-pool.json` / `up-pool.json` / `interest-profile.json` | **部分实现**（存在，但未统一 schema） |
| 按需检索 | 只加载当前需要 | `memory recall`（字面匹配）+ 上游 `memory-index.mjs`（SQLite FTS5 bigram） | **部分实现**（两套检索互不相通） |
| 记忆修正 | 保留历史、以最新为准 | `correctFact()` 把旧条目标「已被修正」并新建条目 | **已实现（新系统内）**，上游 life 记忆另有一套 lifecycle |

## 1. 两套记忆系统并存（最重要的架构事实）

### A. 上游「life」记忆（机器读写，事件驱动）

- 状态文件：`~/.dsh/whale-life/<fingerprint(account|owner) 前 24 位>/state.json`（`tools/lib/life-store.mjs:35`）
- schema：`version=1`，含 `events / memories / proposals / drafts / agenda / leases / archives / threads / pending / settings`（`:37`）
- 写入：`tx()` 事务 + 进程锁（`:45-52`），原子写（`life-persistence.mjs`）
- 检索：`memory-index.mjs:11-27`，`node:sqlite` + FTS5，中文 bigram 切词（`:6-9`），库文件 `<dir>/search.sqlite`
- 关联/生命周期：`memory-relations.mjs`（词法关联）、`memory-lifecycle.mjs`（召回资格/衰减）
- 注入：`session-delivery.js:109` 的 `memoryContext` → `life.captureContext(...)`，按场景与预算组装

### B. 新「memory」文件系统（人读写，提示词驱动）

- 目录：`~/.bili-ai/memory/`（`tools/lib/memory.mjs:7-14`）
  - `identity.md`（身份，`initIdentity()` 代码生成）
  - `owner.md`（主人事实表）
  - `state.json` / `state.md`（当前状态）
  - `diary/YYYY-MM-DD.md`（日记）
  - `tasks/<task>.md`（任务日志）
  - `index.md`（记忆地图，`rebuildIndex()`）
- 命令：`bili memory boot/init/remember/correct/log/diary/recall/index/state/owner`
- 注入：`scheduler.js:405-420` 生成「［她的人设］」摘要块（`identityDigest()`）

**风险**：两套系统各有一套「身份/偏好/经历」，没有同步。`persona.md`、`identity.md`、`feishu/persona.md` 三份人设文本彼此独立。

## 2. 上下文注入与去重（是否重复注入完整人设）

`session-delivery.js:106-126` 的拼装顺序：

```
[完整人设块（仅首轮/指纹变化时） 或 「人设依据：<path>」一行]
[身份契约一行]
[规范章节 ［规范 browse］…]
[表达场景提示]
[记忆提示 traceHint / recallHint]
[有界上下文 diary]
→ + 本轮任务正文
```

- `include = !once || bootFirst || state.personaHash !== hash`（`:107`）
- `once = cfg.personaOncePerSession !== false`（`:65`）
- 结果：**同一会话内不重复注入完整人设**；新建会话时注入一次；指纹变化（改了 persona.md）时重注入。

## 3. 记忆检索机制

| 路径 | 实现 | 局限 |
|---|---|---|
| `bili memory recall <词>` | `memory.mjs:170` 逐文件字面匹配 | 无语义、无排序权重 |
| 会话投递时 `captureContext` | 上游 FTS5 + 场景/预算 | 只覆盖 life 事件，不覆盖新 memory 目录 |
| `memory lifecycle` / relations | 词法关联 + 衰减 | 关联质量受限于 bigram |

## 4. 写入与修正

- 事实表格式：`- [f001] 事实｜主题｜来源｜时间｜置信度｜状态`（`memory.mjs:93-115`）
- 修正：`correctFact({id, reason, value})` 将旧条目标「已被修正」，追加新条目并记原因
- 有效事实：`effectiveFacts(limit)` 过滤掉已修正条目（`:116`）
- 上游 life 记忆的修正是另一套：`life-store` 的 proposal/decision 机制（`proposals` 数组）

## 5. 记忆生命周期与膨胀

| 风险 | 现状 | 证据 |
|---|---|---|
| 日记无限增长 | 未做归档/裁剪 | `memory.mjs:122 appendDiary` 只追加；无清理任务 |
| 任务日志无限增长 | 同上 | `:130` |
| life 事件膨胀 | 有 archive（`life-archive.mjs`）+ 体积上限 | `life-store.mjs:42`、`archiveLifeState` |
| 索引与数据不一致 | `rebuildIndex()` 需手动触发 | `memory.mjs:199`、命令 `memory index` |
| 并发写 | life 有进程锁；memory 无锁 | `life-store.mjs:52` vs `memory.mjs`（无 lock） |

## 6. 按需求逐条对照（验收口径）

| 需求 | 判定 | 说明 |
|---|---|---|
| 身份独立于 Conversation | 部分 | 文件独立，但注入仍靠提示词；摘要会随 identity.md 变化 |
| 不每次重新初始化人格 | 已实现 | `session-delivery.js:107` 只在首轮/指纹变化注入 |
| 苏醒不自报家门 | 已实现 | `behavior/browse.md` 明确「醒来不报备」，且已观察生效 |
| 五层记忆 | 部分 | 见第 0 节表格 |
| 记忆学习（从互动形成认识） | 部分 | 有 `remember` 命令与兴趣画像，但无自动抽取管线 |
| 区分事实与推测 | 部分 | 事实表有「置信度」字段，但默认值由模型自填 |
| 修正保留历史 | 已实现（新系统） | `correctFact` |
| 跨会话共享 | 已实现（文件层面） | 不同会话读同一目录 |
| 按需检索 | 部分 | 两套检索各自为政 |
| 防膨胀 | 未实现（新系统） | 无清理/归档 |

## 7. 建议（不在本轮实施）

1. 统一记忆入口：把 life 的 `captureContext` 与新 `memory/*` 合并成一个检索服务（先只读聚合，再考虑迁移）。
2. `identity.md` 纳入版本控制：每次生成记 hash，变更留档，避免「人格漂移」。
3. 给 `memory/diary` 与 `tasks` 加保留策略（如 90 天归档），与 life-archive 对齐。
4. `memory.mjs` 写入加进程锁，避免与 CLI 并发覆盖。
5. 明确 `persona.md` / `identity.md` / `feishu/persona.md` 的唯一事实源。
