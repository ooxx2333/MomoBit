# M2-B / 阶段 1 修订 1（回应审查 m05869）

> 基线：`impl/sqlite-storage @ c71793c`。本提交只补说明，不改代码、不开始 S1。

---

## 1. `tx(fn)` 的同步约束：审计结果

### 1.1 全仓调用点审计（脚本计数，可复现）

用「括号配平」扫描全仓 `tools/lib`、`lib`、`tools/commands`、`tests` 下的 `tx(` 调用（排除定义本身），再对每个调用体检查两件事：是否以 `async` 传回调、回调体内是否出现 `await`：

| 范围 | 调用点 | `tx(async …)` | 回调体内含 `await` |
|---|---|---|---|
| `tools/lib/life-store.mjs` | 26 | 0 | 0 |
| 其余 `tools/lib/*.mjs`（cognition / affect-state / diary-state / dynamic-memory / corpus / dm-batch / expression / life-migration） | 29 | 0 | 0 |
| `lib/`、`tools/commands/`、`tests/` | 0 | 0 | 0 |
| **合计** | **55** | **0** | **0** |

结论：**当前没有任何异步回调**。但你的判断同样成立——`life-store.mjs:64` 是 `const value = await fn(s)`，**运行时允许**回调返回 Promise，只是没有调用方这么做。二者不矛盾，但不能只靠「没人这么写」来保证契约。

### 1.2 运行时约束（S1 要加的）

`createKernel().tx` 在回调返回后立刻检查：

```js
const value = fn(state)
if (value && typeof value.then === 'function') {
  throw new Error('TX_ASYNC_CALLBACK: tx 回调必须是同步函数')
}
```

- 只约束 `fn`，不约束 `afterCommit`（后者的返回值本来就是透传给调用方的）。
- 现有 55 个调用点全部是同步回调，加约束**不改变任何行为**；它能防住「SQLite 版偷偷在回调里 await 查询」。
- 这条约束会写进 `M2B_STAGE1_KERNEL_PLAN.md` §4 的第 1 条，并在 S2 的测试里加一个「异步回调必须被拒绝」的用例。

---

## 2. 原语划分的两处不一致：修正

### 2.1 `changeRevision` 的定位

上一份文档自相矛盾：§1 说它是纯逻辑，S1 又把它列进 kernel。**以纯逻辑为准。**

- 它是 `cognition.mjs:43` 导出的**纯函数**：只改 `state.settings` 里的 revision 计数器与失效标记，不碰 IO。
- 归属：`logic/util.mjs`（与 `event()` 同类），**不进 kernel**；kernel 只提供 `read/tx`，state 对象在回调里可用。
- 修正：S1 的暴露清单从 11 个原语里去掉 `changeRevision`（它本来就不在 11 个里，是 S1 描述写串了）。

### 2.2 自动归档归谁

现状（`tx()` 内部，`life-store.mjs:45-95`）：

```
checkOperation() → fn(s) → 边界/affect/日记校验 → checkOperation() → archive(s) → checkOperation()
→ revision++ → 写 checkpoint → 写 state.json（失败时受 projectionOptional 控制）→ afterCommit
```

即：**归档是事务协调层的一步，不是业务逻辑的副产物**，而且它与 checkpoint/state 的写入顺序耦合（先归档把热区事件搬走，再把裁剪后的 state 落盘）。

归属结论：

- `archive(s)` 的**策略**（阈值、保留条数、命名、要不要归档）放 `logic/archive.mjs`；
- `tx()` 在**同一位置**调用它，通过注入的钩子：

```js
tx(fn, { hooks: { afterMutate(state) } })   // 默认 = logic.archivePolicy
```

- `archiveWrite` / `archiveRead` 仍是 kernel 原语（它们负责文件 + digest + 索引），**由逻辑层的 `archivePolicy` 调用**，不直接在 `tx` 里写。

这样 SQLite kernel 的事务顺序与 JSON 完全一致：`BEGIN IMMEDIATE → fn → 校验 → afterMutate（归档）→ 写 checkpoint → 写 state → COMMIT`，归档文件落盘发生在 COMMIT 之前、与 M2.1 的 `prepared → file_written → indexed → completed` 状态机能对上。

---

## 3. 原有事务语义必须原样保留

| 机制 | 原实现语义 | S1 处理 |
|---|---|---|
| `afterCommit(value)` | 在提交**之后**调用，返回值直接作为 `tx` 的返回值；「无新提交」的早退分支里也会调用 | 保留，签名与时机不变；早退分支同样调用 |
| `projectionOptional` | 写 `state.json` 失败时：`true` 吞掉错误、继续返回；`false` 抛出 | 保留，默认 `false`；测试要覆盖两种 |
| 「无变化」早退 | `JSON.stringify(s)===before` 且 checkpoint 存在时，不写 checkpoint、只补投影 | 保留（含 `projectionRevision` 比较逻辑） |
| 锁重试 | 80 次 × 50ms，最后失败抛出 | 保留（SQLite kernel 用同一把锁） |
| checkpoint | 先写 `checkpoint.json`（含 `digest`/`state`）再写 `state.json` | 保留写入顺序 |

---

## 4. S1 验收标准（扩充版）

除 `state.json` 字节级对比外，必须逐项验证：

1. `checkpoint.json` 的 `digest`、`revision`、`state` 与旧实现一致；
2. `state.md` 投影文本逐字节一致；
3. 锁被另一个进程占用 → 80 次重试后抛出**同一错误**，且不产生半截文件；
4. 回调抛错 → `state.json` 与 `checkpoint.json` 均保持原样（无 revision 递增）；
5. `afterCommit` 在提交后调用一次，早退分支也调用一次，返回值一致；
6. `projectionOptional:true` 时写失败不抛、返回值不变；`false` 时抛出；
7. 异步回调被 `TX_ASYNC_CALLBACK` 拒绝；
8. 归档钩子的触发位置与旧实现相同（同一操作序列下 `archive/` 目录内容与 `archives[]` 元数据一致）。

测试文件名：`tests/kernel-json-parity.test.mjs`，一条用例对应上表一行；全部在临时 HOME 下跑，且用子进程切换 HOME。

---

## 5. 修订后的决定请求

- 原语清单**维持 11 个**（K1–K11，见方案 §2）：`read / tx / now / id / str / archiveWrite / archiveRead / checkpoint / lock / project / meta`。上一版 §1 把 `changeRevision` 说成原语是笔误——它是 `cognition.mjs:43` 的纯函数，归 `logic/util.mjs`，不在 kernel。
- 归档归属：策略在 logic，执行 `archiveWrite/archiveRead` 在 kernel，`tx` 负责在正确位置调用钩子。
- S1 的验收按 §4 的 8 条执行。
