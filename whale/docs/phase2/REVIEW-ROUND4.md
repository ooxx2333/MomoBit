# SQLite 迁移设计 · 第四轮审查修订记录（v4 → v5）

> 基线：`043b726`（v4）。只改设计与 DDL；不写 adapter、不写迁移脚本、不建生产库、不改 JSON 存储、不部署、不恢复桃桃。

## 1. 上一轮问题处理

| 上轮问题 | 本轮处理 | 位置 |
| --- | --- | --- |
| **P1** `prepared` 状态下归档文件已存在时无恢复分支 | 归档记录在 `prepared` 时就生成唯一文件名写入 `path`；恢复先看文件是否存在：无文件删任务，有文件则四项校验通过后补登 `file_written`，对不上置 `failed`、不删热区、不建索引 | §4.4.1 `prepared` 行 + 不变式 5 |
| **P1** `file_written` 恢复动作与不变式矛盾（原写「推进到 completed」） | 统一为：`file_written` 只重建索引并推进到 **`indexed`**；删热区 + 置 `completed` 一律在 `indexed` 的同一个事务里完成。正常归档与异常恢复走同一条路径 | §4.4.1 状态表 + 不变式 2 |
| **P1** 恢复只比条数不够 | 校验升级为四项：事件数量、ID 集合（排序后 sha256 → 新列 `ids_digest`）、逐条事件 hash、文件整体 digest；数量相同但内容被替换也必须失败 | §4.4.1 校验清单 + `schema.sql` 新列 |
| **P2** 补崩溃窗口测试计划 | §11 新增 S–V：`prepared+文件已存在`、`file_written` 终点只能是 `indexed`、互换内容/伪造 ID 集合/缺条目的校验、同秒双归档的唯一文件名 | §11 |

## 2. 关键设计点

### 2.1 文件名唯一绑定

- 记录插入 `prepared` 的同时生成文件名：`archive-<fp>-<yyyyMMddTHHmmss>-<6位随机>.json`，写进 `path`。
- 恢复时只按 `path` 找文件，**不靠时间范围猜归属**；孤立文件也按文件名反解 `fp` 建记录后走同一分支。

### 2.2 统一路径

```
prepared ──(无文件)──▶ 删除任务
    │
    └─(有文件)─四项校验─▶ file_written ──校验──▶ indexed ──BEGIN IMMEDIATE{删热区+completed}──▶ completed
```

`file_written` 不是终点；无论正常还是恢复，删热区都只发生在 `indexed` 的同一事务里。

### 2.3 四项校验

1. `archive_events` 条数 = `expected_count`
2. ID 集合：排序后 sha256 = `ids_digest`
3. 每条事件 hash 与文件内一致
4. 文件整体 digest 一致

任一不符 → 明确错误码（`ARCHIVE_IDS_MISMATCH` / `ARCHIVE_DIGEST_MISMATCH` / `ARCHIVE_PAYLOAD_MISSING`），不删热区、不写 completed。

## 3. DDL 变更

`archives` 表新增 `ids_digest TEXT`（ID 集合哈希）。其余字段不变。

## 4. 验证记录

- `schema.sql` 临时目录建库：33 张表；`archives` 列 = `name,fp,status,expected_count,indexed_count,count,from_at,to_at,digest,ids_digest,path,error,created_at,updated_at,completed_at`；`ix_archives_fp_status` 存在；验证后删库。
- S–V 是测试计划条目，按边界未写实现、未执行。

## 5. 未做

未写 adapter、未写迁移脚本、未创建生产数据库、未修改 JSON 存储、未部署、未触碰生产目录、未恢复桃桃、未改 `main`。
