# A 阶段验收记录：归档意图原子化

- 验收日期：2026-12-07
- 验收结论：**A 阶段通过，正式关闭**
- 验收人：ChatGPT（最终技术决策）
- 记录人：主协调 Agent
- 分支：`impl/archive-state-machine-a`
- 记录前的最后代码/测试/证据提交：`937cbf6d566fff72469b4d8e7a6b4e896c357b1d`

## 1. 固定验收版本

| 类型 | SHA |
|---|---|
| 业务代码 | `274ebd32cc4a6abde86059de0ec2a242ef2a75f0` |
| 设计文档 | `2061fe45d68c46b9aca086ab48c735cb94647050` |
| 最终测试 | `45b1a22e2395f49e50122b791f780656f03dd684` |
| 验收证据报告 | `937cbf6d566fff72469b4d8e7a6b4e896c357b1d` |

业务代码和设计在最后一项 A-3d 证据补齐时均未改动；`45b1a22` 只改测试。

## 2. 验收范围

A 阶段只解决一件事：把一次归档操作的意图和完整清单，以 `prepared` + `archive_items` 的形式原子持久化，使进程崩溃后仍可识别这次归档任务。

已验收项：

| 项目 | 结论 |
|---|---|
| Schema 迁移与 `archive_id` 唯一性 | 通过 |
| `archivePrepare` 原子提交 | 通过 |
| 五类输入错误及事务内校验 | 通过 |
| 幂等恢复与 COMMIT 未知对账 | 通过 |
| A-6b 同 ID 八进程并发 | 通过 |
| A-6c 失败进程零残留 | 通过 |
| TA-5 不同 ID 争抢相同 events | 通过 |
| A-9 COMMIT 前后进程崩溃恢复 | 通过 |
| `archiveInspect` ConnectionGate | 通过 |
| 索引行为探针与 SAVEPOINT 清理 | 通过 |
| 旧接口兼容及路径观察 | 通过 |
| A-3d `CANONICAL_JSON_INVALID` 回滚证据 | 通过 |

最后一项证据由 `45b1a22` 补齐：`BEGIN` 计数保留到用例结束，断言恰好一次；顶层码、`stage`、`causeCode`、`archives`/`archive_items` 零残留、`events` 整行不变、归档目录无文件。

## 3. 验收依据

- ChatGPT 复查固定版本的测试源码、子进程辅助文件、业务实现和设计文档后作出正式裁决。
- DSH 在 Windows / Node `v24.21.0` 真实执行 A 套件三轮，均为 `30/30`、`fail 0`、exit 0。
- 相关回归逐文件执行，均 exit 0：`kernel-init-contract`、`kernel-sqlite`、`storage-contract`、`kernel-atomic-parity`、`kernel-s1-acceptance`、`kernel-s1-legacy-parity`、`memory-phase1`、`memory-phase11`、`sqlite-migrate`、`sqlite-adapter`。
- ChatGPT 未在 Windows 环境重新执行这些命令；验收基于 DSH 的执行记录、证据报告与 ChatGPT 的源码复查。

## 4. A 通过后的边界

- A 阶段：正式关闭。
- B 阶段：尚未启动，等待单独授权。
- C、D：继续冻结。
- main：不合并。
- 生产桃桃：继续暂停，不部署、不恢复。
- 未 push 到 main；`impl/archive-state-machine-a` 是 A 的验收分支。

## 5. B 阶段前置清单（不得遗漏）

1. TA-9：解决同名 `archiveWrite` 重试覆盖旧文件的问题。
2. 统一新旧归档文件路径协议。
3. 修复 `archiveRead` 对新相对路径的读取问题。
4. 处理 `repairArchives` 对 `prepared` 无文件记录的恢复安全性。
5. 设计文件写入、校验、崩溃恢复和幂等重试机制。

A 的通过不会自动消除以上事项；B 必须在单独授权后重新做方案审查，不能直接复用 A 的结论。
