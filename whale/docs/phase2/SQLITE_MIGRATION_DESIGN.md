# MomoBit 阶段 2：SQLite 迁移设计（只设计，不实现）

- 基线：`feature/memory-reliability-integration` @ `360ba35`
- 状态：**设计文档，未写任何实现代码、未部署、未改动运行环境**
- 配套 DDL：[`schema.sql`](./schema.sql)（可直接在临时目录 `sqlite3 < schema.sql` 验证）

---

## 1. 目标与非目标

### 目标

1. 把「记忆」的权威存储从多个 JSON / Markdown 文件收敛到一个可事务、可并发、可校验的数据库。
2. 把「事件 → 镜像」从两步写文件升级为**同库事务**，消灭阶段 1.1 里仍然存在的中间态（事件已写、账本未记）。
3. 让检索从「线性扫 + 100 条上限 + 归档另读」升级为带索引与全文检索的查询。
4. 迁移过程可回滚、可校验、可与旧引擎并行（双写 + 影子读）。

### 非目标（本阶段明确不做）

- 不改 B 站巡查/宝藏鱼/周报/推送行为与配置。
- 不部署到运行中的桃桃，不动 `plugins-src` 生产目录。
- 不引入新的原生依赖（不装 better-sqlite3，除非决策表 §5 被推翻）。
- 不重写 Memory Manager 的对外 API，只换引擎。

---

## 2. 现状盘点（实测，2026-12-05）

| 数据 | 位置 | 形态 | 体积 | 写入方 |
| --- | --- | --- | --- | --- |
| 运行状态 + 事件 | `~/.dsh/whale-life/<fp>/state.json` | 单 JSON（events/memories/proposals/drafts/agenda/leases/archives/threads/pending/settings/affect/cognition/dynamic） | 1.8 MB，`events=321 memories=71 revision=2299` | `life-store.tx()`（进程锁 + 全量重写） |
| 检查点 | 同目录 `checkpoint.json` | 同上 + digest | 1.8 MB | `tx()` 尾部 |
| 归档 | 同目录 `archive/*.json` | `{version:1, events:[...]}` + sha256 | 目前 0 个（未触发 `maxEvents=1200`） | `archiveLifeState()` |
| 镜像账本 | `~/.bili-ai/memory/mirror-state.json` | `{schema,entries{eventId:{status,…}}}` | 数十 KB | `mirror.mjs` |
| 人格 | `~/.bili-ai/persona.md` + `personas/<scene>.md` | Markdown | 3 KB | 手写/设置页 |
| 记忆投影 | `~/.bili-ai/memory/{identity,owner,state}.md`、`tasks/*.md`、`diary/*.md`、`growth/style.md` | Markdown | 6.5 KB | `memory.mjs`（由事件/账本派生） |
| 池子 | `~/.bili-ai/{content-pool,up-pool,interest-profile}.json` | 单 JSON | 40–60 KB | `pool/ups/interest.mjs` |
| 限流 | `~/.bili-ai/traffic-state.json`、`dm-await-state.json` | 单 JSON | < 10 KB | `traffic.mjs` |
| 缓存（不迁） | `~/.bili-ai/{api-cache,feed-search-cache,api-requests.log}` | JSON/日志 | 24 MB / 1.2 MB | 各处 |

**当前并发模型**：`tx()` 用 Windows 命名管道锁（重试 80×50 ms）串行化「读-改-写」，成功即整文件原子替换；失败抛锁不可用。多进程同时写会被串行化，但**跨文件**（events ↔ mirror 账本 ↔ 池子）没有事务，只能靠补偿（repair）。

**结论**：瓶颈不是容量，而是 ① 跨文件无事务 ② 全量重写随事件增长变慢 ③ 检索被 100 条上限和归档分离切碎。

---

## 3. 目标架构

```
调用方（scheduler / tools / memory-api / CLI）
        │
        ▼
  storage adapter（同一套 API，见 §6）
        │
   ┌────┴─────┐
   ▼          ▼
JsonEngine  SqliteEngine（默认未启用）
   │          │
state.json  momo.sqlite (WAL)
```

- **一个库文件**：`<state-dir>/momo.sqlite`（默认 `~/.dsh/whale-life/<fp>/momo.sqlite`）。
  选它而不是 `~/.bili-ai`，是因为它与 `state.json`/`archive/` 同目录，迁移、备份、回滚都是一个目录的事；`~/.bili-ai` 里的池子/兴趣表通过 `fp` 列共用同一个库（同库多表），避免跨库事务。
- **投影不消失**：`identity.md`/`owner.md`/`state.md`/`diary/*.md` 仍生成，但降级为**只读投影**（给模型读、给人看），权威在库里；投影写失败不再等于数据丢失（阶段 1.1 的 `projectionError` 思路延续）。
- **归档仍是文件**：`events` 表只放热事件；归档事件写 `archive/*.json`（保留 digest 链），`archives` 表只登记元数据。理由见 §4.3。

---

## 4. 关键设计决策

### 4.1 事件表 append-only，`id` 即幂等键

`events.id` 是 PRIMARY KEY；写入一律 `INSERT … ON CONFLICT(id) DO NOTHING`。
语义去重另加 `UNIQUE(fp, dedupe_key) WHERE dedupe_key IS NOT NULL` —— 与现有 `record(kind,data,dedupKey)` 语义一一对应。

### 4.2 镜像与事件同库同事务

```sql
BEGIN IMMEDIATE;
  INSERT INTO events(...) ON CONFLICT(id) DO NOTHING;
  INSERT INTO mirrors(event_id, fp, status, snapshot, attempts, created_at, updated_at)
    VALUES(?, ?, 'pending', ?, 1, ?, ?)
    ON CONFLICT(event_id) DO NOTHING;
  -- 写文件投影（仍在事务内，但只允许「标记 + 追加」）
  INSERT INTO mirrors(...) VALUES ... -- 或 UPDATE 为 completed
COMMIT;
```

- 文件镜像是**事务外**的原子追加（`O_APPEND` + 单行 `<!-- ev:id -->` 标记），但账本状态在事务内推进：
  `pending → completed` 必须在文件写成功后提交；失败则 `failed` 并在同一事务里保留 `snapshot`（供 repair）。
- 崩溃窗口从「事件与账本两个文件」缩到「文件追加成功、DB 未提交」一处；由 `evaid 标记 + repair` 兜底（幂等）。

### 4.3 归档留在文件里

估算：单事件 JSON 中位 5.6 KB（实测 1.8 MB / 321 条）。按每天 200 条新增，一年 40 万条 ≈ 2.2 GB —— 全放 `events` 表会让库无限增长、VACUUM 昂贵。
因此：热区（`maxEvents=1200` 可调）在表内，溢出写归档文件；`archives` 表存 `digest/count/from/to/path`，`allEvents()` 读文件并逐个校验 digest（阶段 1.1 已实现该语义，直接沿用）。

### 4.4 全文检索用 FTS5

现有 `search()` 是线性 `includes` + 100 条上限。迁到 FTS5 后：
`SELECT e.* FROM events_fts f JOIN events e ON e.rowid=f.rowid WHERE events_fts MATCH ? AND e.fp=? ORDER BY e.at DESC LIMIT ?`。
中文分词：`unicode61` 对中文按字切分，配合现有「关键词列表」足够；如需更准可加 `tokenize='trigram'`（体积换精度，设计中标注为可选项）。

### 4.5 迁移不丢「历史轨迹」

`memories` 表保留 `supersedes` + `status`，`interest_events` 只追加不删除；修正记录同时写 `memory-correction` 事件。满足「保留历史、以最新为准」。

---

## 5. 驱动选型

| 方案 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- |
| **`node:sqlite`（内置）** | 零依赖、Node 24.21 已可用（实测 `require('node:sqlite')` OK）、API 稳定化中 | 仍标 experimental；`DatabaseSync` 同步 API（对单进程可接受） | **首选** |
| `better-sqlite3` | 成熟、性能好 | 原生模块、需要 node-gyp/预编译包，DSH 打包环境风险高 | 备选（仅当内置 API 缺关键能力） |
| `sql.js`（wasm） | 纯 JS | 整库载入内存、写盘靠导出 | 不适用 |

**决策**：用 `node:sqlite` 的 `DatabaseSync` + WAL；封装在 `SqliteEngine` 内部，调用方不感知。若未来 Node 升级导致 API 变动，只改 adapter 一层。

---

## 6. 兼容层（关键，决定迁移是否「无感」）

新增 `tools/lib/storage/index.mjs`，导出与现有 `lifeStore()` 同形的接口：

```js
openStore({ fp, engine = cfg.storage?.engine ?? 'json' })
// → { record, search, allEvents, memories, checkpoint, status,
//     mirror: { begin, complete, fail, status, pending, repair },
//     pool, ups, interest, diary, tasks, style, close }
```

- `engine: 'json'` 时把现有 `life-store` / `mirror.mjs` / `pool.mjs` 薄封装；
- `engine: 'sqlite'` 时走 `SqliteEngine`；
- **双写阶段**：`engine: 'dual'` —— 先写 JSON（权威），再写 SQLite（影子），差异写 `storage/dual-write.log`；影子读阶段比对 `search/context` 结果，命中率与差异率进日志。
- 配置：`bili-whale.config.json` 新增 `storage: { engine: 'json'|'sqlite'|'dual', dbPath?, shadowRead?: boolean }`，默认 `json`。

---

## 7. 投影（.md）与权威（DB）的关系

| 文件 | 权威 | 失败策略 |
| --- | --- | --- |
| `memory/state.json` | DB `meta` | 不回退；启动时 DB 读失败 → 明确报错 |
| `memory/state.md` | DB → 投影 | 写失败只记 `projectionError`，不阻塞 |
| `memory/identity.md` | DB `meta.identity` → 投影 | 同上 |
| `memory/owner.md` | DB `memories(kind=fact)` → 投影 | 同上 |
| `diary/*.md` | DB `diary` 表 → 投影 | 同上 |
| `tasks/*.md` | DB `task_logs` → 投影 | 同上 |
| `growth/style.md` | DB `style_notes` → 投影 | 同上 |

投影生成时机：`boot()`/`remember()` 后异步重建，失败进日志；模型读的仍是 md（保持现有提示词不变）。

---

## 8. 迁移方案

### 8.1 步骤（脚本 `tools/migrate/json-to-sqlite.mjs`）

1. **预检**：校验 `state.json` schema、账本 JSON、三个池子 JSON、md 文件存在性。
2. **备份**：整目录 zip（`backup/<ts>.zip` + sha256）；输出清单。
3. **建库**：`sqlite3 < schema.sql`（或按 `schema_migrations` 幂等执行）。
4. **导入**：
   - `namespace`/`meta`：account/owner/settings/revision；
   - `events`：逐条插入，`archived` 依据 `state.events` 现状；
   - `memories`、`proposals/drafts/agenda/leases/threads/pending`；
   - `archives` + **逐个校验 digest**（不匹配即中止）；
   - `mirrors`：从 `mirror-state.json` 导入；
   - `pool_items/ups/interest_*`：从三个 JSON 导入；
   - `diary/task_logs/style_notes`：从 md 解析（保留原文到 `body`，解析失败只记录，不丢内容）。
5. **校验**：事件数/记忆数/账本条数/池子条数逐项比对；`PRAGMA integrity_check`；抽样 5 条事件字段全等；归档 digest 全等。
6. **产出**：`migration-report.json`（计数、差异、耗时、db 大小）。
7. **不切引擎**：迁移只产库，`storage.engine` 仍 `json`。

### 8.2 影子读 → 双写 → 切换

- 阶段 A（影子读，1 周）：`engine='json'` + `shadowRead:true`，每次 `search/context` 同时查库，记录差异（期望 0 差异）；不写库。
- 阶段 B（双写，1 周）：`engine='dual'`；JSON 权威、SQLite 影子；每日比对账本/事件数。
- 阶段 C（切换）：`engine='sqlite'`；JSON 只读备份保留 14 天。
- 阶段 D（清理）：删除旧 JSON（保留备份），更新文档。

### 8.3 回滚

- 每个阶段都可用一个配置项回到 `json`（DB 不删、不降级写回 JSON：双写阶段两者同步，切回无损）。
- 数据回滚到迁移前：`restore <ts>.zip`（停进程 → 还原目录 → 改配置 → 启动）。
- DDL 回滚不需要：库是新增文件，删掉即回到纯 JSON。

---

## 9. 恢复与修复

| 场景 | 机制 |
| --- | --- |
| 库损坏 | `PRAGMA integrity_check`；失败则从最近备份恢复，且**不覆盖**损坏库（改名 `.corrupt-<ts>`） |
| 镜像缺失 | `memory repair`：`SELECT e.* FROM events e LEFT JOIN mirrors m ON m.event_id=e.id WHERE m.event_id IS NULL` → 重新生成（幂等标记） |
| 账本与事件不一致 | 同上；另加 `--rebuild-ledger`（等价 1.1 的事件扫描，但走 SQL 全量，无 100 条上限） |
| 归档 digest 不匹配 | 明确失败并列出文件名；不静默跳过 |
| 投影损坏 | 从库重建投影（`memory rebuild-projections`） |

---

## 10. 测试计划（对照阶段 1.1 的 A–J）

| # | 用例 |
| --- | --- |
| A | 迁移后事件/记忆/账本/池子计数与旧存储全等 |
| B | 归档 digest 全部校验通过；人为改一个字节 → 迁移中止 |
| C | 六进程并发 `record(同 dedupeKey)` → 1 行事件；同 `id` 重复写 → 0 行新增 |
| D | 事件写成功、事务回滚 → 无镜像 pending；重启后 repair 补写 |
| E | 迁移中断（杀进程）→ 重跑幂等，不产生重复行 |
| F | `search` FTS 结果与旧 `includes` 在 500 条样本上一致（抽样 ≥95%，差异人工核对） |
| G | 备份 zip 可还原并通过全部计数校验 |
| H | 双写阶段差异率 = 0（连续 24h） |
| I | 投影失败不影响权威数据，重建后可恢复 |
| J | 旧 JSON 引擎在切换后仍可只读启动（回滚路径） |

---

## 11. 风险与未决问题

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| `node:sqlite` 仍标 experimental | 升级 Node 可能改 API | adapter 隔离；升级前跑契约测试 |
| Windows 文件锁/杀软扫描 | WAL 文件被占用、写延迟 | `busy_timeout` + 重试；文档注明排除目录 |
| 全量重写 → 增量写的行为差异 | 某些代码依赖「整文件原子替换」语义 | 保持事务边界；投影仍原子写 |
| 归档与热区边界调整 | 事件被归档后 `search` 命中变化 | 保持 `maxEvents` 默认与现有语义，切换期双读比对 |
| 迁移期双写不一致 | 数据分叉 | 双写日志 + 每日计数巡检；不一致即停用 sqlite |
| 密码/凭证入库 | 隐私 | 明确禁止：`credentials.json`、`bili_jct` 等**不入库**，仍留文件 |

**未决问题（需评审拍板）**

1. 库文件位置：`whale-life/<fp>/momo.sqlite` vs 单库 `~/.dsh/momo.sqlite`（后者便于跨账号查询，前者便于整目录备份）。本设计默认前者。
2. FTS 中文分词：`unicode61`（按字）是否够用，还是换 `trigram`。
3. 是否需要保留 `checkpoint.json`（当前是 state 的冗余副本），还是迁库后只留每日备份。
4. 双写阶段时长与验收指标（建议 7 天、差异率 0）。

---

## 12. 实施顺序（若获批）

1. 本设计评审通过。
2. 纯新增：`storage/` 适配层 + `schema.sql` + 迁移脚本（**仍不改运行路径**）。
3. 临时 HOME 全流程演练：迁移 → 校验 → 影子读 → 双写 → 回滚。
4. 报请部署演练（仍不接生产）。
5. 生产切 `dual`（可选窗口）。
6. 评审后再切 `sqlite`。

---

## 13. 交付说明

本文件与 `schema.sql` 是**唯一产出**：没有实现代码、没有改配置、没有动生产目录、没有部署。
评审通过后再开实现分支（建议 `feature/sqlite-storage-adapter`），逐项提交、逐项审查。
