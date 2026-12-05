# 阶段 1.1 最终验收：三项确认

本轮只验证/修复 ChatGPT 复审确认的三项，没有扩大范围：不部署、不改 main、不碰生产运行目录、不引入 SQLite。

## 一、rebuild-ledger 完整性

**问题**：原实现 `rebuildLedger` 只是把账本清空成空壳（`saveLedger(EMPTY_LEDGER())`），既没有按事件重建，
也没有报告哪些事件恢复不了——等于「静默丢弃历史」。

**修复**（`whale/tools/lib/mirror.mjs`）：

- 新增 `rebuildFromEvents(store, sinceDays, dry)`：读事件库（`store.search('', {limit:5000, archives:true})`），
  逐条分类，**五类都进报告**：
  | 分类 | 含义 | 处理 |
  | --- | --- | --- |
  | `completed` | 可恢复且本次补写了镜像 | 写镜像 + 账本 completed |
  | `alreadyMirrored` | 目标文件里已有 `<!-- ev:... -->` 标记 | 只建 completed 记录，不重复写 |
  | `failed` | 补写抛错 | 账本 failed + 保留 snapshot，供下次 repair 重试 |
  | `ignored` | 事件没有 `data.memoryKind`（本来就不是记忆） | 显式列出 eventId |
  | `outOfWindow` | 早于 `--since` 窗口 | 显式列出 eventId |
- 没有事件库时**拒绝重建**，抛 `MEMORY_REBUILD_NO_STORE`（旧行为是静默清空）。
- 重建写回后不再重复扫一遍事件（避免 `alreadyComplete` 噪音）。
- 账本里没有 snapshot 也没正文的 pending 条目，修理时明确报告「缺少快照与正文，无法补写」，不再凭空写空行。

**测试方法**（`tests/memory-phase11-final.test.mjs` 用例 S）：造四条事件——已镜像的 experience、
没镜像的 style、无 memoryKind 的普通事件、30 天前的 experience；破坏账本后执行
`repairMemories({ store, sinceDays: 7, rebuildLedger: true })`，核对：

- `rebuild.events` == 事件库总条数（重建前后事件数量一致）；
- `rebuild.memory` == 2；`outOfWindow` == `[e4.id]`；`ignored` == `[e3.id]`（不可恢复的都点名）；
- 重建后账本 `total=2 / completed=2 / failed=0`，两条 eventId 都能查到；
- 日记/表达习惯里的标记各 1 行（没有重复镜像）；
- 再破坏一次再重建：`alreadyMirrored=2`、`completed=0`，标记仍然各 1 行（幂等）。

**实际结果**：通过。

**已知限制**：重建只覆盖 `--since` 窗口（默认 7 天）内的事件；更早的事件会列入 `outOfWindow`
并在 CLI 打印，不会被静默处理。要恢复更早的事件需显式 `--since <天数>`，成本随窗口线性上升。

## 二、persona 缓存隔离

**问题**：`loadPersonaCached` 的缓存是单槽 + 只按 `mtime:size` 判等，不区分文件路径；
路径变化（`BILI_WHALE_PERSONA` / 不同 HOME）或场景切片变化时可能复用旧文本。

**修复**（`whale/tools/lib/persona.mjs`）：

- 新增 `corePath()`：每次调用都重新解析 `BILI_WHALE_PERSONA`，`loadCore()` / 报错信息 / 迁移都改用它。
- 缓存改为 `Map`，键 = `解析后的核心路径 | scene`（上限 16 条，按插入顺序淘汰）。
- 缓存签名 = `核心文件 mtime:size | 场景切片 mtime:size`——切片文件新增/修改也会失效。
- 核心缺失时仍然抛 `PERSONA_MISSING`，不静默回退旧文件。

**测试方法**（用例 T）：

1. 默认路径读到 A；
2. 把 `BILI_WHALE_PERSONA` 指向另一份文件 → 立即读到 B（不串 A）；
3. 切回默认 → 又是 A；
4. 改核心内容并更新 mtime → 读到新内容；
5. 给 `personas/bili.md` 加切片 → bili 场景带切片、feishu 场景不带；
6. 缓存条目数 ≤ 16；
7. 删掉核心文件 → 抛 `PERSONA_MISSING`。

**实际结果**：通过。

**说明**：跨进程（不同账号 / 不同 DSH 进程 / 不同 HOME）本来就是天然隔离（各自独立进程与文件系统路径）；
本用例证明的是**同进程内**切换路径、切场景、改文件、删文件都不会错误复用。

## 三、repair --dry 完整 CLI 链路

**问题**：之前的 dry 测试只调用了底层函数，没有走真实 CLI 入口，也没有对整棵 HOME 做哈希。

**修复**：CLI 的 `repair` 现在会先构造 `lifeStore()`（失败为 null）；
`--rebuild-ledger` 在 CLI 下也能工作，并打印重建报告与不可恢复清单。dry 路径不写账本、
不写镜像、不跑 `prune()`、不跑 `rebuildIndex()`。

**测试方法**（用例 U）：在临时 HOME 里造一份 `pending` 账本（带 snapshot），
`spawnSync(process.execPath, [tools/bili.mjs, 'memory', 'repair', '--dry'])`，
对整棵 HOME 目录做「相对路径 → SHA-256」快照前后比对；再跑一次不带 `--dry` 做正对照。

**实际结果**：

- CLI 退出码 0；stdout 含「镜像修复：补写 0 条」与「dry-run」；
- 前后哈希表 **完全一致**（含 `mirror-state.json`、`MEMORY_INDEX.md`、日记）；
- `~/.bili-ai/growth/style.md` 没有被创建；
- 去掉 `--dry` 后同一条被真正补写，文件里出现 `<!-- ev:cli-dry-1 -->`。

## 测试汇总（连续 3 轮）

```
node --test tests/memory-phase1.test.mjs tests/memory-phase11.test.mjs \
           tests/memory-phase11-fixes.test.mjs tests/memory-phase11-final.test.mjs
sweep 1: pass=23 fail=0
sweep 2: pass=23 fail=0
sweep 3: pass=23 fail=0
```

`node --check`：mirror.mjs / persona.mjs / memory 命令 / 新测试文件 全部 exit 0。

## 本轮范围之外、未处理的风险

1. 重建依赖事件库可读；事件库本身损坏时只能人工介入（会明确报 `MEMORY_REBUILD_NO_STORE`）。
2. `--since` 窗口外的历史事件不会被自动恢复（显式报告，需人工放大窗口）。
3. 跨 Windows 用户会话（不同登录账号）的账本锁并发仍未验证。
4. 飞书侧 Python 仍独立读 `persona.md`（缺失即报错、不回退），跨语言缓存不共享。

## 回滚

- 代码：`git revert <本提交>`（本轮只改了 `mirror.mjs` / `persona.mjs` / `commands/memory.mjs` /
  `package.json`，新增一个测试文件与本文档）。
- 数据：本轮没有改生产数据；重建产生的坏文件备份形式为 `mirror-state.json.corrupt-*`，可直接保留或删除。

## 没有做的事

- 没有引入 SQLite、没有改 B 站巡查/推送/周报/评论权限、没有部署、没有动 main、没有碰生产运行目录。
