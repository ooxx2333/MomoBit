# SQLite 迁移设计 · 第五轮审查修订记录（v5 → v6）

> 基线：`f023af7`（v5）。仅改设计与 DDL；不写 adapter、不写迁移脚本、不建生产库、不改 JSON、不部署、不恢复桃桃。

## 1. 上一轮问题处理

| 上轮问题 | 本轮处理 | 位置 |
| --- | --- | --- |
| **P1** `prepared` 阶段没有固定认领的事件集合 | 新增 `archive_items` 清单表；`prepared` 在**同一个事务**里写 `archives` 行 + 完整清单（`event_id` + `event_hash`），之后清单不可变（只允许 `active` 置 0）；恢复一律以清单为参照 | §4.4.1 + `schema.sql` |
| **P1** 并发归档可能重复认领同一事件 | 部分唯一索引 `ux_archive_items_claim(event_id) WHERE active=1`：同一事件只能被一个未完成任务占用，冲突时跳过并记录 | `schema.sql` + 不变式 4 |
| **P1** 恢复需用固定清单验证文件、索引、热区 | 四项校验全部改为「对清单」：条数、ID 集合（`ids_digest` 从清单算）、逐条 `event_hash`、文件 digest | §4.4.1 校验清单 |
| **P2** `path` 缺约束 | `path TEXT NOT NULL` + `CREATE UNIQUE INDEX ux_archives_fp_path ON archives(fp, path)`；冲突时重新生成文件名，不覆盖已有文件 | `schema.sql` + 不变式 7 |
| **P2** `failed` 重试规则不明 | 明确四条：不覆盖原文件、每次重试新建 `prepared` 记录（新 path）、必须重走完整流程（不能把 failed 直接改成 file_written）、失败历史保留进 repair 报告 | §4.4.1 重试规则 |
| **P2** 增加并发归档与清单一致性测试 | §11 新增 W–Y：清单不可变、并发认领冲突、清单校验与 failed 重试 | §11 |

## 2. 清单与状态机的配合

```
BEGIN IMMEDIATE
  INSERT archives(status='prepared', path=唯一名, expected_count=N, ids_digest=…)
  INSERT archive_items(archive_name, fp, event_id, event_hash, active=1)  ← 一次性写全
COMMIT

写归档文件
  ↓
校验 文件 ↔ 清单（条数 / ID 集合 / 逐条 hash / digest）
  ↓ 通过
UPDATE archives SET status='file_written', digest=…, count=N
  ↓
INSERT OR IGNORE archive_events（重建索引） → status='indexed'
  ↓
BEGIN IMMEDIATE
  DELETE FROM events WHERE id IN (清单)
  UPDATE archives SET status='completed', completed_at=…
  UPDATE archive_items SET active=0 WHERE archive_name=…
COMMIT
```

`completed` 后清单**保留**，作为「这个文件当初装的是哪些事件」的来源证明。

## 3. 失败与重试

- `failed` 时：热区事件一条不动，清单里对应条目 `active=0`（允许别人认领），文件与 `error` 保留。
- 重试 = 新建任务（新 `name`、新 `path`），重新认领事件、重新生成清单；旧记录作为审计保留。
- 绝不允许「把 failed 原地改回 file_written」——那会绕过清单重新认领这一步。

## 4. DDL 变更

- `archives.path`：`TEXT` → `TEXT NOT NULL`；新增 `ux_archives_fp_path(fp, path)` 唯一索引。
- 新增表 `archive_items`：`(archive_name, event_id)` 主键、`fp`、`event_hash`、`active`；`ux_archive_items_claim(event_id) WHERE active=1` 部分唯一索引；`ix_archive_items_archive(archive_name)`。

## 5. 验证记录

临时目录建库（`node:sqlite`）：

- 表数 34（含 `archive_items`）；
- `archives.path` 的 `notnull=1`、`(fp, path)` 唯一索引存在；
- `archive_items` 主键与 `ux_archive_items_claim` 存在；
- 实例验证：插入两条未完成任务认领同一 `event_id` → 第二条报 UNIQUE 冲突；`active=0` 后可再次认领；`path` 插 NULL 被拒；同一 `fp` 下重复 `path` 被拒。
- 验证后删除临时库。

## 6. 未做

未写 adapter、未写迁移脚本、未创建生产数据库、未修改 JSON 存储、未部署、未触碰生产目录、未恢复桃桃、未改 `main`。
