# A 阶段代码审计与 P1 修复报告

- 日期：2026-12-07
- 分支：`impl/archive-state-machine-a`
- 被审计实现：`ce1e775cbd414c619bdb46e7e3765174c809e65a`
- 修复提交：`62a53dc8d218af64e0c2d149c0d311c19d54fb91`
- 范围：仅 SQLite Kernel A 阶段（`archivePrepare` / 迁移 / `archiveInspect` / A 测试）。B/C/D、`repairArchives`、生产、main 均未动。

> 交付性质声明：本报告是**主协调 Agent 根据用户“你自己检查”的授权直接做的审计与修复**，不是开发 Agent 的独立交付，也**尚未经过架构/测试双审**。`62a53dc` 的独立审查仍是下一步，不应把本报告当作双审通过。

---

## 1. 一个必须先纠正的事实

开发曾声称已修到 `8b2d785`。该对象在仓库中**不存在**：

```
git cat-file -t 8b2d785       -> 失败
git log --all --oneline | grep 8b2d785 -> 无
git ls-remote origin refs/heads/impl/archive-state-machine-a
  -> ce1e775cbd414c619bdb46e7e3765174c809e65a
```

因此本次审计以真实 HEAD `ce1e775` 为基线，而不是 `8b2d785`。

---

## 2. 审计发现的 P1

### P1-1 事件 hash / at / from_at / to_at 没有真正校验

`ce1e775` 的 `archivePrepare` 只从 `events` 取 `hash`，没有：

- 用 `resolveEventHash(ev)` 重新计算并比较；
- 校验 `events.at` 是有限数字；
- 把真实 hash 写进 `archive_items.event_hash`；
- 写 `archives.from_at / to_at`；
- 在插入前预查 event 是否已被其他 active 归档 claim。

实测探针：

```
from_at: null, to_at: null
bad event.hash -> 仍 prepared 成功
archive_items.event_hash = '000...000'
```

这是 A 阶段“完整清单”的实质缺口：清单里的 hash 不是本次归档事件的可验证 hash，时间范围也没有持久化。

### P1-2 event claim 抛原始 SQLite 错误

第二个归档用同一 event 时：

```
ERR_SQLITE_ERROR: UNIQUE constraint failed: archive_items.event_id
```

而不是设计要求的 `ARCHIVE_EVENT_CLAIMED` + `info.eventId`。调用方无法区分“输入/并发冲突”和“数据库损坏”。

### P1-3 failed 重试不忽略显式 name

同一 `archive_id` 已有 failed 行时，传旧 `name`：

```
ARCHIVE_NAME_TAKEN
```

设计 Q3 明确：failed 重试必须让位，显式 name 也应被忽略，返回新的 attempt/name。

### P1-4 旧错误索引被静默 DROP/重建

`migrateArchiveId` 发现旧索引谓词不符时直接 DROP/CREATE。设计 §2.3/TA-MIG-3(d) 要求：

- 确定性失败 `ARCHIVE_ID_INDEX_CONFLICT`；
- 必须有**行为探针**证明索引真的按 `(fp, archive_id)` + `status <> 'failed'` 工作；
- 不能静默替用户改历史库结构。

文本检查也无法发现“谓词文本正确、行为错误”的索引（例如额外 `AND 1=0`）。

### P1-5 `rollbackOutcome` 的 clean 语义反了

`ce1e775`：

```js
try { db.exec('ROLLBACK'); return {ok:true, clean:true} }
catch { ... return {ok:false, clean:true} } // no transaction
```

设计定义的 `clean` 是“**no transaction is active**”，不是“回滚成功”。结果：

- 成功 ROLLBACK 被当成 clean → `commitOrUnknownDetailed` 返回 `committed:true`；
- 未实际回滚的失败也可能被当成干净；
- `TXN_UNKNOWN` 的 `rolledBack/poisoned` 与连接真实状态不一致。

### P1-6 未映射 SQLite 错误没有 `ARCHIVE_TX_FAILED`

`archivePrepare` 的 catch 只识别 `KERNEL_POISONED` / `TXN_UNKNOWN`，其余 SQLite 错误会直接逃逸成 `ERR_SQLITE_ERROR`，而不是 A 阶段的 `ARCHIVE_TX_FAILED`（带 stage/causeCode/errcode）。

---

## 3. 修复内容

### 3.1 `whale/tools/lib/storage/sqlite-kernel.mjs`

1. import `resolveEventHash`。
2. `archivePrepare` 在 `BEGIN IMMEDIATE` 内：
   - 逐条 `SELECT * FROM events WHERE fp=? AND id=?`；缺失 → `ARCHIVE_EVENT_MISSING`；
   - `at` 非有限数字 → `EVENT_AT_INVALID`（stage=event）；
   - `resolveEventHash(ev)` 不一致 → `ARCHIVE_HASH_MISMATCH`（stage=event）；
   - `canonicalJson` 失败 → `ARCHIVE_EVENT_INVALID`；
   - 预查 `archive_items WHERE event_id=? AND active=1 AND archive_name<>?` → `ARCHIVE_EVENT_CLAIMED`（`info.eventId`）；
   - 写 `from_at=min(at)`、`to_at=max(at)`；
   - `archive_items.event_hash` 用解析后的真实 hash。
3. failed 行存在时忽略显式 `name`，新 attempt 用 `rows.length+1`。
4. `rollbackOutcome` 改为设计语义：
   - ROLLBACK 成功 → `{ok:true, clean:false}`；
   - `no transaction is active` → `{ok:false, clean:true}`；
   - 其它 → `{ok:false, clean:false}`。
5. `commitOrUnknownDetailed`：
   - 只有 `!rb.ok && !rb.clean` 才 poison + `close()`；
   - 成功回滚不 poison，始终 `reconcileArchive`；
   - 返回/异常带 `rolledBack`、`poisoned`。
6. `archivePrepare` catch 对未映射错误包 `ARCHIVE_TX_FAILED(stage, causeCode, errcode, cause)`；KernelError 原样抛。

### 3.2 `whale/tools/lib/sqlite/init.mjs`

- `assertArchiveIdIndexShape` 增加 `archive_id IS NOT NULL` 文本检查。
- 已有错误索引：确定性抛 `ARCHIVE_ID_INDEX_CONFLICT`，不再 DROP/重建。
- 新增 `assertArchiveIdIndexBehavior(db)`：
  - `SAVEPOINT` 内插入 prepared #1；
  - 同 `(fp, archive_id)` 的 prepared #2 必须被 UNIQUE 拒绝；
  - 同 `(fp, archive_id)` 的 failed #3 必须成功；
  - 再 prepared #4 必须被拒绝；
  - 任一不符 → `ARCHIVE_ID_INDEX_CONFLICT`；
  - `ROLLBACK TO` + `RELEASE`，零残留。
  - 每次 `migrateArchiveId` 都执行，防止“文本正确、行为错误”的索引。

### 3.3 测试 `whale/tests/archive-a.test.mjs` / `archive-a-child.mjs`

- `seed` 用 `eventHash` 生成合法 hash；这是测试自身原先就与契约不符的地方。
- A-3 增加 `from_at/to_at` 与每条 item 的真实 `event_hash` 断言。
- 新增 A-3b：坏 hash → `ARCHIVE_HASH_MISMATCH`；坏 at → `EVENT_AT_INVALID`；均零写入。
- A-5 增加 `ARCHIVE_EVENT_CLAIMED`。
- A-14 增加两个 failed → 第三次 attempt=3；显式 name 让位。
- A-16b 成功 ROLLBACK + absent 断言 `poisoned:false`，并证明连接仍可 `tx`；A-16c 脏回滚断言连接 poison。
- A-19 改为旧错误索引打开即 `KERNEL_INIT_FAILED` + `causeCode=ARCHIVE_ID_INDEX_CONFLICT`。
- 新增 A-20：索引文本正确但 `AND 1=0`，行为探针拒绝。

---

## 4. 验证

### 4.1 A 测试

```text
cd C:\Users\123\Documents\deepseek-harness\default-workspace\momobit-repo\whale
C:\Users\123\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe --test tests/archive-a.test.mjs
```

结果：**21/21，fail 0，duration ≈ 3.1s**（exit 0）。

### 4.2 回归

以下全部 `exit 0`：

- `tests/kernel-sqlite.test.mjs`
- `tests/kernel-init-contract.test.mjs`
- `tests/storage-contract.test.mjs`
- `tests/kernel-atomic-parity.test.mjs`
- `tests/kernel-s1-acceptance.test.mjs`
- `tests/kernel-s1-legacy-parity.test.mjs`
- `tests/memory-phase1.test.mjs`
- `tests/memory-phase11.test.mjs`（11/11）
- `tests/sqlite-migrate.test.mjs`
- `tests/sqlite-adapter.test.mjs`

### 4.3 关键探针复验

- `from_at=1700000000000`、`to_at=1700000000001`，items hash 与 `resolveEventHash` 一致。
- 坏 hash → `ARCHIVE_HASH_MISMATCH`；坏 at → `EVENT_AT_INVALID`。
- 第二归档 claim 同一 event → `ARCHIVE_EVENT_CLAIMED`。
- failed 重试 → 新 attempt，旧 failed 行/items 保留。
- 旧错误索引 → `KERNEL_INIT_FAILED` / `stage=migration` / `causeCode=ARCHIVE_ID_INDEX_CONFLICT`。
- `AND 1=0` 索引 → 行为探针拒绝。

---

## 5. 残余风险（未在本次修复）

这些不改变“P1 已修”的结论，但必须在独立审查/后续阶段记录：

1. **A-6 并发测试仍弱**：只断言 6 行 + items 总数 12，没有 barrier，也没有断言每个归档的 `event_id` 集合；串行/错配实现仍可能通过。
2. **A-9 仍只 1 轮、只测 COMMIT 后 kill**：没有设计要求的 3 轮，也没有 COMMIT 前 kill。
3. **A-13 局部自相矛盾**：测试标题说 JSON 没有 `archiveRead`，但仍有 `typeof jk.archiveRead === 'function'` 断言；这是对 `createJsonKernel` legacy 方法的断言，不是 `store.events` 的断言，但文字会误导审查。
4. **`archiveRead` 对 A 相对 path 仍 ENOENT**：设计归 B 的 `archivePathFor`；A 只提供 `archiveInspect` 绝对路径。
5. **`archiveInspect` 是公共 API 变更**：StoragePort/JsonStorage/Kernel 都加了方法，需用户明确接受；设计 A-05 已标注“待批准”。
6. **`project()` 无 deadline、初始化失败句柄泄漏、非 ASCII 路径 adapter 测试**：既有 R5/R6 遗留，不在 A 范围。
7. **本轮不是独立双审**：`62a53dc` 由 lead 直接修改，必须由两个独立 Agent 在固定 SHA 上审查；在此之前不能称“A 代码通过”。

---

## 6. 建议 ChatGPT 重点审查

1. `archivePrepare` 的事件校验/claim 预查是否覆盖所有“错 hash、坏 at、已 claim”路径，是否有 TOCTOU 或与 `active` 部分索引不一致。
2. `rollbackOutcome` + `commitOrUnknownDetailed` 的 clean/poison/rolledBack 语义是否与设计 §5.1、TA-TXN-2/3/4 完全一致；是否存在“回滚成功但连接实际不可用”的漏判。
3. `assertArchiveIdIndexBehavior` 的 SAVEPOINT 探针是否会污染真实数据、是否会在并发迁移下误判、是否对旧库 NOT NULL 列/触发器敏感。
4. 迁移拒绝旧错误索引是否应提供运维修复路径；当前选择“确定性失败”是否符合项目预期。
5. A-6/A-9/A-13 的测试强度是否足以作为 A 阶段证据；若不足，应补到能打红错误实现再验收。
6. `archiveInspect` 公共 API 变更是否批准；JSON 侧是否应明确不允许 `archiveRead`。

---

## 7. 当前状态

- HEAD：`62a53dc8d218af64e0c2d149c0d311c19d54fb91`（父 `ce1e775`）。
- 变更：4 文件，+182/−37；工作区干净。
- 未 merge main；未 push 生产；未改 `repairArchives`；未实现 B/C/D；未恢复桃桃。
- 下一步：本报告提交 + push；对 `62a53dc` 建两个独立 worktree 做架构/测试双审；双审通过后再交用户/ChatGPT 验收。
