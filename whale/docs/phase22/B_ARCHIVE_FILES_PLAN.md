# B 阶段设计（v3.1）：归档文件落地状态机（prepared → file_written）

- 阶段：A 之后、C/D 之前的 B 阶段**设计**；本轮只改文档，不实现代码。
- 仓库：`C:\Users\123\Documents\deepseek-harness\default-workspace\momobit-repo`
- 分支：`impl/archive-state-machine-a`
- 本轮基线：`ac15dd01afdd50242aaf3d906b36d7e061a511eb`（`docs(phase22): revise A snapshot design per ChatGPT rulings`，A 快照设计已按裁决修订），工作区干净。
- A 代码固定证据：`274ebd32cc4a6abde86059de0ec2a242ef2a75f0`；A 设计：`2061fe45d68c46b9aca086ab48c735cb94647050`；A 测试：`45b1a22e2395f49e50122b791f780656f03dd684`；A 验收记录：`e29d64d72161a1eb8d904e750bcedc9690fbeb7e`。
- A 快照设计：`whale/docs/phase22/A_ARCHIVE_SNAPSHOT_PLAN.md`，提交 `ac15dd0`；它是本设计对“文件内容从哪来”的权威前置，但**尚未**进入 A 代码 `274ebd3`。
- B v3 旧基线：`fc0e4ec258787691c8650baeb1d2eb3ac13eb21e`；B v2 基线：`109719bae97cca8f82f86f581f21aa237c64b9d5`；双审汇总：`whale/docs/phase22/reviews/B_DESIGN_REVIEW_109719b.md`。
- 本文代码行号以 `ac15dd0` 工作树为准；A 快照行号以 `A_ARCHIVE_SNAPSHOT_PLAN.md` 为准。若后续提交改动行号，以代码语义为准。

> 本文不授权 B 阶段代码，也不表示设计已经通过。它把文件层、状态转换、失败出口、修复边界、deadline 和测试合同写到可被架构审查者逐条挑错的程度。

## 0. 文档定位与证据边界

### 0.1 这份文档回答什么

**A 已把“要归档哪些事件”持久化成 `prepared`（并在 A 快照设计中冻结了 payload 快照）之后，B 如何把这份意图安全地变成磁盘文件，并只把数据库推进到 `file_written`；崩溃、重试、并发、同名复用、确定性失败、COMMIT 未知分别如何处理。**

不回答：C 如何建 `archive_events`/`indexed`，D 如何删热区/`completed`，A 如何实现快照。它们只作为依赖或边界出现。

### 0.2 三类事实必须分开

| 类别 | 含义 | 标记 |
| --- | --- | --- |
| A 已证明 | A 的验收记录与 `274ebd3` 测试覆盖；B 只能依赖 | A 已证明 |
| A 设计、尚未实现 | `4a61f70` 的 A 快照设计；B 设计可以依赖其契约，但 B 代码启动前必须先落地 | A-设计 |
| B 要新增 | 文件发布、路径、失败、重试、repair、测试合同 | B 新增 |
| 仍属 C/D | `archive_events`、`indexed`、删热区、`completed` | C/D |

A 的验收通过不等于 B 的设计正确；“测试全绿”也不能证明 COMMIT 未知/崩溃语义正确。

### 0.3 关键决定摘要

1. **A-05 `archiveRead` 完全保留**：仍读最终文件、验 digest、返回 payload；B 不改其契约，不把 `prepared` 改成 `ARCHIVE_NOT_READY`。
2. **新增 A 的 `archiveReadFile`**：只读 `archive_snapshots`，不读当前 `events`；B 只能用这个 API 构建 wire。
3. **B 只推进 A 行**（`archive_id IS NOT NULL`）；legacy 行（`archive_id IS NULL`）只读兼容，repair 不推进、不完成、不删热区。
4. **legacy `archiveWrite` 恢复原生命周期**：不写 `archive_events`、不删 `events`、不进入 A/B 状态机；新调用仍到 legacy `completed` 并返回 `{file,digest,count}`，旧 `completed` 幂等返回。
5. **同一 `archive_id` 的 final 无论完整、部分、损坏、foreign，都不得被并发重试直接标 failed**；失败只给“不同 owner 且本行无 final”或确定不可恢复。
6. **`prepared → failed` 与 `archive_items.active=0` 同一事务**；`markPreparedFailed` 以 archive_id 归属和“本行是否已有 final”为硬条件。
7. **wire 显式 producer/wire 标识**；不得用 `version` 猜 new/legacy。
8. **repair 先做全局路径归属检查**：跨 fp、跨根、大小写归一化扫描全表，禁止同一文件被两个 archive_id 收养。
9. **SQLite 与文件系统使用独立 deadline**；没有单一 30s 总预算，慢 fsync/verify 不拖垮无关 DB 写者。
10. **temp 名包含 archive_id 与 attempt**；repair 默认不删任何 temp，只报告；清理是独立、显式、按年龄的操作。
11. **文件发布只保留 hardlink no-clobber 主路径**；不假设 Windows `rename` 覆盖原子且安全；不做 rename 覆盖，也**不再**用 `O_EXCL` 直接写 final。`ENOTSUP/EMLINK/EOPNOTSUPP` 一律 fail closed：`ARCHIVE_FILE_PUBLISH_UNSUPPORTED`，保持 prepared，不创建 final、不产生 partial。
12. **文件一旦成为 A 行的 final，不因 DB/校验失败而删除**；删除只允许 temp，或 legacy 本次调用创建、无 DB row、且同一调用内可证明归属的文件。
13. **B 新增 `archive_file_intents` 表**（唯一键 `(fp, path_key)`）做同 target 的跨进程短事务互斥与活跃写者识别；不新增 `archives` 列/唯一索引；路径唯一性仍由路径分配、全表预检、hardlink no-clobber 三层兜底。
14. **prepared 僵尸唯一受控出口是 `archiveAbandonPrepared`**；`repairArchives` 不得删除 prepared 无文件行，也不得把 prepared/file_written/indexed 笼统标 failed。
15. **测试必须真实触发 `archiveWriteFile` 内部的 COMMIT UNKNOWN 对账**；禁止父进程手工调 `reconcileArchiveFile` 代替；文件系统故障注入必须走 `createSqliteKernel(opts).testHooks` 契约。
16. **BWire 头含 `archiveId`、`fp`**；跨 fp 崩溃后的最终归属由 header + DB row 双重判定，任一不符即 foreign/冲突，不收养。

### 0.4 v3 → v3.1 的实质变化

| 主题 | v3 | v3.1 |
| --- | --- | --- |
| 无 hardlink 的 Windows/网络盘 | 退化为 `O_EXCL` 直接写 final，可能留 partial | **fail closed**；不创建 final、不产生 partial；`ARCHIVE_FILE_PUBLISH_UNSUPPORTED` |
| prepared 僵尸 | 只报冲突，无出口 | `archiveAbandonPrepared` 唯一受控出口；前置、事务、COMMIT 未知写死 |
| 同 id 有 final 仍可 failed | 二维表仍允许部分 failed | 同 id 任意路径任意 fp 有 final 一律禁止 failed；显式白名单 |
| 失败表 | 只按 owner 分四行 | 增加 fp、legacy 无 row、文件六态的完整决策表 |
| wire | producer/wire + version | 再加 `archiveId`/`fp`/`name`；digest 覆盖完整 header；旧 golden 不兼容 |
| 跨进程互斥 | 没有文件锁，只靠 gate/no-clobber | `archive_file_intents` 短事务表；stale 接管；活跃 `ARCHIVE_FILE_WRITER_ACTIVE` |
| deadline | FS/DB 独立 | 阶段 C 拆成 C1/C2/C3/C4；publish/verify 绝不放进 `BEGIN IMMEDIATE` |
| legacy `archiveWrite` | 只到 file_written，破坏旧调用方 | 恢复旧 completed 生命周期与 `{file,digest}` 返回；只修 no-clobber/内容等价/必要路径兼容 |
| 测试 | fallback partial、父子手工 reconcile | fail-closed、真实 COMMIT 四态、intent、abandon；每个 TB 固定字段 |

## 1. 背景、范围与非目标

### 1.1 A 已经做到哪里

A 的 `archivePrepare`（`whale/tools/lib/storage/sqlite-kernel.mjs:394-537`）在 `BEGIN IMMEDIATE` 内完成 ids/archiveId/事件/claim 校验、生成 `archive_id`、写 `archives(prepared)` 与 `archive_items(active=1)`，并用 `commitOrUnknownDetailed('prepare', aid)` 处理 COMMIT 未知（`:517`）。A 的验收只到 `prepared`，没有文件。

A 快照设计（`A_ARCHIVE_SNAPSHOT_PLAN.md:35`、`:45`、`:583-613`）新增：

- `archive_snapshots` 表，一个归档一行 `payload BLOB`，与 `archivePrepare` **同一事务**插入；
- 不可变/禁 REPLACE 触发器；
- `archiveReadFile({archiveId})`：只读快照，不读 `events`，返回 `events[] + payloadDigest/idsDigest/expectedCount/status`；以 A 设计 §8.2 的最终签名为准；
- A-05 `archiveRead` 完全不变；
- `archivePrepare` recovered 路径校验快照；旧 prepared 的回填只由 A 迁移完成；B 不从 events 或 final 回填。

**B 的实现前置**：A 快照代码（表、`archiveReadFile`、prepare 插入）必须先落地；在 `274ebd3` 上 B 只能读到 `archive_items.event_hash`，没有 payload，不能实现本设计。B 设计可以依赖 A-设计契约，但 B 代码/测试不得假设“当前 `274ebd3` 已有快照”。

### 1.2 B 的唯一职责

新增 `archiveWriteFile(archiveId, opts)`：

- 按 `archive_id` 定位唯一非 failed A 行；没有行 `ARCHIVE_NOT_FOUND`，多条非 failed `ARCHIVE_FILE_ID_AMBIGUOUS`，只有 failed `ARCHIVE_FILE_FAILED`；
- 只接受 `status='prepared'` 推进；`file_written/indexed/completed` 只读幂等；
- 在短事务中获取 `archive_file_intents` 的 `(fp, path_key)` 租约；拿不到且非 stale → `ARCHIVE_FILE_WRITER_ACTIVE`；
- 通过 `archiveReadFile` 读取快照，校验清单；**不读当前 `events` 构建 wire**；
- 生成带显式 producer/header 的 B wire，发布到新根；无安全 hardlink 时 fail closed，不写 final；
- 重读/验证文件；
- 条件 `UPDATE ... WHERE status='prepared'` 推进 `file_written`，写 digest/count；
- 处理已存在文件、部分文件、损坏文件、重复调用、并发、COMMIT 未知；
- 确定性失败时同一事务 `failed + active=0`，但必须通过 §3.6 的显式白名单与“同 id 任意路径无 final、无活跃写者”校验。

新增 `archiveAbandonPrepared({archiveId|archiveName, reason})`（B 运维/管理 API，名称可调整）：prepared 僵尸的唯一受控出口；不自动调用，不用于暂时性错误；事务与前置见 §3.10。

B **不**写 `archive_events`、不删 `events`、不写 `indexed_count`、不置 `indexed/completed`；正常 file_written 保持 `archive_items.active=1`；不把 legacy 行拉进 A/B 状态机。

### 1.3 非目标

| 非目标 | 归属 |
| --- | --- |
| 快照表/`archiveReadFile`/`archivePrepare` 快照插入 | A（前置） |
| `archive_events` 插入、FTS、`indexed` | C |
| 删除热区、完成后 `active=0`、`completed` | D |
| 旧文件迁移、旧根退役、`migrate.mjs` 默认值 | P3/独立工单 |
| 多账号/多 fp 归档隔离策略 | 独立评估 |
| 压缩、加密、保留期、内容裁剪 | 独立需求 |
| 把 B 接入 port/调度器/生产启动 | C/D 或集成阶段 |
| 修改 A 的 `archiveRead`/C/D、既有 `archives/items/events` 表 | 本设计明确不碰 |
| B 自己的 `archive_file_intents` 表 | B 实现时新增；见 §2.6/§9.1 |

### 1.4 A 现状与 B 必须解决的真实不一致

| 编号 | 现象 | 代码/设计事实 | B v3 处理 |
| --- | --- | --- | --- |
| I-1 | B v2 从 `events` 重建 payload | `B v2:253` 读 events、`:274` 构建；A 快照设计 `:35/:45` 明确 B 只读快照 | B 改调 `archiveReadFile`；普通路径禁用 `FROM events` |
| I-2 | B v2 改 `archiveRead` 为 `ARCHIVE_NOT_READY` | A-05 `archiveRead` 读文件/验 digest（`sqlite-kernel.mjs:582-593`） | 保留 `archiveRead`；新增 `archiveReadFile` |
| I-3 | v2/v3 legacy `archiveWrite` 被改成只到 `file_written`，破坏旧调用方 | `sqlite-kernel.mjs:369-391` 旧生命周期是 prepared→file_written→indexed→completed，返回 `{file,digest,count}`；旧调用方依赖 completed | v3.1 恢复旧生命周期与返回；只修 no-clobber/内容等价/路径兼容；不新增 C/D 职责 |
| I-4 | wire 用 `version` 判别 | v2:453 与 4.3 的 `version:1` 可同时被解释为 legacy/new | 显式 `producer/wire`；`version` 不作判别 |
| I-5 | repair 跨 fp 同 path 可重复收养 | v2 T3 前只查当前 row；`store.mjs:531-584` 未全表查 | repair 先全局 `assertNoForeignTarget` |
| I-6 | 单 30000ms 与阶段上限矛盾 | v2:604-619 阶段和约 75s | FS/DB 独立预算；无单一总预算 |
| I-7 | temp 名无 archive_id/attempt | v2:513 `.<finalBase>.tmp.<pid>.<nonce>` | temp 名含 `a<archive_id8>.t<attempt>`；repair 报告不删 |
| I-8 | 同 id final 不同内容被判 failed | v2:441、6.2/7.2 与 3.5 冲突 | 二维表：同 id 任何 final 不 failed |
| I-9 | A 行“孤儿文件无 DB 行”不可达 | A 行 `archives.path` 本身就是目标；删行会 `ARCHIVE_NOT_FOUND` | A 行不再有 ORPHAN；ORPHAN 只属 legacy 无 row |
| I-10 | 旧 `archiveWrite` 先 `writeFileSync` 覆盖最终文件 | `sqlite-kernel.mjs:362-364` 无条件写、`:367` 才 `BEGIN` | legacy 也改 no-clobber；不覆盖 |
| I-11 | `archiveWrite` 用 `sha256(JSON.stringify(ev))` 而非 `eventHash` | `:375`；store `hash.mjs:74-87/103-114` | 新 legacy 用 `eventHash`；旧文件内容等价比较 |
| I-12 | `INSERT OR REPLACE archive_events` 抢归属、`active` 泄漏 | `:377-380`；v2 未真正移除 C/D 职责 | legacy 新写不碰 `archive_events`；`archive_items` 普通 INSERT；旧 completed 幂等释放 active |
| I-13 | Windows/网络盘无 hardlink 时 v3 用 `O_EXCL` 直接写 final，崩溃会留 partial | §5.2 v3 fallback；`O_EXCL` 只能保证“创建时不覆盖”，不能保证“写完才可见” | v3.1 删除 fallback；无 hardlink 即 fail closed `PUBLISH_UNSUPPORTED`，不创建 final |
| I-14 | 没有跨进程写者互斥，“同 id 多 attempt”只靠 gate 猜 | §8.4 v3 写“不使用文件锁”，无法证明“无活跃写入者” | 新增 `archive_file_intents` 短事务租约；abandon/repair 以 intent 判定活跃写者 |
| I-15 | prepared 僵尸没有受控出口，repair 仍可能笼统 failed | v3 §7.2 只报 conflict；A 契约要求唯一 abandon | `archiveAbandonPrepared` 唯一出口；repair 不删 prepared、不笼统 failed |

## 2. 权威路径协议

### 2.1 两个根与 path 形态

| 概念 | 值 | 权限 |
| --- | --- | --- |
| 新根 `newRoot` | `<dbDir>/archive/`（`init.mjs:104-106` `archiveRootFor`） | B 唯一允许写文件 |
| 旧根 `oldRoot` | `<dbDir>/archives/`（`sqlite-kernel.mjs:98-99` 当前创建） | 旧文件只读；不写、不删、不迁移 |
| A 相对 path | `archives.path` 相对新根；`archiveRelPath` 返回 `name.json`（`init.mjs:115-121`） | A 行只按新根解析 |
| legacy 相对 path | 旧 Adapter/`archiveWrite` 遗留 | 新根优先，旧根只读回退 |
| legacy 绝对 path | 旧内核写入的绝对路径 | 原样只读；不拼根、不写 |

`archiveRelPath` 当前允许大写/点/下划线/连字符，拒绝空、路径分隔符、`..`；B 不修改其返回格式。B 对**已持久化 A path**接受其大小写（不因大写拒绝），对**新生成** legacy name 收紧为小写。

### 2.2 读取解析优先级

| 行类型 | path | 候选 | 缺失/冲突 |
| --- | --- | --- | --- |
| A：`archive_id IS NOT NULL` | 相对 | 仅 `newRoot/path` | `ARCHIVE_FILE_MISSING`；不回落旧根 |
| A | 绝对 | 非法 | `ARCHIVE_FILE_PATH_INVALID`；不读不写 |
| legacy：`archive_id IS NULL` | 相对 | `newRoot/path` 存在则用；否则 `oldRoot/path` | 都缺 `ARCHIVE_FILE_MISSING`；都存在新根优先，`inspect` 报 `legacyShadowed` |
| legacy | 绝对 | 原样 | 缺失 `ARCHIVE_FILE_MISSING`；不拼根 |

“存在”必须是 `lstat` 成功且普通文件；目录、symlink、Windows reparse、设备都不是可读归档。读取时重新 `lstat`，防 TOCTOU。比较身份：`path.resolve`、Windows `toLowerCase()`；拒绝 `\\?\`、`\\.\`、UNC 设备名；不跟随 symlink。

### 2.3 写根与迁移决定

**写新文件只允许新根**：A 行、legacy 新文件、repair 都不写旧根（repair 不创建新文件）。旧根不复制、不 rename、不删除；旧文件原地只读。

`meta()` 在 B 实现时报告 `archiveDir=newRoot`、`legacyArchiveDir=oldRoot`；这是 A 公共 meta 的 breaking change（A-25 断言需 B 实现时更新），B 必须单列兼容说明，不得静默改。

### 2.4 名字、长度、保留名

新 A 名字应满足（B 对已持久化 A path 只拒绝非法/保留/超长，不重新生成）：

- 单段，不含 `/`、`\`、`:`、NUL；
- 不以 `.` 开头，不以 `.`/空格结尾；不是 `.`/`..`；
- 不是 Windows 保留名（大小写不敏感，含带扩展名形式）；
- `newRoot + path` UTF-16 长度 `< 240`；新 legacy name `[a-z0-9._-]`，首字符字母/数字，≤121。

A 侧 `archivePrepare` 目前没有保留名/长度检查（A 已知缺口）。B 对非法 A path 走确定性 `ARCHIVE_FILE_PATH_INVALID`/`ARCHIVE_FILE_NAME_RESERVED`/`ARCHIVE_FILE_PATH_TOO_LONG`，同事务 failed + `active=0`；A 重试生成新 name。A 侧补校验另立工单。

### 2.5 不同 archive_id 指向同一目标文件的防护

B **不新增 `archives` 列/唯一索引**：`ux_archives_fp_path` 已保证同 fp path 唯一；跨 fp 全局索引与 legacy 绝对/旧数据冲突；真正同文件要结合大小写/根/绝对路径，SQLite 索引表达不了。B **新增一张独立的 `archive_file_intents` 表**，只做短事务租约，不改变 archives 语义。

四层防护：

1. **路径分配**：A 的 `newArchiveName`/`takenName`（`sqlite-kernel.mjs:471-473`）；legacy 新 name 也查 `takenName` 且目标不存在。
2. **DB 约束**：`archives.name` PK（`schema.sql:119`）、`ux_archives_fp_path (fp,path)`（`:137`）、`ux_archive_items_claim`（`:150`）；覆盖同 fp、同事件 claim，不覆盖跨 fp。
3. **写事务内全表预检 `assertNoForeignTarget`**：
   - 目标候选：A 行 `[newRoot/path]`；legacy 相对 `[newRoot/path, oldRoot/path]`；绝对 `[path]`；
   - 查询 `archives` 所有行（跨 fp、含 failed），归一化 path 与候选比较；
   - 不同 `ownerKey`（`archive_id ?? name`）且非纯 failed 死行 → `ARCHIVE_FILE_TARGET_OWNED`；
   - 目标文件存在但无任何 row → 仅 legacy 可能；A 行不可能（A 行自身拥有 path）；
   - 预检在阶段 C1/C4 的短事务内完成；发布在 C3 事务外，由 hardlink 兜底竞态。
4. **intent 租约**：见 §2.6；同 `(fp, path_key)` 同时最多一个活跃 writer。

残余风险：两个跨 fp A 行同 path 且预检与发布之间无 DB row 插入；`link` 只让一个成功，另一个 `EEXIST` 走冲突。跨 fp 的 intent 不共享键，所以仍需全表预检；架构裁决见 §11 Q6。

### 2.6 `archive_file_intents`：同 target 的短事务租约

**目的**：证明“当前有没有活跃写入者”。`ConnectionGate` 只在进程内、`BEGIN IMMEDIATE` 只在 DB 写事务内，二者都不能覆盖“temp/publish/verify 在事务外”的窗口。B 需要一张 DB 表作为跨进程、可崩溃恢复的租约；它**不是**文件锁，不覆盖文件内容，只覆盖目标 path。

**归属**：B 新增 schema（B 实现时由 `init.mjs` 的 B migration 建表；A 快照表已由 A 建）。不改 `archives`/`archive_items`/`events`；不改 A 的 `archivePrepare`/`archiveRead`。

```sql
CREATE TABLE IF NOT EXISTS archive_file_intents (
  fp           TEXT NOT NULL,
  path_key     TEXT NOT NULL,          -- resolve + Windows lowercase 后的 newRoot 相对/绝对键
  archive_id   TEXT NOT NULL,
  attempt_id   TEXT NOT NULL,          -- randomBytes(8).hex
  owner_pid    INTEGER NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('acquired','published','t3','abandoning')),
  started_at   INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  PRIMARY KEY (fp, path_key)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS ix_archive_file_intents_archive
  ON archive_file_intents(archive_id, heartbeat_at);
```

- `path_key` **不是**原样 path：由 `resolve(newRoot, path)` + Windows `toLowerCase()` 生成；绝对 legacy path 用原样绝对键；不把旧根和新根混成同键（旧根只读，不获取 intent）。
- 获取（C1，短事务）：`BEGIN IMMEDIATE` → 删除同键且 `heartbeat_at < now - STALE_MS` 的过期行（stale 接管，见下）→ `INSERT` 本 attempt；冲突且未过期 → `ARCHIVE_FILE_WRITER_ACTIVE`。**不覆盖活跃行**。
- 心跳：C2/C3 的 FS 工作期间每 `HEARTBEAT_MS=5000` 用独立短事务更新 `heartbeat_at`；更新失败（busy/IO）→ 本 attempt 放弃发布、删自己的 temp、释放 intent；不得带着过期 intent 继续发布。
- 状态：`acquired`（已拿租约，temp 未发布/正在发布）→ `published`（final 已 no-clobber 创建）→ `t3`（进入 T3 短事务）；T3 提交后删除本行；T3 失败/回滚时保留 `published`/`t3` 行到下一次回收，供 repair 判定“final 已出现但 DB 未提交”。
- stale 阈值：`STALE_MS = 120000`（> FS-total 35s + 最大单阶段 20s，留余量）；**只有 `heartbeat_at` 过期且当前进程能拿到 `BEGIN IMMEDIATE` 才可接管**；接管者必须先 `assertNoForeignTarget`，并只能接管同 `archive_id`/同 `path_key` 的行，不能把别人的 intent 当成自己的 final 所有权。
- 崩溃：进程死亡不会删 intent；`heartbeat_at` 停止，120s 后可被同 target 的下一 attempt 接管；接管前必须重读 DB row（prepared）和 final（若存在走收养，不重写）。若 final 已是同 id 完整等价，直接收养/T3，不需要重写。
- `archiveAbandonPrepared`：同事务检查 `SELECT ... FROM archive_file_intents WHERE archive_id=? OR path_key IN (本 owner 所有路径)`；任何未过期行 → `ARCHIVE_FILE_WRITER_ACTIVE`；过期行可在同一 abandon 事务内删除（或留给下一次 writer 接管），但**不得删 final/temp**。
- repair：不删未过期 intent；过期 intent 只报告 `staleIntent`，不自动清；清理由独立 `archiveCleanupStaleIntents`（§5.7）。
- 失败/退出：C1 之后任何失败都必须 `finally` 删除本 attempt 的 intent（短事务）；若删除失败只记录 `intentReleaseError`，不改变主结果；不得把“删除失败”当成功证据。

## 3. 状态机与失败决策

### 3.1 状态与职责

| 状态 | 谁推进 | B 行为 |
| --- | --- | --- |
| `prepared` | A | B 唯一可写源；成功 `file_written`；确定性失败 `failed` |
| `file_written` | B | B 终点；重复调用只读幂等；repair 只验证 |
| `indexed` | C | 只读；返回当前状态 |
| `completed` | D | 只读；返回当前状态 |
| `failed` | B（确定性失败或 `archiveAbandonPrepared`） | 终态；C/D 跳过；A 可重试新 attempt；repair 只读/释放 active |

不变量：

1. `prepared`：`digest IS NULL`、`count IS NULL`、`indexed_count=0`、`archive_items.active=1`。
2. `file_written`：`digest` 非空、`count=expected_count`、`ids_digest` 非空；`active` 仍 1。
3. B 绝不写 `archive_events`、绝不删 `events`、绝不改 `indexed_count`。
4. `archive_file_intents` 的活跃行只属于一个 `(fp, path_key)`；T3 提交后必须删除本 attempt 行；失败/崩溃留下的行在 stale 前不得被第二个 writer 覆盖。
5. `failed` 只能由两条路径产生：`markPreparedFailed`（§3.6 白名单）或 `archiveAbandonPrepared`（§3.10）；两者都要求 `active=0` 同事务。repair 不得创建 failed。
4. `failed`：`active=0`、`error` 非空；不删文件。
5. 同一 `archive_id` 的非 failed 行至多一条；多条 `ARCHIVE_FILE_ID_AMBIGUOUS`。
6. `archive_id IS NULL` 的 legacy 行不进入 B 的 A 状态机。

### 3.2 `prepared → file_written` 的精确条件（C1–C13）

| 条件 | 内容 |
| --- | --- |
| C1 | 唯一非 failed A 行，`archive_id` 匹配，`status='prepared'`；legacy 直接 `ARCHIVE_FILE_NOT_A_TASK` |
| C2 | `archives.path` 非空、单段、非保留、长度可接受，解析到 `newRoot`；A 行不得绝对/逃逸 |
| C3 | `archive_items` **全量**（不按 active 过滤）、`COUNT(*)=expected_count`（允许 0 行空归档）、`event_id` 无重复、`event_hash` 全非空 |
| C4 | `archiveReadFile({archiveId})` 成功：`status` 匹配、`expectedCount/idsDigest` 与 row 一致、`events.length=expected_count`、逐条 `eventHash` 与 items 全量一致；**不读当前 events**；`completed` 无快照按 §3.7 拒绝 |
| C5 | 本 name 的 `archive_items.active=1` 且 claim 属于本 name；无其它 active claim（A 已保证，B 复核） |
| C6 | 目标路径不存在，或存在且属于同一 `archive_id`/同 fp 且内容等价；无 foreign owner；无非法/非普通目标 |
| C7 | 快照事件可投影为 BWireV1（显式 `producer/wire/archiveId/fp/name`），`canonicalJson` 成功；`eventHash`/`idsDigest` 可计算；header 与 DB row 的 id/fp/name 全等 |
| C8 | temp 创建/写入/fsync/close 成功；hardlink no-clobber 发布成功；**不得**以 `O_EXCL` 写 final；无 hardlink 即 C8 失败（fail closed） |
| C9 | 发布后重读最终文件：字节 digest 相等、header 的 producer/wire/archiveId/fp/name、条数、id 集合、逐条 `eventHash`、`ids_digest` 全等 |
| C10 | 条件 `UPDATE ... WHERE status='prepared' AND digest IS NULL` 的 `changes=1` |
| C11 | `COMMIT` 成功，或 COMMIT 未知后 `reconcileArchiveFile` 返回 committed 且字段全等 |
| C12 | 本 attempt 的 intent 释放、temp 清理完成（清理失败不回滚已提交状态，只记录 cleanup/intentRelease 错误） |
| C13 | 本 attempt 持有 `(fp,path_key)` 的未过期 intent；T3 时 intent 仍属于本 attempt；被他人接管/过期即 `ARCHIVE_FILE_WRITER_ACTIVE`，不得继续 T3 |

任一失败按 §3.4/§3.5 分类；不得把“文件写了但 DB 未提交”当成功。C13 与 C10 在同一短事务内重验。

### 3.3 阶段划分（锁边界）

> 阶段 C1–C4 是事务边界；条件 C1–C13 是验证点。编号相近但不同：阶段 C1 短事务定位 + intent，阶段 C2/C3 事务外 temp/publish/verify，阶段 C4 短事务 T3/释放。本文写“条件 Cx”指验证点，写“阶段 Cx”指事务边界。

**C1 定位 + 获取 intent（gate 内，短事务；不含 FS）**

- `gate.acquire` → `BEGIN IMMEDIATE`；
- 读 row/items，校验 C1/C2/C3/C5；
- 计算 `path_key`，删除 stale intent（仅过期），`INSERT` 本 attempt 的 intent；冲突且未过期 → `ARCHIVE_FILE_WRITER_ACTIVE`；
- `COMMIT` 释放 gate；**不读快照、不做 FS**。

**C2 快照读取与编码（gate 外；`archiveReadFile` 自己取 gate）**

- 调用 A `archiveReadFile({archiveId})`；**不得在持有 gate/事务时调用**（A 返回 `ARCHIVE_READFILE_REENTRANT`）；
- 校验 C4；按显式 header 构建 BWireV1、算 digest/idsDigest；若快照缺失/损坏/historical-completed，按 §3.7 返回并释放 intent。

**C3 temp + publish + verify（gate 外；不占 SQLite 写锁）**

- `mkdir newRoot`；同目录创建带 `archive_id/attempt` 的 temp；写入、fsync、close；
- hardlink no-clobber 发布；`EEXIST` → §3.5；无 hardlink/不支持 → `ARCHIVE_FILE_PUBLISH_UNSUPPORTED` fail closed；
- 重读 final 校验 C9；期间按 §2.6 心跳；
- 失败只删自己的 temp；不碰 final；暂时性错误保留 prepared。

**C4 T3 + COMMIT（gate 内，短事务；不碰 FS）**

- 重新 `gate.acquire` + `BEGIN IMMEDIATE`；重读 row，仍 `prepared`；重跑 `assertNoForeignTarget`；校验 C13 intent 仍属于本 attempt；
- T3（C10）；`COMMIT`；
- COMMIT 未知：**在 `archiveWriteFile` 内部**调 `reconcileArchiveFile`，按 §3.3.1 处理；
- 释放 gate 后删 intent、清理 temp；清理失败只记录。

约束：C3 的 publish/verify **绝不放进 `BEGIN IMMEDIATE`**；C1/C4 不执行 fsync/大写入。阶段编号与条件 C1–C13 不是同一组编号（C1–C13 是成功条件；本节 C1–C4 是执行阶段）；正文涉及成功条件时写“条件 C8”等，避免歧义。

#### 3.3.1 COMMIT 未知的专用对账

`reconcileArchiveFile` **只读**，输入 `{archiveId, name, path, expectedDigest, expectedCount, expectedIdsDigest}`，返回：

| 观察 | 返回 | `archiveWriteFile` 动作 |
| --- | --- | --- |
| DB 行 `file_written/indexed/completed`，digest/count/ids 全等 | `committed` | 返回成功（幂等），不再写 |
| DB 行仍 `prepared`（UPDATE 未提交/回滚） | `absent` | 返回 `TXN_UNKNOWN`（`reconcileState='absent'`），调用方重试；绝不手工判成功 |
| DB 行 `file_written+` 但 digest/count/ids 不等 | `mismatch` | 返回 `ARCHIVE_FILE_RECONCILE_MISMATCH`，保留文件，不 failed |
| 行不存在 | `absent` | `ARCHIVE_NOT_FOUND`，不清文件 |
| 连接中毒/读失败 | `unavailable` | `ARCHIVE_FILE_TXN_UNKNOWN`（`reconcileState='unavailable'`），不在同连接重试 |
| 行是 `failed` | `failed` | `ARCHIVE_FILE_FAILED`，不改 |
| T3 `changes=0` 后重读 | `prepared` | `ARCHIVE_FILE_DB_UPDATE_CONFLICT`；不重写、不 failed |
| T3 `changes=0` 后重读 | `file_written/indexed/completed` 且字段全等 | 幂等成功（`already:true`）；否则 `RECONCILE_MISMATCH` |

- 不得复用 `commitOrUnknownDetailed` 的 prepare 语义；不得把 `prepared` 判 committed。
- `reconcileArchiveFile` 本身**只读、不执行 T3**；上表最后两行是 `archiveWriteFile` 在 T3 `changes=0` 后按同一读逻辑归因的返回，不是 reconcile 的写动作。
- reconcile 读失败后不得在同一连接上继续 T3；关闭/重开由调用方处理。
- `reconcileFailedArchive` 只认 `failed + active=0`；`prepared`（含 active=1）→ 重做失败事务。

### 3.4 确定性失败、暂时性失败与 fail-closed

**只有白名单里的确定性失败可 `prepared → failed`。** 判定必须在发布最终文件之前，且同时满足：本 `archive_id` 任意路径/任意 fp 没有 final；没有未过期 intent/活跃 temp；失败 code 属于 §3.6 白名单。已经由本 attempt 创建 final 后，任何 DB/校验失败都不得 failed；保留 prepared + 文件，走收养/repair/abandon。

| 类别 | 条件 | 动作 | code |
| --- | --- | --- | --- |
| 确定性 | path 绝对/逃逸/NUL/非法段 | failed+active=0（不要求不同 owner） | `ARCHIVE_FILE_PATH_INVALID` |
| 确定性 | Windows 保留名 | failed+active=0（不要求不同 owner） | `ARCHIVE_FILE_NAME_RESERVED` |
| 确定性 | 绝对路径超限 | failed+active=0（不要求不同 owner） | `ARCHIVE_FILE_PATH_TOO_LONG` |
| 确定性 | 目标是目录/symlink/reparse/设备 | failed+active=0（不要求不同 owner） | `ARCHIVE_FILE_TARGET_NOT_REGULAR` |
| 确定性 | 目标属于**不同 owner**，本行无 final、无活跃写者 | failed+active=0 | `ARCHIVE_FILE_TARGET_OWNED` |
| fail closed | 无 hardlink no-clobber 原语（`ENOTSUP/EMLINK/EOPNOTSUPP`） | **保持 prepared**；不创建 final/partial；不重试成写 final | `ARCHIVE_FILE_PUBLISH_UNSUPPORTED` |
| 暂时性 | gate 超时/SQLite busy/`WRITER_ACTIVE` | 保留 prepared | `ARCHIVE_FILE_LOCK_TIMEOUT`/`DB_BUSY`/`WRITER_ACTIVE` |
| 暂时性 | EPERM/EACCES/EBUSY/EAGAIN 文件占用 | 保留 prepared | `ARCHIVE_FILE_BUSY` |
| 暂时性 | EIO/ENOSPC/EDQUOT/FS 超时 | 保留 prepared | `ARCHIVE_FILE_IO`/`IO_TIMEOUT` |
| 暂时性 | 发布后校验失败（本 attempt 文件坏/不可读） | 保留 prepared；不删文件 | `ARCHIVE_FILE_VERIFY_FAILED`/`PARTIAL` |
| 未知 | COMMIT 未知/连接中毒 | 保留 prepared 或按 reconcile；不 failed | `ARCHIVE_FILE_TXN_UNKNOWN`/`RECONCILE_UNAVAILABLE` |

**`PUBLISH_UNSUPPORTED` 是 fail-closed，不是 failed**：它表示当前文件系统不支持安全发布，下一次换盘/换目录仍可能成功；不能把“平台不支持”写成永久失败，更不能退化成写 final。

快照缺失/损坏/不一致、historical-completed、文件部分/损坏、busy/IO **都不进入 failed 表**；分别按 §3.7、§3.5、§7 处理。`failed` 的 `error` 必须含 `code`、`stage`、`causeCode`、`owner`、`attempt`，不得把失败留成永久 prepared 而无审计。

### 3.5 失败/冲突决策表（owner + fp + 文件状态）

**定义**：`ownerKey = archive_id ?? legacy name`；`fp` 是 `archives.fp`；文件 header 的 `archiveId/fp` 是第二判据。`S` = 同 `archive_id`；`D` = 不同 `archive_id`；`L` = legacy（`archive_id IS NULL`）或 legacy 无 row。`F` = 同 fp；`X` = 不同 fp；`N` = 无 row/unknown。

单元格格式：**动作 → 目标状态；code；active；允许 failed**；`-` = 无错误码。所有“failed”都必须再通过 §3.6 白名单、无同 id final、无活跃写者。

| 行（owner/fp） | 无文件 | 完整且等价 | 完整不等价 | 部分 | 损坏/不可读 | foreign |
| --- | --- | --- | --- | --- | --- | --- |
| **S/F：同 id 同 fp，本行 prepared** | 发布 → `file_written`；-；1（active 保持）；否 | 收养/T3 → `file_written`；-；1；否 | 冲突 → `prepared`；`TARGET_EXISTS`；1；否 | 冲突 → `prepared`；`FILE_PARTIAL`；1；否 | 冲突 → `prepared`；`VERIFY_FAILED`；1；否 | 冲突 → `prepared`；`TARGET_OWNED`；1；否 |
| **S/X：同 id，但 final/header 的 fp 不同** | 拒绝；`ID_FP_MISMATCH`；1；否 | 拒绝；不收养；`ID_FP_MISMATCH`；1；否 | 拒绝；`ID_FP_MISMATCH`；1；否 | 拒绝；`ID_FP_MISMATCH`；1；否 | 拒绝；`ID_FP_MISMATCH`；1；否 | 拒绝；`ID_FP_MISMATCH`；1；否 |
| **D/F：不同 id，同 fp，本行无 final** | 无 owner：发布 → `file_written`；-；1（active 保持）；否；有 owner：冲突 → `failed`；`TARGET_OWNED`；0；**是** | 不收养；冲突 → `failed`；`TARGET_OWNED`；0；**是** | 不收养；冲突 → `failed`；`TARGET_OWNED`；0；**是** | 不收养；冲突 → `failed`；`TARGET_OWNED`；0；**是** | 不收养；冲突 → `failed`；`TARGET_OWNED`；0；**是** | 不收养；冲突 → `failed`；`TARGET_OWNED`；0；**是** |
| **D/X：不同 id，不同 fp，本行无 final** | 发布（先过全表预检）→ `file_written`；-；1（active 保持）；否 | **不收养**；冲突 → `failed`；`TARGET_OWNED`；0；**是** | 不收养；冲突 → `failed`；`TARGET_OWNED`；0；**是** | 不收养；冲突 → `failed`；`TARGET_OWNED`；0；**是** | 不收养；冲突 → `failed`；`TARGET_OWNED`；0；**是** | 不收养；冲突 → `failed`；`TARGET_OWNED`；0；**是** |
| **同 id，但本行已有 final（异常/旧 attempt）** | 不适用 | 冲突 → `prepared`；`TARGET_EXISTS`；1；**否** | 冲突 → `prepared`；`TARGET_EXISTS`；1；**否** | 冲突 → `prepared`；`FILE_PARTIAL`；1；**否** | 冲突 → `prepared`；`VERIFY_FAILED`；1；**否** | 冲突 → `prepared`；`TARGET_OWNED`；1；**否** |
| **L：legacy 行 / legacy 无 row** | legacy 写/收养 → `completed`；-；active 释放；否 | legacy 仅 `legacyWire` 内容等价时收养/幂等 → `completed`；-；否 | legacy 冲突 → 无 row/原状态；`ARCHIVE_NAME_TAKEN`；0；否 | legacy 冲突 → `FILE_PARTIAL`；0；否 | legacy 冲突 → `ORPHAN`；0；否 | legacy 冲突 → `ORPHAN`/`NAME_TAKEN`；0；否 |

关键规则：

- **同 `archive_id` 任意路径/任意 fp 有任何 final（完整/部分/损坏/foreign）都不得 failed**；只能冲突/保留 prepared，交给 repair/下一次调用收养（仅完整等价）或人工/abandon。
- **同 id 但 fp/header 不一致** 一律拒绝，不得用“同 id”跨 fp 收养；这是 archive_id 与 fp 绑定被破坏的信号。
- **不同 id 的跨 fp 同 path 不得收养**；即使内容相同也不共享文件；无本行 final 且满足 §3.6 时才可 failed。
- **legacy 行不进入 A/B 的 failed 状态机**；legacy 冲突用 `ARCHIVE_NAME_TAKEN`/`ORPHAN`，不产生 `archives.status='failed'`。
- “完整且等价”对 A 行 = bytes digest + header `producer/wire/archiveId/fp/name` + 条数 + ids + 逐条 eventHash；对 legacy = §4.3 的 `count + ids_digest + 逐条 eventHash`（不比较新 wire 字节）。
- “部分” = 文件存在但 JSON 不完整/字节截断；“corrupt” = 可解析但 digest/hash/结构不符；两者都不覆盖。
- A 行“无 DB row 的孤儿”不可达；ORPHAN 只属 legacy 无 row。
- 纯 failed 死行（`status='failed' AND active=0 AND digest IS NULL AND 无 final`）不拥有目标文件，可被后续 owner 发布；但本表判定仍先看实际文件是否有最终字节。

### 3.6 `markPreparedFailed` 硬条件（显式白名单）

同一 `BEGIN IMMEDIATE`，按顺序：

1. 按 `archive_id` 读唯一非 failed 行；已 failed 幂等返回；多条非 failed → `ID_AMBIGUOUS`；
2. 必须 `status='prepared'`；`file_written+` 返回 `ARCHIVE_FILE_BAD_STATUS`，不降级；
3. **全局 final 检查**：扫描 `archives` 中同 `archive_id` 的所有行（任意 path、任意 fp、含 failed），若存在 `file_written/indexed/completed` 或 `digest IS NOT NULL`，或这些行任一目标路径存在文件 → `ARCHIVE_FILE_FINAL_PRESENT`，**禁止 failed**；不得只查当前 path；
4. **活跃写者检查**：`archive_file_intents` 中同 `archive_id` 或同 `path_key` 且未过期 → `ARCHIVE_FILE_WRITER_ACTIVE`；存在本 attempt 之外无法证明死亡的 temp → 同样拒绝；
5. **白名单**：`failure.code` 必须是 `PATH_INVALID`/`NAME_RESERVED`/`PATH_TOO_LONG`/`TARGET_NOT_REGULAR`/`TARGET_OWNED`；**path/reserved/too-long/non-regular 不再要求“不同 owner”**；`TARGET_OWNED` 仍要求不同 owner；`PUBLISH_UNSUPPORTED`、快照错误、busy/IO、verify、TXN_UNKNOWN 不在白名单（保持 prepared）；
6. 条件 `UPDATE archives SET status='failed', error=?, updated_at=? WHERE name=? AND status='prepared' AND digest IS NULL`；
7. 同一事务 `UPDATE archive_items SET active=0 WHERE archive_name=?`；`changes` 必须等于 `archive_items` 全量行数（不按 active 过滤；0 行空归档允许，changes=0）；不一致则回滚；
8. `COMMIT`；COMMIT 未知用 `reconcileFailedArchive`（只认 failed+active=0），不重放。

failed 行保留：不删 archives/items/文件；`archive_id` 可复用但 new name/path；不带 id 的 A 重试因 `archivePrepare:423` 排除 failed 生成新 id；C/D 必须排除 failed。failed 后旧 final 仍不得删除/覆盖；后续 attempt 若目标仍被旧 owner 占用，按 §3.5 处理。

### 3.7 快照读取失败语义

B 只能通过 `archiveReadFile` 取 payload。失败：

| 情况 | B 返回 | DB/文件 | 是否 failed |
| --- | --- | --- | --- |
| 快照缺失（旧 A prepared/file_written） | `ARCHIVE_SNAPSHOT_MISSING` | 保持 prepared；不写文件；`info.backfillCandidate` | 否；仅 A 迁移可回填，B 不读 events |
| 快照损坏/digest 不符/结构错 | `ARCHIVE_SNAPSHOT_INVALID`/`DIGEST_MISMATCH` | 保持 prepared；不写 | 否 |
| 快照 metadata 与 row/items 不一致 | `ARCHIVE_SNAPSHOT_METADATA_MISMATCH` | 保持 prepared；不写 | 否 |
| 快照事件 hash 与 items 不一致 | `ARCHIVE_SNAPSHOT_EVENT_HASH_MISMATCH` | 保持 prepared；不写 | 否 |
| 只读旧库无 snapshot 表 | `ARCHIVE_SNAPSHOT_MIGRATION_REQUIRED` | 保持 prepared；不写 | 否 |
| `completed` 且无快照（historical-completed） | `ARCHIVE_SNAPSHOT_MISSING` + `compatibilityState='historical-completed'`、`fileFallbackAvailable=false`；B 拒绝发布，返回 `B_ARCHIVE_HISTORICAL_COMPLETED` | 不写、不回填、不读文件 | 否 |
| 快照正常 | 继续 C6–C13 | 正常 | — |

**B 的任何路径（含 repair）都禁止读 `events` 重建 wire 或回填快照。** 快照只能由 A 的 `archivePrepare` 在提交事务内写入；A 的历史回填也走 A（§5.3），不是 B 的 repair。prepared 缺快照按 §3.7 保持原状态、由 A 迁移或 B `archiveAbandonPrepared` 放弃，B 不碰 `events`。

### 3.8 错误契约

所有错误为 `KernelError`（store 等价），字段 `code/stage/info`：

| code | stage | 何时 |
| --- | --- | --- |
| `ARCHIVE_NOT_FOUND` | locate | 无该 archive_id 行 |
| `ARCHIVE_FILE_NOT_A_TASK` | locate | legacy 行，B 不推进 |
| `ARCHIVE_FILE_ID_AMBIGUOUS` | locate | 同 id 多条非 failed |
| `ARCHIVE_FILE_BAD_STATUS` | locate | 状态不允许推进且不可幂等 |
| `ARCHIVE_FILE_FAILED` | locate | 只有 failed |
| `ARCHIVE_FILE_FINAL_PRESENT` | failure | 同 archive_id 任意路径/fp 已有 final，禁止 failed |
| `ARCHIVE_FILE_ID_FP_MISMATCH` | target | 同 id 但 row/fp 与 final/header 的 fp 不一致，拒绝收养 |
| `ARCHIVE_FILE_WRITER_ACTIVE` | intent | 同 id/path_key 有未过期 intent，禁止 failed/接管 |
| `ARCHIVE_FILE_INTENT_CONFLICT` | intent | intent 唯一键被不同 owner 占用 |
| `ARCHIVE_FILE_INTENT_LOST` | intent | 本 attempt 的 intent 已被 stale 接管 |
| `ARCHIVE_ABANDON_PRECONDITION` | abandon | abandon 前置不满足 |
| `ARCHIVE_ABANDON_FINAL_PRESENT` | abandon | 同 owner 任意路径有 final，禁止放弃 |
| `ARCHIVE_ABANDON_TXN_UNKNOWN` | abandon | 放弃事务 COMMIT 未知，需对账 |
| `B_ARCHIVE_HISTORICAL_COMPLETED` | snapshot | completed 无快照，B 拒绝发布（不 failed） |
| `B_ARCHIVE_COMPLETED` | status | completed 行，B 不重新发布（不 failed） |
| `ARCHIVE_READFILE_REENTRANT` | readfile | 调用方已持有 gate/事务，禁止嵌套 |
| `ARCHIVE_FILE_PATH_INVALID`/`NAME_RESERVED`/`PATH_TOO_LONG` | path | 非法/保留/超长 |
| `ARCHIVE_FILE_TARGET_NOT_REGULAR` | target | 目录/symlink/reparse/设备 |
| `ARCHIVE_FILE_TARGET_OWNED` | target | 不同 owner 占用 |
| `ARCHIVE_FILE_PATH_CHANGED` | target | 同 id 的目标 path 与行/header 不一致 |
| `ARCHIVE_FILE_TARGET_EXISTS` | target | 同 owner 文件不等价 |
| `ARCHIVE_FILE_PARTIAL` | verify | 部分/截断 |
| `ARCHIVE_FILE_EXISTING_UNREADABLE` | target | 目标不可读，无法判等价 |
| `ARCHIVE_FILE_ORPHAN` | target | legacy 文件无 row，不能收养（A 行不可达） |
| `ARCHIVE_FILE_TEMP_ACTIVE` | repair | temp 有活跃写者/归属不明，不允许删除 |
| `ARCHIVE_FILE_MISSING` | read/verify | 期望文件但缺失 |
| `ARCHIVE_FILE_SOURCE_INVALID` | snapshot | 清单/快照事件不一致（不读 events） |
| `ARCHIVE_FILE_WIRE_INVALID` | encode | canonicalJson/wire 失败 |
| `ARCHIVE_FILE_BUSY` | publish | 文件占用/共享冲突 |
| `ARCHIVE_FILE_IO`/`IO_TIMEOUT` | temp/fsync | I/O/空间/FS 超时 |
| `ARCHIVE_FILE_LOCK_TIMEOUT` | gate | gate 等待超时 |
| `ARCHIVE_FILE_DB_BUSY` | db | BEGIN IMMEDIATE busy |
| `ARCHIVE_FILE_PUBLISH_TIMEOUT` | publish | `link` 超时 |
| `ARCHIVE_FILE_VERIFY_FAILED`/`VERIFY_TIMEOUT` | verify | 发布后重读失败/超时 |
| `ARCHIVE_FILE_PUBLISH_UNSUPPORTED` | publish | 无安全 no-clobber |
| `ARCHIVE_FILE_DB_UPDATE_CONFLICT` | db | T3 changes=0 无法解释 |
| `ARCHIVE_FILE_RECONCILE_MISMATCH` | reconcile | DB/字段不一致 |
| `ARCHIVE_FILE_RECONCILE_UNAVAILABLE` | reconcile | 连接中毒/读失败 |
| `ARCHIVE_FILE_TXN_UNKNOWN` | commit | COMMIT 未知且对账不能确认 |
| `ARCHIVE_FILE_FAILED_MARK_FAILED` | failed | 失败事务失败 |
| `ARCHIVE_SNAPSHOT_*` | read/decode | A 契约错误，按 §3.7 透传 |
| `ARCHIVE_NAME_TAKEN` | legacy | legacy 同名不等价 |
| `ARCHIVE_EVENT_CLAIMED` | legacy | 事件被其它 active claim |

`info` 含 `archiveId/name/path/stage/causeCode/expectedDigest/actualDigest/count/idsDigest/status`；不写事件正文。

### 3.9 `file_written` 与 C/D 边界

- B 成功返回 `{status:'file_written', digest, count, idsDigest, path, name, archiveId, already}`。
- C 只认 `file_written` 后建索引；C 必须重验文件 digest，不能只信 B 返回值。
- D 只在 `indexed` 后删热区/置 completed；同一事务。
- B **不释放 active（正常 file_written 路径保持 1）**；不写 archive_events、不删 events。`prepared` 冲突/失败保持 `active=1`，failed/abandon 才释放为 0；C/D 完成后才置 0。
- B 的 `file_written` 不是 completed；对调度器不得宣称完成。

### 3.10 `archiveAbandonPrepared`（prepared 僵尸唯一显式出口）

接口：`archiveAbandonPrepared({archiveId, reason, actor})`；单 archive，显式调用。A 只定义契约（A §6.6），B 实现；**B 的 repair/正常路径不得隐式调用**，A 也不得再提供“repair 直接删 prepared”的自动出口。

前置（全部满足，否则 `ARCHIVE_ABANDON_PRECONDITION` 且零变更）：

1. gate 可获取；行存在、`archive_id` 非空、`status='prepared'`、`digest IS NULL`；
2. `archive_items` 全量行（不按 active 过滤）`active=1` 且 `archive_name` 与本行 name 一致；0 行空归档允许（无 claim 可泄漏）；
3. 本 owner 任意 candidate path（同根/旧根、大小写归一化）**没有 final**：无文件、无 `file_written+` 行、无 digest；
4. 本 owner 没有活跃写者：无未过期 intent（同 `archive_id` 或同 `path_key`）、无本 attempt 的 temp、无同 owner 的 pending publish；能证明的 stale intent 先按 §7.4 清理；
5. 快照状态不阻止 abandon（含缺失/损坏）；abandon 不需要快照，也不读 events。

事务（短）：

1. 先短事务 `INSERT INTO archive_file_intents`，`state='abandoning'`、`archive_id`、新 `attempt_id`、`pid`、`started_at`、`heartbeat_at`；唯一键冲突 → `ARCHIVE_FILE_INTENT_CONFLICT`；
2. `BEGIN IMMEDIATE` 重读并复核前置 1–4；
3. 条件 `UPDATE archives SET status='failed', error=?, updated_at=? WHERE name=? AND status='prepared' AND digest IS NULL`；`changes=1`；
4. 同事务 `UPDATE archive_items SET active=0 WHERE archive_name=?`；`changes` 必须等于全量 item 数（空归档 0 行允许）；
5. 删除本 attempt 的 intent；`COMMIT`；
6. `COMMIT` 未知：`reconcileAbandon` 只认“行 failed + active=0 + error.code=ARCHIVE_ABANDONED + intent 已不存在/本 attempt”；不能确认则返回 `ARCHIVE_ABANDON_TXN_UNKNOWN`，**不重放**；若行仍 prepared，保留 intent 到 stale 或由下一次显式调用清理。
7. 任何步骤失败 `finally` 删除本 attempt 的 intent（短事务）；删除失败只记录 `intentReleaseError`，不回滚/不改变主错误。

`error` 记 `{code:'ARCHIVE_ABANDONED', stage:'abandon', reason, actor, attemptId, at}`；保留 archives/items/文件，不删除任何 final/temp 以外的字节；final 不存在是前置，不需要清理。失败全回滚；`reason` 必填（空串拒绝）。

## 4. TA-9、wire 与 legacy 边界

### 4.1 旧 `archiveWrite` 为什么会覆盖

`sqlite-kernel.mjs:355-393`：

1. `:358` 获取 gate；
2. `:362` `file = archiveDir/name.json`；
3. `:363` **无条件** `writeFileSync(file,...)`，不检查存在 → 同名旧文件被覆盖；
4. `:367` 才 `BEGIN IMMEDIATE`；
5. `:369-371` `INSERT archives`；同名冲突回滚；
6. DB 回滚不回滚已覆盖文件；
7. 无 row 但文件存在时 DB 插入成功，旧文件已被替换；
8. `:377-380` `INSERT OR REPLACE` 抢 items/events 归属，放大破坏。

结论：旧“同名”是破坏性覆盖，不是幂等。

### 4.2 A 行新语义

`archiveWriteFile` 只按 `archive_id` 定位；目标已存在按 §3.5 二维表：

| 情形 | 动作/返回 |
| --- | --- |
| 同 id，同 path，完整等价 | 幂等/收养；prepared → T3；file_written+ → `already:true` |
| 同 id，同 path，完整不等价 | `ARCHIVE_FILE_TARGET_EXISTS`；不覆盖；**不 failed** |
| 同 id，partial/corrupt | `ARCHIVE_FILE_PARTIAL`/`VERIFY_FAILED`；不覆盖；**不 failed** |
| 同 id，不同 path | `ARCHIVE_FILE_PATH_CHANGED`/冲突；不改文件；不 failed |
| 不同 id/owner，目标被占 | `ARCHIVE_FILE_TARGET_OWNED`；不覆盖；不同 owner 且本行无 final → failed+active=0 |
| 目标无 row（A 行） | 不可达；若发生 `ARCHIVE_NOT_FOUND`/`ORPHAN`，不覆盖不收养 |

A 行的“等价”必须用 B wire 的 bytes digest + 显式 producer + 条数 + ids + 逐条 eventHash（来源快照），不能用旧文件字节猜测。

### 4.3 wire 契约（显式 producer）

| 契约 | 生成者 | 顶层形状 | 判别 |
| --- | --- | --- | --- |
| `BWireV1` | B `archiveWriteFile` | `{producer:"momobit-archive", wire:"b-archive-v1", version:1, archiveId, fp, name, events:[...]}`；events 按 `(at,id)` 排序、字段投影固定；`bytes = Buffer.from(canonicalJson(obj)+"\n")` | `producer==="momobit-archive" && wire==="b-archive-v1"` 且 `archiveId/fp/name` 齐全 |
| `LegacyWire` | legacy `archiveWrite` | 调用者 payload 原样 `JSON.stringify + "\n"`；无 `producer`/`wire`/`archiveId`/`fp`；可无 `version`、无排序、无投影 | 无 `producer` 且无 `wire`（或旧 `version` 但无 producer） |

规则：

- **禁止用 `version` 猜 new/legacy**。`version` 只做附加校验：BWire 必须 1；LegacyWire 可无/有任意旧值，不作为判别。
- 带未知 `producer`/`wire` → `foreign`；不得收养/覆盖。带 `producer:"momobit-archive"` 但不是 `b-archive-v1` → foreign/unsupported。
- **BWire 头必须含 `archiveId`、`fp`、`name`**，且与 DB 行严格一致；`digest = sha256Buffer(bytes)`（字节，含完整 header 与换行），**不把 digest 再嵌回 wire**；验证时对读到的字节重算。旧版无这些字段的 BWire 文件视为 `foreign`/不兼容，**不得收养**；旧 golden 全部作废，测试必须用新 golden 固定字节（§10）。
- 同 id 但 header `archiveId/fp` 与 DB 行不一致 → `ARCHIVE_FILE_ID_FP_MISMATCH`，不收养、不 failed；跨 fp 崩溃后的归属以 **header + DB row 双重判定**，不以文件路径或文件名猜。
- legacy 不得把 BWire 当 LegacyWire 收养；A 行不得把 LegacyWire 当 BWire。
- B 构建 wire 只从 `archiveReadFile` 的 `events[]`，不读当前 `events`；快照顺序已是 `(at,id)`，B 仍校验严格递增；`archiveId` 必须等于行 id，`name` 等于行 name。
- `eventHash` 对快照 event 计算（`hash.mjs:74-87`）；`idsDigest` 用 `hash.mjs:117-119`；payload digest 用 `sha256Buffer`（字节，`hash.mjs:64-66`）。

### 4.4 legacy `archiveWrite` 的受限兼容

`archiveWrite(name, payload)` **恢复 A 基线（`sqlite-kernel.mjs:355-393`）的 legacy 生命周期与可观察兼容行为**，只修三件事：TA-9 no-clobber、legacy 内容等价判定、路径兼容；不把它改造成 A/B 状态机。

| 情形 | 行为 |
| --- | --- |
| 无 row、无文件 | 写 LegacyWire 到新根（hardlink no-clobber）；同一事务按原顺序插 `archives(prepared→file_written→indexed→completed, archive_id=NULL)`、`archive_items`（A prepare 默认 active=1，完成时 `UPDATE active=0` 释放 claim）；**按裁决不写 archive_events**；返回 `{file,digest,count}` |
| 无 row、文件存在且 LegacyWire 内容等价 | 一次性收养：不重写文件；插同样的 completed 行/items（**不写 archive_events**）；返回 `{file,digest,count,adopted:true}` |
| 无 row、文件不等价/foreign | `ARCHIVE_FILE_ORPHAN`/`ARCHIVE_NAME_TAKEN`；不覆盖、不删、不收养 |
| 有 legacy completed row、文件等价 | 幂等返回 `{file,digest,count,completed:true}`；若历史 `active=1`，同一事务释放 `active=0`；不改 events/archive_events/digest |
| 有 legacy completed row、文件不等价 | `ARCHIVE_NAME_TAKEN`；不覆盖 |
| 有 prepared/file_written/indexed row（legacy） | `ARCHIVE_NAME_TAKEN`；不推进、不覆盖、不 failed |
| 有 A 行（archive_id 非空）同名 | `ARCHIVE_NAME_TAKEN`；legacy 不碰 A 行 |
| 文件写成功、DB 事务失败 | 仅当文件由本次调用创建、且无 DB row（或 row 仍 prepared 且可证明本 attempt）时可删自己的文件；A 行/旧 completed 不删 |
| 文件写成功、DB COMMIT 未知 | 只认 `completed` + digest/count（legacy 原语义）；不得把 prepared 当 completed；否则保留文件返回 `TXN_UNKNOWN` |
| 硬杀在文件后、DB 前 | 留下无 row 的 LegacyWire final；同内容可收养；不同内容冲突；不自动删 |

legacy 额外规则：

- 现行 `archiveWrite` 已在 `sqlite-kernel.mjs:358` 显式 `gate.acquire`；问题不是“没有门控”，而是**门控横跨文件写与 DB 事务**（`:359-390`）。B 保留 gate；文件写入/fsync 移出 gate，但 no-clobber 发布与 DB 事务仍受 gate 与 deadline 约束（§5.6）。
- **按裁决移除 `archive_events` 写入**：legacy 新写只插 `archives`/`archive_items`（普通 `INSERT`，不再用 `INSERT OR REPLACE`；`:377-380` 的替换语义会抢旧 completed 的归属）；`archive_events` 仅作为 C/D 表存在，旧行只读保留。
- **裁决文本与代码事实的差异（必须显式记录）**：lead 的裁决 11 写“不写 `archive_events`”，A 基线 `:379-380` 实际写；本文按裁决执行“不写”，并把旧测试是否断言 archive_events 列为 Q1，不在文档里静默两头都占。
- item hash 仍按原代码 `sha256(JSON.stringify(ev))`（`:375`），**不在 legacy 里改成 `eventHash`**；否则旧 completed 的 `event_hash` 不可比。A 行快照才用 `eventHash`。
- 路径：相对写新根；绝对不新写；旧文件只读。
- **不删 `events`、不置 `indexed/completed` 之外的 A/B 状态、不进入 B 的 intent/failed/repair 状态机**；C/D 的完成职责不得塞进 legacy。legacy 的 completed 是它自己的终态，不是 A 的 `completed` 流程。

### 4.5 legacy `completed` 语义与调用方兼容

- **旧 completed 行**：历史终态；同内容调用幂等返回 `{file,digest,count,completed:true}`，可释放历史 `active` 泄漏；不改 digest/count/events/archive_events。
- **新 legacy 调用**：保持原生命周期，直接到 `completed` 并返回 `{file,digest,count}`；**不进入 A/B 的 `file_written` 新状态机**，不产生 intent，不被 B repair 推进。
- 旧 `completed` 行不因新调用降级；`archiveWrite` 不更新其 `digest/count`。
- C/D 只处理 A 行（`archive_id` 非空）；legacy completed 不进入 C/D。B 不代行 C/D，也不把 legacy 行伪装成 A 行。
- 兼容断言：现有 `kernel-init-contract.test.mjs`/`kernel-sqlite.test.mjs`/`kernel-atomic-parity.test.mjs` 中 legacy `{file,digest,count}`、completed 行不得回归；**新 legacy 调用不写 archive_events 是裁决 11 的显式行为变更**，若旧测试断言 archive_events 需在实现前确认（Q1）；新增 TA-9 保护测试只改变“同名已存在”的冲突路径。

### 4.6 旧文件无 DB 行的孤儿

来源：旧 `archiveWrite` 在 `writeFileSync` 后、COMMIT 前 hard kill（`:362-367`）；或 DB 回滚后文件未删。

- **不自动删除**任何孤儿 final；无法证明归属。
- A 行：目标存在但无 row **不可达**（A 行自身拥有 path）；若因手工删行出现，`ARCHIVE_NOT_FOUND`，不覆盖。
- legacy：仅当文件是 LegacyWire、内容等价、无 active claim 时一次性收养；否则 `ARCHIVE_FILE_ORPHAN`。
- repair 只报告；不删除、不收养；清理需显式运维，先备份。

## 5. 文件发布协议

### 5.1 temp 文件

- 根准备：阶段 B `mkdirSync(newRoot,{recursive:true})`；失败 `ARCHIVE_FILE_IO`/`BUSY`；不创建旧根。
- 位置：final 同目录（同卷）；`newRoot`。
- 名字：`.<finalBase>.tmp.a<archive_id8>.t<attemptId>.<pid>.<nonce>`；`archive_id8` 为 archive_id 前 8 位（legacy 用 `l<nameHash8>`）；`attemptId` 为每次调用随机 `randomBytes(8).hex`；总长受 §2.4。
- 打开：`openSync(temp,'wx',0o600)`；`EEXIST` 换 nonce（最多 3 次）；不覆盖别人 temp。
- 写入：循环 `writeSync` 处理 `EINTR`/短写；`fsyncSync`；关闭。
- 清理：发布成功后 `unlink(temp)`；失败只删**本次调用创建**的 temp；不删无法识别归属的 temp。

### 5.2 no-clobber 发布

主路径（支持 hard link）：

1. `linkSync(temp, final)`；成功即同 inode 完整文件；
2. `unlink(temp)`；目录 fsync best-effort（Windows 不支持目录 fsync 时忽略）；
3. `EEXIST` → 目标已存在，走 §3.5；
4. `EPERM/EACCES/EBUSY` → 暂时性 `ARCHIVE_FILE_BUSY`；
5. `ENOTSUP/EMLINK/EOPNOTSUPP` → **fail closed**：`ARCHIVE_FILE_PUBLISH_UNSUPPORTED`，删本次 temp，保持 prepared，**不创建 final、不产生 partial、不重试成写 final**；
6. `EXDEV` → 配置错误 `PUBLISH_UNSUPPORTED`（同上 fail closed）。

**没有 O_EXCL 直接写 final 的 fallback。** 本设计只允许 hardlink no-clobber 主路径；任何“不支持安全发布”的文件系统都停在 `PUBLISH_UNSUPPORTED`，由部署者换卷/换目录，不允许 B 自己降级。仍可检测外部/旧版本留下的 partial final（§5.4/§7），但**本设计不得产生** partial final。

为什么不能直接 rename/O_EXCL 覆盖：

- Windows `MoveFileEx`/`rename` 覆盖、共享锁、杀毒/索引器占用不可靠；覆盖已存在目标不是“只覆盖自己的占位”的 OS 保证；
- 先 `O_EXCL` 占位再 rename，其他进程仍可在 rename 前删除/替换；lstat/inode 校验与 rename 间有 TOCTOU；
- `open(final,'wx')` 后直接写不是原子发布：写一半崩溃会留下 partial final，且无法区分“本 attempt 写的 partial”与“别人的旧文件”，违反“不删除 final”；
- 覆盖旧归档不可恢复，违反 R5；
- 因此只用 `link`（同 inode 完整文件），不支持就 fail closed。

### 5.3 Windows 错误矩阵

| 错误 | 含义 | 分类 | 动作 |
| --- | --- | --- | --- |
| `EEXIST` | 目标/temp 已存在 | 目标冲突/换 nonce | §3.5；temp 重试 |
| `EPERM` | 共享冲突/权限/reparse | 共享暂时性；reparse 确定性 | lstat 后 `BUSY`/`TARGET_NOT_REGULAR` |
| `EACCES` | 权限/只读 | 暂时性 | `BUSY`，保留 prepared |
| `EBUSY` | 文件占用 | 暂时性 | `BUSY` |
| `ENOTSUP`/`EMLINK`/`EOPNOTSUPP` | 不支持 hard link | fail closed | `PUBLISH_UNSUPPORTED`；保持 prepared，不写 final |
| `EXDEV` | 跨卷 | 配置错误 | `PUBLISH_UNSUPPORTED`；保持 prepared |
| `ENAMETOOLONG` | 路径超长 | 确定性 | `PATH_TOO_LONG` |
| `EISDIR`/`ENOTDIR` | 目录/路径段错 | 确定性 | `TARGET_NOT_REGULAR`/`PATH_INVALID` |
| `EIO`/`ENOSPC`/`EDQUOT` | I/O/空间 | 暂时性 | `IO`，保留 prepared |

Windows `TerminateProcess` 不给清理机会；temp/partial final/句柄由 OS 释放；重启协议必须假设残留（§6）。

### 5.4 发布后重读与验证

发布成功后阶段 C 重读 **final**（不是 temp）：

1. `lstat` 普通文件，大小 = 预期字节数；
2. 读全量 bytes，`sha256Buffer(bytes) === expectedDigest`；
3. UTF-8 + `JSON.parse`；失败 `VERIFY_FAILED`；
4. 显式 `producer==='momobit-archive' && wire==='b-archive-v1'`；`version=1`；顶层 `archiveId===row.archive_id`、`fp===row.fp`、`name===row.name`；`events` 数组；
5. 条数 = `expected_count`；id 集合 = 快照/items；无重复/缺失/多余；
6. 逐条 `eventHash(event) === 快照 eventHash`；
7. `idsDigest(ids) === archives.ids_digest`；
8. `from_at/to_at`（若有）与 min/max 一致，不作为 B 写入依据。

任一失败：本 attempt 文件保留、清 temp、保持 prepared、返回 `VERIFY_FAILED`/`PARTIAL`；不 failed。`fileDigest` 必须对字节哈希，禁止 utf8 再哈希（`hash.mjs:59-71`）。

### 5.5 与 SQLite 事务的最终一致性

文件与 COMMIT 无法原子：

1. 文件先完整发布 + fsync；
2. DB 事务 T3；
3. COMMIT；
4. 未知 → `reconcileArchiveFile`；
5. 未提交（absent）→ prepared + 合法文件 → 收养/T3；不重写；
6. 已提交（committed）→ file_written；重复调用幂等；
7. 已提交但 mismatch → 冲突，不覆盖、不 failed；
8. 发布后 DB 确定性失败（仅限不同 owner/本行无 final）→ failed；同 owner 有 final 不 failed；
9. 崩溃 → §6；不假设“回滚文件”，文件是不可变对象。

不变量：**A 行 final 一旦创建，不因 DB/校验失败删除**；删除只允许 temp，或 legacy 本次调用创建、无 DB row、同一调用可证明归属的文件。repair 永不删 final。

### 5.6 锁、deadline 与预算

B 不引入 OS 跨进程文件锁。串行化原语：SQLite `ConnectionGate`（`sqlite-kernel.mjs:54-88`）+ 短事务 `archive_file_intents`（§2.6，唯一键 `(fp,path_key)`）；文件层由 `link` no-clobber 仲裁。Windows 文件锁/网络盘/进程死亡释放不可靠，第二把 OS 锁会制造死锁面；intent 是 DB 行，不依赖 OS 锁。

**FS 与 DB 使用独立预算**，没有单一 30000ms 总预算；**publish/verify 绝不在 `BEGIN IMMEDIATE` 内**：

| 预算 | 阶段 | 上限 | 超时 |
| --- | --- | --- | --- |
| FS-temp | mkdir/open/write/fsync/close temp | 20000ms（单次 fsync 15000ms） | `ARCHIVE_FILE_IO_TIMEOUT` |
| FS-publish | `link` no-clobber | 5000ms | `ARCHIVE_FILE_PUBLISH_TIMEOUT` |
| FS-verify | 重读 final + 校验 | 10000ms | `ARCHIVE_FILE_VERIFY_TIMEOUT` |
| **FS-total** | temp+publish+verify | **35000ms**（20+5+10；各项独立上限，不互相抵扣） | 按阶段 code |
| DB-gate | 等待 ConnectionGate | 5000ms | `ARCHIVE_FILE_LOCK_TIMEOUT` |
| DB-begin | `BEGIN IMMEDIATE` | 5000ms | `ARCHIVE_FILE_DB_BUSY` |
| DB-intent | intent 获取/心跳/释放短事务 | 5000ms | `ARCHIVE_FILE_DB_BUSY`/`INTENT_CONFLICT` |
| DB-update | T3 短事务 | 5000ms | `ARCHIVE_FILE_DB_BUSY` |
| DB-commit | COMMIT / reconcile | 5000ms | `TXN_UNKNOWN`/`RECONCILE_UNAVAILABLE` |
| **DB-total** | gate+begin+intent+update+commit | **25000ms**（5×5s） | 按阶段 code |
| cleanup | 删除 temp/过期 intent | 2000ms | 只记录，不改主结果 |

- 总 worst-case ≤ **FS-total 35s + DB-total 25s = 60s**（cleanup 2s 不计入成功路径；若计入则 62s）。不存在 45s/65s 旧算术。若调用方传 `deadline`（测试/上层），每阶段取 `min(阶段上限, remaining)`；总 deadline 是额外上界，阶段和不得超过它而不报错。
- 阶段 C 严格分为：**C1 短事务**定位 prepared + 获取 intent；**C2 事务外** `archiveReadFile` + 编码；**C3 事务外** temp/write/fsync + `link` + verify；**C4 短事务** T3 + 释放 intent。C2/C3 不持有 `BEGIN IMMEDIATE`，不占 DB 写锁。
- 慢 fsync：FS-temp 超时 → 删自己的 temp、prepared、`IO_TIMEOUT`；不持有 gate，不阻塞无关 DB 写者。
- 慢 verify：final 已发布，超时 → 保留 final、prepared、`VERIFY_TIMEOUT`；不 failed；repair 处理。
- 发布超时：final 可能出现 → 不删、不 failed；prepared + 文件；下一次收养/repair；intent 按 stale 接管。
- COMMIT 超时：一律 COMMIT UNKNOWN → 内部 reconcile（`archiveWriteFile` 内真实调用，不由父进程代调）；不得猜成功/失败。
- DB busy 与 gate deadline 分别计时，不互相抵扣；清理失败只记录。
- `archiveReadFile` 自己获取同一 gate；B 不得在持有 gate/事务时调用（非重入），必须先释放；若检测到重入返回 `ARCHIVE_READFILE_REENTRANT`，不嵌套 `BEGIN`。C 阶段在短事务外读快照，读完再进 T3。

崩溃后锁语义：OS 释放句柄；SQLite 回滚未提交；intent 行可能残留，按 §2.6 stale（120s）接管；残留 temp/partial final 按 §6/§7；不用锁文件/PID 推断所有权（intent 的 pid 只作诊断）。

### 5.7 temp 所有权与 repair 清理

- 每个 writer 只拥有**本次调用**的 temp；名字必须含 `archive_id8` 与 `attemptId`，且与 `archive_file_intents.attempt_id` 一致；不得删除别人的 temp。
- 名字是诊断/归属提示，**不是所有权证明**；所有权以 intent 行 `(archive_id, attempt_id, state)` + 未过期心跳为准。
- `repairArchives` 默认**不删除任何 temp**，只报告 `{path,archiveId,attempt,ageMs,size,activeIntent}`；避免删除活跃写者。
- 独立 `archiveCleanupStaleTemps({olderThanMs=86400000})` 才能删；条件：age > 24h、名字匹配、目标 row 是 prepared、无 final、无未过期 intent、仅 `state='acquired'` 且心跳已过期（`published/t3/abandoning` 永不自动 cleanup）；删除前再 `lstat`/核对；失败只报告。
- 活跃写者期限：intent 心跳未过期（<120s）或 temp age < 2×FS-total（70s，按 35s 计算）视为活跃，永不删；即使 cleanup 也只删 >24h 且无活跃 intent。
- 崩溃后 temp 可留在磁盘；不阻塞 prepared 重试（新 attempt 用新 temp 名）；旧 temp 的 intent 过期后才可标记 stale，repair 仍不自动删。

## 6. 崩溃恢复矩阵

### 6.1 崩溃点与判断

| 崩溃点 | DB | 文件 | 重启判断 | 允许 | 禁止 |
| --- | --- | --- | --- | --- | --- |
| CP1 写文件前 | prepared，digest NULL | 无 final，可能旧 temp | 无本 attempt 产物 | 重试 | 删 prepared/置 failed |
| CP2 temp 写入中 | prepared | 部分 temp | temp 不可信 | 删自己的 temp；重试 | 发布 partial temp/删 final |
| CP3 temp 完成、发布前 | prepared | 完整 temp，无 final | temp 仍不可信 | 删自己的 temp；重试 | 把 temp 当 final/rename 覆盖 |
| CP4 发布后、DB 更新前 | prepared | 完整 final | 合法文件 + prepared | 收养/T3 → file_written | 重写/置 failed/删文件 |
| CP5 UPDATE 后、COMMIT 前 | prepared（回滚） | 完整 final | 同 CP4 | 收养/T3 | 认为已提交/重复发布 |
| CP6 COMMIT 未知 | prepared 或 file_written | 完整 final | `reconcileArchiveFile` 四态 | committed 幂等；absent 重试 T3；mismatch/unavailable 冲突 | 只看 prepared/文件判成功 |
| CP7 COMMIT 成功后、清理前 | file_written+ | 完整 final + 可能 temp | 已提交 | 幂等；清 temp | 回滚状态/重写 |
| CP8 发布后 DB 失败 | prepared | 完整 final | 同 owner 有 final | 保留文件，返回冲突；repair 收养 | 删文件/置 failed/无条件收养 |
| CP9 置 failed 事务中崩溃 | prepared 或 failed | 无本 attempt final | 查 failed+active | 已 failed 幂等；prepared 重做失败事务 | 把 failed 当成功/删文件 |
| CP10 legacy 文件后、DB 前 kill | 无 row | 孤儿 final | 内容等价才收养 | 同内容收养；不同冲突 | 自动删/覆盖 |
| CP11 legacy COMMIT 未知 | 可能 file_written/旧 completed | 孤儿/最终 | 只认 file_written/旧 completed 或等价收养 | 对账/幂等 | 把 prepared 当 completed |

### 6.2 重启后三类结论

**可自动完成**：prepared + 合法 final（CP4/5/6-absent/8）→ 收养/T3；file_written+ 字段一致 → 幂等；COMMIT 已提交 → reconcile confirmed；自己的 temp → 清理；failed+active=0 → 幂等 failed。

**必须保留 prepared**：无 final；partial/完整 temp 未发布；目标暂时占用；IO 超时/ENOSPC；发布后校验失败；COMMIT 未知 reconcile 不能确认；目标归属不明但未分类。

**必须报冲突、不得自动改**：同 id final 不匹配（partial/corrupt/foreign）；file_written/indexed 缺/坏文件；同 id 多条非 failed；不同 owner 占用；DB/digest/count/ids 不一致；legacy 被要求推进/完成；任何删除/覆盖旧文件场景。

### 6.3 禁止规则

- 禁止静默覆盖任何已存在 final；
- 禁止静默删除 A 行 final；legacy 只删本 attempt 验证失败、无 row、可证明归属的文件；
- 禁止删除 prepared/items“修复”；
- 禁止 prepared 当 committed、file_written 当 completed；
- 禁止 repair 代 C/D 建索引/删热区；
- 禁止 `INSERT OR REPLACE` 改 archive_events 归属；
- 禁止未确认归属时把 temp/placeholder 发布为 final；
- 禁止用 `version` 猜 wire 类型。

## 7. `repairArchives` 规则

### 7.1 总原则与四类修复动作

`repairArchives` 是**观察/收养器**，不是第二个归档器，也不是 failed 机器：

- 只处理 A 行（`archive_id IS NOT NULL`）；A 行最多推进到 `file_written`；不调用 `indexArchive`/`completeArchive`；
- **旧 `repairArchives` 必须先被 B feature gate 挡住**：B 未上线/未启用时不得执行任何“prepared 无文件删除/笼统 failed”的旧逻辑；gate 的开关位置与默认关闭由 B 实现（本设计只定契约），不得靠“以后改 store”；
- legacy 行只读：不推进、不完成、不删热区、不删文件、不 failed；
- **不删除 prepared 无文件行**；不删除任何 final；不删除活跃 temp；不自动 abandon（只报告 `abandonable`）；
- 所有状态变更条件 UPDATE + 同一短事务；失败进 `conflicts/errors`；
- 与 `archiveRead`/`archiveReadFile`/`archiveInspect` 职责分开。

修复动作必须按错误类型分类，**不得把 prepared/file_written/indexed 笼统标 failed**：

| 类别 | 条件 | 动作 |
| --- | --- | --- |
| 可删除 | temp 且已证明 stale、无活跃 intent、age>24h、row prepared、无 final | 仅 `archiveCleanupStaleTemps`；repair 只报告 |
| 可 failed | 仅 §3.6 白名单 + 同 id 任意路径无 final + 无活跃写者 + intent 可获取；且由显式 B 操作触发 | **不由 repair 自行触发**；repair 只报告 `failable`，调用方显式 `markPreparedFailed` |
| 只报告 | 缺快照/坏快照、file_written 缺/坏文件、prepared 无文件、temp 活跃、mismatch、IO/busy、unsupported、historical-completed | `conflicts`/`stillPending`；不改状态 |
| 必须人工 | 同 id 多行、跨 fp 同 path、目标 foreign/非普通、header/DB 不一致、快照不可重建 | `conflicts`；不覆盖、不 failed、不删 |

### 7.2 A 行规则

| 初始 | 文件 | 动作 | 结果 |
| --- | --- | --- | --- |
| prepared | 快照缺失、无 final/temp | **不读 events、不回填**；报告；可由 B abandon 或 A 迁移 | `snapshot-missing`；不 failed |
| prepared | 快照缺失、有合法 final | 不 `backfillFromFile`、不读 events；报告 | `snapshot-missing-final`；不 T3 |
| prepared | 快照损坏/不一致 | 保留 prepared；报告 conflict；不覆盖、不 failed | `conflicts: snapshot-invalid` |
| prepared | 无 final、无 temp | 保留 | `stillPending: awaiting-file` |
| prepared | temp（活跃/stale 任意） | 只报告；默认不删 | `temp-reported`；不发布 |
| prepared | 合法 final（快照+wire+header+digest/count/ids/hash 全等） | 全局归属检查 → T3 | `recovered: prepared+file → file_written` |
| prepared | final partial/corrupt/不等价 | 冲突；保留 prepared | `conflicts: file-mismatch`；不 failed |
| prepared | 目标非普通/逃逸/保留名 | 报告；不自动 failed | `conflicts: target-invalid`；可显式 failed |
| file_written | 快照缺失/损坏 | 报告；不推进、不回填 | `conflicts: snapshot-missing/invalid` |
| file_written | final 合法 | 只验证 | `verified`；不推进 |
| file_written | 缺/坏/digest 不符 | 冲突；保持 | `conflicts: file-lost/corrupt` |
| indexed | 任意 | 只读报告 | 不改 |
| completed | 任意（含无快照） | 跳过 | 不读不删不回填；historical-completed 明确允许 |
| failed | 任意 | 跳过；若 active=1 只释放 active（不删行、不改 status） | `stillPending: failed` |

`file_written` 缺/坏**不自动 failed**：B 已发布验证过，之后丢失/损坏可能外部原因；自动 failed 会释放 claim、让 A 重试，但旧 row/路径仍可能被 C/D 引用。保留证据报冲突。

### 7.3 legacy 行规则

| 初始 | 动作 | 结果 |
| --- | --- | --- |
| prepared，无文件 | 保留；报告 | `legacy: awaiting-file`；绝不删除（修正 `store.mjs:537-544`） |
| prepared，有文件 | 只读检查存在/可解析 | `legacy: file-present`；不 markFileWritten |
| file_written | 只读 | 报告；不推进 |
| indexed | 只读 | 不完成 |
| completed | 跳过/只读 | 不删不改 |
| failed | 跳过 | 不删 |

legacy 的 completed 由 `archiveWrite` 自己的原生命周期完成；repair 永不代完成，也不把 legacy 改造成 A 行。

### 7.4 全局路径归属检查（任何 T3/abandon 前）

`assertNoForeignTarget` 必须扫描**全表** `archives`（跨 fp、含 failed、含 legacy），不能只看当前 row：

1. 目标候选：A `[newRoot/path]`；legacy 相对 `[newRoot/path, oldRoot/path]`；绝对 `[path]`；
2. 每个候选做 `resolve` + Windows `toLowerCase()`，与所有 row 的 path 归一化比较；同时查 `archive_file_intents` 的 `path_key`；
3. 若匹配到不同 `ownerKey` 且非“纯 failed 死行” → `ARCHIVE_FILE_TARGET_OWNED`，不收养；
4. 若匹配到同 owner 的 final → 允许收养，但必须同 id/path/fp/header 等价；
5. 若多个 row 指向同一文件（跨 fp）→ `conflicts: cross-fp-path`；**绝不把同一文件给两个 archive_id**；
6. 纯 failed 死行判据：`status='failed' AND active=0 AND digest IS NULL` 且该行所有 candidate 路径无 final；满足才不阻塞新 owner；
7. 检查与 T3/abandon 同一 `BEGIN IMMEDIATE`；条件 UPDATE 失败则重读归因；跨进程靠 intent，不靠扫描缓存。

### 7.5 修复动作与 DB 状态

- `prepared + 合法 final`：确认 `archive_items` **全量**（不按 active 过滤）且 claim 属于本 name；验证 `archiveReadFile` 快照 + final（显式 producer/wire/header/digest/count/ids/hash）；全局归属；T3 `UPDATE ... WHERE status='prepared' AND digest IS NULL`；changes=0 重读，已 file_written+ 且一致则幂等，否则 conflict；**不释放 active（保持 1）**、不写 archive_events、不删 events。
- **快照缺失/损坏不由 B 回填**：A §6.3 historical-completed 不回填；prepared 缺快照由 A 迁移或 B abandon；repair 只报告。B 任何路径都不读 events 重建。
- `prepared + temp`：只报告；删除仅由独立 cleanup（§5.7）。
- `prepared + 无文件`：`stillPending`；可报告 `abandonable`（前置满足时），但 repair 不调用 abandon。
- `failed`：若 active=1，同一事务 `UPDATE archive_items SET active=0`；不改 archives 其他字段；不删。
- 所有写入 gate + `BEGIN IMMEDIATE`；单个任务失败不中断其它任务；返回 `{recovered,stillPending,conflicts,errors,legacy}`，每项含 `name/archiveId/status/action/code/message`。
- `error` 只在显式 `markPreparedFailed` 时写；repair 不因暂时性/快照/文件错误置 failed。

### 7.6 与 `archiveRead`/`archiveInspect` 的边界

| API | 允许 | 禁止 |
| --- | --- | --- |
| `archiveWriteFile` | 读 row/items/snapshot；发布/T3；确定性 failed | 读 events；写 archive_events；删热区；C/D |
| `repairArchives` | 读/验证；T3 到 file_written；failed 释放 active；报告 temp/abandonable | 删 prepared/final；index/complete；legacy 推进；删 temp；读 events 回填 |
| `archiveRead`（A-05） | 读 row；解析路径；读 final；验 digest；返回 payload | 改状态/文件；读快照替代文件；清 temp |
| `archiveReadFile`（A） | 获取 gate、检查 poison；只读 snapshot；校验 metadata/items；返回 events | 读 events；写/回填；写文件；嵌套 gate |
| `archiveInspect` | 读 row；报告 status/path/legacy/targetKind/temp/final/digestMatch | 改状态/文件；清理；修复 |
| `archiveWrite` legacy | 文件 no-clobber；原 completed 生命周期；旧 completed 幂等；active 释放；`{file,digest,count}` | 改 A 行；删 events；进入 B intent/failed/repair 状态机；覆盖 |

`archiveInspect` 的 `targetKind`：`absent/regular/directory/symlink/reparse/other`；`finalExists`、`tempFiles[]`、`legacy`、`legacyShadowed`、`caseCollision`、`digestMatch`（false/null）；只读。

## 8. 幂等与并发

### 8.1 同一 `archive_id` 重复执行

| 当前 | 第二次行为 | 返回 |
| --- | --- | --- |
| prepared，无 final | 正常执行 | `file_written` |
| prepared，合法 final | 收养 + T3，不重写 | `file_written, recovered:true` |
| prepared，partial/corrupt | 冲突；**不 failed** | `PARTIAL`/`VERIFY_FAILED` |
| file_written，一致 | 幂等 | `{status:'file_written',already:true}` |
| file_written，缺/坏 | 冲突 | `MISSING`/`VERIFY_FAILED` |
| indexed/completed，一致 | 只读幂等 | 当前状态 `already:true` |
| failed | 终态 | `ARCHIVE_FILE_FAILED` |
| 多条非 failed | 冲突 | `ID_AMBIGUOUS` |

幂等返回含 `digest/count/idsDigest/path/name`；不能从“成功”推断 C/D 完成。

### 8.2 同 `archive_id` 并发（intent 互斥，无 fallback）

场景：两进程同 id，均看到 prepared。**没有 O_EXCL 直接写 final 的 fallback，因此不会出现本设计产生的 partial final。**

| 步骤 | P1 | P2 |
| --- | --- | --- |
| 初始 | prepared | prepared |
| C1 短事务 | 获取 `(fp,path_key)` intent（attempt1，acquired） | 尝试同 key → `ARCHIVE_FILE_WRITER_ACTIVE`；不写文件、不改状态 |
| C2/C3 | temp/write/fsync + link + verify | 等待/重试；可读 row，仍 prepared |
| C4 | T3 → file_written；intent released | 重试 C1：读 row 已 file_written，校验 final 等价 → 幂等 `already:true` |
| P1 在 C2 崩 | prepared + temp；intent acquired 过期前仍活跃 | P2 不得接管；返回 `WRITER_ACTIVE` |
| P1 在 C3 后、C4 前崩 | prepared + 完整 final；intent 可能 acquired | intent 未过期：P2 `WRITER_ACTIVE`；过期后 P2 获 intent，收养完整 final → T3；**不 failed、不重写** |
| P1 在 T3 后崩 | file_written；intent 可能残留 | P2 幂等；过期 intent 由 cleanup 释放；**一个文件、一个终态** |

要求：两进程 barrier（P1 `afterPublish` 或 `pauseAt` ready；P2 等 ready 后启动）；断言只有一个 final、一个 file_written、无 failed、无孤儿 row；P2 不得删除/覆盖 temp/final；P2 不得把 partial 当合法（本设计不产生 partial）。

### 8.3 不同 `archive_id`/owner 抢同一目标

- DB：同 fp `ux_archives_fp_path`；跨 fp 由 `assertNoForeignTarget`；
- 文件：`link` 只有一个成功，另一个 `EEXIST`；无 `O_EXCL` 直写；
- 失败方：不同 owner 且本行无 final → 确定性 `TARGET_OWNED` + failed + active=0；不得收养/删对方文件；若同 id 已有 final → **禁止 failed**，冲突保留；
- 同内容也不共享；不同 id 一律冲突；
- 大小写变体归一化后同目标；`inspect` 报 `caseCollision`；
- 两个都 prepared 的 case-alias：`(fp,path_key)` intent 串行；先到者发布，后到者 `WRITER_ACTIVE`/预检见 owner；若先到者最终纯 failed 死行（无 final/digest），后到者可发布；最终恰好一个 file_written。

### 8.4 两个进程/事务分工

| 原语 | 作用 |
| --- | --- |
| `ConnectionGate` | 进程内连接互斥/事务栅栏；不跨进程 |
| `BEGIN IMMEDIATE` + busy_timeout | 跨进程 DB 写互斥；只覆盖短事务 C1/C4 |
| `archive_file_intents` | 跨进程同 `(fp,path_key)` 唯一写者；stale 120s 接管；覆盖发布/verify 的 T3 前窗口 |
| `archives.name` PK / `ux_archives_fp_path` / `ux_archive_items_claim` | 身份/路径/claim |
| `link` | 跨进程 no-clobber 最终仲裁 |
| OS 文件锁 | **不使用**；目标锁会引入死锁/孤儿锁 |

### 8.5 failed 重试与 A 指纹

- 不带 `archiveId`：A 排除 failed（`archivePrepare:423`）→ 新 id/name/path；旧 failed 保留；
- 带 `archiveId`：A 复用 id，生成新 name/path（`:454-473`）；B 只取非 failed 唯一行；
- 旧 failed path 仍占 `ux_archives_fp_path`；新 attempt 新 path；
- 若未来 A 允许复用 failed name/path，B 的全局预检/唯一索引会拒绝；另立设计。

## 9. API/实现改动清单（不写代码）

### 9.1 A 侧（B 的前置，不在本轮实现）

| 项 | 内容 |
| --- | --- |
| `archive_snapshots` | A 快照设计 §3.2；与 prepare 同事务；不可变触发器 |
| `archiveReadFile` | A 快照设计 §8.2；只读快照、不读 events；共享 `ConnectionGate` |
| `archivePrepare` | 插快照；recovered 校验/回填；**B 不回填旧行**；历史回填由 A 迁移负责 |
| `archiveRead` | **不改**；A-05 行为保留 |

### 9.2 内核 `sqlite-kernel.mjs`

| 项 | 改动 |
| --- | --- |
| `archiveDir` | `:98` 旧根 → `archiveRootFor(dbPath)` 新根；`legacyArchiveDir` 保留旧根；`:99` mkdir 新根 |
| `meta()` | `archiveDir=newRoot`、`legacyArchiveDir=oldRoot`；A-25 断言 B 实现时更新 |
| `archiveWriteFile` | 新增；签名 `async ({archiveId, deadline})`；只处理 A 行；返回 §8.1 |
| `reconcileArchiveFile` | 新增只读；内部调用；返回 committed/absent/mismatch/unavailable/failed |
| `commitArchiveFileOrUnknown` | 新增；COMMIT 未知专用；不复用 prepare 语义 |
| `archiveWrite` | **恢复 A 基线语义**（`:355-393`）：gate、completed、`{file,digest,count}`；按裁决不写 archive_events；只加 no-clobber/内容等价/路径兼容；不进 A/B 状态机 |
| `archiveRead` | 保留 A-05；仅统一路径解析（新根/legacy 回退/绝对），不改文件+digest 语义 |
| `archiveInspect` | 报告 legacy/targetKind/tempFiles/digestMatch；不清理 |
| `markPreparedFailed` | 新增内部；同事务 failed+active=0；硬条件 §3.6 |
| `reconcileFailedArchive` | 新增内部；只认 failed+active=0 |
| `archiveAbandonPrepared` | 新增；§3.10；prepared 唯一显式放弃出口 |
| `archive_file_intents` | 新增表/短事务 helper（acquire/heartbeat/release/reap）；§2.6 |
| `assertNoForeignTarget` | 新增内部；跨 fp/根/大小写；全表 + intent |
| `testHooks` | `createSqliteKernel(opts)` 新增受控 hook 契约；生产关闭 |

### 9.3 store `store.mjs`

| 项 | 改动 |
| --- | --- |
| `archivePathFor`（`:125-129`） | 绝对原样；A 相对新根；legacy 新→旧；不拼绝对 |
| `readArchivePayload`（`:131-151`） | 统一解析；返回 bytes/digest/payload/path/legacy；不读 prepared digest |
| `verifyArchive`（`:154-176`） | prepared 不允许 `requireDigest`；file_written+ 校验 digest/count/ids |
| `repairArchives`（`:531-584`） | 重写：A 只到 file_written；legacy 只读；不删 prepared；不 index/complete；不删 temp；不读 events 回填；全局归属；failed 释放 active；只报告 failable/abandonable |
| `openStore`（`:104-107`） | 新根；新增 `legacyArchivesDir`；`archivesDir` 不再当 legacy 根 |
| 其它 store API | 不碰 |

### 9.4 helper 与测试文件（未来实现）

| 文件 | 内容 |
| --- | --- |
| `init.mjs` | `archiveRootFor`/`archiveAbsPath`/`archiveRelPath` 格式不变；新增 `legacyArchiveRootFor`/`isSafeArchiveName`/`resolveArchiveAbsPath` |
| `archive-wire.mjs`（建议） | `BWireV1`/`LegacyWire` 显式 producer、`projectEvents`、`wireDigest`、`legacyContentEquivalent`；只依赖 `hash.mjs` |
| `hash.mjs` | 不改算法；字节级 `sha256Buffer`/`fileDigest` |
| `archive-b.test.mjs` | 测试合同 §10 |
| `archive-b-fixture.mjs`/`archive-b-child.mjs` | fixture/真实子进程 |

### 9.5 明确不碰

- 不改 A `schema.sql`/不新增 A 列；B 未来实现可新增独立的 `archive_file_intents` 表（§2.6），但本轮不写 schema；
- 不改 `migrate.mjs` 默认根（P3）；
- 不改 A `archivePrepare`/`archiveRead` 语义（快照由 A 设计前置）；
- 不改 C/D、life-archive、port、调度器、生产目录、`plugins-src`；
- 不合并、不部署、不恢复桃桃、不启动 B 代码。

## 10. 可执行测试合同

### 10.1 harness 与 `createSqliteKernel(opts)` hook 契约

未来实现必须提供：

- `whale/tests/archive-b.test.mjs`
- `whale/tests/helpers/archive-b-fixture.mjs`：`makeTempDb()`（空格/中文路径变体）、`seedEvents`、`prepareArchive`、`readRow/readItems/readSnapshot`、`listFiles/fileBytes/fileDigest`、`assertRow/assertFiles`；
- `whale/tests/helpers/archive-b-child.mjs`：CLI `--db --archive-id --mode write|legacy|repair --hook <point> --ready <file> --exit <file> --timeout <ms>`；启动后执行，ready 文件写后 `fsync`；默认等父进程 kill；`--self-kill` 在 hook 后自杀；
- `createSqliteKernel(opts)` 扩展（设计契约，不实现）：

```js
createSqliteKernel({
  dir, fp, clock,
  testHooks: {                       // 仅测试；生产必须不可达
    beforeBegin(stage, ctx),          // stage: 'C1'|'C4'|'abandon'|'repair'; 事务外，抛错=不改
    afterPublish(ctx),                // final link 成功、verify 前；事务外
    afterCommitBeforeReturn(ctx),     // 真实 COMMIT 后、函数返回前；事务外
    forcePublishMode(mode),           // 'normal'|'unsupported'|'busy'|'exists'
    pauseAt(point, readyPath, releasePath), // 写 ready+fsync 后轮询 release；kill 用
    failAt(point, error)              // 抛指定错误；必须向上传播
  },
  allowTestHooks: true                // 仅 NODE_TEST_HOOKS=1 且 NODE_ENV!=='production' 且此开关
})
```

生产门控（硬）：

- 只有 `process.env.NODE_TEST_HOOKS === '1'` **且** `process.env.NODE_ENV !== 'production'` **且** `opts.allowTestHooks === true` 才接受 hook；任一不满足，启动 `KERNEL_OPTIONS` 错误（**不能静默忽略**，否则测试可能误以为注入了）。
- hook 只能由测试 fixture 传入；生产 port 不暴露；hook 抛错必须传播并按阶段回滚，不得吞成成功。
- 时序：`beforeBegin` 在 `BEGIN` 前（事务外）；`afterPublish` 在 `link` 后、verify 前（事务外）；`afterCommitBeforeReturn` 在真实 `COMMIT` 后（事务外）；`pauseAt` 在指定点写 ready 文件（含 `fsync`）后阻塞；`failAt` 在点内抛错。
- **COMMIT UNKNOWN 必须由 `archiveWriteFile` 内部触发 reconcile**：`afterCommitBeforeReturn` 执行真实 COMMIT 后抛 `TXN_UNKNOWN`，测试只调用 `archiveWriteFile`，不得父进程手工调 `reconcileArchiveFile`。
- 四态：committed（真实 COMMIT 后抛 unknown，reconcile 见 file_written 全等）；absent（`failAt('beforeCommit')` 让真实事务回滚，reconcile 见 prepared）；mismatch（真实 COMMIT 后、reconcile 前用独立连接改 digest）；unavailable（真实 COMMIT 后毒化/关闭连接）。四态都必须断言返回值与后续 repair 行为。

### 10.2 测试矩阵（每项固定字段）

字段：**初始 DB / 初始文件 / 操作 / 故障注入 / ready/exit / 预期 DB / 预期文件 / 断言**。无故障写“无”；无文件写“无 final/temp”；kill 测试必须 `exitCode===null` 且 hook 标志文件存在。为控制篇幅，下面每条至少写初始/操作/预期三项；未单列“故障/ready/exit”的即无故障、父进程同步返回 0；E 组（崩溃）每条必须单列 hook、ready 信号与 kill 方式，不得省略。

#### A. 正常、快照与 wire

**TB-01 正常 A 行：快照 → 文件**
- 初始 DB：A prepared + snapshot（2 事件），items active=1。
- 初始文件：无。
- 操作：`archiveWriteFile(id)`。
- 故障：无；同步返回 0。
- 预期 DB：file_written；digest=文件字节；count=2；ids_digest 不变；active=1（B 不释放，C/D 完成才置 0）；archive_events=0；events=2。
- 预期文件：`newRoot/<name>.json`；显式 BWire；无 temp。
- 断言：C1–C13；`events` 未被读；快照顺序；逐条 hash；digest 字节。

**TB-02 events UPDATE 后仍写快照原值**
- 初始：prepared+snapshot；`UPDATE events SET text='changed'`。
- 文件：无。
- 操作：write。
- 故障/exit：无。
- 预期 DB：file_written；digest 按快照原值；events 仍是 changed。
- 文件：wire 的 text 是 prepare 时值，非 changed。
- 断言：B 不读 events；wire 与 A 快照一致；SQL 代理断言无 `FROM events`。

**TB-03 events DELETE 后仍写快照原值**
- 初始：prepared+snapshot；删一条热区 event。
- 操作：write。
- 预期：成功 file_written；文件含被删事件；events 仍缺。
- 断言：不因 events 缺失失败；快照唯一来源。

**TB-04 快照缺失/损坏**
- 初始：A prepared，删 snapshot（或改 payload/digest）。
- 文件：无。
- 操作：write。
- 预期 DB：prepared，digest NULL，active=1；**不 failed**。
- 文件：无。
- 断言：`ARCHIVE_SNAPSHOT_MISSING`/`INVALID`/`DIGEST_MISMATCH`；不读 events；repair 只报告，不回填。

**TB-05 独立 golden bytes**
- 初始：prepared+snapshot，固定 2 事件。
- 操作：write。
- 预期：文件字节等于 fixture 中**手写**的 golden BWire 字节。
- 断言：不调用实现 `BWireV1` 生成期望；golden SHA 固定；producer/wire/排序/投影。

#### B. TA-9、wire、legacy

**TB-06 同 id 完整等价幂等**
- 初始：file_written 一致；文件完整。
- 操作：write。
- 预期：DB 不变；`already:true`；文件字节/mtime 不变；无 temp。
- 断言：不重写；digest/count/ids 全等。

**TB-07 同 id 完整不等价：不 failed**
- 初始：prepared；同 id final 完整但内容不同。
- 操作：write。
- 预期 DB：prepared，digest NULL，active=1；`TARGET_EXISTS`；不 failed。
- 文件：不变。
- 断言：`markPreparedFailed` 不执行；同 owner final 硬条件。

**TB-08 同 id partial/corrupt：不 failed**
- 初始：prepared；同 id final 截断/损坏。
- 操作：write。
- 预期：prepared；`FILE_PARTIAL`/`VERIFY_FAILED`；active 1；不 deleted。
- 断言：不覆盖、不 failed、repair 报 conflict。

**TB-09 legacy completed 同内容幂等**
- 初始：legacy completed row，items active=1；旧 LegacyWire 文件。
- 操作：`archiveWrite(name,samePayload)`。
- 预期 DB：仍 completed；active=0；无新 row；archive_events/events 不变。
- 文件：字节/mtime 不变。
- 断言：内容等价按 count+ids+eventHash；不是 newWire digest；释放历史 active。

**TB-10 legacy 无 row 新写恢复原 completed 生命周期**
- 初始：无 row；events 热区。
- 操作：`archiveWrite`。
- 预期 DB：archives completed（archive_id NULL）；items active=0（完成时释放 claim）；archive_events=0（按裁决不写）；events 不删。
- 文件：LegacyWire 新根；无 temp。
- 断言：返回 `{file,digest,count}`；不进入 B intent/failed/repair；不新增 C/D；现有 legacy 测试不回归（archive_events 断言见 Q1，按裁决不写是该测试的预期变更）。

**TB-11 legacy 不同内容冲突**
- 初始：legacy completed + 文件；payload 改一条。
- 操作：archiveWrite。
- 预期：`ARCHIVE_NAME_TAKEN`；DB/文件不变；不 failed。
- 断言：不覆盖、不 REPLACE。

**TB-12 wire producer 判别**
- 初始：文件分别为 BWire、LegacyWire、未知 producer、仅 `version:1` 无 producer。
- 操作：A/legacy 读取/收养。
- 预期：BWire 只被 A 认；LegacyWire 只被 legacy 认；未知 producer/仅 version 均 foreign。
- 断言：`version` 不决定类型；显式 producer/wire。

#### C. 路径

**TB-13 新/旧根隔离**
- 初始：A prepared；旧根预置同名不同内容。
- 操作：write；`archiveRead`。
- 预期：新根新文件；旧根字节不变；`archiveRead` 读新根（A 行）；`meta.archiveDir=newRoot`。
- 断言：A 不回落旧根。

**TB-14 legacy 新→旧回退/绝对**
- 初始：legacy 相对仅旧根；另一 legacy 绝对路径。
- 操作：archiveRead。
- 预期：相对读旧根；绝对原样；不拼根。
- 断言：digest 匹配；绝对不变。

**TB-15 A 行不读旧根**
- 初始：A prepared，仅旧根有同名。
- 操作：write/read。
- 预期：write 新根发布；read 新根；旧根不参与。
- 断言：旧根文件字节不变。

**TB-16 非 ASCII/空格**
- 初始：临时目录含中文/空格；prepared。
- 操作：write/read。
- 预期：成功；路径编码正确。
- 断言：`fileURLToPath`（`sqlite-adapter.test.mjs:18`）与 `:507` 修复；无双重编码。

#### D. repair

**TB-17 prepared 无文件**
- 初始：A prepared；无文件/temp。
- 操作：repair。
- 预期：仍 prepared；items 保留；`awaiting-file`；不删不 failed。
- 断言：修正 `store.mjs:537-544`。

**TB-18 prepared + 合法 final**
- 初始：prepared+snapshot；合法 BWire final。
- 操作：repair。
- 预期：file_written；digest/count；active=1；不 index/complete；events 不删。
- 断言：全局归属；快照/文件双向校验；T3 changes=1。

**TB-19 prepared + partial/corrupt**
- 初始：prepared；final 截断/坏。
- 操作：repair。
- 预期：prepared；conflict；不 failed/不删。
- 断言：不覆盖、不完成。

**TB-20 file_written 缺/坏**
- 初始：file_written 缺/坏；indexed 缺/坏；completed 正常。
- 操作：repair。
- 预期：file_written/indexed 不变；conflicts；completed 跳过。
- 断言：不 failed、不降级、不创建。

**TB-21 legacy repair 只读**
- 初始：legacy prepared/file_written/indexed 各状态；文件合法。
- 操作：repair。
- 预期：状态全不变；不 index/complete；不删 events/文件/active。
- 断言：legacy 只读。

**TB-22 跨 fp 同 path 全局归属**
- 初始：两个不同 fp A prepared，归一化 path 相同；一个合法 final。
- 操作：repair 第二个。
- 预期：冲突 `TARGET_OWNED`；第二个保持 prepared；不 failed/不收养；文件仍属于第一个。
- 断言：`assertNoForeignTarget` 扫描全表；同一文件不归两个 id。

**TB-23 failed+active=1 repair**
- 初始：failed row，active=1。
- 操作：repair。
- 预期：active=0；failed 不变；不删。
- 断言：释放泄漏；不改状态。

#### E. 崩溃（真实子进程）

**TB-24 CP1 before-temp kill**
- 初始：prepared；无文件。
- 操作：child write；hook `before-temp` ready；父 TerminateProcess。
- 预期 DB：prepared；digest NULL；active=1。文件：无 final/temp。
- 断言：`exitCode===null`；hook 标志；重试成功；不 failed。

**TB-25 CP2 mid-temp kill**
- 初始：prepared。
- 操作：hook `mid-temp` ready；kill。
- 预期：prepared；部分 temp，无 final。
- 断言：重试清自己 temp；不发布；最终完整。

**TB-26 CP3 temp-ready kill**
- 初始：prepared。
- 操作：hook `temp-ready` ready；kill。
- 预期：prepared；完整 temp，无 final。
- 断言：不把 temp 当 final；清理后重写。

**TB-27 CP4 after-publish kill**
- 初始：prepared。
- 操作：hook `after-publish` ready；kill。
- 预期：prepared；完整 final；无 temp。
- 断言：重启收养 → file_written；文件不重写；一个文件。

**TB-28 CP5 after-update kill**
- 初始：prepared。
- 操作：hook `after-update` ready；kill。
- 预期：prepared（回滚）；digest NULL；完整 final。
- 断言：同 TB-27；不重复发布。

**TB-29 CP6 committed unknown**
- 初始：prepared。
- 操作：hook `commit-unknown` 执行真实 COMMIT 后抛 unknown；**archiveWriteFile 内部** reconcile。
- 预期：file_written；正确字段；完整 final。
- 断言：返回成功/幂等；测试未手工 reconcile；DB committed。
- 四态之一。

**TB-30 CP6 absent unknown**
- 初始：prepared。
- 操作：hook `before-commit` 真实 COMMIT 失败/抛错；内部 reconcile。
- 预期：prepared；digest NULL；完整 final。
- 断言：返回 `TXN_UNKNOWN`（`absent`）；不判成功；重试 T3 → file_written。

**TB-31 CP6 mismatch unknown**
- 初始：prepared。
- 操作：`after-commit` 真实提交后改 `archives.digest`（注入）；内部 reconcile。
- 预期：file_written 但字段 mismatch；返回 `RECONCILE_MISMATCH`；不 failed；文件保留。
- 断言：不覆盖、不删、不降级。

**TB-32 CP6 unavailable unknown**
- 初始：prepared。
- 操作：`after-commit` 真实提交后关闭/毒化连接；内部 reconcile 读失败。
- 预期：DB 可能 file_written；返回 `TXN_UNKNOWN`（`unavailable`）；不 failed。
- 断言：不在同连接继续 T3；重开/repair；文件保留。

**TB-33 CP7 after-commit cleanup**
- 初始：prepared。
- 操作：hook `after-commit` 让 child 退出（不 kill）或残留 temp；父等待。
- 预期：file_written；temp 可能残留；下次幂等清。
- 断言：残留 temp 不阻塞；不重复写。

**TB-34 CP8 after publish DB fail**
- 初始：prepared。
- 操作：hook `db-fail` 在 T3 前让事务失败（非 COMMIT fake）。
- 预期：prepared；完整 final；不 failed（同 owner final）。
- 断言：返回冲突/暂时性；重试收养；不删文件。

**TB-35 CP9 failed txn kill**
- 初始：prepared，确定性目标占用；`markPreparedFailed`。
- 操作：hook `before-commit` kill（真实）。
- 预期：prepared 或 failed；active 对应。
- 断言：reconcileFailedArchive 只认 failed+active=0；未提交重做；不把 prepared 当 failed。

**TB-36 CP10 legacy after file kill**
- 初始：无 row。
- 操作：legacy write；hook `after-publish` kill。
- 预期：无 row；孤儿 LegacyWire。
- 断言：同内容收养 → file_written；不同冲突；不删。

**TB-37 CP11 legacy COMMIT unknown**
- 初始：无 row。
- 操作：legacy write；hook `commit-unknown`。
- 预期：file_written 或旧 completed；文件存在。
- 断言：只认 file_written/旧 completed；不把 prepared 当 completed。

#### F. 并发/deadline/失败

**TB-38 两进程同 id**
- 初始：prepared。
- 操作：两 child 同时 write（不同连接）；barrier。
- 预期：一个 file_written；一个幂等；一个 final；无 temp。
- 断言：无重复写；无 failed；无 SQLITE_BUSY 泄漏。

**TB-39 无 hardlink fail-closed（禁止 fallback）**
- 初始：prepared；`forcePublishMode('unsupported')` 注入 `ENOTSUP`。
- 操作：write。
- 预期 DB：prepared；digest NULL；active=1；无 failed；`PUBLISH_UNSUPPORTED`。
- 文件：无 final；无 partial；temp 已删（或保留可清理）。
- 断言：不调用 `open(final,'wx')`；不重试成写 final；`afterPublish` 未触发；release intent；可换盘重试成功。
- 负向：扫描工作树最终文件数必须是 0；`ARCHIVE_FILE_PARTIAL` 不得由本设计产生。

**TB-40 不同 id 同 path/case**
- 初始：两 A prepared，path `name.json`/`NAME.json`（Windows 同目标）。
- 操作：两 child 并发。
- 预期：恰好一个 file_written；另一个不同 owner + 无 final → failed+active=0；不共享。
- 断言：归一化 + no-clobber；失败方不删。

**TB-41 跨 fp 同 path**
- 初始：两个不同 fp A prepared，同 path。
- 操作：两个 write。
- 预期：一个成功；另一个 `TARGET_OWNED`（不同 fp）→ failed；一个文件。
- 断言：全表预检；不收养。

**TB-42 慢 fsync deadline**
- 初始：prepared；另一无关写者。
- 操作：hook `slow-fsync` > FS-temp；另一连接写 events。
- 预期：B `IO_TIMEOUT`，prepared，无 final/仅 temp；无关写者成功。
- 断言：fsync 不在 gate/DB 锁内；无单一 30s 总预算；不 failed。

**TB-43 确定性 failed + active**
- 初始：prepared；目标被不同 owner 占用（无本行 final）。
- 操作：write。
- 预期：failed+error；active=0；items 保留；同事务；文件不变。
- 断言：`markPreparedFailed` 硬条件；不删文件。

**TB-44 failed 重试**
- 初始：TB-43 后 failed。
- 操作：A prepare 同 ids（带/不带 id）。
- 预期：不带 id 新 id/name/path；带 id 同 id 新 name/path；旧 failed 保留；B 只认新非 failed。
- 断言：A 指纹排除 failed；新 path 不撞旧。

**TB-45 同 id partial 并发不得 failed**
- 初始：prepared；一个 partial final（本 owner）。
- 操作：两个并发 write / 一个重试。
- 预期：均不 failed；一个最终完成或冲突；active 1。
- 断言：复现 review P0；无孤儿 row。

**TB-46 清单/快照不一致（C3、C9）**
- 初始：prepared+snapshot；分别注入：`expected_count` 与 items 不符、items 有重复 `event_id`、items 有 NULL `event_hash`、snapshot events 数与 payload 不符。
- 文件：无 final/temp。
- 操作：write。
- 预期 DB：prepared；digest NULL；active=1；**不 failed**；`last_error.code=ARCHIVE_FILE_SOURCE_INVALID`；不发布。
- 文件：无 final/temp；已有 foreign 文件不动。
- 断言：`buildTree`/`validate` 在任何 temp 创建前失败；不读 events；repair 只报告。

**TB-47 认领被抢/失效（C5 + C10）**
- 47a 初始：prepared+snapshot；`archive_items.active=0`（或改成另一 `archive_id`）。文件无。操作 write。预期：prepared；active 保持注入值；`ARCHIVE_FILE_SOURCE_INVALID`/`ARCHIVE_EVENT_CLAIMED`；**不 failed**；不发布、不创建 temp。
- 47b 初始：prepared+snapshot；正常发布。操作：`afterPublish` hook 在同一 `(fp,path_key)` 抢走 claim（active 改 0 或换 owner），再走 C4 T3。预期：T3 `UPDATE ... WHERE status='prepared' AND digest IS NULL` 影响 0 行；重读判定 `ARCHIVE_EVENT_CLAIMED`/`SOURCE_INVALID`；file_written 不成立；final 保留、不覆盖、不重试发布；**不 failed**。
- 断言：T3 条件与 C10 完全一致（`status='prepared' AND digest IS NULL` + 全量 items active/claim 复核），不是“重试发布”；C5 与 C10 两个时机都覆盖。

**TB-48 同 id foreign / 不同 owner partial（2D 表边界）**
- 初始 A：prepared；目标已有同 id 的 foreign 完整文件，DB 无该 path 行。
- 初始 B：prepared；目标已有不同 owner 的 partial 文件（该 owner 的 A 行存在）。
- 操作：分别 write。
- 预期 A：prepared；`TARGET_OWNED`；active 1；**不 failed**；不删/覆盖。
- 预期 B：failed；`TARGET_OWNED`；active 0；不删 partial。
- 断言：同 id 任何 final 均不 failed；不同 owner + 无本行 final 且非暂时性才 failed。

**TB-49 repair 不删活跃/stale temp**
- 初始：prepared；temp 名含 archive_id/attempt；分别 A：`archive_file_intents` 心跳未过期（active），B：intent 已过期（stale）；两者 `mtime` 均 >24h。
- 操作：repair；随后 `archiveCleanupStaleTemps({olderThanMs:1})`。
- 预期：repair 均不删、只报告；cleanup 对 A 仍不删（`TEMP_ACTIVE`），对 B 删除并报告；prepared 保留；不 failed。
- 断言：所有权=intent + attempt，不看 mtime/PID；cleanup 不删 final、不删 active；无归属 temp 不删。

**TB-50 发布后 temp 清理失败（C12）**
- 初始：prepared。
- 操作：`afterPublish` 后 hook 让 temp `unlink` 抛 EPERM/EBUSY；final 已发布且 verified；T3 仍执行。
- 预期 DB：file_written；digest/count 正确；`last_error.code=ARCHIVE_FILE_IO`（可重试清理）；不 failed；final 完整。
- 文件：final 在；temp 可能残留；无 partial final。
- 断言：清理失败不回滚 DB；repair/cleanup 可再清；不再发布/覆盖；intent 释放或 stale。

**TB-51 `archiveRead` A-05 兼容 + `archiveReadFile` 仅快照**
- 初始：`file_written` A 行有 final；同一库另一 A prepared 行无 final。
- 操作：`archiveRead` 与 `archiveReadFile` 分别读。
- 预期：`archiveRead` 读 final 成功；prepared 无 final 仍按 A-05 原错误；`archiveReadFile` 对 prepared 返回快照（若 A 已落）或 `ARCHIVE_SNAPSHOT_MIGRATION_REQUIRED`；不读 events。
- 断言：A-05 行为不变；B 新 API 不以 `archiveRead` 代替快照；共享 gate 不重入。

**TB-52 快照缺失/历史 completed：B 不回填**
- 初始 A：`file_written` A 行，无 snapshot，final 合法。
- 初始 B：`prepared` A 行，无 snapshot，无文件，events 未变。
- 初始 C：`completed` A 行，无 snapshot，final 合法。
- 文件：A/C 各一个合法 final；B 无。
- 操作：repair；`archiveReadFile`；B write 对 C。
- 预期 A：不插入 snapshot；`archiveReadFile` `ARCHIVE_SNAPSHOT_MISSING`；status 不变；`conflicts`。
- 预期 B：不读 events、不插入；保持 prepared；只报告 `abandonable`；不 failed。
- 预期 C：historical-completed 允许；`ARCHIVE_SNAPSHOT_MISSING` + `compatibilityState='historical-completed'` + `fileFallbackAvailable:false`；`B_ARCHIVE_HISTORICAL_COMPLETED`；不发布、不回填。
- 断言：A 历史回填只在 A §5.3/迁移；B 任何路径不读 events；失败回滚无半份快照。

**TB-53 abandon 成功**
- 初始：prepared；items 全量 active=1；无 final/temp/intent。
- 操作：`archiveAbandonPrepared({archiveId,reason:'zombie'})`。
- 预期 DB：failed；active=0；`error.code=ARCHIVE_ABANDONED`；archives/items 行保留；intent 删除。
- 文件：不变；无 final/temp 被删除。
- 断言：abandon 事务原子；无 C/D；返回 `{status:'failed',abandoned:true}`；再次调用幂等。

**TB-54 abandon 前置拒绝**
- 初始：分别 A：有 final；B：items 有 active=0；C：有未过期 intent；D：行 file_written；E：reason 空。
- 操作：abandon。
- 预期：每个 `ARCHIVE_ABANDON_PRECONDITION`/`FINAL_PRESENT`；DB/文件零变更；intent 不残留（获取失败则回滚）。
- 断言：失败前置不改变任何状态；A 不得为 B/历史 completed 自动 abandon。

**TB-55 同 id 并发 intent**
- 初始：prepared；两进程 barrier。
- 操作：P1 C1 获取 intent 后 `pauseAt('afterIntent')`；P2 write。
- 预期：P2 `WRITER_ACTIVE`，不写文件、不改行；P1 恢复后 T3；P2 重试幂等；一个 final。
- 断言：intent 唯一键 `(fp,path_key)`；P2 不猜 gate；无 failed。

**TB-56 stale intent 接管**
- 初始：prepared；intent acquired、心跳 >120s；无 final；temp 存在。
- 操作：P2 write（新 attempt）。
- 预期：P2 获 intent，旧 intent 标 stale；不删旧 temp；发布新 temp/final；T3；旧 temp 留待 cleanup。
- 断言：stale 阈值/心跳；旧写者若复活（迟到 T3）`INTENT_LOST`，不得覆盖。

**TB-57 跨 fp 同 path**
- 初始：两个不同 fp A prepared，归一化 path 相同；均无 final。
- 操作：两进程各 write；barrier。
- 预期：一个成功；另一个预检 `TARGET_OWNED`/`TARGET_EXISTS`，同 id 有 final 则**不 failed**，不同 id 且无 final 才 failed；一个文件。
- 断言：`assertNoForeignTarget` 全表 + intent；绝不收养给两个 archive_id；header fp 双判。

**TB-58 BWire header 不匹配**
- 初始：prepared；final 完整但 header `archiveId`/`fp`/`name` 任一与 row 不一致；另一例旧 BWire 无 archiveId/fp。
- 操作：write/repair。
- 预期：`ID_FP_MISMATCH`/foreign；prepared 或冲突；不收养、不 failed、不覆盖。
- 断言：digest 覆盖 header；旧 golden 不兼容；新 golden 固定字节。

**TB-59 completed active=0 全量**
- 初始：completed 行，items 全量 active=0（store.mjs:524 后）。
- 操作：`archiveReadFile`；repair；B write。
- 预期：readFile 用全量 items 通过/或历史 missing；repair 跳过；B `B_ARCHIVE_COMPLETED` 不发布。
- 断言：不按 active 过滤读空；completed 不被 repair 改；无 failed。

**TB-62 events 变更后仍以快照为唯一事实**
- 初始：prepared+完整快照；prepare 提交后 SQL `UPDATE events` 改 title/time、再 `DELETE` 一条；文件无。
- 操作：B write。
- 预期 DB：file_written；digest/count/ids 来自快照；`events` 不再被读/不被改写。
- 文件：BWire 的 events 字节等于“prepare 时快照”的独立 golden，不等于当前 `events`。
- 断言：`archiveReadFile` 返回快照；B 不查询 `events`（SQL trace）；events UPDATE/DELETE 不改变 B 结果；不 failed。

**TB-63 快照损坏**
- 初始：prepared；snapshot 字节截断/hex 改一位/JSON 坏；items 正常；无文件。
- 操作：B write；repair。
- 预期：prepared；`ARCHIVE_SNAPSHOT_INVALID`/`ARCHIVE_SNAPSHOT_DIGEST_MISMATCH`；不创建 temp/final；不 failed；active 1。
- 文件：无 final/temp；已有 foreign 文件不动。
- 断言：不读 events 洗白、不重建快照；repair 只报告；abandon 可走（若前置满足）。

**TB-64 空归档（0 items）**
- 初始：A prepared；snapshot events=[]；archive_items 0 行；无文件。
- 操作：write；然后另建同样空 prepared 走 abandon。
- 预期：write → file_written；count=0；ids_digest 空集合 canonical；空 items 不阻塞；abandon 对 0 items 允许，failed+active 无行可改。
- 文件：BWire events=[] 的独立 golden；无 temp。
- 断言：C3 允许 0 行；C7 的 `UPDATE active=0` changes=0 合法；不误判 SOURCE_INVALID。

**TB-61 abandon 原子性 / COMMIT 未知**
- 初始：prepared；items 全量 active=1；无 final/temp/intent。
- 操作 A：`failAt('beforeCommit')` 让真实事务回滚；操作 B：真实 `COMMIT` 后 `afterCommitBeforeReturn` 抛 `TXN_UNKNOWN`，由 abandon 内部 `reconcileAbandon` 对账。
- 预期 A：prepared；active=1；无 failed；返回 `ARCHIVE_ABANDON_PRECONDITION`/`DB` 类错误（按注入点），零状态变更。
- 预期 B：若 committed（failed+active=0+`ARCHIVE_ABANDONED`）→ 返回 abandoned；若无法确认 → `ARCHIVE_ABANDON_TXN_UNKNOWN`，不重放；行仍 prepared 时 intent 保留到 stale/下一次显式调用。
- 断言：要么 failed+0，要么 prepared+1；没有“failed 但 active=1”或“prepared 但 active=0”；不删 final/temp。

**TB-60 archiveReadFile gate/poison/reentrant**
- 初始：prepared+snapshot；分别 A：gate 被占；B：连接毒化；C：调用方已持 gate。
- 操作：`archiveReadFile`。
- 预期：A `LOCK_TIMEOUT`；B `KERNEL_POISONED`；C `ARCHIVE_READFILE_REENTRANT`；均不写、不 failed。
- 断言：只读；不嵌套 BEGIN；B 在事务外调用。

### 10.3 C1–C13 追溯矩阵

| 条件 | 覆盖 TB | 关键断言 | 可达性 | 缺口 |
| --- | --- | --- | --- | --- |
| C1 定位 | TB-01、TB-44、TB-51、TB-59 | 唯一非 failed/legacy 拒绝；A-05 不变；全量 items | 可达：公开 API + SQL 种子 | 无 |
| C2 path | TB-13、TB-14、TB-15 | 新根/旧根/绝对 | 可达：fixture 预置两文件 | 无 |
| C3 items | TB-01、TB-02、TB-03、TB-46、TB-59 | count/重复/null hash/全量 | 可达：SQL 注入 items/快照 | 无 |
| C4 快照 | TB-01、TB-02、TB-03、TB-04、TB-52、TB-62、TB-63 | 只读快照、events 变更不影响、不回填、损坏不洗白 | 可达：SQL UPDATE/DELETE events + 改 snapshot 字节 | 无 |
| C5 claim | TB-01、TB-38、TB-47、TB-55、TB-59 | active 归属/并发/被抢/全量 | 可达：SQL 改 active + 两进程 | 无 |
| C6 目标 | TB-06、TB-07、TB-08、TB-40、TB-41、TB-48、TB-57、TB-58 | 同/不同 owner/大小写/foreign/header | 可达：预置 final/两行 | 跨 fp 同 path 竞态由 intent 覆盖，见 Q6 |
| C7 wire | TB-05、TB-12、TB-58 | 显式 producer/header/canonical | 可达：独立 golden + 手写旧 wire | 无 |
| C8 发布 | TB-24…27、TB-39 | temp/link/fail-closed；**无 fallback** | 可达：真实 hook/子进程 | 无 |
| C9 重读 | TB-01、TB-05、TB-27、TB-58 | digest/count/hash/header | 可达：发布后改 final | 无 |
| C10 T3 | TB-01、TB-28、TB-34、TB-56 | changes=1/0；intent 释放 | 可达：hook/并发 | 无 |
| C11 COMMIT | TB-29…32 | 四态 | 可达：真实 COMMIT + hook | 不模拟整机掉电（见 CP 缺口） |
| C12 cleanup | TB-33、TB-42、TB-50 | temp 残留/超时/删除失败 | 可达：hook unlink 失败 | 无 |
| C13 intent | TB-38、TB-39、TB-55、TB-56、TB-57 | acquire/heartbeat/stale/abandon | 可达：两进程 + `pauseAt` | 无 |

### 10.4 CP1–CP11 追溯矩阵

| 崩溃点 | TB | 断言 | 可达性 | 缺口 |
| --- | --- | --- | --- | --- |
| CP1 写文件前 | TB-24 | prepared；无 final/temp | 可达：真实子进程 + hook | 无 |
| CP2 temp 中 | TB-25 | 部分 temp；不发布；intent 活跃 | 可达：真实子进程 | 无 |
| CP3 temp 完成 | TB-26 | 完整 temp；不发布；intent 活跃 | 可达：真实子进程 | 无 |
| CP4 发布后 | TB-27 | 收养/T3；完整 final | 可达：真实子进程 | 无 |
| CP5 UPDATE 后 | TB-28 | 回滚 prepared；收养；intent stale | 可达：真实子进程 | 无 |
| CP6 COMMIT 未知 | TB-29、30、31、32 | committed/absent/mismatch/unavailable；内部 reconcile | 可达：真实 COMMIT + hook | 不模拟整机掉电；COMMIT 后的磁盘持久性依赖 SQLite/OS |
| CP7 COMMIT 后清理 | TB-33 | 幂等；temp 可残留 | 可达：真实子进程退出 | 无 |
| CP8 发布后 DB 失败 | TB-34 | 同 owner final 不 failed | 可达：`failAt('beforeCommit')` | 非 OS 崩溃注入，是 DB 错误注入 |
| CP9 failed 事务 | TB-35 | failed+active 或重做 | 可达：真实子进程 kill | 无 |
| CP10 legacy 文件后 | TB-36 | 孤儿；等价收养 → completed | 可达：真实 legacy 子进程 | 无 |
| CP11 legacy COMMIT 未知 | TB-37 | 只认旧 completed | 可达：真实 COMMIT + hook | 不模拟整机掉电 |

### 10.5 A 回归与 golden

- A-6/A-9/A-18 已有证据继续跑 `archive-a.test.mjs`；B 不重复造 A 的 prepare/claim 测试，只用它们作为前置回归。
- B 新增端到端：TB-01/02/03/62 证明 events 变化后仍以快照为准；TB-04/63 证明缺/坏快照不 failed；TB-09/10 证明 legacy 不越 C/D。
- golden bytes：`whale/tests/fixtures/archive-b-golden.json`（手写/固定 hex），不得调用实现 `BWireV1` 生成期望；至少覆盖正常 2 事件、空事件、非 ASCII、`data:null`、key 顺序差异的 LegacyWire。
- 独立 SQL 代理断言 B 普通路径与 repair 都不执行 `FROM events`；A 的迁移/回填单独在 A 测试。
- 真实 kill：父进程等待 ready 文件 + hook 标志；`exitCode===null`；5s 超时失败；Windows 用 `TerminateProcess`；POSIX 用 SIGKILL。

## 11. 未决问题（需 ChatGPT/用户裁决）

| # | 问题 | 本文立场（不表示已获接受） | 裁决者 |
| --- | --- | --- | --- |
| Q1 | legacy `archiveWrite` 是否保留原 `archive_events` 写入？裁决 11 明确“不写”，但 A 基线 `:379-380` 实际写；旧测试可能断言 | 按裁决执行“不写”；若旧测试断言 archive_events，需要裁决是改测试还是恢复写 | 用户/ChatGPT |
| Q2 | 旧 `archive_id IS NULL` 的 `prepared/file_written/indexed` 历史行如何迁移/清理？ | 本文不让 repair 推进；只读/报告；迁移由 A/P3 决定 | A/C-D 负责人 |
| Q3 | failed 行 TTL/GC | 默认永久保留、不自动 GC；需运维策略 | 用户/运维 |
| Q4 | 是否加全局 `UNIQUE(path)` 彻底禁止不同 fp 同目标？ | 不加（A 已验收 schema 不动）；靠 intent + 全表预检 + link；残余竞态需确认 | 用户/架构 |
| Q5 | 不支持 hardlink 的文件系统（网络盘/部分 Windows）是否接受 fail-closed、要求部署换卷？ | 本文 fail closed，不提供 O_EXCL final fallback；部署需确认目标卷 | Windows/运维 |
| Q6 | 同 id final partial/corrupt 长期无法修复时是否要 operator 放弃命令（不是自动 failed、不删 final）？ | 本文只报冲突；不提供自动清除 | 用户/架构 |
| Q7 | `archiveReadFile` 是否允许在 B 的同一事务内调用？ | A 设计写“不允许、重入 `ARCHIVE_READFILE_REENTRANT`”，但 A 代码未实现；B 实现前需复核，未定前 B 不依赖嵌套 | A 负责人 |
| Q8 | `testHooks` 的生产门控命名/打包测试构建是否允许？ | `NODE_TEST_HOOKS=1` + `NODE_ENV!=='production'` + `opts.allowTestHooks`；需安全/发布确认 | 安全/发布 |
| Q9 | `archive_file_intents` 表由 B 的 migration 引入，还是并入 A schema？ | 本文按 B 独立表设计；跨 A/B 的 schema 所有权需裁决 | 用户/A-B |

## 12. 边界与交付声明

- 本文只改设计文档；不新增/修改 `.mjs/.sql`、schema、init、store、测试实现、main、生产目录、`plugins-src`。
- 不启动 B 代码，不建库，不合并，不部署，不恢复桃桃。
- 本文不宣称设计已通过；它是待架构审查的 **v3.1 修订稿**（parent `ac15dd0`），按 ChatGPT 裁决 1–11 修订。
- 实现顺序建议：A 快照先落地；再 TB-01/04/05/06/09/10；再 TB-17/18/22/23；再 TB-24…37；再 TB-38…64（intent/abandon/fail-closed/header/跨 fp/readFile/快照事实/空归档）。
- 七个不可妥协点更新为：A-05 保留；legacy 恢复原生命周期且不越 C/D；同 id 任意 final 不 failed；hardlink-only fail-closed；显式 producer+archiveId/fp；全表归属+intent；FS/DB 独立 deadline。
- 文档不 push 的旧声明作废：本轮按交付要求 commit 并 push 到 `impl/archive-state-machine-a`；仍不改代码。
