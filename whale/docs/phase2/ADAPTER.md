# SQLite Storage Adapter · 实现说明 v5（阶段 2 · 第 1 步，接口一致性修复后）

> 分支：`impl/sqlite-adapter`
> 设计依据：[`SQLITE_MIGRATION_DESIGN.md`](./SQLITE_MIGRATION_DESIGN.md) v6、[`schema.sql`](./schema.sql) v6
> 边界：**只实现存储适配器**。未写迁移工具、未接线业务命令、未建生产库、未部署、未恢复桃桃、未改 `main`。

## 0. v5 修订摘要（对应接口一致性审查）

| 审查项 | 修订 |
|---|---|
| `store.fileDigest()` 仍做 `buf.toString('utf8')` | 改为直接委托 `hash.mjs` 的字节级 `fileDigest(buf)`；`sha256Hex` import 已清理（无其他用途）。`store.fileDigest` 与内部校验走同一算法，传入 `Buffer` / `Uint8Array` 都按原始字节计算 |
| §4 对 `markFileWritten` 的描述是旧语义 | 改为「调用方传入的 digest/count 一律忽略」，与 v4 实现一致 |
## 0. v4 修订摘要（对应最终审查）

| 审查项 | 修订 |
|---|---|
| P1 `markFileWritten()` 信任调用方 digest/count | 改为**始终由 Adapter 自己**读归档文件、对字节算 SHA-256、解析 events、校验条数等于 `archives.expected_count`；调用方传的 digest/count 一律忽略（第二个参数仅为兼容保留）；文件缺失 / JSON 非法 / 条数不符时状态保持 `prepared` |

接口变化：`markFileWritten(name, opts)` 的 `opts` 不再参与任何判定（保留签名不破坏调用方）；`repairArchives()` 内部调用同步改为不带参数。
## 0. v3 修订摘要（对应第三轮审查）

| 审查项 | 修订 |
|---|---|
| P1 事务回滚失败仍被重试 | `tx()` 只有确认 `ROLLBACK` 成功才进入 busy 重试；回滚失败抛 `TXN_ROLLBACK_FAILED`（`rolledBack:false`，非 busy，`withRetry` 额外对 `TXN_*` 一律不重放）；COMMIT 失败仍是 `TXN_UNKNOWN`，不重放 |
| P1 文件 digest 走 utf8 字符串 | 新增 `sha256Buffer` / `fileDigest`，直接哈希 `Buffer`；`readArchivePayload()` 与 `markFileWritten()` 都用字节级 digest，不再 `toString('utf8')` 往返；事件对象仍走 canonical JSON |
| P2 失败标记非原子 | `repairArchives()` 的失败标记改为同一事务：`archives.status='failed'` 与 `archive_items.active=0` 一起提交/一起回滚；标记本身失败记 `MARK_FAILED_FAILED`，不掩盖原始错误 |
| P2 index 不核对热区 | `indexArchive()` 对每条热区事件重算 hash 并与 `archive_items.event_hash` 比对，不一致抛 `ARCHIVE_HASH_MISMATCH`，事务回滚、状态停在 `file_written`、`archive_events` 无残留 |

## 0.1 v2 修订摘要（对应第一轮审查）

| 审查项 | 修订 |
|---|---|
| P1-1 归档恢复不校验文件 | 所有路径（`prepared`/`file_written`/`indexed`、`completeArchive`）都由 Adapter **自己读文件字节**重算 SHA-256，再校验 digest/条数/ID 集合/逐条 hash/索引，全部通过才允许删热区 |
| P1-2 `allEvents()` 归档事件不完整 | 从归档文件还原**完整事件对象**（含 `data`），逐条校验；文件缺失/损坏直接抛错 |
| P1-3 `readOnly` 无效 | 分两条初始化路径：只读连接不执行写 PRAGMA、不建目录、只读回校验配置与必需表 |
| P1-4 `withRetry` 未接入事务 | `tx()` 改为整段事务重试；只有确认回滚后才重试；COMMIT 结果不确定抛 `TXN_UNKNOWN` 且绝不重放 |
| P1-5 镜像账本无原子组合 | 新增 `recordWithMirror()`：事件 + pending 账本同一事务；所有 mirror 写操作都走 `tx()` |
| P2 snapshot 语义 | 重试保留首次 snapshot（`COALESCE`），不再被新快照覆盖 |
| P2 搜索截断/排序 | SQL 层统一 `at DESC, id DESC`；`truncated` 按真实扫描上限（2000）判定，返回 `scanned` |
| P2 清单删除保护 | 新增触发器：`file_written/indexed/completed` 的清单不可 DELETE；`prepared` 可清理 |
| P2 `canonicalJson` 边界 | `undefined/NaN/Infinity/BigInt/函数/Symbol/循环引用` → `CANONICAL_JSON_INVALID`，不静默变 `null` |

## 1. 文件

| 文件 | 作用 |
|---|---|
| `whale/tools/lib/sqlite/hash.mjs` | `canonicalJson`（严格）/ `eventHash` / `resolveEventHash` / `idsDigest` |
| `whale/tools/lib/sqlite/store.mjs` | `openStore()`：连接契约、事件、记忆、镜像账本、归档状态机、`repairArchives()` |
| `whale/tests/sqlite-adapter.test.mjs` | A–X 共 24 个用例 |
| `whale/tests/sqlite-writer.mjs` | 并发测试写进程（同 key / 不同 key 两种模式） |

DDL 唯一来源是 `docs/phase2/schema.sql`：`openStore()` 直接读取执行；实现层额外建两个防护触发器（清单不可改、已完成清单不可删）。

## 2. 连接契约

可写模式：`journal_mode=wal / synchronous=2 / foreign_keys=1 / busy_timeout=5000`，逐项读回校验，不一致抛 `PRAGMA_CONTRACT_FAILED`。

只读模式：不写任何 PRAGMA（`journal_mode` 是持久设置，只读回检查），仅设置连接级 `foreign_keys/busy_timeout` 并校验；缺库抛 `STORE_NOT_FOUND`、缺表抛 `SCHEMA_MISSING`、库不是 WAL 抛 `PRAGMA_CONTRACT_FAILED`；不创建父目录。

写事务一律 `BEGIN IMMEDIATE`，`tx()` 对整段事务做有上限指数退避（5 次，20ms 起）；`COMMIT` 抛错 → `TXN_UNKNOWN`，不重放。

## 3. event_hash 契约

覆盖完整事件对象（`id/fp/seq/at/kind/text/title/dedupeKey/data`）；键递归排序、数组保序、UTF-8、SHA-256。

`events.hash` 存在先重算核对，不符抛 `HASH_MISMATCH`；不存在则归档时补算写入 `archive_items.event_hash`。

归档文件写完后由 `verifyArchive()` **逐条**重算，与清单比对（条数/ID 集合/重复/hash 任一不符即失败）。

`canonicalJson` 对非无损值显式报错（见 §0 表格），迁移历史脏数据时会被明确拦下而不是悄悄改值。

## 4. 归档状态机与恢复

`prepared → file_written → indexed → completed`，另有 `failed`。

- `beginArchive({ids})`：事务内读热区、逐条核 hash、写 `archives`（`ids_digest`、唯一 `path`）+ `archive_items` 清单（`active=1`）。
- `markFileWritten(name, _ignored?)`：**调用方传入的 digest/count 一律忽略**（仅为兼容保留签名），Adapter 始终自己读归档文件、对原始字节算 SHA-256、解析 events 并校验条数 == `archives.expected_count`；任何一项失败都不推进状态。
- `verifyArchive(name,{requireDigest})`：**唯一校验入口**——文件存在 → 字节 digest ↔ `archives.digest` → 条数 ↔ `expected_count` → ID 集合 ↔ 清单 → 逐条 hash → `ids_digest`。
- `indexArchive(name)`：按清单写 `archive_events` → `indexed`。
- `completeArchive(name)`：先 `verifyArchive(requireDigest)`，再在同一事务里比对索引 ↔ 清单，删热区 + `active=0` + `completed`。
- `repairArchives()`：任何推进到 `completed` 的路径都先过 `verifyArchive`；校验失败 → 状态置 `failed`、`error` 记因、热区**不删**、报告 `errors`。

| 状态 | 恢复动作 |
|---|---|
| `prepared` + 文件不存在 | 删除任务与清单；热区事件保留 |
| `prepared` + 文件存在 | 校验（补算 digest）→ `file_written` → 索引 → 完成 |
| `file_written` | 校验（digest 必填）→ 索引 → 完成 |
| `indexed` | 校验 → 完成 |
| `failed` | 不自动重试，报告中列出；需新建任务（新 path） |

## 5. 测试结果

`node tests/sqlite-adapter.test.mjs`：**35/35 通过**（连跑 3 轮一致）。

| 用例 | 覆盖 |
|---|---|
| A | 四项 PRAGMA 读回 |
| B | 事件写入 + dedupe |
| C | 哈希确定性、键序无关 |
| D | ≥3 字 FTS 命中、<3 字 LIKE 回退 |
| E | 记忆写入/修正 |
| F | 镜像账本；重试**不覆盖**首次 snapshot |
| G | 归档正常路径 + 归档后检索 + `allEvents` 含完整 `data` |
| H | 崩溃：`prepared` + 文件 → 完成 |
| I | 崩溃：`prepared` 无文件 → 删任务、热区保留 |
| J | 崩溃：`file_written` / `indexed` → 完成 |
| K | 清单不可变（UPDATE 被拒） |
| L | 文件被换内容 → 清单校验失败 |
| M | `failed` 重试：新任务/新 path，旧记录保留 |
| N | 6 进程同 dedupeKey → 1 条事件、同一 id |
| O | `file_written` 后文件被改 → `complete` 拒绝、热区保留 |
| P | `indexed` 后文件损坏 → `repair` 明确失败、状态 `failed`、热区保留 |
| Q | `allEvents` 归档事件带完整 `data` |
| R | 归档文件缺失 → `ARCHIVE_FILE_MISSING` |
| S | readOnly：可读不可写、缺库失败、不建目录 |
| T | `recordWithMirror` 原子性；失败不留事件/账本 |
| U | `canonicalJson` 边界（undefined/NaN/Infinity/BigInt/函数/循环） |
| V | `truncated` 按真实扫描判定、排序稳定 |
| W | 清单 DELETE 保护（completed 不可删、prepared 可删） |
| X | 两进程写不同事件都成功 |
| Y | `tx()` 重试边界：回滚成功才重试；回滚失败抛 `TXN_ROLLBACK_FAILED` 且主体只执行一次；COMMIT 失败 `TXN_UNKNOWN` |
| Z | 文件 digest 按原始字节（非法 UTF-8 与 `crypto` 对 Buffer 的结果一致）；字节变化后归档完整性校验失败 |
| AA | 失败标记原子化：第二条 UPDATE 失败时 `archives.status` 与 `archive_items.active` 一起回滚，并报告 `MARK_FAILED_FAILED` |
| AB | `indexArchive` 核对热区 hash：篡改热区事件后拒绝建索引，`archive_events` 无残留、状态停在 `file_written`、热区保留 |
| AC1 | 不传 digest/count，Adapter 自读文件并登记（count 来自实际文件） |
| AC2 | 传入伪造 digest 不会进入数据库（库里是文件字节的 SHA-256） |
| AC3 | 传入伪造 count 不能绕过实际条数检查（`ARCHIVE_COUNT_MISMATCH`，状态保持 `prepared`） |
| AC4 | 文件缺失 → `ARCHIVE_FILE_MISSING`，状态保持 `prepared` |
| AC5 | 文件不是合法 JSON → `ARCHIVE_FILE_INVALID`，状态保持 `prepared` |
| AC6 | 登记后 `archives.digest` 等于原始 Buffer 的 SHA-256 |
| AD | `store.fileDigest()` 与 `hash.mjs` 的 `fileDigest()` 同算法：普通 Buffer、非法 UTF-8 Buffer、`Uint8Array` 三种输入都等于 Node `crypto` 对原始字节的 SHA-256 |

## 6. 已知限制

- 无迁移工具、无双写、无业务接线（下一步）。
- `repairArchives` 不扫描孤立归档文件；无清单的文件不会被删除（留到维护阶段）。
- 短查询 LIKE 扫描上限 2000 行/区，超出置 `truncated`（设计 §5.4）。
- Windows 跨用户会话的文件/命名管道语义未验证（技术债）。
- `node:sqlite` 在 Node 24 仍标记实验 API，升级大版本需回归本测试。
- 只读连接要求库已是 WAL；非 WAL 库只读打开会明确失败（不会替它改配置）。
- `tx(db, fn, {retries})` 从模块命名导出（测试用），业务代码不应绕过 Adapter 公开接口直接持有事务入口；接入时可改回私有或加 `@internal` 标注。
- 失败标记本身失败（`MARK_FAILED_FAILED`）时，任务会停在原状态等待下次 `repair`，不会伪造 `failed`。

## 7. 回滚

本分支只新增文件与实现层触发器，不改现有代码路径；回滚 = 不合并该分支。生产库从未创建，无数据影响。

## 8. 下一步（等第二轮审查）

1. 通过后：JSON → SQLite 迁移工具（备份/校验/可回滚）。
2. 影子读、专项测试、七天双写与六项一致性指标。
