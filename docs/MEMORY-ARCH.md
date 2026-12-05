# 桃桃的长期身份与记忆（实现说明）

> 目标：**会话可以重开，桃桃不应该每次都从零开始。**
> 实现日期：2026-12-05 · 作者：lead（应主人要求）

## 1. 为什么以前每轮像「重新诞生」

- 插件每次唤醒都新建/复用一个 DSH Conversation，并把 **完整人设（persona.md 约 1.5KB）+ 行为规范 + 本轮任务** 全量注入。
- 她的「记忆」只存在于那条会话的上下文里；一旦会话被新开、被压缩、或被 `sessionBoundaryFingerprint` 判定边界变化，前一天的自己就丢了。
- 结果：同一个问题的答案、同一类偏好、同一段约定，她每次都要重新学。

## 2. 现在的结构：稳定身份 + 五层记忆 + 按需检索

所有记忆都在磁盘上，与会话无关：

```
C:\Users\123\.bili-ai\memory\
  identity.md     # 第一层：核心身份（稳定，不因一次对话改变）
  owner.md        # 第二层：主人档案（事实表 + 来源 + 置信度 + 修正记录）
  state.md/.json  # 第四层：当前状态（上次苏醒/任务/进度/未完成/待回答/最近互动）
  index.md        # 记忆地图（告诉她有哪些记忆、怎么找）
  diary\YYYY-MM-DD.md   # 第三层：每日经历
  tasks\<任务>.md        # 第五层：任务记忆（bili-patrol / pool / ups / interest…）
```

### 苏醒流程（新的「开场白」）

1. `memory boot` —— 只输出身份摘要 + 当前状态 + 主人档案有效条目 + 记忆地图（≤3000 字），**不读历史全文**。
2. `behavior read browse` —— 重读可能刚改过的规范。
3. `deps` → `ups feed` → `feed` —— 直接开始工作。
4. 需要旧事时 `memory recall <关键词>`（跨 identity/owner/state/tasks/diary 的全文检索，只回 5 条）。
5. 收工：`memory log --task … --note "一句"`；跨天第一轮先 `memory diary` 补记昨天。

### 写入与修正

- 主人的明确偏好/约定：`memory remember --fact … --source 对话 --confidence high --topic 游戏`
- 推测：`--confidence low/mid`，并且**不能当事实用**
- 记错了不删：`memory correct --id f003 --reason "为什么改" --value "新事实"`
  → 旧行标成「已被修正」，新增一行「修正 f003：…」，保留轨迹
- 所有记录带：时间、来源、置信度、状态

## 3. 命令一览（她通过 `bili` 工具调用，宿主执行）

| 命令 | 作用 |
|---|---|
| `memory boot` | 苏醒摘要（先看这个） |
| `memory init` | 首次建立 identity.md（幂等） |
| `memory state --set k=v` | 更新当前状态（自动重写 state.md） |
| `memory remember --fact …` | 写主人档案 |
| `memory correct --id … --reason … --value …` | 修正记忆并留痕 |
| `memory log --task … --note …` | 任务日志 |
| `memory diary --note … [--important]` | 每日经历 |
| `memory recall <词>` | 按需检索 |
| `memory index` / `owner` / `files` | 重建地图 / 看有效档案 / 看目录 |

代码：`tools/lib/memory.mjs`、`tools/commands/memory.mjs`；已加入 `tools/bili.mjs` 命令表与 `dsh-bili-runner` 白名单。

## 4. 如何避免「重复注入完整人设」

- 人设文件保留在 `~/.bili-ai/persona.md`（风格基准），但**每次唤醒不再整段塞进上下文**。
- 唤醒时注入的是 `identity.md` 的 6 行摘要（「我是谁 / 长期人格 / 核心原则」），其余按需 `read`。
- 行为规范（browse.md 等）仍然每轮读，因为它会变；它不是「记忆」，是「当前规则」。
- 结果：每轮固定开销从「人设全文 + 历史摘要」降到「摘要 + 规范」，且记忆不依赖会话生命周期。

## 5. 多会话如何共享

- 身份/档案/状态/任务/日记 **全部在磁盘**，任何会话（定时巡查、临时陪聊、后台日记）读的是同一份文件。
- 会话只是「工作台」，不再是「记忆的容器」。
- 两个会话同时写同一文件的风险：写入是「读-改-写整文件」，冲突概率低但存在；重要写入走 `memory` 命令（串行、atomic 语义由命令内部保证顺序）。

## 6. 验收对照

| 验收项 | 结果 |
|---|---|
| 连续创建多个 Conversation，身份是否一致 | ✅ 身份来自 identity.md，与会话无关 |
| 新会话能否读取长期记忆 | ✅ `memory boot` 输出 owner/state/diary 索引；测试数据可读 |
| 是否重复发送完整人设初始化 | 部分：唤醒注入已降为摘要，persona.md 仍被 `personaBlock` 用于表达风格（约 1.5KB） |
| 能否记录每天的重要经历 | ✅ `memory diary` |
| 能否恢复上次未完成任务 | ✅ `state.md` 的 lastTask/unfinished |
| 能否主动关联历史经历 | ✅ `memory recall` |
| 能否形成新认识 | ✅ remember + confidence |
| 能否修正记忆并保留历史 | ✅ correct（旧记录标「已被修正」） |
| 不同任务会话共享记忆 | ✅ 同一目录 |
| 长期运行是否膨胀 | ⚠️ 未做自动裁剪：diary 每天 1 文件、tasks 追加；建议后续加「90 天归档」 |

## 7. 已知未完成 / 风险

1. **personaBlock 仍注入完整人设**（约 1.5KB/次）。要彻底解决，需要把人设拆成「风格规则（注入）+ 细节（按需读）」，这会改变表达稳定性，需要单独灰度。
2. **没有自动过期/压缩**：diary 与 tasks 只增不减，长期需要归档策略。
3. **并发写**：两个会话同时 `remember` 可能丢一条；当前靠命令串行调用，未加文件锁。
4. **检索是字面匹配**，不理解同义词；后续可加近义词表（已在 interest 里用过同类做法）。
