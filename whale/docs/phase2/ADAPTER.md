# SQLite Storage Adapter · 实现说明（阶段 2 · 第 1 步）

> 分支：`impl/sqlite-adapter`（基于 `feature/memory-reliability-integration` @ 设计 v6 提交）
> 设计依据：[`SQLITE_MIGRATION_DESIGN.md`](./SQLITE_MIGRATION_DESIGN.md) v6、[`schema.sql`](./schema.sql) v6
> 边界：**只实现存储适配器**。未写迁移工具、未接线业务命令、未建生产库、未部署、未恢复桃桃、未改 `main`。

## 1. 新增文件

| 文件 | 作用 |
|---|---|
| `whale/tools/lib/sqlite/hash.mjs` | `canonicalJson` / `eventHash` / `resolveEventHash` / `idsDigest`：完整事件对象的确定性 SHA-256 |
| `whale/tools/lib/sqlite/store.mjs` | `openStore()`：连接契约、事件、记忆、镜像账本、归档状态机、`repairArchives()` |
| `whale/tests/sqlite-adapter.test.mjs` | 14 个用例（A–N） |
| `whale/tests/sqlite-writer.mjs` | 并发测试的写进程 |

DDL 仍以 `docs/phase2/schema.sql` 为唯一来源：`openStore()` 直接读取该文件执行建表，不在代码里复制一份（避免漂移）。若将来打包分发，需要把该文件随包发布或在构建期内联。

## 2. 连接契约

`openStore()` 每次打开都执行并**读回校验**：

| PRAGMA | 期望 |
|---|---|
| `journal_mode` | `wal` |
| `synchronous` | `2`（FULL） |
| `foreign_keys` | `1` |
| `busy_timeout` | `5000` |

任一项读回不一致 → `PRAGMA_CONTRACT_FAILED`（带 `pragma/actual/expected`），拒绝继续。

写事务一律 `BEGIN IMMEDIATE`，遇到 `SQLITE_BUSY` 有上限指数退避（5 次，20ms 起），超限抛 `SQLITE_BUSY`。

## 3. event_hash 契约（第六轮审查要求）

- 覆盖**完整事件对象**：`id / fp / seq / at / kind / text / title / dedupeKey / data`。
- 序列化确定性：对象键递归排序、数组保序、UTF-8。
- `events.hash` 已存在 → 先重算核对；不符抛 `HASH_MISMATCH`（不静默覆盖）。
- 不存在 → 归档时补算并写入 `archive_items.event_hash`。
- 归档文件写完后，`verifyAgainstManifest()` **逐条**重算文件内事件并与清单比对，条数/ID 集合/重复/hash 任何一项不符都抛错。

## 4. 归档状态机与恢复

状态：`prepared → file_written → indexed → completed`，另有 `failed`。

- `beginArchive({ids})`：同一事务内读热区事件、逐条核 hash、写 `archives`（含 `ids_digest`、唯一 `path`）+ `archive_items` 清单（`active=1`）。清单存在后**不允许修改**：适配器不提供修改入口，且建了触发器拒绝 `UPDATE archive_items.event_hash/event_id/archive_name/fp`。
- `markFileWritten(name, {digest, count})`：校验条数，登记文件 digest。
- `indexArchive(name)`：按清单从热区写 `archive_events`（触发 `archive_fts`），状态 → `indexed`。
- `completeArchive(name)`：校验索引 ↔ 清单 ↔ `ids_digest`，同一事务里删热区、`active=0`、`completed`。
- `repairArchives({readArchive})`：

| 状态 | 恢复动作 |
|---|---|
| `prepared` + 文件不存在 | 删除任务与清单；**热区事件保留** |
| `prepared` + 文件存在 | 校验文件 → 记为 `file_written` → 索引 → 完成 |
| `file_written` | 索引 → 完成 |
| `indexed` | 完成 |
| `failed` | 不自动重试；报告中列出，需新建任务（新 path，不覆盖旧文件） |

失败时**绝不删除热区事件**（条数/ID/hash 校验都发生在删除之前，且删除与 `completed` 同事务）。

## 5. 测试结果

`node tests/sqlite-adapter.test.mjs`：**14/14 通过，连跑 3 轮稳定**。

| 用例 | 覆盖 |
|---|---|
| A | 四项 PRAGMA 读回 |
| B | 事件写入 + dedupe（同 key 返回同一 id） |
| C | 哈希确定性、键序无关 |
| D | ≥3 字 FTS 命中、<3 字 LIKE 回退 |
| E | 记忆写入/修正（旧条目转 corrected） |
| F | 镜像账本 pending → completed / failed |
| G | 归档正常路径 + 归档后仍可 FTS 检索 + 清单 `active=0` |
| H | 崩溃：`prepared` + 文件已存在 → 恢复完成 |
| I | 崩溃：`prepared` 无文件 → 删任务、热区保留 |
| J | 崩溃：`file_written` / `indexed` → 完成 |
| K | 清单不可变：直接 UPDATE `event_hash` 被触发器拒绝 |
| L | 文件被换内容 → 清单校验失败 |
| M | `failed` 重试：新任务/新 path，旧记录与错误保留 |
| N | 6 进程并发同 dedupeKey → 1 条事件、同一 id |

## 6. 已知限制（按设计范围，不在本步处理）

- 没有 JSON → SQLite 迁移工具、没有双写、没有业务接线（下一步）。
- `repairArchives` 不扫描孤立归档文件（无清单的文件不会被删除），只处理有任务记录的情形；孤立文件清理留到迁移/维护阶段。
- 短查询 LIKE 有扫描上限（2000 行/区），返回 `truncated` 标记；这是设计 §5.4 的既定行为。
- 并发测试覆盖的是「6 个进程抢同一个 dedupeKey」；Windows 跨用户会话的命名管道/文件锁语义未验证（技术债）。
- `node:sqlite` 在 Node 24 仍标记实验性，升级 Node 大版本时需要回归本测试。

## 7. 回滚

本分支只新增文件、不修改任何现有代码路径；回滚 = 不合并该分支即可。生产库从未创建，无数据影响。

## 8. 下一步（等审查）

1. JSON → SQLite 迁移工具（含备份、校验、可回滚）。
2. 影子读（JSON 与 SQLite 查询结果比对）。
3. 专项测试（并发、崩溃、归档检索、投影重建）。
4. 七天双写与六项一致性指标。
