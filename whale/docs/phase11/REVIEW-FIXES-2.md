# 阶段 1.1 · 复审修复（第二轮）

基线：`d5131cf`（`feature/memory-reliability-integration`）
本轮只修两个问题，不引入 SQLite、不改 persona 缓存、不改已通过的三项、不改 main、不部署。

---

## 一、rebuild-ledger 事件读取上限

### 根因

`tools/lib/life-store.mjs` 的 `search()` 把 `limit` 钳在 100（`Math.max(1, Math.min(100, …))`），且只在结果不足 limit 时才补归档。`mirror.mjs` 里 `rebuildFromEvents()` 传 `limit: 5000` 实际只拿到最后 100 条 —— 重建漏事件，随后 `saveLedger()` 又整体替换账本，100 条之外的账本条目会被静默抹掉。

### 修复

1. **新增完整读取接口** `life-store.mjs` → `allEvents({ archives = true })`
   - 返回 `state.events` + 全部归档事件，**不做任何截断**；
   - 逐个校验归档 digest（`archiveDigest`），顺序：读文件 → 校验 digest → 解析 → 校验结构；
   - 任一步失败立刻抛错，错误码 `ARCHIVE_READ_FAILED` / `ARCHIVE_DIGEST_MISMATCH` / `ARCHIVE_PARSE_FAILED` / `ARCHIVE_SCHEMA_INVALID`，并带 `archive` 字段；**不静默跳过**；
   - 按 `at` 升序返回，结果稳定。
2. **普通 `search()` 的 100 条上限原样保留**（性能与行为不变）。
3. `rebuildFromEvents()` 改用 `store.allEvents({ archives: true })`；
   - 没有 `allEvents` → `MEMORY_REBUILD_NO_STORE`（文案明确「拒绝只按前 100 条重建」）；
   - `allEvents` 抛错 → 包成 `MEMORY_REBUILD_READ_FAILED`（带 `cause` 与 `archive`），**不写账本、不报告成功**。

### 测试（`tests/memory-phase11-rebuild.test.mjs`）

- 造数：`life.maxEvents=100`，写 140 条记忆事件 → 触发第一次归档（state 100 条 + 归档 40 条）；再写 20 条 → 第二个归档。断言归档里确实含 `data.memoryKind` 事件。
- `allEvents()` 返回 > 100 条（实际 160），且与 `search(limit:5000)` 的 100 条形成对照。
- 破坏账本 → `repair({rebuildLedger:true, sinceDays:36500})`：`report.rebuild.events === all.length`，`completed` 覆盖全部窗口内记忆事件，账本条目数 == 记忆事件数（不再被截断）。
- 重复重建：`completed=0`、`alreadyMirrored=全部`（`ev:` 标记生效，幂等）。
- 破坏一个归档（追加空格使 digest 不匹配）→ 重建抛 `MEMORY_REBUILD_READ_FAILED` + `cause=ARCHIVE_DIGEST_MISMATCH`，且**不留下一个看起来成功的账本**。

---

## 二、`repair --dry` 在损坏账本上的写副作用

### 根因

`repair()` 无论 `dry` 与否都先调 `loadLedger()`；`loadLedger()` 解析失败时会 `quarantineCorrupt()` —— `renameSync` 坏文件 + `writeFileSync` 写 `.rebuild-needed`。于是 dry 也会改盘。

### 修复

- `loadLedger({ readOnly = false })`：解析失败且 `readOnly` 时**只返回** `corrupt` 状态（`file/error/quarantinedTo:''`），不隔离、不改名、不写 marker。
- `pendingEntries({ readOnly })` 透传。
- `repair()`：
  - `loadLedger({ readOnly: dry })`、扫描分支 `loadLedger({ readOnly: dry })`；
  - `initial.corrupt && dry` → **直接返回报告**（只有 `corrupt`，不重建、不补写、不 prune、不 rebuildIndex）；
  - 非 dry 行为完全不变：损坏 → 隔离 + 抛 `MEMORY_LEDGER_CORRUPT`；加 `--rebuild-ledger` → 隔离后按事件重建。
- CLI 文案：dry 时打印「dry-run 只报告，文件保持原样（未隔离）」。

### 测试（同上文件）

- 临时 HOME 造损坏 `mirror-state.json` → 真实 CLI `node tools/bili.mjs memory repair --dry --no-scan`：
  - 退出码 0，输出含「dry-run 只报告」；
  - **整棵 HOME 的路径 + SHA256 前后完全一致**；
  - 原损坏账本内容逐字节不变，无 `.corrupt-*`、无 `.rebuild-needed`。
- 正对照：同一 HOME 去掉 `--dry` → 非 0 退出、报「账本损坏」、出现 `.corrupt-*`（隔离恢复语义未变）。

---

## 三、改动文件

| 文件 | 改动 |
| --- | --- |
| `whale/tools/lib/life-store.mjs` | 新增 `allEvents()`（完整读取 + 归档 digest 校验） |
| `whale/tools/lib/mirror.mjs` | `loadLedger({readOnly})`、`pendingEntries({readOnly})`、`rebuildFromEvents` 改用 `allEvents`、`repair` dry 只读分支、扫描分支只读 |
| `whale/tools/commands/memory.mjs` | repair 的 dry 损坏文案 |
| `whale/tests/memory-phase11-rebuild.test.mjs` | 新增 5 个测试 |
| `whale/tests/memory-phase11-fixes.test.mjs` | 假 store 补 `allEvents`（接口变更，非断言变更） |
| `whale/tests/memory-phase11-final.test.mjs` | 同上（`wrapping` 增加 `allEvents`） |
| `whale/package.json` | `test:memory` 追加新测试文件 |

## 四、测试结果

```
node --check  tools/lib/life-store.mjs tools/lib/mirror.mjs tests/memory-phase11-rebuild.test.mjs  → 0
node --test   memory-phase1 + phase11 + phase11-fixes + phase11-final + phase11-rebuild
              连续 3 轮：tests 28 / pass 28 / fail 0
```

## 五、未覆盖 / 已知限制

- `repair({scan:true})` 的「顺带扫描」路径仍用 `store.search()`（最多 100 条）—— 它只补「账本没记、但近期扫到」的漏网事件，**不负责重建**；重建已走 `allEvents`。若要连扫描也全量，应单独开一条（会改变 repair 的耗时特性），本轮按「只修两项」未动。
- Windows 命名管道锁的跨用户会话并发仍未实测（沿用既有结论，记为技术债）。
- 事件库（life state.json）本身损坏时仍需人工介入；`allEvents` 抛错会明确失败，不会伪造成功。

## 六、回滚

单一提交，`git revert <commit>` 即可；不涉及数据格式变更（账本 schema 仍为 1），无迁移步骤。
