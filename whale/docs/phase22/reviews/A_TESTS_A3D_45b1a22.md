# A-3d CANONICAL_JSON_INVALID 回滚证据补充

- 业务代码 SHA：`274ebd32cc4a6abde86059de0ec2a242ef2a75f0`（未改）
- 设计 SHA：`2061fe45d68c46b9aca086ab48c735cb94647050`（未改）
- 前一轮测试 SHA：`0d531bfce6a1f1f29740b3a819f4fe2c251595d8`
- 本轮测试 SHA：`45b1a22e2395f49e50122b791f780656f03dd684`
- 分支：`impl/archive-state-machine-a`
- 环境：Windows / Node `v24.21.0`
- 修改文件：仅 `whale/tests/archive-a.test.mjs`

## 修改点

`A-3d` 的 `events.data='1e999'` 用例：

1. `BEGIN` 计数包装保留到该用例执行完毕（此前在 seed 前已还原，导致该用例没有 BEGIN 次数证据）。
2. 执行前快照 `events` 的 `e1` 整行。
3. 断言顶层 `code='ARCHIVE_EVENT_INVALID'`、`info.stage='event'`、`info.causeCode='CANONICAL_JSON_INVALID'`。
4. 断言 `archives`、`archive_items` 均为 0 行。
5. 断言 `events` 仍为 1 行，且 `e1` 整行与执行前快照 `deepEqual`（未被修改）。
6. 断言 `archive/`、`archives/` 目录均无文件。
7. 断言该用例 `BEGIN` 恰好一次。

## 真实执行结果

执行目录：`C:\Users\123\Documents\deepseek-harness\default-workspace\momobit-repo\whale`

```powershell
& $node --test tests/archive-a.test.mjs
```

| 轮次 | tests | pass | fail | duration_ms | exit |
|---|---:|---:|---:|---:|---:|
| 1 | 30 | 30 | 0 | 6926.5912 | 0 |
| 2 | 30 | 30 | 0 | 6882.5519 | 0 |
| 3 | 30 | 30 | 0 | 6945.4151 | 0 |

相关回归逐文件执行，全部 exit 0：

`kernel-init-contract`、`kernel-sqlite`、`storage-contract`、`kernel-atomic-parity`、`kernel-s1-acceptance`、`kernel-s1-legacy-parity`、`memory-phase1`、`memory-phase11`、`sqlite-migrate`、`sqlite-adapter`。

## 边界

- 仅补测试；未修改 `sqlite-kernel.mjs`、设计文档、`store.mjs`、`repairArchives`、B/C/D、生产目录、`plugins-src`、main。
- 本轮不代表 A 阶段验收；停止修改，交 ChatGPT 复审新测试 SHA。
