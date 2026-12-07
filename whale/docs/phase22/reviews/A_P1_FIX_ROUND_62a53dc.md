# A 阶段限定修复报告（基线 62a53dc）

> 结论：本轮只完成用户指定的 P1 修复与三项测试补强，**不宣称通过验收**。修复代码提交为 `bf1a0d20dccea555e4f26f9e9d4f882d62390849`，等待 ChatGPT 审查新固定 SHA；独立架构/测试双审尚未启动。
>
> 角色说明：本轮由主协调 Agent 直接修改代码（用户明确授权“你自己检查、不用反复等我批准”），因此这是“自审 + 实现”，不是独立开发 Agent 的实现，也不是双审结论。

## 1. 基线与真实路径

- 仓库：`C:\Users\123\Documents\deepseek-harness\default-workspace\momobit-repo`。
- 分支：`impl/archive-state-machine-a`。
- 修复前 HEAD：`68fbb6952d65963a363a70654a172765290ebc0e`（上一轮 docs 报告提交）；用户指定基线 `62a53dc8d218af64e0c2d149c0d311c19d54fb91` 是它的父提交；修复前工作区干净，远端与 HEAD 一致。
- 实际文件路径与任务书有一处笔误：
  - 任务书写 `whale/tools/lib/storage/init.mjs`；
  - 真实路径是 `whale/tools/lib/sqlite/init.mjs`。
  本轮改的是真实路径，没有新建 `storage/init.mjs`。
- 修改文件（仅 4 个，均在允许范围）：
  - `whale/tools/lib/storage/sqlite-kernel.mjs`
  - `whale/tools/lib/sqlite/init.mjs`
  - `whale/tests/archive-a.test.mjs`
  - `whale/tests/archive-a-child.mjs`

## 2. 三个 P1 的源码/测试落点

| 问题 | 源码落点 | 测试落点 | 修法 |
|---|---|---|---|
| P1-1 `archiveInspect` 绕过 ConnectionGate | `sqlite-kernel.mjs:530` 原实现直接 `SELECT`，无 gate | 新增 `archive-a.test.mjs:594` A-21；`A-7` 的 poison 循环覆盖 `archiveInspect` | 先 `gate.acquire(clock()+OP_DEADLINE_MS,'gate')`，再 `assertNotPoisoned()`，`finally release()` |
| P1-2 索引行为探针只覆盖 prepared | `init.mjs:173` `assertArchiveIdIndexBehavior` 只测 prepared + failed | `archive-a.test.mjs:626` A-22；`:664` A-23；已有 A-19/A-20 | 对 prepared/file_written/indexed/completed 四态逐一插入，任意两条非 failed 同 `(fp,archive_id)` 必须撞具体 UNIQUE；failed 允许共存、failed 后四态仍必须撞；只接受 `UNIQUE constraint failed: archives.fp, archives.archive_id` |
| P1-3 SAVEPOINT 清理失败静默 | `init.mjs:205-212` 原 `catch {}` | `archive-a.test.mjs:680` A-24 | `ROLLBACK TO`/`RELEASE` 失败收集为 `SAVEPOINT 清理失败`，抛 `ARCHIVE_ID_INDEX_CONFLICT`；外层 `migrateArchiveId` ROLLBACK；有清理失败时绝不 COMMIT |

## 3. 代码改动

### 3.1 `sqlite-kernel.mjs`

- `archiveInspect`（`:530`）改为观察也走 gate：
  - 获取 gate 后再检查 poison，避免等待期间连接被其它失败路径关闭；
  - 在 gate 内做 `SELECT` + `stat/readFile`；
  - `finally` 释放 gate。
- A-18 跨后端统一：未知归档返回 `status:null`、`archiveId:null`、`legacy:true`、`fileExists:false`，不再抛 `ARCHIVE_NOT_FOUND`；`archiveRead` **未改**，仍抛 `ARCHIVE_NOT_FOUND`。
- `archiveInspect` 的 `path` 仍是 DB 原值；`absPath` 对相对 path 按 `archiveRootFor(dbPath)` 解析，对旧绝对 path 原样。

### 3.2 `sqlite/init.mjs`

- 新增 `isUniqueArchiveIdError(e)`：只接受 `UNIQUE constraint failed: archives.fp, archives.archive_id`，避免把 NOT NULL/其它约束当成“探针通过”。
- 重写 `assertArchiveIdIndexBehavior`：
  - 先插 prepared；
  - 对四种非 failed 状态逐个要求具体 UNIQUE；
  - 插 failed 成功后，对四种非 failed 状态再次逐个要求具体 UNIQUE；
  - 任何一次没有抛错、或抛错不是该 UNIQUE，都判 `ARCHIVE_ID_INDEX_CONFLICT`。
- SAVEPOINT 清理失败传播：`ROLLBACK TO`、`RELEASE` 分别捕获，汇总后抛 `ARCHIVE_ID_INDEX_CONFLICT`；`migrateArchiveId` 外层 catch 执行 `ROLLBACK`，不会提交迁移。
- 保留文本形状检查：`UNIQUE + PARTIAL`、列 `(fp, archive_id)`、`archive_id IS NOT NULL`、`status <> 'failed'`。
- 已有错误索引仍是确定性失败（A-19/A-23），不静默 DROP/重建。

### 3.3 测试/子进程

- `archive-a-child.mjs` 新增三种子进程：
  - `prepare-barrier`：写 `started-<tag>`，轮询 `go` 文件后同时 prepare；
  - `prepare-fail`：missing-event，exit 1，stderr 带 `ARCHIVE_EVENT_MISSING`；
  - `prepare-commit-hold`：patch `db.exec`，COMMIT 前写 `ready-commit.json` 并 `Atomics.wait` 卡住。
- A-6：6 个真实子进程 barrier 同时 prepare + 1 个失败子进程；逐个断言 archive_id、event_id 集合、event_hash、ids_digest、active；失败进程零 archives/items 残留。
- A-9：连续 3 轮，每轮独立临时目录；分别测 COMMIT 后 SIGKILL、COMMIT 前 SIGKILL；重开后断言原子性（2 条 prepared 或 0 行 0 清单），不靠子进程退出码推断。
- A-18：JSON/SQLite 未知归档都返回 `status:null/archiveId:null/fileExists:false/legacy:true`；JSON `archiveRead` 仍 undefined；SQLite `archiveRead` 未知仍 `ARCHIVE_NOT_FOUND`。
- A-21：`tx` 的 async `afterMutate` 写未提交 archives 后暂停；并发 `archiveInspect` 100ms 内不 settle，commit 后才返回。
- A-22/A-23：四态索引行为、仅约束 prepared 的错误部分索引。
- A-24：强制 `ROLLBACK TO` / `RELEASE` 失败，迁移必须失败且回滚。
- A-25：新 A 相对 path → `dir/archive/<name>.json`；旧绝对 path 原样；`meta().archiveDir` 仍 `dir/archives`。

## 4. 路径协议结论

- 新 A/B 归档协议的权威根目录：`archiveRootFor(dbPath)` = `<db 所在目录>/archive`。
- 旧 `archiveWrite` 仍写 `<db 目录>/archives`，并把绝对路径写进 DB；`meta().archiveDir` 也仍是 `<db 目录>/archives`。
- A 的 `archivePrepare` 写相对名；`archiveInspect` 对相对 path 按 `dir/archive` 解析，对旧绝对 path 原样。旧 `archiveRead` 的路径/语义修正归 B，本轮未改。
- 因此 A 与旧 `archiveWrite` 目前是两套目录/路径协议，B 必须统一；本轮只把差异写死并用 A-25 固化，不提前实现 B。

## 5. 测试证据

### 5.1 A 测试（真实执行）

工作目录：`C:\Users\123\Documents\deepseek-harness\default-workspace\momobit-repo\whale`
Node：`v24.21.0`

命令：

```powershell
node --test tests/archive-a.test.mjs
```

结果（连续 3 次）：

| 轮次 | 退出码 | tests | pass | fail | 摘要 |
|---|---|---|---|---|---|
| 1 | 0 | 26 | 26 | 0 | 约 5.1s |
| 2 | 0 | 26 | 26 | 0 | 约 5.1s |
| 3 | 0 | 26 | 26 | 0 | 约 5.1s |

### 5.2 回归（全部 exit 0）

同一 cwd 下：

```powershell
node --test tests/kernel-sqlite.test.mjs
node --test tests/kernel-init-contract.test.mjs
node --test tests/storage-contract.test.mjs
node --test tests/kernel-atomic-parity.test.mjs
node --test tests/kernel-s1-acceptance.test.mjs
node --test tests/kernel-s1-legacy-parity.test.mjs
node --test tests/memory-phase1.test.mjs
node --test tests/memory-phase11.test.mjs
node --test tests/sqlite-migrate.test.mjs
node --test tests/sqlite-adapter.test.mjs
```

| 套件 | 结果 |
|---|---|
| kernel-sqlite | 15/15，exit 0 |
| kernel-init-contract | 11/11，exit 0 |
| storage-contract | 7/7，exit 0 |
| kernel-atomic-parity | 通过，exit 0 |
| kernel-s1-acceptance | 通过，exit 0 |
| kernel-s1-legacy-parity | 通过，exit 0 |
| memory-phase1 | 21/21，exit 0 |
| memory-phase11 | 5/5，exit 0 |
| sqlite-migrate | 28/28，exit 0 |
| sqlite-adapter | 38/38，exit 0 |

### 5.3 三项指定证据

- **A-6**：真实多进程 barrier；逐归档核对 `archive_id`、`event_id` 集合、`event_hash`、`ids_digest`、`active`；失败子进程 `ARCHIVE_EVENT_MISSING` 后 DB 无 archives/items 残留。
- **A-9**：3 轮 × 2 阶段（COMMIT 前/后）真实 `SIGKILL`；重开验证全有（2 条 prepared、2 条清单）或全无（0 行 0 清单），不靠退出码。
- **A-18**：JSON 与 SQLite 未知归档均 `status:null`；`archiveRead` 的既有 ENOENT/ARCHIVE_NOT_FOUND 语义未变。

## 6. 变更范围

`git diff --stat 68fbb69..bf1a0d2`：

```
 whale/tests/archive-a-child.mjs            |  37 +++-
 whale/tests/archive-a.test.mjs             | 292 ++++++++++++++++++++++++++----
 whale/tools/lib/sqlite/init.mjs            |  62 +++++--
 whale/tools/lib/storage/sqlite-kernel.mjs  |  69 ++++---
 4 files changed, 373 insertions(+), 87 deletions(-)
```

- `git diff --check` 通过。
- 未改 `store.mjs`、`repairArchives`、B/C/D、schema、`plugins-src`、生产目录、`main`。
- 未新建数据库；测试临时目录由测试自身清理。
- 未 push 生产、未合并、未恢复桃桃。

## 7. 残余风险与需裁决项

1. **设计文档与实现冲突（P2，需 ChatGPT 裁决）**：`A_ARCHIVE_STATE_MACHINE_PLAN.md` §3.1.1 仍写“`archiveInspect` 不进 gate、未知抛 `ARCHIVE_NOT_FOUND`”，本轮按用户 P1-1/A-18 改成“进 gate、未知 `status:null`”。设计文档不在本轮允许修改范围，未同步；请裁决是更新设计还是回退实现。
2. `archiveInspect` 未知归档只统一了核心字段（`status/archiveId/fileExists/legacy`）；`path` 在 SQLite 返回 `key`、JSON 返回文件 basename，未断言完全相等，可能仍是 P3。
3. `archiveRead` 对 A 相对 path 仍 ENOENT（设计归 B 的 `archivePathFor`），本轮未改。
4. A-6 使用 6 个成功进程 + 1 个失败进程；已覆盖 barrier、逐归档核对、失败零残留，但未做“同一 archive_id 的 8 进程竞争”这一更极端场景。
5. A-9 已覆盖 COMMIT 前/后与 3 轮，但仍是测试内时序；未做系统级断电/磁盘满。
6. 旧 `archiveWrite` 与 A 的目录协议仍是两套；B 统一前不能把 A 的 inspect 结果当成旧归档的通用读取协议。
7. 本轮没有独立架构/测试双审；报告中的结论是 lead 自审 + 测试证据。

## 8. 状态

- 代码提交：`bf1a0d20dccea555e4f26f9e9d4f882d62390849`（父 `68fbb69`）。
- 分支：`impl/archive-state-machine-a`，已准备 push；未合并 `main`。
- A 阶段：**未验收**；B/C/D、repair、生产、桃桃均未动。
- 下一步：push 后停止代码修改，等 ChatGPT 审查新固定 SHA；是否启动独立双审由 ChatGPT 决定。

## 9. 测试命令执行目录与版本

- 执行目录：`C:\Users\123\Documents\deepseek-harness\default-workspace\momobit-repo\whale`
- Node：`C:\Users\123\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`，`v24.21.0`
- 操作系统：Windows（win32 x64）
