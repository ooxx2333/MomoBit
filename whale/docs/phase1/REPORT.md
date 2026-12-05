# 阶段 1 交付报告：统一身份与记忆入口

> 分支 `feature/unified-memory-layer`（从 `1c94bb2` 切出）· 插件版本 1.0.4
> 日期 2026-12-05 · 状态：**已完成，等待审查**（未合并、未部署到运行目录）

---

## 1. 范围

只做三件事，其余一律没碰：

| 做 | 没做 |
| --- | --- |
| `memory.remember()` 统一写入入口 | 没重建 life 事件系统 |
| `memory.context()` 统一读取入口 | 没迁移/删除任何历史数据 |
| 人格单一来源（persona.md）、`identity.md` 去掉副本 | 没改 B 站巡查 / 推送 / 调度器 / 飞书链路 / 推送配置 |
| 旧文件兼容迁移（只备份、只重写 identity） | 没加任何新依赖（无数据库、无 npm 包） |
| 自动化测试 A–E（`tests/memory-phase1.test.mjs`） | 没直接改运行目录里的生产代码 |

> 运行目录 `C:\Users\123\Documents\deepseek-harness\default-workspace\plugins-src\dsh-bili-whale\` **未被改动**。所有修改只在仓库 `momobit-repo/whale/` 的分支里。

---

## 2. 修改文件清单

新增 3 个：

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| `whale/tools/lib/persona.mjs` | 93 | 核心人格唯一来源：读 `persona.md`（可用 `BILI_WHALE_PERSONA` 覆盖）、场景切片 `~/.bili-ai/personas/<scene>.md`、旧人设体检（`legacyPersonas()` 只报告不拼装） |
| `whale/tools/lib/memory-api.mjs` | 247 | `remember()` / `context()` / `memoryStatus()`；记忆类型 → life 事件类型映射；去重、镜像、错误码 |
| `whale/tests/memory-phase1.test.mjs` | 102 | 验收测试 A–E，全部在临时 HOME 里跑，不碰真实记忆 |

修改 2 个：

| 文件 | 变更 |
| --- | --- |
| `whale/tools/lib/memory.mjs` | +107 行：`renderIdentityText()`（不再嵌 persona）、`initIdentity({force})`、`migrateIdentity()`、`recentDiaryText()`、`recentTaskLines()`、`appendStyleNote()`/`readStyle()`（成长中的表达，写入 `growth/style.md`）、`boot()` 增加「任务进度」「表达习惯」分区 |
| `whale/tools/commands/memory.mjs` | +38 行：`remember --kind … --text …`、`context`、`persona`、`migrate`、`status` 子命令；旧 `remember --fact` 仍兼容 |

```
$ git diff --stat 1c94bb2
 whale/tools/commands/memory.mjs |  38 +++++++++---
 whale/tools/lib/memory.mjs      | 107 ++++++++++++++++++++++++++++------
 2 files changed, 124 insertions(+), 21 deletions(-)
# 另有 3 个新文件（+442 行），总计约 +566 / -21
```

---

## 3. 新架构与调用流程

```
                       ┌──────────────────────────────┐
   苏醒（新 Conversation）│ 调度器：personaBlock()      │  人设只注入一次（persona.md，单源）
   ────────────────────▶│  + identityDigest()         │  不再拼第二份人格
                       └──────────────┬───────────────┘
                                      │
                      prompt 里只有：人设 + 身份摘要 + 「跑 memory boot」
                                      ▼
   ┌─────────────── memory.context({scene,query,budget}) ───────────────┐
   │  身份摘要 → 当前状态 → 任务进度 → 事实 → 检索到的经历 → 文件命中   │  有预算，按需
   └──────────────┬────────────────────────────────────────────────────┘
                  │
        ┌─────────┴──────────┐
        ▼                    ▼
  memory 文件视图        life 事件流（唯一事实底座）
  identity/owner/state   received / observed / reflection
  diary/tasks/growth     diary / video-read / activity-result
        ▲                    ▲
        └──── memory.remember()（统一写入，去重 + 镜像）────┘
```

- **写入只有一条路**：`remember()` → life `record()`（去重键 `mem:<kind>:<sha256前32>`）→ 成功后再写文件镜像。
- **读取只有一条路**：`context()`（预算内拼装）或 `boot()`（更短的摘要）；不再有「谁来读 owner.md / tasks 才生效」的隐性依赖。
- **人格与表达分离**：核心人格 = `persona.md`（人工审阅）；成长中的表达 = `growth/style.md`（`remember --kind style` 写入，可归档），**不会写回 identity.md，也不会覆盖核心人格**。

---

## 4. `memory.remember()` 接口

```js
import { remember } from './tools/lib/memory-api.mjs'
await remember({
  kind: 'fact',            // fact | inference | pending | experience | important | task | style | correction
  text: '主人喜欢苏联边境题材的纪录片',
  source: '对话',          // 对话 | bili | feishu | scheduler …
  confidence: 'mid',       // low | mid | high（inference 默认 low）
  topic: '历史科普',
  task: 'bili-patrol',     // kind=task 时用
  id: 'f003', reason: '后续证据', // kind=correction 时用
  scene: '', dedupeKey: '', at: '', // 可选
})
```

| 记忆类型 | life 事件类型 | 文件镜像 |
| --- | --- | --- |
| `fact` | `reflection` | `memory/owner.md`（带来源/置信度/主题，`correct` 可按 id 修正） |
| `correction` | `reflection` | `owner.md`（保留旧条目，标记「已被修正」，附原因） |
| `experience` / `important` | `observed` | `memory/diary/YYYY-MM-DD.md` |
| `task` | `activity-result` | `memory/tasks/<task>.md` |
| `style` | `reflection` | `growth/style.md`（>200 行自动归档） |
| `inference` / `pending` | `reflection` | 只进事件流（不该被当成事实的东西不落文件） |

保证：

1. **去重**：同 kind + 同正文 → 第二次返回 `skipped: true`，不产生新事件。
2. **不覆盖身份**：`kind: 'identity'` 直接抛 `IDENTITY_LOCKED`。
3. **失败必须响**：`MEMORY_WRITE_FAILED`（life 没落盘）/ `MEMORY_MIRROR_FAILED`（事件已落盘、镜像失败，错误里带 `eventId`）。
4. **保留历史**：修正不删旧条目。

---

## 5. `memory.context()` 接口

```js
import { context } from './tools/lib/memory-api.mjs'
const r = context({ scene: 'wake', query: '猫', budget: 1200 })
// r.text / r.sections / r.refs / r.truncated / r.warnings
```

- 分区顺序刻意固定：**身份 → 当前状态 → 任务进度 → 主人档案事实 → 检索到的经历 → 记忆文件命中 → 表达习惯**；先保证「醒来能接着干」，再花钱找旧事。
- 预算：默认 1200 字，`200 ≤ budget ≤ 8000`；超预算截断并标 `truncated`。
- 检索：`query` 时同时走 life `search()`（事件，带来源/时间）与文件 `recall()`（行级命中），两者都标来源。
- 场景：`scene` 只用于事件可见性参数（默认 `wake`）；记忆检索本身不做场景过滤——「想起」不该被当前视野挡住（这是测试里发现并修掉的一个真 bug）。

CLI：

```bash
bili memory remember --kind experience --text "…" --source bili
bili memory context --scene wake --query "猫" --budget 900
bili memory persona          # 人格体检（核心/切片/旧文件）
bili memory migrate          # 旧身份文件迁移（自动备份）
bili memory status           # 各层条数
```

---

## 6. 人格文件调整

| 文件 | 之前 | 现在 |
| --- | --- | --- |
| `~/.bili-ai/persona.md` | 一份人设，同时被 `lib/index.js`、`lib/scheduler.js` 读 | **唯一核心来源**（未改内容，改的是读取方式） |
| `~/.bili-ai/memory/identity.md` | 生成物，末尾把 persona.md 全文再嵌一遍（「## 人设原文」） | 生成物，**只含身份要点 + 表达基准 + 指向 growth/style.md**；发现旧格式自动备份 `identity.md.legacy-*` 后重写 |
| `feishu/persona.md` | 第三份人设 | **保留不动**，标记为 legacy（`personaStatus().legacy` 会报出来），等阶段 5 处理；当前没有任何代码路径读它 |
| `~/.bili-ai/personas/<scene>.md` | 无 | 场景切片（可选，缺省用核心人格） |
| `~/.bili-ai/growth/style.md` | 无 | 成长中的表达（口头禅/幽默/网络用语），可归档，不写回核心 |

`personaStatus()` 输出示例（真实记忆副本上跑的）：

```json
{"core":{"path":"…/persona.md","exists":true,"bytes":1114,"sha256":"468e0275142343cd"},
 "slices":[{"scene":"bili",…}],
 "legacy":[{"file":"feishu/persona.md","bytes":1485,"note":"旧版飞书人设，未接入"}]}
```

---

## 7. 自动化测试与结果

```
$ node tests/memory-phase1.test.mjs
[A] 人格唯一性         5/5 PASS
[B] 跨会话记忆         4/4 PASS
[C] 任务状态恢复       2/2 PASS
[D] 历史兼容           6/6 PASS
[E] 写入失败           4/4 PASS
✅ 21 passed, 0 failed
```

| 测试 | 验的是什么 | 关键断言 |
| --- | --- | --- |
| A | 两次全新 Conversation | `identity.md` 不含 persona 正文；两次 `boot()` 都不注入 persona 正文；`boot()` 里身份摘要只出现一次；输出 ≤3000 字 |
| B | 会话 A 写、会话 B 读 | 新上下文按关键词找回经历，且带来源；分区按需装载 |
| C | 任务状态恢复 | `boot()` 直接带出任务进度与未完成项（不需要她先跑 CLI 才发现） |
| D | 历史兼容 | 旧 `identity.md` 被识别迁移且旧内容留在备份；旧 `owner.md`、旧检索、旧事件都在 |
| E | 写入失败 | 抛 `MEMORY_WRITE_FAILED`、`owner.md` 未被污染、没有虚假成功 id；`identity` 写入被拒 |

另外用**真实记忆的副本**（拷到临时 HOME）跑过：`memory boot` / `context --query 猫` / `persona` / `status` 全部正常，迁移自动生成 `identity.md.legacy-202612051734-1796463289575`，原文完好。

---

## 8. 回滚方案

分支是独立提交、没碰运行目录，回滚只需：

```bash
git checkout restructure/momobit-v1      # 或 git reset --hard 1c94bb2（在本分支）
```

如果要回滚**已经跑过新 CLI 的机器上的数据**：

1. `identity.md`：恢复 `~/.bili-ai/memory/identity.md.legacy-*`（迁移前自动生成）。
2. `growth/style.md`：删掉即可，没有其他文件依赖它。
3. `owner.md` / `diary/` / `tasks/`：新写入只是**追加**，想撤销就删掉对应行，life 事件流里仍有原始记录（`origin: memory`）。
4. life 事件：`remember()` 写的事件都带 `data.origin: 'memory'`，可按此过滤清理，不会和原有的 `received/observed` 混在一起。

---

## 9. 没做 / 留给后续阶段

- **投递队列**（阶段 2）：`whale-delivery.json` 现在仍是 44 条 accepted 无重试。
- **调度器执行能力**（阶段 2）：周报/宝藏鱼越级仍是提示词软约束。
- **发布接口**（阶段 4）：`publishVideoComment({videoId,content})` 与 root/parent 权限还没动。
- **飞书与 B 站 共享**（阶段 3）：两边仍各自一套会话；`memory.context({scene:'feishu'})` 的口子已经留好。
- **周报/画像**（阶段 5）：`interest` 侧已有周报雏形，尚未并入 memory 的统一视图。
