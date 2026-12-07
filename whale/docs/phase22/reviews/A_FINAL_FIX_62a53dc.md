# A 阶段限定修复：A-6b/A-6c 与事务内输入校验

- 修复基线：`62a53dc8d218af64e0c2d149c0d311c19d54fb91`
- 修复前文档头：`7a176a544190da5ab32e5ca2874de68a54345257`（设计与代码分离）
- 代码提交：`274ebd32cc4a6abde86059de0ec2a242ef2a75f0`
- 设计提交：`2061fe45d68c46b9aca086ab48c735cb94647050`
- 分支：`impl/archive-state-machine-a`
- 执行环境：Windows / Node `v24.21.0`（`C:\Users\123\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`）
- 工作区：干净；已 push 到 `origin/impl/archive-state-machine-a`（远端 `081deabd2046f36cc051c49158dfafd690faaece`）

## 1. 修改文件

| 文件 | 修改 |
|---|---|
| `whale/tools/lib/storage/sqlite-kernel.mjs` | `archivePrepare` 的空/重复/ID 校验移入 `BEGIN IMMEDIATE` 之后；事件缺失补 `info.stage='event'`；事件 `at` 非有限数改为顶层 `ARCHIVE_EVENT_INVALID`、`causeCode='EVENT_AT_INVALID'`；不新增公共 API。 |
| `whale/tests/archive-a.test.mjs` | 新增 `A-3c`（五类输入、BEGIN 计数、零残留）；新增 `A-6b`（8 进程同 ID/20 ids）；新增 `A-6c`（显式 name、控制查询、四表/文件/重开/WAL）；强化 `A-9`（item/hash/digest/from/to/integrity/fk）；`A-18` 增 `archiveRead` prepared ENOENT；删除旧 `A-6` 的恒真断言。 |
| `whale/tests/archive-a-child.mjs` | 新增 `prepare-same-barrier`；`prepare-fail` 接收显式 name。 |
| `whale/docs/phase22/A_ARCHIVE_STATE_MACHINE_PLAN.md` | R-A12：事务内校验、`ARCHIVE_EVENT_INVALID(causeCode)`、A-6b/c 落点；`archiveRead` 路径归 B。 |

未修改：`store.mjs`、`repairArchives`、`init.mjs`、`schema.sql`、B/C/D、生产目录、`plugins-src`、main。

## 2. 关键实现落点

- `sqlite-kernel.mjs` 的 `archivePrepare`：`begin(deadline,'archive-prepare')` 之后依次校验 `ARCHIVE_EMPTY`、`ARCHIVE_IDS_DUPLICATE`、`ARCHIVE_ID_INVALID`；错误 `info.stage='archive-prepare'`。三类错误均由统一 catch `ROLLBACK`，不 close、不 poison。
- 事件循环：缺事件 `ARCHIVE_EVENT_MISSING`（`stage='event'`）；`at` 非有限数（字符串 `'not-a-number'` 或 `'1e999'`）→ `ARCHIVE_EVENT_INVALID`（`causeCode='EVENT_AT_INVALID'`, `stage='event'`）；`resolveEventHash` 的 `HASH_MISMATCH`/`CANONICAL_JSON_INVALID` 契约不变。
- `A-6b`：8 个真实独立 Node 进程，barrier 文件同时起跑；同一 `archiveId`、同一组 20 个 event ids；1 行 prepared、20 条 items、1 个非 recovered + ≥7 个 recovered；逐条核对 `event_id`、`event_hash`、`ids_digest`、`expected_count`；A 不写归档文件。
- `A-6c`：失败子进程使用显式 `arc-fail-explicit`；先插入同名控制行并断言 `count=1`，证明查询可命中；失败后 `archives`/`archive_items`/`archive_events` 目标名 0 行、`missing-event` 0 行、`events` 仍为 1、两个候选归档根均无文件；关闭重开后复查；`PRAGMA wal_checkpoint(TRUNCATE)` 后复查；不要求 WAL 文件物理不存在。
- `A-9`：COMMIT 后强杀 3 轮，重开断言 `archive_id`、`expected_count`、`ids_digest`、`from_at/to_at`、逐 item `event_hash`、`integrity_check=ok`、`foreign_key_check` 空；COMMIT 前强杀 3 轮，重开断言 `archives`/`archive_items`/`archive_events` 0、`events` 2、`integrity_check=ok`。
- `A-18`：JSON/SQLite 未知 `archiveInspect` 均为 `status:null`；SQLite 未知 `archiveRead` 仍 `ARCHIVE_NOT_FOUND`；prepared 无文件 `archiveRead` 仍 `ENOENT`。

## 3. 真实执行结果

### A 套件（3 轮）

命令（工作目录 `whale`）：

```powershell
& $node --test tests/archive-a.test.mjs
```

| 轮次 | tests | pass | fail | duration_ms | exit |
|---|---:|---:|---:|---:|---:|
| 1 | 28 | 28 | 0 | 5836.3114 | 0 |
| 2 | 28 | 28 | 0 | 5812.3326 | 0 |
| 3 | 28 | 28 | 0 | 5722.5528 | 0 |

其中 `A-6b` 约 0.6s，真实 8 子进程；`A-6c` 约 0.23s；`A-9` 约 1.2s。

### 回归

逐文件执行 `node --test tests/<file>`，均 exit 0：

| 文件 | exit |
|---|---:|
| `kernel-init-contract.test.mjs` | 0 |
| `kernel-sqlite.test.mjs` | 0 |
| `storage-contract.test.mjs` | 0 |
| `kernel-atomic-parity.test.mjs` | 0 |
| `kernel-s1-acceptance.test.mjs` | 0 |
| `kernel-s1-legacy-parity.test.mjs` | 0 |
| `memory-phase1.test.mjs` | 0 |
| `memory-phase11.test.mjs` | 0 |
| `sqlite-migrate.test.mjs` | 0 |
| `sqlite-adapter.test.mjs` | 0 |

说明：这些文件多数是 suite 聚合入口，Node 报告 `tests 1` 但内部子测试全部通过；本报告只把 exit 0 与 A 套件 28/28 作为执行证据，不把聚合器的 `tests 1` 误写成 1 个用例。

## 4. 仍需 ChatGPT/复审确认的点

1. `A-6b` 的断言是 `recovered >= 7`，不是固定 8；并发调度下具体 recovered 数可能为 7 或 8。测试同时断言“非 recovered 恰 1”，足以证明只有一条提交。
2. `A-6c` 的 `events` 预期为 1 是父进程预置的 `ok-1`；失败子进程没有 seed 事件，因此这是“未提交写入零残留”的对照，不是要求 events 全空。
3. `A-18` 的 prepared `archiveRead` ENOENT 是既有实现按相对 path + cwd 读取的结果；新归档协议下 `archiveRead` 相对 path 解析仍是 B 的交付项，A 未改。
4. 本轮没有新增 `TA-5`（不同 archiveId、同一组 events 的 claim 竞争）用例；`A-6b` 覆盖 TA-4，`A-6c` 覆盖失败零残留。若复审要求 TA-5，应在下一轮补测，不能口头视为已覆盖。
5. 本轮是限定修复，不构成 A 阶段验收；新 SHA 需 ChatGPT 审查后再决定是否启动独立架构/测试复审。

## 5. 结论

- 授权范围内的三个 P1 与三个测试缺口已按用户裁决落地。
- 代码行为改动仅在 `archivePrepare` 的输入校验位置/错误映射；未触碰 B/C/D、`archiveRead` 路径、`store.mjs`、`repairArchives`。
- 真实执行证据：A 28/28 × 3；10 个相关回归文件 exit 0。
- 建议：交 ChatGPT 审查 `274ebd3`（代码）/`2061fe4`（设计）；不自行宣布通过，不进入 B。
