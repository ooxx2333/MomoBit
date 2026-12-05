# S2 共享初始化接入记录

- 状态：已验收关闭（2026-12-06）
- 分支：`impl/sqlite-storage`（未 push）
- 开发基线：`b1d11a4406b85ff28b97caa80b0e5e4e8de2002a`
- 提交链：`7a4c053` → `3136eaf` → `b1d11a4`

## 1. 目标

把 Adapter 与 Kernel 各自持有的 SQLite 初始化逻辑收敛到一份共享模块，本阶段只完成 **Adapter 接入**；Kernel 接入属于后续阶段，不在本记录范围内。

范围约束：不修改 `sqlite-kernel.mjs`、归档状态机、`repairArchives`、checkpoint、M3；不动 `main`、生产目录与 `plugins-src`。

## 2. 交付物

### 2.1 `whale/tools/lib/sqlite/init.mjs`（新增，121 行）

| 导出 | 职责 |
|---|---|
| `SCHEMA_PATH` | 指向 `whale/docs/phase2/schema.sql` |
| `PRAGMA_CONTRACT` | `journal_mode=wal`、`synchronous=2`、`foreign_keys=1`、`busy_timeout=5000` |
| `REQUIRED_TABLES` | `events`、`archive_events`、`archives`、`archive_items`、`mirrors`、`memories` |
| `GUARD_TRIGGERS_SQL` | `trg_archive_items_immutable`、`trg_archive_items_no_delete`，与旧实现逐字相同 |
| `storeError` | 统一错误形状（`code` / `missing` / `pragma` / `actual` / `expected`） |
| `readContract(db)` | 读回四项 PRAGMA 实际值 |
| `assertContract(actual, opts)` | 与契约比对，失败抛 `PRAGMA_CONTRACT_FAILED`；只读模式允许 `synchronous` 差异 |
| `applyWritableContract(db)` | 设置 WAL/FULL/ON/5000 → 读回 → 断言 → `ensureSchema`（schema.sql + guard）→ 返回读回值 |
| `assertReadableContract(db)` | 校验 `foreign_keys` / `busy_timeout`，允许 `synchronous` 差异；缺表抛 `SCHEMA_MISSING` |
| `ensureSchema` / `missingTables` | 建表与缺表检测 |
| `archiveRootFor` / `archiveAbsPath` / `archiveRelPath` | 归档路径辅助（本阶段未被 Adapter 使用） |

### 2.2 `whale/tools/lib/sqlite/store.mjs`（2 文件合计 +4 / −80）

- `store.mjs:30` 改为 `import { applyWritableContract, assertReadableContract } from './init.mjs';`
- 删除本地 `setWritableContract`、`readContract`、`assertContract`、`missingTables`，以及 `SCHEMA_PATH` / `PRAGMA_CONTRACT` / `REQUIRED_TABLES` / `GUARD_TRIGGERS_SQL` 常量。
- `openStore`：
  - 只读：`pragmas = assertReadableContract(db);`（不建表、不改写 PRAGMA，仅校验）
  - 可写：`pragmas = applyWritableContract(db);`（一次完成设置、读回、断言、建表与 guard，调用方不再重复 assert/schema/guards）

### 2.3 测试

- `AF`（`whale/tests/sqlite-adapter.test.mjs:527`）：只读打开缺表库 → `SCHEMA_MISSING`，`missing` 恰好覆盖六张必需表。
- `AG`（同文件 `:540`）：只读打开非 WAL 库 → `PRAGMA_CONTRACT_FAILED`，`pragma=journal_mode`、`actual=delete`、`expected=wal`。
- `probeReadOnlyOpen()`（同文件 `:506`）：失败场景放入子进程执行，原因见第 5 节。

## 3. 验证

| 命令 | 结果 |
|---|---|
| `node --check` store.mjs / init.mjs | 0 / 0 |
| `node whale/tests/sqlite-adapter.test.mjs`（仓库根，连续三轮） | 每轮 38 ✓ / 0 ✗，exit 0 |
| `storage-contract` | 通过 |
| `kernel-atomic-parity` | 字节级对照通过 |
| `kernel-s1-acceptance` | S1-1…S1-8 通过 |
| `kernel-s1-legacy-parity` | state=`a9ab1f2203b33fac` 字节一致 |
| `memory-phase1` | 21 passed / 0 failed |
| `memory-phase11` | 11 passed / 0 failed |
| `kernel-sqlite` | 15 项通过 |
| `sqlite-migrate` | 28/28 |

复现（Node v24.21.0；除注明外 `cwd = whale/`）：

```bash
node --check tools/lib/sqlite/store.mjs
node --check tools/lib/sqlite/init.mjs
node tests/storage-contract.test.mjs
node tests/kernel-atomic-parity.test.mjs
node tests/kernel-s1-acceptance.test.mjs
node tests/kernel-s1-legacy-parity.test.mjs
node tests/memory-phase1.test.mjs
node tests/memory-phase11.test.mjs
node tests/kernel-sqlite.test.mjs
node tests/sqlite-migrate.test.mjs
# Adapter：在仓库根执行，连续三轮
node whale/tests/sqlite-adapter.test.mjs
```

注意：`kernel-s1-acceptance` 与 `kernel-s1-legacy-parity` 依赖 `cwd = whale/`（前者子进程按相对路径加载 `tools/lib/process-lock.mjs`，后者用 `process.cwd()` 拼 `tools/lib/life-store.legacy.mjs`）。从仓库根运行会分别报 `ERR_MODULE_NOT_FOUND` / `ENOENT`，属调用方式问题。

## 4. 审查结论

- `3136eaf`（共享初始化抽取）：核心实现初审通过。
- `b1d11a4`（清理未用 import + 补失败路径测试）：复核通过，阶段关闭。
- 审查关注点（失败语义、PRAGMA 顺序、错误对象结构、schema/guard 顺序）均确认与旧实现一致；唯一行为差异是只读打开失败时改为在 `init.mjs` 内抛同类错误，错误码与字段不变。

## 5. 暂缓项

1. **初始化失败不关闭句柄**：`openStore` 无 `try/finally`，初始化抛错时 `DatabaseSync` 句柄不释放；Windows 下会锁住库文件所在目录。属既有缺陷（`7a4c053` 之前即存在），本阶段未修，AF/AG 测试改用子进程隔离，避免用测试掩盖该问题。后续需单独修复并补直接测试。
2. **两份 `storeError`**：`init.mjs:37` 与 `store.mjs:39` 各有一份实现，逐字相同；暂未合并。
3. **`init.mjs` 的 `archive*` 路径函数未被 Adapter 使用**，`store.mjs` 仍用自身的 `archivesDir` / `archivePathFor`；后续收敛。
4. **Kernel 尚未接入 `init.mjs`**：`sqlite-kernel.mjs` 仍走自己的初始化路径。

## 6. 状态

未 push；`main` / `origin/main` 仍为 `d8ed781`；工作区干净；生产目录、`plugins-src`、`sqlite-kernel.mjs`、归档状态机、`repairArchives`、checkpoint、M3 均未改动；桃桃保持暂停。
