# 阶段 1.1 交付报告：记忆可靠性与运行链路收敛

- 基线：`0cf0510`（阶段 1 补充审查）
- 分支：`feature/memory-reliability-integration`
- 日期：2026-12-05
- 范围：只做本阶段七项要求；未部署到运行中的桃桃；未动 main。

---

## 0. 一个必须先说清的事实

需求里多处提到「SQLite 事件」。**当前仓库里没有 SQLite**：权威记录是 life 事件存储
（`<DSH_HOME>/whale-life/<fingerprint(account|owner)>/state.json`，由 `tools/lib/life-store.mjs` 维护，
`record()` 提供「去重键 → 同一条事件」的语义）。本阶段按「life 事件 = 权威」实现，
镜像账本与补写逻辑与底层是 SQLite 还是 JSON 无关 —— 换成 SQLite 时只要 `store.record/search` 语义不变，这一层不用改。
如果你的设想是「先引入 SQLite」，那属于新增数据库依赖，本阶段明确没做。

---

## 1. 修改文件清单

| 文件 | 类型 | 说明 |
|---|---|---|
| `whale/tools/lib/mirror.mjs` | **新增** | 镜像账本（pending/completed/failed）+ eventId 幂等标记 + `repair()` |
| `whale/tests/memory-phase11.test.mjs` | **新增** | A–J 验收测试（11 个用例） |
| `whale/tools/lib/memory.mjs` | 修改 | 镜像行 `<!-- ev:xx -->` 标记与剥离；`state.json` 为权威、`state.md` 为投影；BOM 容错 |
| `whale/tools/lib/memory-api.mjs` | 修改 | `remember()` 接入账本（失败可 repair）；`context()` 场景过滤 + 读取失败 warning；新增 `runtimeContext()` |
| `whale/tools/lib/persona.mjs` | 修改 | 核心人格缺失抛 `PERSONA_MISSING`；取消静默回退；新增显式 `migrateLegacyPersona()` |
| `whale/tools/commands/memory.mjs` | 修改 | 新增 `memory repair`、`memory persona migrate`、`state` 读权威 json |
| `whale/tools/lib/config.mjs` | 修改 | 读配置时剥离 UTF-8 BOM（此前带 BOM 会静默退回默认值） |
| `whale/lib/scheduler.js` | 修改 | 投递记忆改走 `memoryRuntimeContext()`；人设读取失败显式抛出 |
| `feishu/bridge.py` | 修改 | 默认人格改为 `~/.bili-ai/persona.md`；缺失/为空/读失败都明确报错并标记，不回退旧文件 |
| `whale/package.json` | 修改 | 增加 `test:memory` 脚本 |

未改：B站巡查策略、宝藏鱼推送、周报调度、评论权限、用户推送配置、历史记忆。

---

## 2. 新旧调用链对比

### 2.1 启动 / 投递（最关键的收敛）

```
旧（0cf0510）
  scheduler.js:453  memoryContext → getLife().captureContext(...)   ← 绕过 Memory Manager
  新 memory.context() 只在 CLI 与测试里被调用，运行时完全没有接入

新（本分支）
  session-delivery.js:109
    → scheduler.js:454  memoryRuntimeContext({scene, query, requestId, sessionId, …})
        → memory-api.runtimeContext()
            ├─ life.captureContext()   ← 降级为内部实现，只在这里调用（按 scene 做事件可见性）
            └─ memory.context({ snapshot })  ← 统一读取入口：身份/状态/任务/档案/经历/表达 + 预算
```

- `lib/session-delivery.js` 不需要改：它已经按 `memory.text` 消费返回值。
- 若 `memoryContext` 抛错或 life 不可用，`runtimeContext()` 捕获后以 `（提示：…）` 前缀写进文本，
  不会把「读失败」伪装成「没有历史」（测试 I）。

### 2.2 记忆写入 / 镜像

```
旧
  store.record() → 写文件镜像 → 失败只抛一次 MEMORY_MIRROR_FAILED（无状态、不可恢复）
  5 秒后重试 → skipped=true，永远不补镜像

新
  store.record()（权威，去重键不变）
    → mirror.beginMirror(snapshot)      # 先记 pending，进程崩了也能被 repair 找到
    → mirror.applyMirror(snapshot)      # 行尾带 <!-- ev:<eventId> -->，写入前查重
    → completeMirror / failMirror       # completed / failed(+error)
  再次 remember 命中同一条事件：账本 completed → 直接返回 skipped，不重复镜像
  memory repair：扫 pending/failed + 可选扫描最近事件，按快照重放（幂等）
```

---

## 3. 数据一致性设计

- **权威**：life 事件（正文、kind、时间、来源、去重键）。镜像失败**不删除事件**。
- **镜像账本**：`<HOME>/.bili-ai/memory/mirror-state.json`
  ```json
  { "schema": 1, "entries": { "<eventId>": {
      "eventId": "…", "kind": "experience", "target": "diary",
      "status": "completed|pending|failed", "attempts": 1,
      "snapshot": { "eventId": "…", "kind": "…", "text": "…", "data": {…} },
      "mirrors": [{ "target": "diary", "file": "…" }],
      "error": "", "createdAt": "…", "updatedAt": "…" } } }
  ```
  账本保留「快照」，因此 repair 不依赖事件是否还在内存/分页里。
- **幂等键**：`eventId`。镜像行尾 `<!-- ev:<eventId> -->`，写入前 `hasMarker()`，重复执行不追加。
- **状态机**：`pending → completed`，异常 `pending → failed`；repair 会重新 `begin`（attempts+1）再试。
- **失败语义**：`remember()` 抛 `MEMORY_MIRROR_FAILED`（带 `eventId` + `mirror.status='failed'`），
  绝不把「事件成功、镜像失败」报告成完整成功。
- **并发**：
  - 事件层：沿用 life `tx()` + 命名管道进程锁，「查重→插入」在锁内原子。
  - 账本层：`mirror-state.json.lock`（`O_EXCL` 建锁，25ms 退避，4 秒上限，>10 秒视为僵死锁）。
  - 结果：6 进程并发写同一句 → 1 条事件、1 份镜像、6 个进程拿到同一个 eventId（测试 C）。

---

## 4. 人格入口清单

| 入口 | 位置 | 现在读什么 | 是否参与运行 |
|---|---|---|---|
| B站 设置页（她是谁） | `lib/index.js:430` | 读写 `persona.md`（仅展示/编辑） | 是（编辑） |
| B站 投递/边界 | `lib/scheduler.js` `contextGeneration` | `loadPersona({scene:'bili'})` → `persona.md` | 是（缺失即抛错） |
| B站 每轮注入 | `lib/scheduler.js` `personaBlock()` | 身份摘要 + `identity.md` + 记忆入口 | 是（不含人格全文） |
| 投递提醒 | `lib/session-delivery.js:108` | 只给 `persona.md` 路径 | 是（只给路径） |
| 飞书 | `feishu/bridge.py:1019` | `~/.bili-ai/persona.md`（`PERSONA_FILE` 可覆盖） | 是（缺失→明确标记） |
| 场景切片 | `~/.bili-ai/personas/<scene>.md` | 叠加在核心人格之后 | 可选 |
| 旧版飞书人格 | `feishu/persona.md` | 只在 `persona migrate` / `allowLegacy:true` 时读 | **否（legacy）** |
| 身份摘要 | `memory/identity.md` | 6 段核心 + 表达基准，**不含人格全文** | 是 |

迁移：`node bili.mjs memory persona migrate` 只在核心缺失时把 `feishu/persona.md` 复制成核心，
不覆盖已有核心、不删除旧文件，并返回来源与备份路径。

---

## 5. 任务状态一致性

- 权威：`memory/state.json`（结构化）。
- 投影：`memory/state.md`（模型阅读用）。
- `readState()`：先读 json；json 空/坏才从 md 反推，并在 `boot()` 里标注「state.json 缺失，以下从投影反推」。
- `writeState()`：先写 json（失败即抛），再写 md（失败只回填 `projectionError`，不回滚 json）。
- `boot()`、`memory context` 的状态分区都从 `stateLines(readState())` 同一处渲染，避免两处不一致。

---

## 6. 场景过滤（scene 真的生效）

| scene | 身份 | 当前状态 | 任务进度 | 主人档案 | 日记 | 表达习惯 | 经历（life） |
|---|---|---|---|---|---|---|---|
| wake / private-reply / feishu / local-management | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| public-recommendation | ✓ | ✓ | ✓ | ✗ | ✗ | ✓ | ✓（life 侧仍按 public 可见性过滤） |
| public-reply | ✓ | ✓ | ✗ | ✗ | ✗ | ✓ | ✗ |

测试 G 断言三个 scene 的分区集合确实不同，且公开场景不出现主人档案与私人经历。

---

## 7. 自动化测试结果

命令：`node --test tests/memory-phase11.test.mjs`（隔离临时 HOME，不碰真实数据）

```
✔ A 镜像失败后 repair 能恢复
✔ B 同一 eventId 重复 repair 不产生重复镜像
✔ C 六进程并发写：一条事件、一份镜像、同一个 eventId
✔ C2 镜像账本锁被占用时明确失败（不是静默成功）     # 等待 4.0s 后抛错
✔ D 飞书与 B站读同一份核心人格
✔ E 核心人格缺失时明确失败、不回退旧文件
✔ F 启动链路走统一入口（runtimeContext → captureContext）
✔ G 不同 scene 的过滤真实生效
✔ H 任务状态从权威 state.json 恢复（投影缺失不丢）
✔ I 记忆读取失败时有明确 warning，不伪装成没有历史
✔ J 原有 life 检索 / 回忆仍可用
```

- 11/11 通过；阶段 1 回归 `tests/memory-phase1.test.mjs` 21/21 通过。
- CLI 烟测（临时 HOME）：`memory remember`（写事件 + diary 镜像）、`memory context --scene wake`
  显示「最近经历」、`--scene public-reply` 不显示、`memory state --set lastTask=…` 读权威 json、
  `memory repair` 正常返回。
- `node --check` 全通过；`bridge.py` 通过 `py_compile`。

---

## 8. Windows 环境兼容性说明

- **已覆盖**：`O_EXCL` 锁文件、4 秒超时、僵死锁（>10s）清理；命名管道进程锁仍由 life-store 负责；
  CRLF/UTF-8 BOM 容错（配置与 state.json 都剥离 BOM，这个问题在生产环境真实踩过）。
- **新增的锁超时测试**：只测「账本锁被占用」这一层（C2）。life 命名管道锁的跨会话/跨用户行为没有新增自动化测试，
  沿用阶段 1 的实测结论（80×50ms 重试后抛「私信状态锁不可用」）。
- **未覆盖**：Windows 上进程被强杀后命名管道服务端残留的情况；不同 Windows 会话（RDP/多用户）共享同一
  `~/.bili-ai` 的场景。这两点需要在真实多会话环境验证，本阶段只做说明，不声称已解决。
- 路径：全部走 `path.join` / `path.resolve`；测试用 `pathToFileURL` 动态 import（Windows 绝对路径不能直接 import）。

---

## 9. 回滚方案

1. 代码回滚：`git revert <本提交>`（或切回 `0cf0510`）。全部改动集中在一个提交，运行时插件不读新文件也能跑。
2. 数据回滚：本阶段只**新增** `memory/mirror-state.json`，不删任何历史文件；
   `repair` 只追加镜像行（带 marker），不会重写 owner.md / diary 的已有内容。
3. 若镜像行样式需要撤销：按 `<!-- ev:` marker 过滤掉即可，不影响事件与检索。
4. 人格：`persona.mjs` 不再静默回退，回滚后行为恢复原样；`feishu/persona.md` 从未被删除。

---

## 10. 未做 / 已知限制

- 未部署到运行中的桃桃（按范围要求），所以「新 Conversation 真实启动」只在单测与静态断言层面验证（测试 F）；
  部署时第一次唤醒应确认提示词里出现统一入口生成的记忆分区。
- 未新增 SQLite（见第 0 节）。
- `context()` 的预算截断仍是「整段舍弃 + 提示」，没有做分段压缩。
- 飞书的 `bridge.py` 只改人格入口；飞书侧的会话/记忆合并属于阶段 2。

---

## 附：完整 diff

`git show <commit>`（本提交包含上表全部改动）；`git diff 0cf0510..HEAD --stat` 可直接看到行数变化。
