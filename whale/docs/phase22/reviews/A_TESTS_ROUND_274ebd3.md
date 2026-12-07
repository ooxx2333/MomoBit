# A 阶段下一轮仅补测试：A-6b 屏障、TA-5 与输入边界

- 业务代码 SHA：`274ebd32cc4a6abde86059de0ec2a242ef2a75f0`（未改）
- 设计 SHA：`2061fe45d68c46b9aca086ab48c735cb94647050`（未改）
- 测试提交：`0d531bfce6a1f1f29740b3a819f4fe2c251595d8`
- 基线文档头：`b877eb5b3dced54ef6749d4591b5879b341228c3`
- 分支：`impl/archive-state-machine-a`
- 环境：Windows / Node `v24.21.0`
- 修改文件：仅 `whale/tests/archive-a.test.mjs`、`whale/tests/archive-a-child.mjs`

## 1. A-6b：seed 后第二道 barrier

- 子进程 `prepare-same-barrier` 的生命周期改为：
  1. 写 `started-<tag>`；
  2. 等 `go-seed`；
  3. seed 同一组 20 个事件；
  4. 写 `seeded-<tag>`；
  5. 等 `go-prepare`；
  6. 进入 `archivePrepare`（同 `archiveId`、同 20 ids）。
- 父进程等齐 8 个 `started-*` 后写 `go-seed`；等齐 8 个 `seeded-*` 后写 `go-prepare`。因此 8 个进程在 seed 全部完成后才同时进入 prepare。
- 断言 8 个返回结果的 `archiveId` 全部等于指定 ID；仍保留 1 行 archives、20 items、1 个非 recovered + ≥7 recovered、逐 item `event_hash`、`ids_digest` 检查。

## 2. A-6d：TA-5 不同 archiveId 争抢同一组 events

- 8 个真实子进程，每个使用不同 `arcid-<uuid>`，全部使用同一组 20 个 event IDs。
- 同样使用 seed 前/seed 后两段 barrier；父进程等 8 个都 seed 完成才放行 prepare。
- 断言：
  - 恰好 1 个 `ok:true`；
  - 其余 7 个 `ARCHIVE_EVENT_CLAIMED`，`eventId` 必须属于 20 个 ID；
  - 失败者的 archiveId 在 `archives`/`archive_items` 均 0 行；
  - 成功者 1 行 prepared、20 条完整 items、`active=1`、`ids_digest`/逐 item hash 正确；
  - 关闭重开后复查同一状态；
  - `integrity_check='ok'`、`foreign_key_check` 为空。
- 该用例直接覆盖 TA-5；A-6b 仍覆盖 TA-4。

## 3. A-3d：输入边界

- `ids=[1,'1']`：归一化后重复 → `ARCHIVE_IDS_DUPLICATE`、`stage='archive-prepare'`、BEGIN 1 次、零行。
- 数字 `archiveId: 123`：`ARCHIVE_ID_INVALID`、`stage='archive-prepare'`、BEGIN 1 次、零行。
- `events.data='1e999'`：`JSON.parse` 得到非有限数 → `ARCHIVE_EVENT_INVALID`、`stage='event'`、`causeCode='CANONICAL_JSON_INVALID'`、零归档行；`events` 本身仍为 1。
- 未修改业务代码；以上均为测试证明。

## 4. 真实执行结果

A 套件（工作目录 `whale`，命令 `& $node --test tests/archive-a.test.mjs`）：

| 轮次 | tests | pass | fail | duration_ms | exit |
|---|---:|---:|---:|---:|---:|
| 1 | 30 | 30 | 0 | 6860.6785 | 0 |
| 2 | 30 | 30 | 0 | 7671.973 | 0 |
| 3 | 30 | 30 | 0 | 6794.1163 | 0 |

关键用例耗时：`A-6b` 约 0.71s，`A-6c` 约 0.22s，`A-6d` 约 0.73s，`A-9` 约 1.2s。

相关回归逐文件执行，均 exit 0：

`kernel-init-contract`、`kernel-sqlite`、`storage-contract`、`kernel-atomic-parity`、`kernel-s1-acceptance`、`kernel-s1-legacy-parity`、`memory-phase1`、`memory-phase11`、`sqlite-migrate`、`sqlite-adapter`。

## 5. 边界

- 本轮没有修改 `sqlite-kernel.mjs`、`init.mjs`、`schema.sql`、`store.mjs`、`repairArchives`、B/C/D、生产目录、`plugins-src`、main。
- A-6b 的 recovered 数仍按“至少 7 + 非 recovered 恰 1”断言，不硬编码 8。
- A-6d 的失败进程 `eventId` 只断言属于 20 个 ID；具体哪个事件先被抢由调度决定，不硬编码。
- 本轮不代表 A 阶段验收；停止修改，交 ChatGPT 复审新测试 SHA。
