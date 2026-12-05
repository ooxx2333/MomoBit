# MomoBit 阶段 2：SQLite 迁移设计 v6（设计已通过，实现见 `whale/tools/lib/sqlite/`）

- 基线：`feature/memory-reliability-integration` @ `8b33487`（v6 提交前的设计基线为 `f023af7`）
- 状态：**设计通过（第六轮审查）；实现阶段只做 Storage Adapter，尚未部署、未触碰生产**
- 修订记录：[`REVIEW-ROUND1.md`](./REVIEW-ROUND1.md)（v1→v2）、[`REVIEW-ROUND2.md`](./REVIEW-ROUND2.md)（v2→v3）、[`REVIEW-ROUND3.md`](./REVIEW-ROUND3.md)（v3→v4）、[`REVIEW-ROUND4.md`](./REVIEW-ROUND4.md)（v4→v5）、[`REVIEW-ROUND5.md`](./REVIEW-ROUND5.md)（v5→v6）
- v6 变更：`prepared` 固定 `archive_items` 清单、并发认领唯一索引、`path` 非空唯一、`failed` 重试规则
- 配套 DDL：[`schema.sql`](./schema.sql)（已在临时目录用 `node:sqlite` 执行验证）

---

## 1. 目标与非目标

**目标**：把记忆权威从多份 JSON/MD 收敛到一个可事务、可并发、可校验的数据库；把「事件 → 镜像」升级为同库事务 + 可恢复的跨存储协议；检索从线性扫升级为索引 + 中文全文检索；迁移可校验、可回滚、可影子读。

**非目标**：不改巡查/宝藏鱼/周报/推送行为；不部署；不引入原生依赖；不重写 Memory Manager 对外 API。

---

## 2. 现状盘点（实测，2026-12-05）

| 数据 | 位置 | 体积/规模 | 写入方 |
| --- | --- | --- | --- |
| 运行状态 + 事件 | `~/.dsh/whale-life/<fp>/state.json` | 1.8 MB；events 321 / memories 71 / revision 2299 | `life-store.tx()`（命名管道锁 + 整文件重写） |
| 检查点 | 同目录 `checkpoint.json` | 1.8 MB | `tx()` 尾部 |
| 归档 | 同目录 `archive/*.json` | 目前 0 个（`maxEvents=1200` 未触发） | `archiveLifeState()` |
| 镜像账本 | `~/.bili-ai/memory/mirror-state.json` | 数十 KB | `mirror.mjs` |
| 人格 | `~/.bili-ai/persona.md` + `personas/<scene>.md` | 3 KB | 手写/设置页 |
| 投影 | `~/.bili-ai/memory/{identity,owner,state}.md`、`tasks/*.md`、`diary/*.md`、`growth/style.md` | 6.5 KB | `memory.mjs` |
| 池子/兴趣 | `~/.bili-ai/{content-pool,up-pool,interest-profile}.json` | 40–60 KB | `pool/ups/interest.mjs` |
| 限流 | `~/.bili-ai/{traffic-state,dm-await-state}.json` | <10 KB | `traffic.mjs` |
| 缓存（不迁） | `api-cache.json` 24 MB、`feed-search-cache.json` 1.2 MB、`api-requests.log` | — | 各处 |

**结论**：瓶颈是 ① 跨文件无事务 ② 整文件全量重写 ③ 检索被 100 条上限与归档分离切碎。

---

## 3. 目标架构

```
调用方（scheduler / tools / memory-api / CLI）
        │  同一套 API（§6）
        ▼
  storage adapter ──┬── JsonEngine（默认，现状）
                    └── SqliteEngine（node:sqlite，WAL）
                              │
                     whale-life/<fp>/momo.sqlite
```

- 库文件：`~/.dsh/whale-life/<fp>/momo.sqlite`（**已拍板**：不采用全局单库）。
- 投影（.md）保留，但降级为只读派生视图；权威在库。
- 归档仍是文件（理由见 §4.5），`archives` 表只登记元数据。

---

## 4. 关键设计决策

### 4.1 事件表 append-only，`id` 即幂等键

`events.id` 主键；写入 `INSERT … ON CONFLICT(id) DO NOTHING`；语义去重 `UNIQUE(fp, dedupe_key) WHERE dedupe_key IS NOT NULL`。

### 4.2 跨存储原子性协议（评审问题 1）

**SQLite 事务管不到文件**，因此分成两类写，各自有硬规则：

| 写入 | 归属 | 规则 |
| --- | --- | --- |
| `events` / `mirrors` 行 | SQLite 事务 | `BEGIN IMMEDIATE`；事件插入 + 账本 `pending` 同一事务；账本 `completed` 只在文件写成功后提交 |
| 文件投影 | 跨存储 | **协议见 §7（唯一权威定义）**：事件型 = 幂等追加；汇总型 = 从库整文件重建。两类不可混用 |
| 报告结果 | 调用方 | 事务失败 → 必须返回失败（**不得**因文件已写而报成功）；抛 `MEMORY_MIRROR_FAILED` 语义保留 |

恢复协议：

1. 崩溃后 `repair` **同时**检查两处：`mirrors` 里 pending/failed 的记录，以及文件里存在但账本无记录的标记。
2. 文件有标记、库无记录 → 以文件为准补账本（`completed`），不重复写。
3. 库有 `pending`、文件无标记 → 重新生成（幂等）。
4. 库有 `completed`、文件缺标记 → 说明文件被外部删除：报告 `MIRROR_FILE_MISSING`，不静默当成功。

### 4.3 中文检索（评审问题 4，已实测）

`unicode61` 对连续中文只能按空白/标点切，不适合中文记忆检索。**已拍板改用 trigram**，本地实测（Node 24.21，临时库）：

| 查询 | trigram | 结论 |
| --- | --- | --- |
| `"绝区零"`（3 字） | 命中 1 | 可用 |
| `"区零里"`（3 字，非词首） | 命中 1 | 子串匹配成立 |
| `"键盘"`（2 字） | 命中 0 | **必须回退** |
| `"桃桃"`（2 字） | 命中 0 | 同上 |
| `"harness"`（英文子串） | 命中 1 | 可用 |

检索策略（覆盖热区 + 历史归档，四层）：

1. 查询长度 ≥ 3 字 → 先 `events_fts MATCH`（热区，trigram 子串），再 `archive_fts MATCH`（归档索引）；两路结果按 `at` 合并。
2. 查询长度 < 3 字 → 对 `events` 与 `archive_events` 各做 `LIKE '%q%'`，但**必须先限定扫描范围再限量**（见 §12「短查询边界」）：按 `at` 倒序分页扫描，每侧默认最多扫 2000 行；结果按 `at DESC, id DESC` 合并；任一侧被截断时返回 `truncated: true`，**不允许静默遗漏**。
3. 明确标签/人名/BV 号 → `event_keywords`（精确匹配，不依赖分词）。
4. 命中归档 → 用 `archive_name` 读原始 `archive/*.json`，**校验 digest** 后返回完整事件；校验失败明确报错，不返回残缺内容。

**归档索引不等于归档载荷**：`archive_events` 只存 `id/fp/at/seq/kind/text/title/archive_name/hash`，完整事件（含 `data`）仍在 `archive/*.json`；索引是「找到它」的手段，文件是「它是什么」的权威。

### 4.4 归档留在文件里，但索引进库

5.6 KB/事件 × 每天 200 条 ≈ 一年 2.2 GB，全放表会让库无限增长且 VACUUM 昂贵。策略：

- 热区（`maxEvents=1200`）在 `events` 表 + `events_fts`；
- 溢出时把完整事件写 `archive/*.json`（登记 digest），**同时**把检索所需的最小字段写入 `archive_events` + `archive_fts`，并从 `events` 删除该行（FTS 触发器同步清理）；
- `allEvents()` 读热区 + 归档索引 + 文件校验（沿用阶段 1.1 的 digest 语义）。

这样「历史记忆可搜、载荷不膨胀」。归档索引 ≈ 文本本身（`text` + `title` 两列，trigram 后约 3–4 倍于这两列的字数，需实测确认，见 §12），仍远小于把 `data` 整块入库。

### 4.4.1 归档状态机与崩溃恢复（`repair archives`）

归档是「文件 + 库」两处写，必须可判定、可恢复。每次归档是一条 `archives` 记录，**`prepared` 创建时就在同一个 `BEGIN IMMEDIATE` 事务里做三件事**：

1. 插入 `archives(status='prepared', path=唯一文件名, expected_count=N, ids_digest=…)`；
2. 写入完整清单 `archive_items(archive_name, fp, event_id, event_hash, active=1)`；
3. 提交 —— 之后清单**不可修改**（只允许把 `active` 置 0）。

唯一索引 `ux_archive_items_claim(event_id) WHERE active=1` 保证**同一事件不会被两个未完成归档任务重复认领**；插入冲突即说明该事件已被别的任务占用，本次跳过并记录。

状态推进（正常路径 = 恢复路径）：

```
prepared → file_written → indexed → [校验：文件 ↔ 清单 ↔ 索引] → BEGIN IMMEDIATE{删热区 + completed} COMMIT
```

| 状态 | 含义 | 崩溃后恢复动作 |
| --- | --- | --- |
| `prepared` | 任务与清单已提交，文件可能尚未写或已写但未登记 | **先看 `path` 是否存在**：<br>① 无文件 → 删除任务与清单（热区未动，零损失）；<br>② 有文件 → 读文件、校验结构，**逐项比对 `archive_items`**（ID 集合、逐条 hash、条数）并重算 digest，全部一致则补登 `file_written`；对不上 → 不删热区、不建索引，置 `failed` 并保留文件与清单，等人工 |
| `file_written` | 文件已落盘且登记，索引未写 | 校验文件 ↔ 清单（四项）→ 重建 `archive_events` → **只推进到 `indexed`** |
| `indexed` | 索引已写，热区未删 | 校验索引 ↔ 文件 ↔ 清单（条数 + ID 集合 + 逐条 hash + digest）→ **同一事务内**删除热区事件 + 置 `completed` + 清单 `active=0` |
| `completed` | 热区已删、索引齐全 | 复核四项；文件缺失或不符 → `ARCHIVE_PAYLOAD_MISSING` / `ARCHIVE_DIGEST_MISMATCH` / `ARCHIVE_IDS_MISMATCH`，不删任何东西；清单保留作为来源证明 |
| `failed` | 归档失败 | 只报告；**绝不删除热区事件**；清单 `active=0` 供其他任务认领；重试规则见下 |

**`failed` 的重试规则**（明确，不留模糊）：

1. **不覆盖原文件**：每次重试都新建一条 `prepared` 记录 + 新文件名；旧文件、旧 `archives` 行、旧 `error` 原样保留，作为审计记录。
2. 重试必须从 `prepared` 的完整流程重新走（重新认领事件、重新生成清单），**不能把 failed 直接改回 `file_written`**。
3. 原文件存在且仍能通过清单校验时，不删也不改；由人工决定是否清理。
4. 失败历史（原因、时间、涉及的 `archive_name`）进 `repair archives` 的 `still_pending` / `errors` 报告，不静默丢失。

校验一律四项齐全，**不允许只看条数**：

1. 事件**数量**（`expected_count`）；
2. 事件 **ID 集合**（排序后 sha256 → `ids_digest`，从 `archive_items` 计算）；
3. **逐条事件 hash**（`archive_items.event_hash` 对文件里每条事件的 hash）；
4. **文件整体 digest**。

不变式：

1. **删除热区事件与置 `completed` 必须在同一个事务里**，不存在「删了但没标完成」的中间态；反之亦然。
2. **`file_written` 的恢复终点只能是 `indexed`**；是否删热区一律由 `indexed` 状态按同一套校验决定，正常归档与异常恢复走同一条路径。
3. **清单不可变**：`archive_items` 在 `prepared` 事务里一次写完；之后只允许把 `active` 置 0，不允许增删改条目。
4. **同一事件只被一个未完成任务认领**：`ux_archive_items_claim` 是部分唯一索引（`WHERE active=1`），冲突时本次跳过并记录，不覆盖别人的认领。
5. `repair archives` 可在任意状态安全重跑（幂等）：`INSERT OR IGNORE archive_events`、`DELETE ... WHERE id IN (...)` 本就幂等。
6. **任何情况下都不能因为归档失败而丢弃热区原始事件**——归档把热区事件删掉的前提是「文件已落盘，且与清单的四项校验全部通过」。
7. **`path` 非空且 `(fp, path)` 唯一**：`prepared` 时生成文件名，若与已有记录冲突就重新生成，绝不覆盖已有文件。
8. 孤立归档文件（有文件、无 `archives` 记录）→ 按文件名解析出 `fp` 建 `prepared` 记录（`path` 固定），立刻按上面 `prepared + 有文件` 分支处理；**不静默删除**。
9. 索引缺失载荷（`archive_events` 有、文件无）→ 报错并保留索引，供人工/重导出处理；不假装成功。

`repair archives` 输出四类清单：`recovered`（已恢复）、`still_pending`（未能恢复，附原因）、`orphan_files`（孤立文件）、`errors`（digest/ID 集合/hash/载荷错误）。

### 4.5 持久性（评审问题 5）

`journal_mode=WAL`。

- **默认 `synchronous=FULL`**：长期记忆是权威数据，接受写放大换「断电不丢最近已提交事务」。
- **PRAGMA 是连接级设置，不是库文件属性**：DDL 里的 `PRAGMA` 只在建库连接上生效。adapter 每次 `open` 都必须重设并**读回验证**（见 §4.6 的连接契约）；测试要验证「新连接实际读到的值」，而不是「DDL 跑过」。
- 允许配置 `synchronous=NORMAL`（性能档），但必须同时满足：① 配置项写明风险 ② 每日备份 + 每日 `integrity_check` ③ 备份保留 ≥ 14 天。
- 备份节奏：每日一次 `VACUUM INTO` 快照（不阻塞读），保留 14 份；迁移前额外整目录 zip。

### 4.6 同步 API 与并发（评审意见）

`node:sqlite` 的 `DatabaseSync` 是同步调用。多进程并发不能只靠 `busy_timeout=5000`。实现约束：

- 写事务一律 `BEGIN IMMEDIATE`，缩短持锁时间（不在事务内做网络/文件 IO）。
- 遇到 `SQLITE_BUSY` 用**有上限的指数退避**（如 5 次，20/40/80/160/320 ms）后明确失败，不静默重试无限。
- 读用 `BEGIN DEFERRED` 或无事务快照；长查询（FTS）不放在写事务里。
- 单进程内不并发开多个 `DatabaseSync`；一个进程一个连接，串行执行。

**连接初始化契约（每次 open 必做，且必须读回验证）**：

```js
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = FULL');   // 或配置值
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');

const got = {
  journal_mode: db.prepare('PRAGMA journal_mode').get().journal_mode,
  synchronous:  db.prepare('PRAGMA synchronous').get().synchronous,   // 2 = FULL, 1 = NORMAL
  foreign_keys: db.prepare('PRAGMA foreign_keys').get().foreign_keys,
  busy_timeout: db.prepare('PRAGMA busy_timeout').get().timeout,
};
// 与期望值不符 → 打开失败（不带着错误配置继续跑）
```

测试必须**新建连接后**断言这四个值，而不是只断言 DDL 执行成功。

### 4.7 每账号一库

`fingerprint(account|owner)` 决定库路径：备份/迁移/恢复/排障都是「一个目录」的事，且不会把多个身份的记忆耦合在一起。

---

## 5. 状态字段映射（评审问题 3：不丢字段）

迁移的硬规则：**新 schema 不认识的字段，也必须无损进出**。映射如下（`runtime_state` 以原始 JSON 整块保存）：

| state.json 字段 | 目标 | 是否保留完整原始结构 |
| --- | --- | --- |
| `events[]` | `events` + `archive_events` + 归档文件 | 是（字段逐列，`data` 原样 JSON；`title` 可选提取） |
| `memories[]` | `memories` | 是 |
| `proposals/drafts/agenda/leases/threads/pending` | `proposals/drafts/agenda/leases/threads/pending_ops` | 是（`data` 原样） |
| `archives[]` | `archives` + `archive_events` + 文件 digest | 是 |
| `cognition` | `runtime_state('cognition')` | 是（整块 JSON） |
| `affect` | `runtime_state('affect')` | 是 |
| `dynamicMemory` | `runtime_state('dynamicMemory')` | 是 |
| `relations` | `runtime_state('relations')` | 是 |
| `settings`（含 diary/dmBatches/activityQueue/policyRevision…） | **只** `meta('settings')` | 是（唯一权威，不重复存储） |
| `session boundary`（会话边界，若存在） | `runtime_state('sessionBoundary')` | 是 |
| `version/revision/account/owner` | `namespace` + `meta` | 是 |
| 事件标题（`data` 里的 title/name 等） | `events.title` / `archive_events.title` | 可选提取；提取不到留空，**不修改原始 `data`**，也不因缺标题失败 |
| 其它未知顶层字段 | `runtime_state('extras')` | 是（迁移脚本兜底：未知键一律写 extras） |

导出时按同一映射反向还原 `state.json`，保证「库 → JSON」逐字段等价（测试 H）。

---

## 6. 兼容层

`tools/lib/storage/index.mjs`：`openStore({ fp, engine })` 返回现有同形 API（`record/search/allEvents/memories/mirror/pool/ups/interest/diary/tasks/style/status/close`）。

- `engine = 'json'`：封装现有实现（默认）。
- `engine = 'dual'`：先写 JSON，再写库，差异写 `storage/dual-write.log`。
- `engine = 'sqlite'`：库为权威。

配置：`bili-whale.config.json` → `storage: { engine, dbPath?, shadowRead?, synchronous? }`。

---

## 7. 投影协议（两类，不可混用）

| 类型 | 文件 | 写入方式 |
| --- | --- | --- |
| **事件型** | `diary/*.md`、`tasks/*.md`、`growth/style.md` 的追加行 | 按 eventId 幂等追加：每行带 `<!-- ev:<eventId> -->`；写前查标记，已存在即跳过；只追加，不回头改旧行 |
| **汇总型** | `memory/owner.md`、`memory/identity.md`、`memory/state.md`、`growth/style.md` 的汇总段 | 由数据库权威数据**整文件重建**：写 `.tmp` → `fsync` → 原子 rename 覆盖；不做「在旧文件上修补」 |

汇总型投影重建规则：

1. 生成内容完全来自库（owner = `memories(kind=fact)`、state = `meta`/`runtime_state`）；
2. 写入前保留上一版为 `.bak`（仅一份，便于人工比对）；
3. rename 失败 → 保留旧文件并记 `projectionError`，不阻塞权威写入；
4. 支持 `memory rebuild-projections` 从库完整重建任意投影。

**共同底线**：投影失败只影响派生文件，**不影响已提交的库内记忆**；投影永远是「可再生」的，权威永远在库。

### 7.1 `growth/style.md` 的分区（唯一需要「两类混用」的文件）

`style.md` 同时承载两种内容，必须在文件里物理分区，重建时只碰汇总区：

```markdown
# 表达习惯

<!-- summary:start -->
## 汇总（自动重建，勿手改）
（从 style_notes 里按主题聚合的当前表达习惯；每次 rebuild 整段替换）
<!-- summary:end -->

<!-- events:start -->
## 学习记录（只追加）
- 2026-12-04 主人说「别用感叹号」 <!-- ev:9f0c… -->
- 2026-12-04 我记住「少用颜文字」 <!-- ev:3ab1… -->
<!-- events:end -->
```

规则：

1. 汇总区 = `<!-- summary:start -->` 到 `<!-- summary:end -->` 之间，重建时**整段替换**，区外的追加行原样保留。
2. 追加区 = `<!-- events:start -->` 之后，只按 eventId 幂等追加，**永不重写历史行**。
3. 重建是「读文件 → 保留 events 区 → 替换 summary 区 → `.tmp` → 原子 rename」，因此任何一次重建都不会丢学习记录。
4. 两个区缺失时（旧文件/手改坏）→ 按上述骨架补齐，旧内容并入 events 区并标注 `<!-- migrated -->`，不删除原文。
5. `rebuild-projections` 对 `style.md` 也必须走这条路径，不能简单整文件覆盖。


| .md | 权威 | 失败策略 |
| --- | --- | --- |
| `memory/state.md` | `meta`/`runtime_state` | 汇总型：重建失败记 `projectionError` |
| `memory/identity.md` | `meta('identity')` | 同上 |
| `memory/owner.md` | `memories(kind=fact)` | 同上 |
| `diary/*.md` | `diary` 表 | 事件型：幂等追加，失败记 `projectionError` |
| `tasks/*.md` | `task_logs` | 事件型 |
| `growth/style.md` | `style_notes` | 事件型追加 + 定期汇总重建 |
| `persona.md` | **仍是 Markdown 原文件** | 不变（人格加载方式不改） |

---

## 8. 迁移方案

### 8.1 备份清单（评审问题 2：两个目录都算）

迁移前打包以下内容（**不含** credentials、api-cache、日志）：

| 目录/文件 | 说明 |
| --- | --- |
| `~/.dsh/whale-life/<fp>/`（整目录） | state.json、checkpoint.json、archive/、corpus/、video-tags.json、whale-diary*.md |
| `~/.bili-ai/memory/`（整目录） | mirror-state.json、identity/owner/state.md、tasks/、diary/ |
| `~/.bili-ai/persona.md`、`personas/` | 人格与场景切片 |
| `~/.bili-ai/content-pool.json`、`up-pool.json`、`interest-profile.json` | 池子与兴趣 |
| `~/.bili-ai/growth/style.md` | 表达习惯 |
| `~/.bili-ai/traffic-state.json`、`dm-await-state.json` | 限流/等待状态（可选，纳入一致性比对） |
| `~/.dsh/bili-whale.config.json` | **按字段白名单备份**（见下），不整体复制 |

配置白名单（只备份这些键；其余一律不入备份）：

```
night, listen, share, quota, risk, pools, ups, preferences, persona,
reportLevel, searchSort, searchPages, excludeWords, commentLength,
modelProvider, modelName, storage, transcribe, asrModel
```

明确**排除**：`credentials`、`sessdata`、`bili_jct`、`dedeuserid`、`buvid3`、`token`、`apiKey`、`dshBin`、`pythonPath`（路径可重建）、任何 `*secret*`/`*token*`/`*key*` 字段。实现要求：白名单过滤后**再扫一遍**，命中排除键即中止备份并报错（宁可不备份，也不泄漏）。

备份产物：`backup/<ts>.zip` + `backup/<ts>.manifest.json`（逐文件 sha256 + 总清单），写入 `migration-report.json`。

### 8.2 步骤

1. 预检 schema 与文件完整性。
2. 按 8.1 打包 + 生成 manifest。
3. 建库并执行 `schema.sql`（`schema_migrations` 幂等）。
4. 导入：`namespace/meta/runtime_state/events/archive_events/memories/proposals/.../mirrors/pool/ups/interest/diary/tasks/style`。
   - `title` 尽量从 `data` 提取，提取不到留空（**不因缺标题中止**，也不改 `data`）；
   - 未知顶层字段 → `runtime_state('extras')`；
   - 归档逐个校验 digest，失败即中止（不部分成功）；归档事件同时写入 `archive_events` 供检索。
5. 校验：计数逐项比对、`PRAGMA integrity_check`、抽样字段全等、归档 digest 全等、`state.json` 反向导出与原件逐字段等价比对。
6. 产出 `migration-report.json`（计数/差异/耗时/库大小/备份路径）。
7. **不切引擎**。

### 8.3 影子读 → 双写 → 切换（已拍板：连续 7 天）

- A 影子读（≥3 天）：`engine=json` + `shadowRead`，比较 `search/context` 结果，差异入日志。
- B 双写（7 天）：`engine=dual`；**六项指标必须全 0**：
  1. 事件数量差异；2. 事件 ID 集合差异；3. 记忆内容差异；4. 镜像账本差异；5. 池子/兴趣数据差异；6. 迁移与恢复测试全部通过。
- 若 7 天内几乎无真实写入 → **补充模拟写入 + 恢复演练**，不允许「空跑 7 天」过关。
- C 切换：`engine=sqlite`；JSON 只读保留 14 天。
- D 清理：删除旧 JSON（保留备份），checkpoint 退出日常链路（见 §9）。

### 8.4 回滚

改配置回 `json`（双写期两者同步，无损）；或整目录 `restore <ts>.zip`；或直接删 `momo.sqlite`（新增文件，无 DDL 回滚）。

---

## 9. checkpoint.json 的三阶段（已拍板）

| 阶段 | 状态 |
| --- | --- |
| JSON 权威期 | 保留 `state.json` + `checkpoint.json`，行为不变 |
| 影子读/双写期 | 两者都保留，作为回滚来源 |
| SQLite 稳定后 | checkpoint 不再每轮写，转为历史备份材料；`state.json` 仅在导出/回滚时生成 |

---

## 10. 恢复与修复

| 场景 | 机制 |
| --- | --- |
| 库损坏 | `PRAGMA integrity_check`；失败则改名 `.corrupt-<ts>` 后从备份恢复，不覆盖证据 |
| 镜像缺失 | `repair`：`LEFT JOIN mirrors` 找无账本事件 + 扫文件标记；幂等补写 |
| 账本与文件不一致 | 见 §4.2 的四条规则；报告 `MIRROR_FILE_MISSING` 等明确码 |
| 归档 digest 不匹配 | 明确失败并列文件名，不跳过 |
| 归档状态机未完成 | `repair archives`（§4.4.1）：按 `prepared/file_written/indexed/completed` 四态恢复，孤立文件补登记，索引缺载荷报错 |
| 投影损坏 | 从库重建投影（`memory rebuild-projections`）；`growth/style.md` 走 §7.1 分区重建，保留追加区 |

---

## 11. 测试计划

| # | 用例 |
| --- | --- |
| A | 迁移后事件/记忆/账本/池子计数与旧存储全等 |
| B | 归档 digest 全部通过；改一字节 → 迁移中止 |
| C | 六进程并发写同 dedupeKey → 1 行事件；同 id 重复写 → 0 新增 |
| D | 文件写成功、事务失败的模拟：重启后 repair 以文件标记补账本，且不重复写 |
| E | 迁移中断（杀进程）→ 重跑幂等 |
| F | trigram 检索：≥3 字子串命中、<3 字走 LIKE、关键词精确命中 |
| G | 备份 zip + manifest 可还原并通过计数/字段比对 |
| H | `state.json ↔ DB` 双向导出逐字段等价（含 extras 兜底） |
| I | 双写 7 天六项指标全 0（含模拟写入） |
| J | 切回 json 引擎可只读启动并通过 smoke |
| K | 归档事件可检索：hot 之外的事件用 trigram 命中，回读文件 digest 校验通过；篡改文件 → 明确 `ARCHIVE_DIGEST_MISMATCH` |
| L | 投影两类协议：事件型重复执行不产生重复行；汇总型（owner/state/identity）修正/撤回后整文件重建正确，`.tmp` 失败不破坏旧文件 |
| M | 新连接 PRAGMA 契约：`journal_mode=wal`、`synchronous=2`、`foreign_keys=1`、`busy_timeout=5000` 读回断言 |
| N | 标题可选：无标题事件迁移成功；有标题事件可被 `title` 检索命中；`data` 原样不变 |
| O | 归档崩溃恢复：在 `prepared` / `file_written` / `indexed` / `completed` 四个状态分别强杀后重启，`repair archives` 都能判定并恢复；孤立归档文件能被补登记；`failed` 状态下热区事件一条不少 |
| P | 归档恢复幂等：同一 `repair archives` 连跑三次，`archive_events` 行数、热区行数、文件数均不增不减 |
| Q | 短查询边界：>2000 行时 2 字查询返回 `truncated:true`（不静默）；缩小窗口后能找回；结果按 `at DESC, id DESC` 稳定排序 |
| R | `growth/style.md` 分区：汇总重建后追加区逐行保留（含 `<!-- ev:… -->` 标记），重跑重建不产生重复行 |
| S | `prepared` + 文件已存在（写完文件、未提交 `file_written` 就强杀）：重启后按 `path` 找到文件，四项校验通过 → 补登 `file_written` → 重建索引 → 走统一路径完成；文件内容与热区 ID 集合对不上 → 置 `failed`、热区一条不少、不建索引 |
| T | `file_written` 恢复只到 `indexed`：强杀在索引写完后、删热区前，重启后恢复流程必须先落 `indexed`、再做「删热区 + completed」同事务；断言不会出现「未校验就 completed」 |
| U | 校验不只看条数：把归档文件里两条事件互换内容（条数不变）→ 恢复必须报 `ARCHIVE_IDS_MISMATCH` 或逐条 hash 不符；伪造 ID 集合 → `ids_digest` 不符明确失败；缺一条 → 数量不符明确失败 |
| V | 唯一文件名：同一秒内发起两个归档，文件名不同且各自 `path` 可精确对应；孤立文件按文件名解析归属，不靠时间猜 |
| W | 清单固定：`prepared` 事务提交后，尝试修改 `archive_items` 的 `event_id`/`event_hash` 必须失败（或实现层拒绝）；清单条目数 = `expected_count` |
| X | 并发认领：两个进程同时归档、事件集合有重叠 → `ux_archive_items_claim` 冲突，只有一个任务认领成功，另一个跳过并记录，**没有任何事件被丢** |
| Y | 清单校验：文件里把 E1 换成另一条 hash 不同但数量相同的事件 → 恢复报 `ARCHIVE_IDS_MISMATCH`/hash 不符；`failed` 后重试产生新 `path`，旧文件与旧 `error` 仍在，`repair archives` 报告里能看到失败历史 |

---

## 12. 风险与未决

| 风险 | 缓解 |
| --- | --- |
| `node:sqlite` 仍标 experimental | adapter 隔离；升级前跑契约测试 |
| 同步 API 在长查询时阻塞事件循环 | 长查询分段/限量；不在写事务内做 IO |
| trigram 索引体积 | **两套 FTS（热区 `events_fts`、归档 `archive_fts`），都索引 `text + title`**；原始 `data` 不入 FTS。当前只有 trigram 选择性实测，体积要按真实归档样本单独测（见下方未决） |
| Windows 杀软/文件锁 | `busy_timeout` + 有上限退避；文档注明排除目录 |
| 双写期分叉 | 六项指标每日巡检；不一致立即停用 sqlite |
| 归档崩溃窗口 | 状态机 `prepared→file_written→indexed→completed` + `repair archives`（§4.4.1）；四态都可确定并恢复；`failed` 绝不删除热区事件 |

### 12.1 短查询边界（< 3 字，对应 §4.3 第 2 条）

- **结果上限与扫描上限是两件事**：`LIMIT` 只限制返回行数，不代表数据库只扫了这么多行。
- 扫描：按 `at DESC` 分批取候选（每批 500 行），热区与归档**各最多 2000 行**；达到结果上限（默认 100）即停。
- 排序：两路合并后统一 `ORDER BY at DESC, id DESC`，近的在前，与 trigram 路径一致。
- 截断：任一侧扫满 2000 行仍有未扫候选 → 返回 `truncated: true`，并标明是哪一侧、已扫行数；调用方可扩大窗口重查。**不允许把「没扫到」静默当成「不存在」**。
- 已知取舍：超过 2000 行的 2 字查询可能漏，但一定是显式 `truncated`；≥3 字走 trigram，不受此限。

**仍未定（评审可再拍）**：归档 FTS 的真实体积与写入成本，需在实现阶段用真实归档样本测量；若超预算，降级方案是归档只索引 `text`，标题改由 `event_keywords` 行承担。

---

## 13. 交付说明

本文件 + `schema.sql` + `REVIEW-ROUND1.md` / `REVIEW-ROUND2.md` / `REVIEW-ROUND3.md` / `REVIEW-ROUND4.md` 是唯一产出：**无实现代码、无迁移脚本、无 adapter、无数据库文件、未改生产、未恢复桃桃**。

版本：v6（对应 `REVIEW-ROUND5.md`）。v6 相对 v5 只动归档清单与约束：①`prepared` 事务内固定 `archive_items` 清单（event_id + event_hash，之后不可变）②部分唯一索引 `ux_archive_items_claim` 防止两个未完成任务重复认领同一事件 ③恢复一律以清单为参照核对文件与索引 ④`archives.path` 改 `NOT NULL` 并加 `UNIQUE(fp, path)` ⑤明确 `failed` 重试规则（不覆盖原文件、必须重走 prepared、失败历史保留）⑥新增 W–Y 三个用例。
