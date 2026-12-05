# 阶段 1.1 补充修复：证据与说明

本文件对应分支 `feature/memory-reliability-integration` 上的补充修复提交，回答 ChatGPT 独立审查提出的
4 个 P1 与 4 个 P2。**本阶段不部署、不改 main、不改运行环境。**

## 结论摘要

| 项 | 结论 | 证据 |
| --- | --- | --- |
| P1-1 账本无界 | 已修：completed 不再保存 snapshot，并新增安全 prune | 测试 L |
| P1-2 账本损坏静默 | 已修：隔离坏文件 + 明确报错 + 显式重建 | 测试 K |
| P1-3 崩溃窗口无测试 | 已补：`repair --scan` 能找回并补写，重复扫描不重复 | 测试 M |
| P1-4 `repair --dry` 有写副作用 | 已修：dry 跳过 prune 与 `rebuildIndex()`；哈希证明只读 | 测试 O |
| P2-1 未知 scene 失败开放 | 已修：未知场景按最小可见（public-reply 档）并 warning | 测试 P |
| P2-2 文件读取无 warning | 已修：owner/diary/style/tasks/state/identity 读取失败均 warning | 测试 Q |
| P2-3 personaBlock 未强制核心人格 | 已修：所有投递子路径都走 `loadPersonaCached`，缺失抛 `PERSONA_MISSING` | 测试 R + 代码 |
| P2-4 重复读取人格文件 | 已修：`loadPersonaCached` 按 `mtimeMs:size` 缓存，一次投递内复用 | 测试 R |

## 改动文件

- `whale/tools/lib/mirror.mjs`：账本隔离/重建、completed 去 snapshot、安全 prune、dry 只读、repair 报告字段扩展。
- `whale/tools/lib/memory-api.mjs`：未知 scene 失败关闭 + warning；文件读取探测与 warning。
- `whale/tools/lib/memory.mjs`：新增 `probeFile(file,{expect:'file'|'dir'})`。
- `whale/tools/lib/persona.mjs`：`loadPersonaCached()` / `resetPersonaCache()`。
- `whale/lib/scheduler.js`：`personaBlock()` 与 `contextGeneration` 统一走缓存加载器，缺失即失败。
- `whale/tools/commands/memory.mjs`：`repair` 增加 `--rebuild-ledger`，dry 时明确提示未改动。
- `whale/tests/memory-phase11-fixes.test.mjs`：新增 K–R 八组回归测试。
- `whale/package.json`：`test:memory` 串上新的测试文件。

## 数据一致性设计

1. **事件是权威**：`life store` 的事件先落盘；账本只记录「镜像做到哪一步」。
2. **账本状态机**：`pending → completed | failed`。
   - `completed` 只保留 `mirrors/attempts/createdAt/updatedAt`，**不保留 snapshot**（体积从 ~1KB/条降到百字节级）。
   - `failed` 保留 snapshot，便于 repair 精确重放。
   - `pending` 不存在 snapshot 也不影响 repair（会从事件库按 eventId 找回）。
3. **幂等键 = eventId**：镜像写入前检查目标文件里是否已有 `<!-- ev:<eventId> -->` 标记，有则跳过。
   因此「同一 eventId 重复 repair」不会写第二份。
4. **损坏隔离**：`mirror-state.json` 解析失败 → 改名为 `mirror-state.json.corrupt-<ts>` 保留，
   写 `mirror-state.json.rebuild-needed` 标记；此后所有写操作抛 `MEMORY_LEDGER_CORRUPT`，
   不再静默返回空账本。
5. **恢复路径**：`memory repair --rebuild-ledger` → 隔离坏文件、重建空账本、清标记，然后照常 scan。
6. **dry 只读**：`dry` 时跳过 `prune()` 与 `rebuildIndex()`，测试 O 用全树 SHA-256 前后比对。

## 崩溃窗口与扫描限制

- 已知窗口：`store.record()` 成功、`beginMirror()` 之前进程崩溃 → 账本里没有这条记录（`mirrorStatus=null`）。
  `repair --scan` 会从事件库按 `data.memoryKind` 找回并补写（测试 M），补写后账本补上 `completed`。
- **默认扫描窗口 7 天**（`--since <days>` 可调）：更早的事件不会被扫到，这是刻意保留的成本限制（测试 N）。
- 扫描只看带 `data.memoryKind` 的事件；普通 `video-read` / `observed` 外部事件不会被误镜像。

## 测试结果

```
node --test tests/memory-phase1.test.mjs          → 1/1 pass
node --test tests/memory-phase11.test.mjs         → 11/11 pass
node --test tests/memory-phase11-fixes.test.mjs   → 8/8 pass（连续 8 次运行均通过）
```

新增用例覆盖：

- K 账本损坏：坏文件被隔离、写操作抛 `MEMORY_LEDGER_CORRUPT`、`--rebuild-ledger` 后恢复可写。
- L 瘦身：completed 条目无 `snapshot` 字段；`prune()` 清过期 completed，pending/failed 保留。
- M 崩溃窗口：事件在、账本无记录 → scan 补写 1 条；再扫一次 `repaired=0 / alreadyComplete=1`，日记仍只有 1 行标记。
- N 扫描窗口：7 天窗口只扫到 1 天前那条；30 天窗口仍扫不到 30 天前那条；31 天窗口才扫到 2 条。
- O dry 只读：`repair --dry` 前后整棵 HOME 的 SHA-256 完全一致。
- P 未知 scene：`scenePolicy.known=false`、有 warning、拿不到主人档案。
- Q owner.md 变成目录：`context()` 出现「主人档案读取失败」warning；恢复后 warning 消失。
- R 人格缓存：文件内容/时间变化后重新读取；核心文件缺失抛 `PERSONA_MISSING`。

## 未解决问题与风险

1. **账本仍可能无界**（慢速）：`completed` 保留 14 天或最多 200 条，异常高频写入时仍会先长后清；
   需要更细的采样策略才能彻底解决。
2. **崩溃窗口依赖扫描**：若事件早于 7 天且账本没记录，默认 repair 不覆盖（可 `--since` 调大，但全量扫描成本高）。
3. **`loadLedger()` 每次调用都读文件**：账本大时 repair 内多次读取（初始/扫描后/回收后），单次 repair 最坏 O(n) 次 IO；
   当前规模可接受，SQLite 阶段会替换。
4. **`personaBlock()` 的强制失败会打断投递**：核心人格缺失时整轮失败（这是要求的行为），
   但会表现为「投递失败」而不是「降级运行」——需要监控告警兜底。
5. **飞书侧仍用 Python 独立读 `persona.md`**（`bridge.py:_persona_block`，已改为缺失即报错不回退）；
   本阶段未做跨语言缓存共享。
6. **Windows 专属**：账本锁用 `O_EXCL` + 25ms 退避；跨 Windows 会话（不同登录用户）的并发未验证。

## 回滚

- 代码：`git revert <本提交>` 或 `git checkout 58f6a78 -- whale/`。
- 数据：账本损坏时坏文件保留为 `mirror-state.json.corrupt-*`，删除后会自动重建；
  日记/owner/tasks 的镜像行带 `<!-- ev:... -->` 标记，可按标记精确删除，不影响其余内容。
- 本阶段未部署，生产环境（`~/.bili-ai/memory/`）不存在 `mirror-state.json`，回滚无数据迁移成本。

## 明确没有做的事

- 没有引入 SQLite（用户明确禁止本阶段引入）。
- 没有改 B 站巡查策略、宝藏鱼推送、周报调度、评论权限、推送配置。
- 没有部署到运行中的桃桃；没有修改 main。
