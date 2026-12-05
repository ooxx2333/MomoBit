# 阶段 1 补充审查（只读）

> 分支 `feature/unified-memory-layer` · 基线提交 `3ae3f8f` · 审查日期 2026-12-05
> 方式：**只读代码 + 在临时 HOME 里跑探针**（真实记忆只拷贝、不改动；运行目录与生产数据全程未写）
> 探针脚本：`%TEMP%\audit\probe.mjs`（不进仓库），所有实验都在 `%TEMP%\audit-*` 独立目录里完成

---

## 0. 结论摘要

| # | 检查项 | 结论 |
| --- | --- | --- |
| 1 | 记忆镜像一致性 | ⚠️ 存在部分成功；**没有恢复机制**；重试语义有时间窗陷阱；**并发会重复写镜像** |
| 2 | 并发去重 | ✅ 事件层原子（进程锁 + 锁内 search→insert）；⚠️ 无数据库唯一约束、无并发测试 |
| 3 | 任务状态恢复 | ✅ 来源明确：`tasks/*.md` 文件尾行 + `state.md` 投影；非模型推测；有双写不同步风险 |
| 4 | 人格注入入口 | ⚠️ B站侧已单源；**飞书桥仍独立注入 `feishu/persona.md`**；`persona.mjs` 核心缺失时会回退旧人设 |
| 5 | 启动链路 | ⚠️ 实际每轮记忆来自 life `captureContext`，**不是** `memory.context()`；`memory.context` 的 `scene` 目前只是标签 |

一句话：**事件层已经可靠，镜像层和「谁是记忆主入口」是阶段 1 留下的两个真问题。**

---

## 1. 记忆镜像一致性

### 1.1 写入顺序（代码事实）

`tools/lib/memory-api.mjs:remember()`

```
dedupeKey = mem:<kind>:<sha256(norm(text))[:32]>
  ↓
store.record(kind, data, dedupeKey)          ← life 事件落盘（内部 tx + 进程锁）
  ↓ 失败 → MEMORY_WRITE_FAILED（没有任何镜像动作）
  ↓ 成功 → ev.id
skipped = ev.at < now - 5000                  ← 5 秒窗口
  ↓ skipped=true  → 直接返回，不做镜像
  ↓ skipped=false → 写镜像（owner/diary/tasks/style）
        ↓ 失败 → MEMORY_MIRROR_FAILED（错误里带 eventId，事件已落盘）
rebuildIndex()
```

### 1.2 是否存在部分成功？

**是。** 实测（`probe.mjs mirror`，用 `kind: correction` + 不存在的 `--id f999` 让镜像确定性失败）：

```
first code = MEMORY_MIRROR_FAILED | eventId = e61d728e-e48b-4199-91c1-4e3876c1601b
owner.md 在失败后是否变化 = 空
事件是否已落盘 = 1
```

即：**事件已写入，文件视图没有**。这是设计上接受的「事件优先」，但下游没有任何东西知道这条事件缺镜像。

### 1.3 MEMORY_MIRROR_FAILED 后有没有恢复机制？

**没有。** 代码里没有任何 `mirrorStatus` 标记、没有 repair 命令、没有启动时扫描。错误只在调用栈里出现一次；调用方（模型/CLI）如果没处理，这件事就永久停在「只有事件、没有文件视图」。

### 1.4 能不能识别未完成的镜像？

**不能。** 事件 `data` 里没有镜像状态字段（只有 `memoryKind/confidence/source/topic/scene/task/at`），事后无法区分「镜像成功」与「镜像失败」。

### 1.5 能不能安全重试而不重复写入？

分三种情况，实测如下：

| 重试时机 | 事件 | 镜像 | 实测 |
| --- | --- | --- | --- |
| 5 秒内重试 | 命中 dedupe，返回同一条事件（不新增） | `skipped=false`，**会重试镜像** | `retry -> error MEMORY_MIRROR_FAILED`（镜像仍失败，但确实重试了） |
| 超过 5 秒重试 | 命中 dedupe，不新增 | `skipped=true`，**直接返回、不碰镜像** | `retry(6s后) -> skipped=true`，`owner.md 是否补上 = false`，`事件数 = 1` |
| 并发重试（6 进程同时） | 只有 1 条事件（同一 id） | **6 个进程各写一次镜像** | `life 事件数 = 1`，`日记镜像行数 = 6` |

结论：

- **事件层安全**：不会重复写事件，6 个进程拿到的是同一个 `eventId`。
- **镜像层不安全**：①超过 5 秒的重试会静默放弃修复；②并发写会让镜像行重复（1 条经历 → 6 行日记）。
- 5 秒窗口本身是个隐式契约：它按「事件时间戳」判断，而不是按「这次调用是否真的新写入」，所以「补镜像」和「重复写入」共用一个分支。

### 1.6 有没有自动化测试？

`tests/memory-phase1.test.mjs` 的测试 E 只覆盖了：

- 失败抛 `MEMORY_WRITE_FAILED`
- 失败时 `owner.md` 未被污染
- 失败时没有虚假成功 id

**没有**覆盖：镜像失败后的恢复、延迟重试、并发镜像去重。

### 1.7 最小补充设计（只提方案，未实现）

按「事件是账本、镜像是投影」的思路补，不动现有写入语义：

1. **事件里记镜像状态**：`record()` 时 `data.mirror = { status: 'pending', target: <owner|diary|tasks|style>, at }`；镜像成功后同一 `eventId` 再写一次 `mirror.status='done'`（用 `record` 的 dedupe 或单独的 patch 事件，二选一，不要新建表）。
2. **镜像幂等**：日记行/档案行带上 `eventId`（例如 `- 2026-12-05 … <!-- ev:e61d… -->`），写前先查同 `eventId` 是否存在；这样并发 6 次也只会落 1 行。
3. **补偿命令**：`bili memory repair [--since 7d] [--dry]`，扫描 `mirror.status='pending'` 的事件并重放镜像；`--dry` 只列清单。
4. **修正 5 秒分支**：`skipped` 不再由时间推断，而由 `record()` 返回「是否新建」决定（例如返回 `created: true|false`）；`created=false && mirror.status==='pending'` 时重试镜像。
5. **测试**：①强制镜像失败 → repair → 断言恰好 1 行且 `mirror.status=done`；②6 进程并发同文 → 断言事件 1、镜像 1；③延迟 6 秒重试 → 断言会补镜像。

---

## 2. 并发去重

### 2.1 dedupeKey 的生成

`memory-api.mjs:82` 附近：

```js
const dedupeKey = 'mem:' + (entry.dedupeKey ? String(entry.dedupeKey) : kind + ':' + digest(text))
// digest = sha256(norm(text)) 前 32 位；norm = 折叠空白
```

特点：**纯内容 + 类型**，不含账号、来源、场景。含义是「同一个人在同一台机器上，同一句话同一类型只记一次」；副作用是「不同来源的同一句话」也会被合并（例如飞书说的和 B 站看到的同一句话）。这是取舍，不是 bug，但阶段 3 接线飞书时要重新确认。

### 2.2 有没有数据库唯一约束？

**没有数据库。** 长期状态是一个 JSON 文件：

- `tools/lib/life-store.mjs:35`：`dir = <DSH_HOME>/whale-life/<fingerprint(account|owner)>/state.json`
- 所有写操作走 `tx(fn)`：`acquireProcessLock(file)` → 读文件 → 改内存 → 原子写回。

`tools/lib/process-lock.mjs`：Windows 用命名管道 `\\.\pipe\bili-whale-<sha256(规范路径)>`，POSIX 用独占 TCP 端口；抢不到锁时 `tx` 重试 80 次 × 50ms（约 4 秒）后抛「私信状态锁不可用」。

### 2.3 去重与写入是否同一事务？

**是。** `life-store.mjs:188-191` 在同一个 `tx` 回调里：

```js
if (dedupKey) {
  const old = api.search(dedupKey, { archives: true, limit: 100 }).find(e => e.key === dedupKey)
  if (old) return old                     // 命中：直接返回旧事件
}
return event(s, kind, { ..., key: str(dedupKey, 256) })
```

「查重 → 插入」都在锁内，因此**在同一个锁域内是原子的**：不会出现两条同 key 事件。

### 2.4 两个 Conversation 同时记录相同内容会发生什么？

实测（`probe.mjs concurrency`，6 个**独立 node 进程**同时执行 `bili memory remember --kind experience --text <同文>`）：

```
6 个并发进程输出：
  已写入 [2f5bc36c-7dcb-492a-9c02-a846574c2e7d] experience · 镜像：diary   × 6
life 事件数 = 1
日记镜像行数 = 6
```

- 事件：**只有一个**，6 个进程都拿到同一个 id（并发安全）。
- 镜像：**写了 6 次**（见 1.5，镜像不在锁内幂等）。
- 进程锁有效：没有出现「两条事件」或「JSON 写坏」。

### 2.5 有没有并发测试？

**没有。** 现有测试全是串行调用。

**无法确认**的部分（必须说明）：

- 跨用户/跨 Windows 会话（服务、SSH 会话）时命名管道的可见性未测——同一用户同一会话下有效，这是当前运行形态。
- 持锁时长：`tx` 内有 `captureSessionBoundary`、`cognitiveState` 等计算，镜像在锁外；如果未来把镜像塞进锁内，4 秒重试上限可能不够。
- 6 进程测试是「短窗口爆发」；长时间高并发（她 + 飞书 + 手动 CLI）未压测。

---

## 3. 任务状态恢复：真实数据来源

### 3.1 结论先说

`memory boot` 的「任务进度」**来自历史文件的行，不是结构化状态，也不是模型推测**：

| 分区 | 数据来源 | 类型 |
| --- | --- | --- |
| 【当前状态】 | `memory/state.md`（由 `state.json` 投影） | 结构化持久化状态的**投影** |
| 【任务进度】 | `memory/tasks/*.md` 的尾部行（按 mtime 取最近 3 个文件） | 历史文件 |
| 【主人档案·事实】 | `memory/owner.md` 的 `[fN]` 条目 | 历史文件（结构化行） |
| 【检索经历】 | life `search()`（只在 `memory.context --query` 时） | 历史事件检索 |
| 模型推测 | 无 | — |

### 3.2 完整调用链

```
lib/scheduler.js:89  prompt 指令「开工顺序：bili memory boot …」
   ↓（她执行 CLI）
tools/commands/memory.mjs  memory boot
   ↓
tools/lib/memory.mjs:boot()
   ├─ migrateIdentity()                 // 旧 identity 自动备份+重写
   ├─ recentTaskLines(6)                // ← 「任务进度」的真正来源
   │    └─ <HOME>/.bili-ai/memory/tasks/*.md
   │         按 mtime 取最近 3 个文件 → 每个取尾部 ceil(6/n) 行 → 以 "- " 开头的行
   ├─ readState() / read(STATE_MD)      // ← 「当前状态」的来源（读的是 .md 投影）
   ├─ effectiveFacts(10)                // ← 主人档案
   └─ identityDigest()                  // ← 身份摘要
```

`writeState(patch)`（`memory.mjs`）先写 `state.json`（真源），再把同样的字段渲染成 `state.md`（投影）。**`boot()` 读的是 `state.md`**。

### 3.3 实际数据样例（真实记忆副本，`memory boot` 输出节选）

```
【当前状态】
# 当前状态

- 上次苏醒：2026-12-05 16:27
- 上次任务：B站巡查
- 当前进度：无
- 未完成：等主人看新的记忆系统
- 等主人回应：无

【任务进度（不需要重新跑 CLI 才能看到）】
- 2026-12-05 16:31 装了长期记忆系统，测试通过
- 2026-12-05 17:01 17:00 醒一轮：读了三支（苏联边境检察官试玩、巴克拉瓦历史、苍翼黑面mod），两只优质鱼入池；按主人要求没回任何人。
```

### 3.4 风险

1. **双写不同步**：`writeState` 先写 json 再写 md；两步之间崩溃/断电，`state.md` 会停留在旧值，而 `boot()` 只看 md → 「醒来看到旧进度」。概率低，但没有任何校验（md 里没有 `updatedAt` 交叉核对）。
2. **任务进度只取尾部**：`recentTaskLines` 取最近 3 个任务的末尾几行；早期进度不会出现在 boot 里（设计如此，但「恢复上次进度」只能靠这几行，信息量有限）。
3. **文件与事件可能不一致**：`remember(kind='task')` 先落事件再写 tasks 文件；如果镜像失败，`boot()` 看不到这次任务（事件里有、文件里没有）——与第 1 节是同一个根问题。
4. **state.json 被手改**：md 不会跟着变，boot 显示旧值（无校验）。

---

## 4. 全部人格注入入口

### 4.1 入口清单（代码事实）

| 入口 | 读的文件 | 触发时机 | 读到的内容 | 是否仍可能注入旧人格 |
| --- | --- | --- | --- | --- |
| `lib/index.js:430-448` | `personaPath`（`persona.md`） | 设置页 GET/POST `/dsh-bili/api/persona` | 读写全文（给人编辑） | 否（就是核心本人） |
| `lib/scheduler.js:450-452` → `personaBlock()`（405-418） | `personaPath` 全文（≤20000 字） + `identityDigest()` | 每次唤醒/投递前 | 人设 + 身份摘要 | 否（单源） |
| `lib/session-delivery.js:108` | 不读内容，只给路径提醒 | 每次投递 | 「人设依据：<path>」 | 否 |
| `tools/lib/persona.mjs:59-75` | 核心 `personaPath`；**核心缺失时回退 `feishu/persona.md`** | CLI / 未来调用 | 核心或旧版全文 | **是（仅回退路径）** |
| `feishu/bridge.py:1019-1068` | `feishu/persona.md`（mtime 缓存） | 飞书每个会话 | 旧版飞书人设全文 | **是（独立注入，仍在跑）** |
| `tools/lib/memory.mjs:identityDigest()` | `memory/identity.md`（新格式） | 摘要 | 身份要点 | 否（已去副本） |

### 4.2 结论

- **B 站侧已经是单源**：`persona.md` 只被「设置页」和「调度器 personaBlock」读，`identity.md` 只贡献摘要，不再有第二份全文。
- **旧人格仍有两条活路径**：
  1. `feishu/bridge.py` 自己读 `feishu/persona.md` 并拼进飞书提示词（本次改造没接线，属于已知范围外）；
  2. `persona.mjs` 在核心文件缺失时**静默回退**到 `feishu/persona.md`，只在 `warnings` 里写一句「核心人格缺失，已临时回退」。如果 `persona.md` 被误删，B 站侧会突然用上旧版飞书人设，而调用方不一定看 warnings。
- `personas/<scene>.md` 目前只有 `persona.mjs` 读，缺省切片为空 → 不会造成重复。

### 4.3 建议（阶段 3 再动）

- 飞书桥增加 `PERSONA_FILE` 配置指向 `homePath('.bili-ai','persona.md')`（已有 `PERSONA_FILE` 环境变量口子，`bridge.py:219`），或在接线时显式二选一。
- `persona.mjs` 的回退改为「默认不注入、只告警」（或加 `--allow-legacy` 开关），避免静默使用旧人格。
- 给 `personaStatus()` 加一行「运行中的注入入口列表」，便于以后审计。

---

## 5. 新 Conversation 真实启动链路

### 5.1 实际链路（代码事实）

```
scheduler tick → wakePrompt(...)（lib/scheduler.js:83-101）
   ├─ personaText ← fs.readFileSync(personaPath)（450-452，ENOENT 容忍为空）
   └─ prompt = personaText + 开工顺序/收工/记忆规则 …（83-101）
        ↓
delivery.send({ memoryScene:'public-recommendation', memoryQuery:'', … })（285/303）
        ↓
scoped-delivery.js:31-33 → session-delivery.js:53…130
   ├─ memory = await memoryContext({...})            （109）
   │     └─ lib/scheduler.js:453 → life.captureContext(requestId, query, scene, …)
   │           └─ life-store compileSnapshot/compileContext（scene 决定 public 可见性）
   ├─ diary = '［有界上下文］…\n' + memory.text       （111）
   ├─ chapters = behavior sections（按 memoryScene 选，不含 public-comment）（114）
   ├─ contract = 「当前身份与人设继续适用；场景=…」（119）
   └─ controller.create / prompt（personaBlock 作为 persona 回调传入，436）
```

**关键事实：每轮真正被注入的「记忆」来自 `life.captureContext()`，不是本次新增的 `memory.context()`。** 后者目前只有 CLI（`bili memory context`）和测试在用。

### 5.2 复刻实验（临时 HOME，`probe.mjs chain`）

```
persona.md 字节 = 68 | 行数 = 4
identityDigest 字节 = 48 | 行数 = 1
personaBlock 合成后字节 = 134
digest 里是否重复 persona = false
boot 字节 = 1233，含 persona 正文 = false
memory.context（无数据） used = 181，sections = 身份
memory.context（有数据，scene2 实验） used = 316，
  sections = 身份,当前状态,任务进度,主人档案·事实,经历·检索「猫」,记忆文件命中,表达习惯
```

组成估算（B 站唤醒，实际运行值以 `［有界上下文］` 为准）：

| 片段 | 来源 | 规模 |
| --- | --- | --- |
| 人设 | `persona.md` 全文 | 实测运行版 1114B（上限 20000） |
| 身份摘要 | `identityDigest()` | 约 48–300B |
| 行为规范章节 | `behavior/*.md`（按场景选） | 数 KB |
| 有界上下文 | life `captureContext` | 受 `life.memoryChars` 预算约束 |
| 记忆指令 | 「醒来先跑 memory boot…」 | 固定短句 |

### 5.3 记忆读取失败时的处理

| 失败 | 表现 | 评价 |
| --- | --- | --- |
| `persona.md` 缺失 | scheduler 读到空串，personaBlock 只剩身份摘要；`persona.mjs` 会回退 `feishu/persona.md` | ⚠️ 不报错、静默降级 |
| life 状态 JSON 损坏 | `memory.context` 文本首行出现「（提示：life 检索失败：长期状态损坏…）」，分区降级为只剩【身份】，**不抛异常**；`memory boot` 仍成功（读 state.md）；`remember` 抛 `MEMORY_WRITE_FAILED` | 读路径可见、写路径明确 |
| 配置缺账号/主人 | `context()` **没有 warning**（store 构造不抛），检索静默为空 | ⚠️ 静默失败 |
| 进程锁不可用（>4 秒） | `remember` → `MEMORY_WRITE_FAILED`（message 带锁错误） | ✅ 明确 |

### 5.4 不同场景的上下文差异

实测（`probe.mjs scene2`，同一份数据，四个场景）：

```
wake                  | used=316 | sections=身份,当前状态,任务进度,主人档案·事实,经历·检索「猫」,记忆文件命中,表达习惯
feishu                | used=316 | 同上
public-recommendation | used=316 | 同上
private-reply         | used=316 | 同上
```

**`memory.context()` 的 `scene` 目前只是标签，不改变检索与分区。** 真正的场景差异在另一条路（life `compileContext` 的 `visible(item, scene)`：公开场景只放行 `visibility=public`、`video-read`、公开评论类事件）。

这带来一个必须显式承认的现状：**阶段 1 之后存在两条读路径**——

- A. life `captureContext`（每轮自动注入，场景敏感，但结构化程度低）；
- B. `memory.context`（我们新写的，分区/预算/来源清楚，但还没接进投递，且场景不生效）。

阶段 2 如果不把 A 收敛到 B（或至少让 B 成为 A 的上层），「统一记忆入口」就只是新增了一个可选 API。

---

## 6. 分类清单

### ✅ 已验证通过

1. 事件写入原子、并发同文只产生 1 条事件（6 进程实测）。
2. `MEMORY_WRITE_FAILED` 时不污染文件、不返回虚假 id。
3. `kind:'identity'` 被拒绝（`IDENTITY_LOCKED`）。
4. `identity.md` 不再包含 persona 全文；迁移有备份。
5. `boot()` 的「任务进度」来源明确、可复现（文件尾行），不是模型编的。
6. B 站侧人格已单源：scheduler / index / delivery 都只读 `persona.md` 或摘要。
7. life 状态损坏时读路径有可见提示、写路径明确报错。
8. A–E 测试 21 项全过（串行场景）。

### ⚠️ 存在问题

1. **镜像没有恢复机制**，也没有 `mirrorStatus`，事后无法识别「事件有、文件没有」。
2. **镜像不幂等**：并发 6 进程 → 1 事件、6 行日记。
3. **5 秒重试陷阱**：超时重试返回 `skipped=true` 后不再补镜像，且看起来「成功」。
4. **`memory.context` 的 `scene` 不生效**，与 `life.captureContext` 的场景语义不一致。
5. **每轮实际记忆仍来自 life `captureContext`**，新入口没接进投递，「统一入口」名不副实。
6. **`persona.mjs` 静默回退旧人设**（核心缺失时），且飞书桥仍独立注入 `feishu/persona.md`。
7. **`state.md` 是 `state.json` 的投影，无一致性校验**（双写窗口）。
8. 配置缺账号/主人时 `context()` 静默为空、无 warning。

### ❓ 无法确认（本次未验证，需要环境或长期观察）

1. Windows 命名管道在跨用户/跨服务会话下是否仍互斥（当前同用户同会话有效）。
2. 长窗口高并发（她 + 飞书 + 手动 CLI 同时写）下的锁等待与失败率。
3. `captureContext` 在真实投递中的实际 token 预算与截断行为（需要看 DSH 会话日志）。
4. 飞书桥 `_persona_block` 的 mtime 缓存在多进程下的重载行为。

### 🔧 建议后续改进（阶段 2/3 的输入，不在本次实现）

1. 事件里增加 `mirror.status`，配 `memory repair` 补偿命令；镜像行带 `eventId` 做幂等。
2. `record()` 返回「是否新建」，替代 5 秒时间窗推断 skipped。
3. 并发测试：N 进程同文 → 断言事件 1、镜像 1；镜像失败 → repair → 断言 1 行。
4. 决定记忆主入口：让 `captureContext` 复用 `memory.context` 的分区/预算，或至少让 B 成为 A 的底座；给 `memory.context` 的 `scene` 接上 `visible()`。
5. `persona.mjs` 的 legacy 回退改为显式开关 + 告警；飞书桥 `PERSONA_FILE` 指向核心人设。
6. `writeState` 增加 md 与 json 的一致性字段（如 `updatedAt` 校验）。
7. `context()` 在 store 不可用时至少给一条 warning（现在只有检索抛错才有）。

---

## 附录：复现命令

```powershell
# 镜像失败 + 立即重试
node %TEMP%\audit\probe.mjs mirror

# 6 进程并发写同一句
node %TEMP%\audit\probe.mjs concurrency

# 延迟 6 秒重试（skipped 陷阱）
node %TEMP%\audit\probe.mjs delayed

# 启动链路复刻（personaBlock / boot / context / life 不可用）
node %TEMP%\audit\probe.mjs chain

# 场景差异（同一份数据）
node %TEMP%\audit\probe.mjs scene2

# 状态损坏时的读写表现
node %TEMP%\audit\probe.mjs readfail
```

每个探针都在 `%TEMP%\audit-*\` 新建独立 HOME，跑完打印 `tmp =` 路径；真实 `~/.bili-ai`、`~/.dsh` 与运行目录未被写入。
