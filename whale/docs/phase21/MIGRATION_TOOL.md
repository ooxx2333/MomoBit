# JSON → SQLite 迁移工具（阶段 2.1）

分支：`impl/sqlite-migrate`（从 `impl/sqlite-adapter @ 9933724` 拉出）
代码：`whale/tools/lib/sqlite/migrate.mjs`、`whale/tools/commands/migrate.mjs`
测试：`whale/tests/sqlite-migrate.test.mjs`（16 个用例）

## 1. 能力

```bash
# 只读预检：能不能迁、数量、阻断项
node tools/bili.mjs migrate preflight [--home <dir>] [--dsh <dir>] [--json]

# 备份：逐文件复制 + manifest（相对路径 / 大小 / SHA-256）
node tools/bili.mjs migrate backup [--backup <dir>]

# 迁移 + 校验 + 报告（一条龙）
node tools/bili.mjs migrate run --db <file.sqlite> [--archives <dir>] [--backup <dir>] [--report <dir>] [--resume]

# 只校验已有库
node tools/bili.mjs migrate verify --db <file.sqlite>
```

- 目标库不存在才允许迁移；`--resume` 才允许在已有库上重放（全部写入幂等，重跑计数不变）。
- 任何一步失败都写报告，不「部分成功当成功」。
- 源目录只读：预检/备份/迁移/校验都不会改动 `~/.bili-ai`、`~/.dsh`。

## 2. 迁移范围

| 源 | 目标 |
|---|---|
| `~/.dsh/whale-life/<fp 前 24 位>/state.json` 的 `events` | `events` + FTS（按 hash.mjs 契约重算 hash） |
| 同目录 `archive/*.json` | `archives`（completed）+ `archive_items` + `archive_events`；文件复制到目标 `archives/` 并逐字节校验 |
| `state.json` 的 `memories` | `memories`（`type`→`kind`，非法 `status` 归一到 `active`，原值进 `data`） |
| `state.json` 的 `threads/pending/proposals/drafts/agenda/leases/archives/settings/cognition/affect` | `runtime_state`（key 同名，值 JSON 原文） |
| `checkpoint.json`、`memory/state.json`、两本 life 日记 | `runtime_state`（`checkpoint` / `memory_state` / `life-diary:*`） |
| `memory/mirror-state.json` | `mirrors` |
| `content-pool.json` / `up-pool.json` / `interest-profile.json` | `pool_items` / `ups` / `interest_topics` + `interest_events` |
| `memory/diary/*.md` / `memory/tasks/*.md` / `growth/style.md` | `diary` / `task_logs` / `style_notes` |
| `persona.md`、`identity.md`、`owner.md`、`state.md`、`index.md`、life 日记 | 备份到 manifest（文档类不拆表） |

## 3. 关键设计决定（与 v6 的差异都在这里说明）

1. **旧事件 hash 不能直接校验**：生产 `state.json` 的事件用的是旧 schema（字段 `operationId/phase/channel/receipt/origin…`），与 SQLite 契约不是同一套算法。迁移时按 `hash.mjs` 重算写入 `events.hash`，旧 hash 原样存进 `data.legacyHash`；报告与 `verify` 用「id+at+kind+legacyHash」的摘要做内容级对照（`CONTENT_DIGEST_MISMATCH`）。**不静默覆盖**，也不把旧 hash 当成契约 hash。
2. **life 目录名是 fp 前 24 位**（生产实测 `17ffc1c2c548d36d8ae06352`），加载器先试前缀目录，再回退扫描。
3. `memories.status` 只有 `active/corrected/archived` 三种，旧值（如 `accepted`）归一到 `active` 并保留在 `data.legacyStatus`。
4. 迁移不重建索引/不重建归档状态机：归档直接以 `completed` 登记，因为文件已逐字节校验且清单同时写入。
5. `--resume` 幂等：全部 `INSERT OR IGNORE` 固定主键；重复执行计数不变（测试 D）。

## 4. 测试

`node tests/sqlite-migrate.test.mjs`：**8/8，连跑 3 轮一致**。

| 用例 | 内容 |
|---|---|
| A | 预检读取合成 HOME（120 事件 / 2 归档 / 记忆 / 池子 / 日记 / 任务 / style），数量正确 |
| B | 备份 manifest 完整，每个副本与源的 SHA-256 一致 |
| C | 迁移后计数正确、`verify` 通过 |
| D | `--resume` 重跑幂等，计数不变 |
| E | 源 JSON 损坏 → 预检 blocked，迁移抛 `SOURCE_INVALID` |
| F | 目标已存在且无 `--resume` → `MIGRATE_TARGET_EXISTS` |
| G | 删掉库里一条事件后 `verify` 失败（`EVENT_SET_MISMATCH`/`COUNT_MISMATCH`） |
| H | 端到端 `runMigration` 生成 JSON + Markdown 报告 |

## 5. 真实数据演练（只读源 → 临时库）

用生产数据跑了一次（目标在 `~/.dsh/whale-work/` 下的临时目录，不动生产）：

- 预检：321 事件 / 71 记忆 / 47 池子 / 3 UP / 1 日记 / 1 任务 / 13 个源文件
- 迁移 + 校验：全部表数量一致，`verify: ok`，库 5.7 MB
- 报告样例：`~/.dsh/whale-work/migrate-test3/reports/migration-*.md`

## 6. 边界

- 不创建生产 `momo.sqlite`，不改生产 JSON，不接线运行时，不部署，不恢复桃桃，不改 `main`。
- 限制：`interest-profile.json` 生产为空（0 主题）；`mirror-state.json` 未部署（0 条）；归档目录生产为空（0 个），归档路径由测试覆盖。

---

## v2 修订（第二轮源码审查，A/B/C 三项）

1. **未提交事务（A）**：`store.beginArchive()` 的返回值新增 `committed: true`，只在 `tx()` 返回（即已 COMMIT）后出现；新增 AE 用例用第二个只读连接回读，证明不是内存态。
2. **镜像记账不原子（B）**：迁移把「热区事件」与「镜像账本」放进**同一个事务**；mirrors 一律以 `status='pending'` 落库（不再抄源里的 completed），`data`/`snapshot`/`targets` 统一 `canonicalJson` —— 否则迁移后的 hash 与 Adapter 自己写入的不一致。新增 I 用例验证「全部 pending + hash 等于 Adapter 契约 + data 走 canonicalJson」。
3. **verify 只查单向（C）**：新增
   - `MIGRATION_INCOMPLETE`：缺失 `meta.migration.completed_at`（--resume 中途退出/手工中断）直接判失败；
   - `ORPHAN_ROWS`：对 events/archive_events/archives/mirrors/memories/pool_items/ups/interest_topics/diary/task_logs 做**源→库 + 库→源**双向集合比对，库里多出来的行会被点名（table + count + sample）；
   - `MIGRATION_VERSION` 升到 2，并写 `meta.schema_version`。
4. 顺带修正：`normalizeLegacyEvent()` 不再把旧事件负载包成 `data.data`，`data` 原样作为负载、其余未知字段平铺且不覆盖已有键 —— 这是迁移后 hash 与 Adapter 不一致的根因。
5. 测试：Adapter 43/43（含 AE），迁移 10/10（新增 I/J），连续三轮通过；`node --check` 三个文件全 0。

边界不变：未部署、未建生产库、未改 main、桃桃仍暂停。


## 7. 第二轮修复（v2）

审查指出的六项问题及处理：

1. **迁移冲突保护**：所有写入改为 `upsertChecked()` —— 主键已存在时逐列比对，内容不同抛 `MIGRATION_ROW_CONFLICT`，不再用 `INSERT OR IGNORE` 静默吞掉（覆盖 events / mirrors / archives / archive_items / archive_events / memories / pool_items / ups / interest_topics / interest_events / diary / task_logs / style_notes 共 13 处）。
2. **迁移快照锁定**：首次迁移写 `migration.id`（不可变）、`migration.source_manifest_digest`（源文件清单 `{path,size,sha256}` 排序后的摘要）、`migration.version`；`--resume` 校验三者，缺 id → `MIGRATE_NOT_OWNED`、摘要不符 → `MIGRATE_RESUME_MISMATCH`、版本不符 → `MIGRATE_VERSION_MISMATCH`。
3. **状态完整性**：`STATE_FIELDS` 显式列出 threads / pending / proposals / drafts / agenda / leases / archives / cognition / affect / relations / dynamic→dynamicMemory / sessionBoundary；`settings` 只落 `meta`；未知分区原样进 `runtime_state('extras:<k>')` 并给 `STATE_EXTRANEOUS_KEY` 警告（不静默丢）。
4. **归档完整校验**：`verify()` 检查归档文件存在、字节 digest、可解析、条数、ids_digest、逐条 hash、`archive_fts` 计数；孤儿检查扩到 interest_events / style_notes。
5. **失败报告**：`runMigration()` 用 try/catch 包住 preflight → backup → migrate → verify，任何阶段抛错都写报告（`steps[].status = 'failed'` + error 的 code/message/detail）。
6. **故障测试**：新增 K 冲突、L 快照变化、M 归档篡改、N 状态完整性、O 备份失败报告、P 中途中断续跑。

另修两处 P2：`loadSources()` 的 `memory/state.json` 损坏不再静默跳过（进 problems）；`whale-life` 目录匹配从 `startsWith` 改为只认 shortId / 完整 fp。

测试：`tests/sqlite-migrate.test.mjs` 16 个用例，连续三轮 16/16；Adapter 回归全部通过；`node --check` 全 0。

已知限制：`upsertChecked` 的比对是字符串级（NULL 与空串等价）；崩溃恢复靠「缺失行补写 + 幂等比对」，没有真正的事务崩溃注入测试。

## 8. 第三轮修复（v3：可靠性收紧）

针对审查指出的六项：

1. **备份与迁移同一份快照**：`runMigration()` 只调用一次 `loadSources()`，把同一份内存快照传给 preflight / backup / migrate / verify；备份清单新增 `sourceDigest`，备份后重新读源比对摘要，不一致抛 `SOURCE_CHANGED_MID_MIGRATION`；`migrate()` 也接受 `expectDigest` 复核。
2. **`--resume` 严格校验**：`migration.id` / `migration.source_manifest_digest` / `migration.version` 缺一即 `MIGRATE_RESUME_META_INCOMPLETE`（不再「没有摘要就放行」）。
3. **类型敏感比较**：`upsertChecked()` 的 `same()` 改为 NULL 只等于 NULL、数字按数值、数字字符串按数值、其余按原样字符串；`NULL` 与 `''` 不再互相顶掉。
4. **`verify()` 补 `archive_items`**：清单条数、成员、`event_hash`、`active=1`、以及清单里多出来的成员都会有独立错误码（`ARCHIVE_ITEMS_COUNT_MISMATCH` / `ARCHIVE_ITEMS_MISSING` / `ARCHIVE_ITEMS_HASH_MISMATCH` / `ARCHIVE_ITEMS_INACTIVE` / `ARCHIVE_ITEMS_ORPHAN`）。
5. **独立 backup 拒绝坏源**：`backup()` 先看 `src.problems`，有就抛 `SOURCE_INVALID`；manifest 先写 `.tmp` 再 `rename` 原子落盘。
6. **故障测试 Q–V**：备份后源被改（阻断）、缺 `source_manifest_digest`（拒绝续跑）、NULL vs `''`（冲突）、`archive_items` 被改（verify 失败）、独立 backup 遇坏源（失败）、**真实强杀子进程后续跑**（`tests/sqlite-migrate-child.mjs` + `SIGKILL`）。

附带：`--resume` 遇到「上次强杀留下的空库」（schema 已建、meta 未写、零数据）会改名为 `<db>.broken-<ts>` 后重来；有数据的库仍严格拒绝。

测试：`tests/sqlite-migrate.test.mjs` 22 个用例，连续三轮 22/22；Adapter 回归 36 项全过；`node --check` 全 0。

## 9. 第四轮修复（v4：只改四项阻断）

1. **空库/损坏库三分（P1-1）**：`probeCrashedDatabase()` 改成四态返回 `{state, reason}`：
   - `empty-schema`：schema 完整或「建表被强杀、现有表全空」，且所有业务表 0 行、meta 无迁移记录 → 唯一允许隔离重建的情况；隔离时连同 `-wal` / `-shm` 一起改名。
   - `has-data`：有 `migration.id`，或任何业务表有行，或 meta 有非 `schema_version` 记录 → 走正常续跑。
   - `not-sqlite` / `corrupt`：文件头不对、缺表、`schema_version` 不符、未知表有数据、打不开 → **一律拒绝自动改名**，报 `MIGRATE_TARGET_CORRUPT` / `MIGRATE_TARGET_INVALID`，原文件一字节不动。
   - 探针用读写连接打开（只为让 SQLite 重放上次强杀留下的 WAL；没有只读连接会因 WAL 恢复失败而把空库误判成损坏）。
   - FTS5 影子表（`*_fts_data` 等）不计入「未知表有数据」。
2. **热区事件内容校验（P1-2）**：`verify()` 对每条源事件用 `eventHash(normalizeLegacyEvent(ev))` 重算，与库内 `events.hash` 逐条比对（`EVENT_MISSING` / `EVENT_HASH_MISMATCH`）。不再依赖可能为空的 `legacyHash` 摘要。
3. **状态内容摘要（P2-1）**：新增 `stateSnapshotOf(src)` / `stateSnapshotFromDb(db, fp)`，把 `runtime_state` 全部分区 + `meta.settings` 规范化后算 SHA-256，与源快照摘要比对，不一致报 `STATE_DIGEST_MISMATCH`（带前 10 个差异 key）。
4. **SIGKILL 测试（P2-2）**：`tests/sqlite-migrate-child.mjs` 接受阶段文件参数，事件事务提交后写 `events-committed` 并挂起；V 用例轮询阶段文件 → `SIGKILL` → **`await child.once('exit')`** → 断言 `signal === 'SIGKILL'` → 再续跑。不再用 sleep 猜时点。

新增测试：`W`（改 `runtime_state` 后 verify 报 `STATE_DIGEST_MISMATCH`）、`X`（损坏库拒绝重建且原文件字节不变、无 `.broken-*`）、`Y`（空 schema 库连同 WAL/SHM 隔离后重建、verify 通过）。

测试：`tests/sqlite-migrate.test.mjs` **25 个用例，连续三轮 25/25**；Adapter 回归 43 项全过；`node --check` 三个文件全 0。

## 10. 第五轮修复（v5：hash 校验闭环）

1. **热区事件三方比对（P1）**：`verify()` 不再拿「数据库保存的 hash 字段」当事实。现在从 `events` 表的实际列（`id/fp/seq/at/kind/text/title/dedupe_key/data`）重建事件对象 → `eventHash()` 重算实际内容 hash，然后三方比对：
   - 源事件重算 hash（`expectHash`）
   - 数据库实际内容 hash（`actualHash`）
   - 数据库保存的 `hash` 字段
   不一致分别报 `EVENT_STORED_HASH_MISMATCH`（正文被改而 hash 没动，或 hash 被改）与 `EVENT_HASH_MISMATCH`（内容与源不一致）；`data` 解析失败报 `EVENT_ROW_INVALID`。
2. **归档事件字段级比对（P1 附带）**：`archive_events` 不含 `data`，所以不能只比 hash 字段。现在把数据库行的 `at/seq/kind/text/title` 与归档文件里的对应事件逐字段比对，不一致报 `ARCHIVE_EVENT_FIELD_MISMATCH`；同时仍保留「文件 → 存储 hash」的 `ARCHIVE_HASH_MISMATCH`。
3. **空库探针顺序（P2，防御性）**：先校验 schema 与 `schema_version`，再看 `migration.id`。有身份但版本不符的库现在归 `corrupt`（原来会先返回 `has-data`）。
4. **备份范围补齐（P2）**：`loadSources()` 的文件清单补上 `memory/identity.md`、`memory/state.md`、`memory/index.md`（只进备份清单，不参与 SQLite 迁移），与阶段 2 设计约定的备份对象一致。

新增测试：`Z1`（只改 `events.text` 不改 hash → `EVENT_STORED_HASH_MISMATCH`）、`Z2`（只改 `archive_events.text` → `ARCHIVE_EVENT_FIELD_MISMATCH`）、`Z3`（只改 `events.hash` → `EVENT_STORED_HASH_MISMATCH`）。

测试：`tests/sqlite-migrate.test.mjs` **28 个用例，连续三轮 28/28**；Adapter 回归 43 项全过；`node --check` 全 0。
