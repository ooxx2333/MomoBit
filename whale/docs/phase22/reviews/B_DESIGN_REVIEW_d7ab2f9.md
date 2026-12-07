# B 阶段归档文件设计双审汇总（固定 SHA d7ab2f9）

- 审查对象：`whale/docs/phase22/B_ARCHIVE_FILES_PLAN.md`，commit `d7ab2f94adcce49e720aeb42c2bf62864081b7c0`（1037 行，docs-only）。
- 代码基线：A 验收版本 `274ebd32cc4a6abde86059de0ec2a242ef2a75f0`。
- 审查方式：`arch-b-design` 与 `test-b-design` 两个独立子 Agent，各自 detached worktree、只读；主协调 Agent 另对关键代码行做了抽查。
- 结论：**B 设计暂不批准进入实现，先修订设计并重新双审。B 代码未启动。**

---

## 一、总结论

| 审查者 | 结论 | 主要理由 |
|---|---|---|
| 架构审查 | CONDITIONAL | 主干方向正确；但 `prepared` 对确定性失败没有出口（P0），COMMIT 未知复用旧对账会假成功（P1），legacy 双轨与 A/C/D 边界冲突（P1），锁内 fsync 预算未定（P1）。 |
| 测试审查 | BLOCK | §10 测试矩阵尚不可执行，存在 TB-20 与 `prepared digest=NULL` 的硬矛盾；源失败/T2 原子性、legacy 双轨、同内容不同 archive_id、真实崩溃 hook 等关键场景缺失；现有 `sqlite-adapter` 在非 ASCII 路径下回归基线本身失败。 |
| 主协调合并 | **不批准实现；需设计修订** | 架构的 P0-1、P1-1 是设计层缺口；测试侧的 TB-20 矛盾与关键矩阵缺口必须先修；另有 `archiveWrite` 重写的 claim/索引/门控/崩溃窗口问题。 |

B 的状态机方向（单写锁、先发布文件后记账、`link` no-clobber、repair 不误删）可以保留，但还不能作为实现合同。

---

## 二、阻断项（P0）

### B-P0-1 `prepared` 对“确定性失败”没有出口，会永久占用 claim

- 设计位置：`B_ARCHIVE_FILES_PLAN.md:305` 只允许 C10 源 hash 变化置 `failed`；`:163-168` B 拒绝保留名/尾点空格；`:144` 新路径长度 <240；`:335-367` 目标存在/临时失败/发布失败都不迁移状态。
- 代码事实：A 的 `archive_prepare` 指纹恢复按 `ids_digest + expected_count` 命中未失败行并复用同一 `archive_id`（`sqlite-kernel.mjs:423-451`）；`archive_items` 的 claim 部分唯一索引让事件保持 `active=1`（`schema.sql:150`）。
- 失败场景：A 已提交 `prepared`，B 因目标存在（外部残留/占位）、保留名、超长名、发布失败等拒绝；行仍 `prepared`、items 仍 `active=1`；A 下一次 prepare 又被指纹路由回同一行，B 再次拒绝。repair 按设计不碰 `prepared`，没有代码路径收敛，只能手工改库。
- 影响：该批事件永久不可再归档，热区持续增长；属于不可恢复状态。
- 修复方向（需裁决，任选或组合）：
  1. 为 B 的确定性非源失败定义显式出口：`status='failed'` + `archive_items.active=0`，错误写 `error`/`info`，让 A 的重试生成新 name/path；
  2. 对“目标被不兼容文件占据”做隔离后重试（rename 到 `.partial.*` + 报告），而不是只报 conflict；
  3. A 侧前移保留名/长度校验作为第二道防线，但不能替代 B 对历史行的出口；
  4. 补 `TARGET_EXISTS → failed → 重试成功`、`CON/超长名 → failed → 重试成功`、大小写反序测试。

### B-P0-2 测试合同自相矛盾：TB-20 期望 `prepared` 可读 digest/missing

- 设计不变式：`:280` 明确 `file_written` 之前 `digest` 必须 NULL；`:293` C3 要求 `prepared` 无 digest；`:790` `archiveRead` 对 `digest==null` 返回 `ARCHIVE_NOT_READY`。
- 测试矩阵：`:979` TB-20 对 `prepared` 期望 `archiveRead` 仍报 digest/missing。
- 影响：正确实现会挂测试；为了让 TB-20 通过而给 `prepared` 写 digest，则破坏 C/D 的不变式。
- 修复：TB-20 改为断言 `ARCHIVE_NOT_READY`，另断言行 `digest IS NULL`；同步修改 A-18 的旧 `ENOENT` 预期，并在“允许修改的既有测试”清单中写明。

---

## 三、P1 阻断项

### B-P1-1 COMMIT 未知复用 `commitOrUnknownDetailed` 会假报成功

- 设计位置：`:329` 第 13 步调用 `commitOrUnknownDetailed('archive-file', archiveId)`；`:352-364` 自己又规定只有 `status ∈ {file_written,indexed,completed}` 且 digest 一致才算成功，`prepared` 应走 T3。
- 代码事实：`reconcileArchive` 只检查 `status <> 'failed'` + `expected_count` + `ids_digest`（`sqlite-kernel.mjs:187-188`），`prepared` 行天然满足；`commitOrUnknownDetailed` 把 `committed` 一律当成功返回（`:206-208`）。
- 失败场景：T1 发布文件并 UPDATE 后 COMMIT 结果未知 → ROLLBACK 成功，行回到 `prepared`；只读对账返回 `committed`；B 返回成功，实际 DB 仍是 `prepared`、digest NULL，C 不会接手。
- 修复：新增 archive-file 专用 `reconcileArchiveFile(archiveId, intendedDigest)`，只有 `status ∈ {file_written,indexed,completed}` 且 `row.digest === intendedDigest` 才判 committed；`prepared` 走 T3 重做条件 UPDATE；不得复用 prepare 语义。

### B-P1-2 legacy `archiveWrite` 的幂等判据与旧文件字节格式不一致

- 设计位置：`:447-461` 要求 `row.digest === newDigest` 才幂等；`:475-498` legacy payload 不要求 version/形状，但仍比较字节 digest。
- 代码事实：旧 `archiveWrite` 写的是 `JSON.stringify(payload)+'\n'` 原样字节（`sqlite-kernel.mjs:363`），没有 `version`、没有排序/投影；B 的 `intendedDigest` 来自新编码，两者字节必不同。
- 影响：TB-34 的“同上 payload 幂等”无法成立；调用方收到 `ARCHIVE_NAME_TAKEN` 后换名，产生重复归档，反而违背 TA-9。
- 修复：legacy 已有行改“内容等价”判据（count + `idsDigest` + 逐条 `eventHash`，或对 legacy 用旧 wire 重新计算 digest）；文档区分 `legacyWire`/`newWire`，TB-34 同步改写。

### B-P1-3 legacy 双轨 repair 代 C/D，与 A 阶段边界冲突

- 设计位置：`:761-774` legacy `prepared+file→completed`、`file_written→completed`、`indexed→completed`；`:809-816` 自述双轨。
- 冲突证据：`A_ARCHIVE_STATE_MACHINE_PLAN.md:496` 明确 “legacy 不进入 B/C/D”；`:444-450` legacy 冻结；`ADAPTER.md:81`/`:85-89` 与现有 adapter 测试要求 repair 校验失败置 failed。
- 影响：B 的 repair 会删热区（D 的不可逆动作），越过 A 验收冻结边界；若 legacy verifier 用错，要么全部 conflict，要么误删不可恢复。
- 修复建议：B 对所有行一律只到 `file_written`；legacy 的 `indexed→completed` 留给 D/维护任务，B 只报告。若坚持双轨，必须由 C/D 负责人书面同意，并写死 `store.verifyArchive` verifier 与“删热区前强校验”。

### B-P1-4 写锁横跨 fsync，TB-13 “两个都成功”不自洽

- 设计位置：`:333` 整个读源/编码/临时写/fsync/link/验证/UPDATE 都在同一 `BEGIN IMMEDIATE`；`:970` TB-13 期望两个并发同 id 调用都成功。
- 代码事实：`begin()` 的 `OP_DEADLINE_MS=4096`；慢 fsync/大 payload/杀软会让第二个进程在 `begin` 处 `MEMORY_DB_BUSY`，与 TB-13 矛盾；同库无关写者也会被拖到 4s。
- 修复：把“读源/编码/临时写/fsync”移到写锁之前（锁内只做预检+link+重读+UPDATE+COMMIT）；或给 archive-file 单独 deadline 并补慢 fsync 注入与上限断言。

### B-P1-5 `archiveWrite` 重写会继续泄漏 claim、抢旧索引（主协调抽查）

- 代码事实：旧 `archiveWrite` 插入 `archive_items(active=1)` 后直接 completed，从不置 0（`sqlite-kernel.mjs:360-368`）；B 设计 `:301-303` 仍保留该写法。
- 影响：completed legacy 归档永久占用 `ux_archive_items_claim`，后续 A prepare 同事件报 `ARCHIVE_EVENT_CLAIMED`；`INSERT OR REPLACE archive_events` 会把旧 completed 行的 `archive_name` 改成新归档，旧文件仍在但索引归属被改。
- 修复：legacy 完成前 `UPDATE archive_items SET active=0 WHERE archive_name=?`；`archive_events` 改普通 INSERT/冲突报错；不要用 REPLACE 抢旧索引。

### B-P1-6 legacy `archiveWrite` 的硬崩溃孤儿没有恢复路径

- 设计事实：`archiveWrite` 在 T1 内发布文件；若进程在 COMMIT 前 hard kill，会留下“无 DB 行”的最终文件；`repairArchives` 只按行工作，无法发现；下一次同名不同内容永久 `ARCHIVE_FILE_TARGET_EXISTS`。
- 修复：为 legacy 写路径增加“发布后、COMMIT 前”崩溃测试与清理/收养协议；或在 B 中明确 legacy 写路径不接受 hard-crash 恢复，并给调用方失败指引。不能只写“DB 写入失败可删除”。

### B-P1-7 `archiveWrite` 未显式获取 gate

- A 的写路径都 `gate.acquire`；设计 `:301-303` 只写 `BEGIN IMMEDIATE`。同连接并发会变成 `SQLITE_ERROR` 而不是门控错误；实现应保留 gate，并补测试。

### B-P1-8 现有 `sqlite-adapter` 在非 ASCII 路径下回归基线失败

- 测试审查实测：在 `C:\Users\123\Desktop\哔鱼\review-b-test-d7ab2f9\whale` 直接运行 `sqlite-adapter.test.mjs` 退出码 1，N/X/AF/AG 四项失败；`sqlite-adapter.test.mjs:18` 用 `new URL(import.meta.url).pathname` 未解码，`:507` 再 `pathToFileURL` 双重编码为 `%25E5...`。
- 影响：B §7.6 计划修改该文件的 I/P，但当前基线在这个 worktree 跑不起来；B 新测试若复用 `file://` 也会踩坑。
- 修复：改用 `fileURLToPath(import.meta.url)`，加中文/空格 dbDir 用例；这是 B 测试的前置。

---

## 四、测试矩阵审查结论（摘要）

- §10 目前是自然语言矩阵，**没有可执行的 B 测试文件/子进程 hook/barrier/fixture builder**；设计阶段可以没有实现，但作为验收合同必须可执行化，且每个 TB 要有精确断言。
- 关键缺失：`SOURCE_MISSING`/`COUNT_MISMATCH`、T2 原子性、legacy 双轨（prepared 无文件/推进 completed）、同内容不同 `archive_id` 同目标、fallback 发布路径、`archiveWriteFile` 外部锁、A 行旧根合法文件不得收养、`archiveRead(prepared)`、`meta/inspect` 新字段、indexed/completed 幂等、report 分桶。
- 假阳性高风险：TB-02 只比 mtime（应 mtimeNs+inode+字节）；TB-06..TB-11 无 ready/退出码/信号断言；TB-12 允许 fake；TB-19 手工“合法文件”与实现共用 verifier 假设；TB-25 “四个点”与六 TB 不对应；TB-20 与 digest NULL 矛盾；TB-29 只测 legacy `archiveWrite` 不测 `archiveWriteFile`。
- 测试矩阵必须在实现前改写为可执行清单；B 实现验收时必须实际跑出输出，不能用“设计写了 TB”代替。

---

## 五、建议裁决（交用户/ChatGPT）

1. **prepared 失败出口**：是否批准“确定性非源失败 → `failed` + `active=0`，A 重试生成新 name/path”？这是解决 B-P0-1 的首选；备选是隔离后重试 + A 前移校验。
2. **COMMIT 未知对账**：批准新增 `reconcileArchiveFile`，禁止 `commitOrUnknownDetailed` 复用；B-P1-1。
3. **legacy 幂等**：批准 legacy 内容等价判据（count+idsDigest+逐条 hash）或旧 wire digest；B-P1-2。
4. **legacy repair 边界**：是否接受 B 对所有行只到 `file_written`（推荐，保持 C/D 冻结）；若接受双轨，需 C/D 负责人书面同意并写死 verifier。
5. **写锁预算**：批准“编码/fsync 移出写锁”或给 archive-file 单独 deadline + 慢 fsync 注入。
6. **`archiveWrite` 修正**：批准 active=0、普通 INSERT archive_events、显式 gate、legacy 硬崩溃协议。
7. **测试矩阵**：按本报告与两份独立报告重写 §10；B 实现必须新增 `archive-b.test.mjs`/子进程 helper，并修 `sqlite-adapter` 的 `fileURLToPath` 后再跑回归。

在 1–4 裁决完成前，不建议开始 B 代码实现。

---

## 六、附：证据边界

- 架构审查对代码事实逐条核对了 `sqlite-kernel.mjs`、`init.mjs`、`store.mjs`、`hash.mjs`、`schema.sql`、A/内核/Adapter 测试，并用系统临时目录跑了 hash、路径、reconcile、rename、大小写、缺列探针；未运行项目测试（其会话无 node，后用 Electron Node 跑探针）。
- 测试审查实际运行了 `archive-a.test.mjs`（30/30，exit 0）、`kernel-init-contract.test.mjs`（11/11，exit 0），并复现了 `sqlite-adapter` 非 ASCII 路径失败；`archive-b.test.mjs` 在 d7ab2f9 不存在，未运行。
- 主协调抽查了 `sqlite-kernel.mjs:187-188`、`:196-213`、B 设计 `:298-303` 与 `:305`，确认 reconcile 谓词与“只 C10 置 failed”的文本；其余行号来自两份独立报告。
