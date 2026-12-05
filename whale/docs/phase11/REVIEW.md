# 阶段 1.1 独立代码审查（只读）

- 分支：`feature/memory-reliability-integration`
- 审查基线：`0cf0510`（阶段 1 + 补充审查），审查对象为其上的阶段 1.1 提交
- 审查方式：读代码 + 在临时 HOME 里跑探针（不改运行环境、不改生产数据、不改代码）
- 结论：**七项要求全部覆盖，可进入合并评审；下面 4 个 P1 建议合并前修或明确接受，其余为 P2/P3。**

## 一、逐项判定

| 要求 | 判定 | 证据 |
| --- | --- | --- |
| 一、镜像可靠性（状态/幂等/repair/不删事件/不谎报成功） | ✅ 基本达成 | `mirror.mjs` 的 `pending/completed/failed`；`<!-- ev:<id> -->` 标记幂等；`MEMORY_MIRROR_FAILED` 带 eventId；`memory repair` 只重放待补项 |
| 二、并发安全（保留进程锁、6 进程测试、锁超时明确失败） | ✅ 达成 | 测试 C/C2：6 进程 1 事件 1 镜像同一 id；锁被占满 4s 后抛 `MEMORY_MIRROR_LOCK_TIMEOUT` |
| 三、人格入口统一 | ✅ 达成 | `persona.md` 唯一核心；`loadPersona` 缺核心抛 `PERSONA_MISSING`；`identity.md` 只留摘要；legacy 仅 `allowLegacy` 且默认关闭；`migrate` 带备份 |
| 四、统一记忆读取（投递走 memory.context、scene 真生效、失败有 warning） | ⚠️ 达成但有缝 | `scheduler.js` 的 `memoryContext` 已换 `runtimeContext()`；实测 `bili` 场景含经历、`public-reply` 只含身份；life 失败有 warning（文件读取没有，见 P2-6） |
| 五、任务状态一致性（json 权威、md 投影、boot 读权威） | ✅ 达成 | `readState` 先 json（剥 BOM）再 md 反推并标 `_recoveredFrom`；`writeState` json 失败即抛、md 失败只记 `projectionError`；`boot` 走 `stateLines` |
| 六、验收 A–J | ✅ 11/11 | 见「三、测试实测」 |
| 七、范围限制 | ✅ 遵守 | 未改巡查/推送/周报/评论权限；未部署；未动 main；生产 `~/.bili-ai/memory/mirror-state.json` 至今不存在（1.1 没跑过生产） |

## 二、发现（按严重度）

### P1-1 镜像账本无界增长，且每次写都整文件重写

`mirror.mjs` 对 `completed` 记录**永久保留整份 snapshot**（含正文、data），每次 `saveLedger` 都是全量 `JSON.stringify` + 原子替换。

实测：写入 3 条 experience 后 `mirror-state.json` = 3073 字节，`entries[*]` 里各含 `snapshot`（约 1KB/条）。

后果：记忆越多，持锁时间越长（锁内既改账本又写目标文件），最终拖慢每一轮唤醒；账本损坏时损失也越大。

建议：`completed` 只留 `{eventId, kind, mirrors, updatedAt}`，**删掉 snapshot**（snapshot 只在 pending/failed 时需要）；再加 `prune({keepDays:14, keepCompleted:200})`，在 `completeMirror` 后顺手裁一次。

### P1-2 账本损坏会被静默吞掉

`loadLedger()`（`mirror.mjs:59-67`）`JSON.parse` 失败时 `return emptyLedger()`，不报错、不备份。

后果：账本一旦被写坏，`memory repair` 会报告「补写 0 条」，看起来一切正常；下一次写入还会把损坏文件覆盖掉，证据消失。

建议：解析失败时改名 `mirror-state.json.corrupt-<ts>` 并抛 `MEMORY_LEDGER_CORRUPT`，让 `repair` 至少能扫事件补写。

### P1-3 `record → beginMirror` 之间崩溃无账本记录，只能靠 7 天扫描兜底

`remember()`：先 `store.record()` 落事件，再 `beginMirror()` 建账本项。两步之间进程被杀 → 事件在、账本无此项 → 只有 `repair --scan`（默认只看最近 7 天、且事件需带 `data.memoryKind`）能补。

现状：`tests/memory-phase11.test.mjs` 的 A/B 都只走账本路径，`scan` 分支**没有测试**。我另测了 `store.search('', {limit:2000, archives:true})` 可用（临时 HOME 实测 hits=1，含刚写事件），所以扫描逻辑本身成立，但缺回归保护。

建议：先 `beginMirror` 再 `record`（账本项允许 `eventStatus:'pending-event'`，落事件后回填 eventId），或给 scan 分支补一条测试。

### P1-4 `memory repair --dry` 不是只读操作

`mirror.mjs:240` 在 `repair()` 末尾无条件 `mem.rebuildIndex()`，dry 模式也会重写 `MEMORY_INDEX.md`。

后果：审查/排障时跑 dry，会留下文件改动，违背「dry 只看不动」的直觉。

建议：`if (!dry) mem.rebuildIndex()`。

### P2-5 未知 scene 落到 `wake` 策略（失败开放）

`memory-api.mjs:44` 是 `SCENE_POLICY[scene] ?? SCENE_POLICY.wake`。任何拼错的场景名（`'public_replay'`、`'bili'`）都会拿到**全量可见**（含主人档案、日记），而不是最小可见。

实测：`context({scene:'bili'})` 返回了经历分区，与 `wake` 一致。

建议：未知 scene 显式落最小策略（`public-reply`）并写 warning；或直接抛错。

### P2-6 `context()` 只对 life 失败给 warning，文件读取无保护

`memory-api.mjs` 的 `context()` 里 `readOwner()` / `recentDiaryText()` / `readStyle()` / `recentTaskLines()` 都直接读文件；`memory.mjs` 的 `read()` 用 `catch { return fallback }` 兜底。

后果：owner.md 被占用/权限错误时，分区静默为空，看起来像「没有主人档案」，不符合验收 I「不能把读取失败伪装成没有历史」。

建议：分区级 try/catch，失败写入 `warnings` 并输出「（主人档案读取失败）」。

### P2-7 人格缺失的强制点只覆盖主投递，不覆盖 affect/diary 子路径

`contextGeneration`（`scheduler.js:450`）会抛 `PERSONA_MISSING`，投递记录变 `failed`（`session-delivery.js:133/139`，消息会带原因）——这点没问题。

但 `personaBlock()`（`scheduler.js:407`）不读 persona.md，affect/diary 等 worker 用它的输出当人格上下文，人格缺失时这些路径继续跑。

另外 `contextGeneration()` 每次投递被调用 **2–3 次**（`session-delivery.js:66/133/162`），每次都读盘 + 算 hash。

建议：`personaBlock()` 里加一次 `requireCore()`（失败就抛）；`contextGeneration` 结果在单次投递内缓存；`:133` 的「记忆权限已变化」文案改成按实际错误码区分。

### P2-8 CLI `memory context` 与运行时不是同一条链路

`tools/commands/memory.mjs` 的 `context` 分支没传 `store`，所以 **CLI 永远没有「经历/检索」分区**；运行时 `runtimeContext()` 才有。

后果：上一轮审查里「四个 scene 输出完全相同（used=316）」的观测，其实是 CLI 口径；用它验证「scene 生效」会得出错误结论（我在本轮用 `runtimeContext` 的入参 + 场景策略复核过，策略确实生效）。

建议：CLI 也接 `lifeStore()`（失败给 warning），或明确在 `--help` 里写「CLI context 不含 life 分区」。

### P3-9 `context()` 主动丢掉「最近一次重要互动」

`memory-api.mjs:174` 过滤掉了 `state.lastInteraction`。如果是有意为之（避免重复），建议注释说明；否则应保留。

### P3-10 `runtimeContext` 的 warning 合并可能重复

它把 `context()` 已经拼进正文的 warning 再前置一遍（只剥掉首行匹配），多条 warning 时会重复。属文案瑕疵。

### P3-11 记忆层硬依赖 bili 配置的 self/owner

临时 HOME 里没有 `bili-whale.config.json` 时，`remember()` 抛 `MEMORY_WRITE_FAILED: 长期状态写入需要明确账号和主人`。生产没问题（配置齐全），但意味着记忆层不能脱离 B站配置单独使用。建议在文档里写明，或允许调用方显式传 account/owner。

## 三、测试实测（本轮重跑）

```
node --test tests/memory-phase11.test.mjs   # 11 pass / 0 fail（A–J，C 内含锁超时子用例 C2）
node --test tests/memory-phase1.test.mjs    # 1 pass / 0 fail（内含 21 项断言）
```

覆盖：A 镜像失败→repair 恢复；B 同 eventId 重复 repair 不重复；C 六进程并发 1 事件 1 镜像；C2 锁超时明确抛错；D 飞书/B站同一核心人格；E 核心缺失不回退；F 启动链路走 runtimeContext；G scene 过滤生效；H 状态从权威恢复；I 读取失败 warning；J life 检索仍可用。

未覆盖：账本损坏、`record→beginMirror` 崩溃窗口、`repair --dry` 副作用、CLI context 与运行时差异、Windows 跨登录会话的命名管道锁。

## 四、建议的合并前最小修改（均未实施，等评审决定）

1. `mirror.mjs`：completed 项删 snapshot + prune；`loadLedger` 损坏时隔离并抛错；`repair` 的 `rebuildIndex` 加 `!dry`。
2. `memory-api.mjs`：未知 scene 落最小策略 + warning；`context()` 的文件读取加分区 try/catch。
3. `scheduler.js`：`personaBlock()` 调 `requireCore()`；`contextGeneration` 单次投递缓存。
4. 测试补三条：账本损坏、崩溃窗口、dry 只读。

以上修改都在本分支一条可回滚的提交里即可完成，不涉及结构改动。
