# 评论区参与 + 语言学习：接口审计与实现方案

> 日期：2026-12-05 · 审计对象：`dsh-bili-whale`（`C:\Users\123\Documents\deepseek-harness\default-workspace\plugins-src\dsh-bili-whale`）
> 结论：**B站接口能可靠区分「一级评论」和「回复」**，因此可以做成硬限制；语言学习侧建议复用宿主的 LLM 直调能力，不必唤醒完整会话。

---

## 一、现有评论接口审计

### 1.1 写：`POST /x/v2/reply/add`

| 参数 | 含义 | 现状 |
|---|---|---|
| `oid` | 视频 aid（`type=1`） | 必填 |
| `type=1` | 视频评论 | 固定 |
| `message` | 正文 | 必填 |
| `root` | 线程根 rpid（**回复**时才传） | `comment.mjs` **支持** |
| `parent` | 被回复评论 rpid（**回复**时才传） | `comment.mjs` **支持** |

**关键事实**：不传 `root` / `parent` = 一级评论；传了 = 回复某条评论。所以「只发一级」不是接口限制，而是**我们自己的代码留了口子**。

### 1.2 读：`GET /x/v2/reply?type=1&oid=&sort=hot|time&ps=&pn=`

返回的每条评论带 `root` 与 `parent`：
- 一级评论：`root=0, parent=0`，`replies` 里挂子回复；
- 回复：`root>0`。

`tools/commands/comments.mjs` 已支持 `--ps --pn --sort --json`，能直接产出结构化数据 ✓。

### 1.3 目前会「制造回复」的代码路径（必须全部堵住）

| 位置 | 作用 |
|---|---|
| `tools/commands/comment.mjs` | `--root/--parent` 直接发回复；`--check` 还会查被回复人 |
| `tools/commands/reply-draft.mjs` | 草稿 → 设置页「待审核」→ 主人点「发」→ `comment --root --parent --go` |
| `lib/scheduler.js:383 listenTick()` + `:668` 提示词 | 「有人回复我/@我」→ 让她写回复草稿 |
| `lib/client.js` 设置页 | 待审核列表的「发/删」按钮 |

**结论**：只靠提示词禁止不够，这四处都要从代码层面拆掉「回复」这条腿。

---

## 二、一级评论硬限制方案（三层）

### 第一层：CLI 层拒绝

`comment.mjs` 开头加：

```js
if (argv.includes('--root') || argv.includes('--parent') || argv.includes('--rpid'))
  throw new Error('只允许一级评论：不接受 --root/--parent');
```

同时删除 `--check` 里「查被回复人」的分支（那段逻辑只为回复服务）。

### 第二层：HTTP 层断言（防绕过）

在真正拼 `URLSearchParams` 的地方强制：

```js
if (form.has('root') || form.has('parent')) throw new Error('一级评论禁止 root/parent');
```

这样即便以后有人加新参数、或别的命令复用同一段发送逻辑，也发不出回复。

### 第三层：目标确认（防「把评论当成视频」）

发之前校验：

1. `bv → aid` 用 `/x/web-interface/view?bvid=` 拿到，且 `type=1`；
2. `oid === aid`；
3. 该视频的评论区**匿名可读**（`comments <BV> --ps 5`，防 12006 关闭评论区白发）；
4. 任一不满足 → 拒绝，并提示改走私信。

### 顺带清理

- `reply-draft` 命令与设置页「待审核」入口：**下线**（或改为「只读：他回复了你」的提醒，不给发送按钮）。
- `listenTick()` 的提示词改成：「有人回复/提到你 —— 只读，不要回复；值得回应的改用私信。」

---

## 三、语言学习架构

### 3.1 数据从哪来

`comments <BV> --ps 50 --sort hot --json` → 只取 `root=0` 的一级评论（天然不含别人的回复链，避免学到引战对喷）。

### 3.2 谁来提炼（关键选型）

**用宿主 LLM 直调**：`lib/host-text-complete.js` 已封装 `ctx.llm.stream`（`createHostTextComplete`），可以：
- 不创建会话、不占用她的上下文；
- 输入评论样本，输出**结构化 JSON**（不是自由文本）；
- 失败有超时/大小/工具调用防护。

这比「叫醒她学一学」可靠得多，也不会让她为了学习而刷屏。

### 3.3 知识库文件

```
~/.bili-ai/lang/
  knowledge.json     # 表达条目（见下）
  sections.json      # 分区语言画像（游戏/搞笑/知识/生活/二次元…）
  banned.json        # 明确不学/不用的表达（攻击、引战、歧视、低俗）
  digest.md          # 给 memory boot 的一页摘要（≤800 字）
```

`knowledge.json` 每条：

```json
{"id":"l0007","expr":"急了","meaning":"对方着急/破防时的调侃",
 "scene":["游戏整活","电竞对线"],"sections":["游戏"],
 "structure":"短促两字+反问语气","source":{"bvid":"BV…","at":"2026-12-05","sample":3},
 "confidence":"mid","status":"active","lastSeen":"2026-12-05",
 "useGuide":"仅对同龄玩梗语境；不用于知识科普","firstSeen":"2026-12-05"}
```

**只存提炼后的规律，不存原始评论**；`source.sample` 只记「见过几次」，不落原文。

### 3.4 学习流程（三段）

1. **观察**（每轮巡查，被动）：她本来就 `comments` 读了评论 → 顺手 `lang observe <BV> --ps 30`；
2. **提炼**（宿主定时，低频）：每周一次（或攒够 200 条样本），把本周候选交给 `host-complete`，要求输出「新增/更新/淘汰/禁用」四类 JSON；
3. **归档**：合并进 `knowledge.json`，重写 `digest.md`，并 `memory log --task lang --note "本周学了 N 条"`。

### 3.5 表达分层（防止人格被覆盖）

| 层 | 存放 | 谁能改 |
|---|---|---|
| 核心人格 | `persona.md` + `identity.md` | 只有主人，且需显式指令 |
| 表达习惯 | `~/.bili-ai/lang/sections.json`（分区语气权重） | 周度学习可微调，上限 ±20% |
| 社区语言知识 | `knowledge.json` | 学习流程自动增删，带置信度 |
| 当前对话风格 | 每轮临时 | 模型按场景选，不落盘 |

**硬约束**：学习只能改「用词/语气/梗」，不能改称呼（主人）、不能改自我介绍、不能引入攻击性表达（`banned.json` 命中即拒）。

### 3.6 使用时

写评论前的提示词里注入：
- 该视频分区（由 `tname` 或关键词判断）；
- 3–5 条**相关且高置信**的表达（不是全部）；
- `banned.json` 摘要；
- 一句「表达是自己的，不照搬原句」。

### 3.7 与长期记忆整合

- `memory boot` 增加一行「语言：已掌握 N 条，最近学的是 …」（读 `digest.md`）；
- 周报任务（P1）顺带产出「本周语言变化」；
- 语言知识与会话解耦，跨 Conversation 持久。

---

## 四、评论质量闸（与现有预算衔接）

发一级评论前依次检查（均已在代码里，复用即可）：

| 检查 | 现有实现 |
|---|---|
| 同视频 7 天一次 | `life` 的评论账本 |
| 内容重复 | `comment.mjs` 的判重（按 bvid + 正文相似） |
| 评分卡 | `--score`（自主发言 ≥ 9） |
| 写预算/冷却 | `traffic.mjs`（writeGapSec/writeHourly/writeDaily） |
| 分享额度 | `quota.mjs` |
| 评论区可读 | `comments --ps 5` 预检 |

**新增**：`--root/--parent` 出现即拒（见 §2）；`--message` 里出现「回复 @某某」式开头时，仅允许 `@主人` 的分享型。

---

## 五、验收对照

| 用户验收项 | 落点 |
|---|---|
| 读取视频评论 | `comments`（已有） |
| 区分一级评论与回复 | `root/parent` 字段 + 只取 root=0 |
| 技术层禁止回复 | 三层限制（CLI / HTTP / 目标校验） |
| 提取语言特征 | `lang observe` + host-complete 输出 JSON |
| 区分分区表达习惯 | `sections.json`（按 tname 聚合） |
| 学习结果持久化 | `~/.bili-ai/lang/*.json` |
| 新会话继续用 | `memory boot` 注入 digest |
| 保持人格 | 表达分层 + banned + persona 只读 |
| 不复制原句 | 提炼为「结构/用法」，不存原文；提示词要求改写 |
| 仍受预算/权限 | 复用 traffic/quota/评分卡 |

---

## 六、实施顺序

| 阶段 | 内容 | 工期 |
|---|---|---|
| **A（安全优先，先做）** | 三层硬限制 + 下线 reply-draft 与「待审核」发送入口 + listenTick 改只读 | 0.5 天 |
| **B** | `lang` 命令与知识库（observe/show/sections/banned）+ `memory boot` 注入 digest | 1 天 |
| **C** | 周度提炼（host-complete）+ 分区画像 + 周报联动 | 1 天 |
| **D** | 评论生成时挂载语言上下文（分区语气 + 相关表达） | 0.5 天 |

每步独立可回滚；A 是纯收紧，风险最低。

---

## 七、风险

| 风险 | 缓解 |
|---|---|
| 库里混入攻击性表达 | `banned.json` + 提炼阶段二次过滤 + 人工可删 |
| 梗过时被乱用 | 每条带 `lastSeen`，90 天没再见到降权/归档 |
| 学成「缝合怪」 | 只学结构不学原句；分区语气上限 ±20% |
| 评论区关闭导致空跑 | 发前 `comments --ps 5` 预检 |
| 学习耗 token | 周度批量 + 单次输入上限（host-complete 已有 16KB 限制） |

---

## 八、待确认

1. 语言学习频率：**每周一次**批量（推荐）还是每天一小批？
2. 学到的东西要不要**给你看**（每周一句「这周学了啥」私信），还是只进记忆？
3. 分区语气调整，是否允许自动改（上限 ±20%），还是全部等你点头？
4. 阶段 A（硬限制）我现在就可以做——要不要先只做 A，B/C/D 等你看过效果再说？
