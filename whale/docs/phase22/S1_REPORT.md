# S1 最终验收报告：JSON Kernel 接线

基线：`39f759a` → 交付：`08c713d` + 本轮提交

## 一、架构边界（重要）

- **Persistence（`life-persistence.mjs`）**：负责**权威读取与校验**。`read()` 比对 checkpoint 的 schema / account / owner / digest，拒绝损坏状态；`checkpoint()` 提供权威状态。这些规则**没有**迁移进 Kernel。
- **Kernel（`tools/lib/storage/json-kernel.mjs`）**：只负责**事务协调与持久化原语**：进程锁（80×50ms 重试）、锁后预算检查、checkpoint 先于 state 的写入顺序、digest 计算、no-op 早退与投影修复、`afterMutate`/`afterCommit` 钩子、原子写（0600 + fsync + rename + tmp 清理）。
- **life-store**：保留业务六步（动态策略升级、seq 补齐、affect 初始化、session boundary、affect/diary 校验、自动归档），以 hooks 形式接入 Kernel。

因此准确的表述是：**Kernel 负责事务协调，Persistence 负责权威读取与校验**；读取能力并未整体迁入 Kernel。

## 二、变更清单

| 文件 | 改动 | 目的 |
|---|---|---|
| `tools/lib/storage/json-kernel.mjs` | 新增 | 11 个持久化原语 + 事务协调 |
| `tools/lib/life-store.mjs` | `tx()` 改为委托 Kernel | 抽取持久化，业务逻辑保留 |
| `tests/kernel-atomic-parity.test.mjs` | 新增 | 原子写/归档 digest/锁重试/锁后预算/no-op 投影 |
| `tests/kernel-s1-acceptance.test.mjs` | 新增 | S1-1…S1-8 |
| `tests/kernel-s1-legacy-parity.test.mjs` | 新增 | 旧版 `c21de62` 与新版字节级对照（state/checkpoint 逐字节 + SHA-256） |
| `docs/phase22/` | 新增 | 方案、验收日志、本报告 |

## 三、测试矩阵

| 项 | 断言要点 | 可捕获的回归 |
|---|---|---|
| S1-1 | `writeOrder == ['checkpoint','state']`；schema/account/owner/digest/revision | 写入顺序颠倒、身份字段丢失 |
| S1-2 | 无变化时 checkpoint 字节不变；投影落后被修复 | 无谓写盘、投影不修复 |
| S1-3 | 有变化与无变化都调用 afterCommit，返回值透传 | 早退分支漏调 |
| S1-4 | 仅 state.json 写失败：false 抛 / true 放行 | 投影失败被吞或误伤 checkout |
| S1-5 | 投影失败后权威 checkpoint 仍为新值 | 失败反向污染 |
| S1-6 | 子进程持锁 → 父进程等待 ≥250ms 后提交；锁后预算第 4 次检查抛错；随后正常事务成功 | 假并发、检查点缺失、锁泄漏 |
| S1-7 | afterMutate 抛错 → checkpoint 字节不变 | 归档失败仍提交 |
| S1-8a | 两个独立目录逐字节相同（新版自确定性） | 序列化漂移 |
| S1-8b | 旧版 `c21de62` vs 新版 `0070ef7` 字节级一致（state/checkpoint/SHA256） | 接线后持久化漂移 |

## 四、三轮回归

见 `docs/phase22/S1_ACCEPTANCE_LOG.md`（逐轮逐套件记录退出码与结果行）。

## 五、已知限制

- 归档 digest 依赖 `life-archive.archiveDigest`（sha256 hex，含末尾换行），已用字节级对照锁死；若上游改变格式，对照测试会先失败。
- `tx` 的 mutator 契约改为**同步**；本仓 82 处 tx 引用、0 处 `tx(async`，已审计；外部插件若传 async 回调会收到 `TX_ASYNC_CALLBACK`。
- 跨用户会话（不同 Windows 登录会话）的命名管道锁未验证，沿用既有技术债。
- `kernel.checkpoint()` 目前只读取，不复刻 Persistence 的校验；life-store 仍从 Persistence 取权威状态。
