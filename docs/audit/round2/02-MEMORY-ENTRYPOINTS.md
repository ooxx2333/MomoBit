# 第二轮审查 · 02 记忆系统的真实读写入口

## 事实：不是「两套」，是三层

| 层 | 实现 | 存储 | 定位 |
|---|---|---|---|
| A. life-* 事件流 | `tools/lib/life-store.mjs`（39KB，SQLite + FTS5）+ `life-runtime.mjs` / `life-persistence.mjs` / `life-config.mjs` / `life-archive.mjs` / `life-migration.mjs` | `~/.dsh/whale-life/<fingerprint>/`（`state.db` + json） | 机器记录：看到了什么、发了什么、去重账本、额度、生命周期 |
| B. memory-* 文件视图 | `tools/lib/memory.mjs` | `~/.bili-ai/memory/`：`identity.md` / `owner.md` / `state.json` / `state.md` / `index.md` / `diary/` / `tasks/` | 给模型看的长期记忆：身份、主人档案、日记、任务日志 |
| C. 动态记忆/上下文编译 | `dynamic-memory.mjs`（`creditMemoryUse` / `applyDecisionUsage` / `attachDynamicMemory`）、`memory-context.mjs`（`compileContext` / `compileContextBase`）、`memory-lifecycle.mjs`（`recallEligibility` / `rankMemories`）、`memory-relations.mjs`、`memory-scope.mjs`、`memory-index.mjs` | 状态挂在 life 的 `state.dynamicMemory`（schema 1：access / receipts） | 投递时的场景过滤与检索排序（`lib/scoped-delivery.js` 用 `assertScene`） |

所以你图纸里的「Life Event Store + Memory Retrieval」两层是对的，**真正跑的时候中间还夹着 C 层**：它不存记忆，只决定「这条记忆能不能在这个场景里被说出来」。

## 谁在写

**life-*（A）** —— 运行时主干，写入口高度集中：

| 入口 | 位置 |
|---|---|
| `lifeStore().record(...)` | `lib/index.js`（投递/发送回执）、`tools/commands/{comment,dm,dm-batch,dynamic-image,debrief,corpus,diary}.mjs` |
| `lifeStore().tx(...)` | `life-store.mjs` 内部（去重、账本、生命周期状态机） |
| `lifeStore().settle(token, ...)` | 发送确认/失败回收（本次手工清 pending 就用的它） |
| `captureContext` / `getLife()` | `lib/scheduler.js:135`、`lib/index.js:305/316/360/606/608` |

**memory-*（B）** —— 只有两个写入口：

| 入口 | 位置 | 谁调 |
|---|---|---|
| `rememberFact` / `correctFact` / `appendDiary` / `appendTaskLog` / `writeState` | `tools/lib/memory.mjs` | 只有 CLI `tools/commands/memory.mjs`（`remember` / `correct` / `diary` / `log` / `state`） |
| `initIdentity()` / `rebuildIndex()` | 同上 | `memory boot` / `memory index` |

**C 层** 不单独写文件，`applyDecisionUsage` 往 life 的 `state.dynamicMemory` 记 access/receipts。

## 谁在读

| 读者 | 读什么 | 位置 |
|---|---|---|
| 唤醒提示词 | `personaText`（`~/.bili-ai/persona.md` 全文）+ 一行要求「开工先 `memory boot`」 | `lib/scheduler.js:83 wakePrompt()` |
| 唤醒摘要 | `identityDigest()`（identity.md 前几行） | `lib/scheduler.js:50` |
| 投递场景过滤 | `assertScene` / `compileContext` | `lib/scoped-delivery.js:3` 起 |
| 模型自己 | 需要时跑 `memory boot` / `memory recall` / `memory owner` | 行为文档要求 |

**关键结论：`owner.md`、`diary/`、`tasks/` 在运行时没有任何代码读它们**——只有模型主动跑 CLI 才读。所以「她记得主人喜欢什么」这件事，完全依赖模型每轮愿不愿意 `memory boot` 和 `memory recall`；系统层面不兜底。

## 三份人设文件的差异

| 文件 | 大小 | 内容 | 谁在用 |
|---|---|---|---|
| `~/.bili-ai/persona.md` | 2961B / 28 行 | B站版：外形、性格、说话方式、禁用词、B站规则 | 每轮唤醒全文注入（`wakePrompt` 参数） |
| `~/.bili-ai/memory/identity.md` | 4021B / 37 行 | 生成物：「桃桃的核心身份」6 段 + **末尾把 persona.md 全文再嵌一遍**（标题「人设原文（风格参考，启动时不重复注入）」） | 只有 `identityDigest()` 取摘要 |
| `feishu/persona.md` | 1485B / 27 行 | 飞书版：同一核心但更短，没有 B站规则、没有「不写播报腔」这类禁令 | 飞书侧独立注入 |

**冲突点**：identity.md 里嵌的那份 persona 是旧版（没有 B站 47 行版新增的「不这样说话」），一旦哪天有人把 identity.md 全文塞进上下文，就会出现两份互相打架的人设。`initIdentity()` 是「已存在就不覆盖」，所以它永远不会自己追上 persona.md。

## 给 Memory Manager 的落点（不改现有代码也能做的）

1. **单一写入口**：新增 `memory.remember()` 统一 API，内部同时写 B（文件视图）和 A（life 事件 `memory-fact`），C 层按 scene 决定可见性——先做旁路，不删旧路径。
2. **单一读入口**：`memory.context({ scene, query, budget })` → 返回「身份摘要 + 主人档案要点 + 相关经历」，内部走 C 层的 recall 排序，**不再把 persona 全文当记忆**。
3. **身份去重**：`identity.md` 只保留摘要，删掉末尾的 persona 全文；persona.md 是唯一人设源。
4. **三处人设收敛**：飞书版改成引用同一份 persona 的「场景切片」（同一文件、不同 section），而不是第三份手写文本。
5. **同步不是目的**：A→B 只提炼「值得长期记住的」（事实/偏好/约定/重要事件），不要事件流全量镜像；B→A 只在修正时补一条 `memory-corrected` 事件，保留轨迹。
