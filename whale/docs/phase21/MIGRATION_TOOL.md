# JSON → SQLite 迁移工具（阶段 2.1）

分支：`impl/sqlite-migrate`（从 `impl/sqlite-adapter @ 9933724` 拉出）
代码：`whale/tools/lib/sqlite/migrate.mjs`、`whale/tools/commands/migrate.mjs`
测试：`whale/tests/sqlite-migrate.test.mjs`（8 个用例）

## 1. 能力

```bash
# 只读预检：能不能迁、数量、阻断项
node tools/bili.mjs migrate preflight [--home <dir>] [--dsh <dir>] [--json]

# 备份：逐文件复制 + manifest（相对路径 / 大小 / SHA-256）
node tools/bili.mjs migrate backup [--backup <dir>]

# 迁移 + 校验 + 报告（一条龙）
node tools/bili.mjs migrate run --db <file.sqlite> [--archives <dir>] [--backup <dir>] [--report <dir>] [--resume]

# 只校验已有库
node tools/bili.mjs migrate verify --db <file.sqlite>
```

- 目标库不存在才允许迁移；`--resume` 才允许在已有库上重放（全部写入幂等，重跑计数不变）。
- 任何一步失败都写报告，不「部分成功当成功」。
- 源目录只读：预检/备份/迁移/校验都不会改动 `~/.bili-ai`、`~/.dsh`。

## 2. 迁移范围

| 源 | 目标 |
|---|---|
| `~/.dsh/whale-life/<fp 前 24 位>/state.json` 的 `events` | `events` + FTS（按 hash.mjs 契约重算 hash） |
| 同目录 `archive/*.json` | `archives`（completed）+ `archive_items` + `archive_events`；文件复制到目标 `archives/` 并逐字节校验 |
| `state.json` 的 `memories` | `memories`（`type`→`kind`，非法 `status` 归一到 `active`，原值进 `data`） |
| `state.json` 的 `threads/pending/proposals/drafts/agenda/leases/archives/settings/cognition/affect` | `runtime_state`（key 同名，值 JSON 原文） |
| `checkpoint.json`、`memory/state.json`、两本 life 日记 | `runtime_state`（`checkpoint` / `memory_state` / `life-diary:*`） |
| `memory/mirror-state.json` | `mirrors` |
| `content-pool.json` / `up-pool.json` / `interest-profile.json` | `pool_items` / `ups` / `interest_topics` + `interest_events` |
| `memory/diary/*.md` / `memory/tasks/*.md` / `growth/style.md` | `diary` / `task_logs` / `style_notes` |
| `persona.md`、`identity.md`、`owner.md`、`state.md`、`index.md`、life 日记 | 备份到 manifest（文档类不拆表） |

## 3. 关键设计决定（与 v6 的差异都在这里说明）

1. **旧事件 hash 不能直接校验**：生产 `state.json` 的事件用的是旧 schema（字段 `operationId/phase/channel/receipt/origin…`），与 SQLite 契约不是同一套算法。迁移时按 `hash.mjs` 重算写入 `events.hash`，旧 hash 原样存进 `data.legacyHash`；报告与 `verify` 用「id+at+kind+legacyHash」的摘要做内容级对照（`CONTENT_DIGEST_MISMATCH`）。**不静默覆盖**，也不把旧 hash 当成契约 hash。
2. **life 目录名是 fp 前 24 位**（生产实测 `17ffc1c2c548d36d8ae06352`），加载器先试前缀目录，再回退扫描。
3. `memories.status` 只有 `active/corrected/archived` 三种，旧值（如 `accepted`）归一到 `active` 并保留在 `data.legacyStatus`。
4. 迁移不重建索引/不重建归档状态机：归档直接以 `completed` 登记，因为文件已逐字节校验且清单同时写入。
5. `--resume` 幂等：全部 `INSERT OR IGNORE` 固定主键；重复执行计数不变（测试 D）。

## 4. 测试

`node tests/sqlite-migrate.test.mjs`：**8/8，连跑 3 轮一致**。

| 用例 | 内容 |
|---|---|
| A | 预检读取合成 HOME（120 事件 / 2 归档 / 记忆 / 池子 / 日记 / 任务 / style），数量正确 |
| B | 备份 manifest 完整，每个副本与源的 SHA-256 一致 |
| C | 迁移后计数正确、`verify` 通过 |
| D | `--resume` 重跑幂等，计数不变 |
| E | 源 JSON 损坏 → 预检 blocked，迁移抛 `SOURCE_INVALID` |
| F | 目标已存在且无 `--resume` → `MIGRATE_TARGET_EXISTS` |
| G | 删掉库里一条事件后 `verify` 失败（`EVENT_SET_MISMATCH`/`COUNT_MISMATCH`） |
| H | 端到端 `runMigration` 生成 JSON + Markdown 报告 |

## 5. 真实数据演练（只读源 → 临时库）

用生产数据跑了一次（目标在 `~/.dsh/whale-work/` 下的临时目录，不动生产）：

- 预检：321 事件 / 71 记忆 / 47 池子 / 3 UP / 1 日记 / 1 任务 / 13 个源文件
- 迁移 + 校验：全部表数量一致，`verify: ok`，库 5.7 MB
- 报告样例：`~/.dsh/whale-work/migrate-test3/reports/migration-*.md`

## 6. 边界

- 不创建生产 `momo.sqlite`，不改生产 JSON，不接线运行时，不部署，不恢复桃桃，不改 `main`。
- 限制：`interest-profile.json` 生产为空（0 主题）；`mirror-state.json` 未部署（0 条）；归档目录生产为空（0 个），归档路径由测试覆盖。
