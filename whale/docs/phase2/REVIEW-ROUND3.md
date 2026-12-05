# SQLite 迁移设计 · 第三轮审查修订记录（v3 → v4）

> 基线：`d4031a3`（v3）。本轮只改设计与 DDL，不写实现、不建生产库、不改 JSON 存储、不部署、不恢复桃桃。

## 1. 上一轮五个问题的处理

| 上轮问题 | 本轮处理 | 位置 |
| --- | --- | --- |
| P1 归档操作没有崩溃恢复协议 | 增加归档状态机（`prepared → file_written → indexed → completed`，`failed` 为可重试终态）、不变式、`repair archives` 四态恢复与输出清单 | design §4.4.1；`schema.sql` 的 `archives` 表 |
| P1 §4.2 与 §7 投影规则冲突 | §4.2 的投影行改为「协议见 §7（唯一权威定义）」，§4.2 不再重复定义 | design §4.2 |
| P1 `growth/style.md` 两类型混用不清 | 新增 §7.1：文件物理分区（`summary` 区整段重建 / `events` 区只追加），重建流程保留追加区原文 | design §7.1 |
| P2 §12 检索风险描述过时 | 改为「两套 FTS（`events_fts`、`archive_fts`）均索引 `text + title`；原始 `data` 不入 FTS；体积按真实归档样本实测」 | design §12 |
| P2 短查询 LIKE 的扫描边界不明 | 新增 §12.1：结果上限与扫描上限分离、按 `at` 分批、每侧最多 2000 行、合并排序 `at DESC, id DESC`、超限返回 `truncated:true` | design §12.1、§4.3 第 2 条 |
| P2 归档崩溃恢复测试用例 | §11 新增 O–R 四个用例（四态强杀恢复、repair 幂等、短查询截断、style 分区重建） | design §11 |

## 2. 归档状态机（核心新增）

### 2.1 表结构

`schema.sql` 的 `archives`：

- `status TEXT NOT NULL CHECK (status IN ('prepared','file_written','indexed','completed','failed'))`
- `expected_count` / `indexed_count`：用于恢复时核对「文件里应有几条」「索引里实际几条」
- `digest` / `path` / `error` / `created_at` / `updated_at` / `completed_at`
- 索引 `ix_archives_fp_status(fp, status)`：恢复扫描按账号 + 状态过滤

### 2.2 写入顺序（每步都可判定）

1. 插入 `archives(status='prepared', expected_count=N)`。
2. 写 `archive/*.json`，算 digest，`UPDATE ... SET status='file_written', digest=?, count=N`。
3. **一个事务**：批量 `INSERT OR IGNORE archive_events` + `UPDATE archives SET status='indexed', indexed_count=?`。
4. 校验 `indexed_count == expected_count` 且事件 ID 集合与文件一致。
5. **一个事务**：`DELETE FROM events WHERE id IN (...)` + `UPDATE archives SET status='completed', completed_at=?`。

第 5 步把「删热区」和「标完成」绑死，避免出现「热区删了、归档没标完成」这类无法判定的中间态。

### 2.3 崩溃窗口与恢复

| 崩溃点 | 落库状态 | `repair archives` 动作 |
| --- | --- | --- |
| 步骤 1 后 | `prepared` | 无文件 → 删除任务记录（热区未动，零损失） |
| 步骤 2 后 | `file_written` | 校验 digest → 由文件重建索引 → 推进 `completed` |
| 步骤 3 后 | `indexed` | 校验索引/文件集合一致 → 同事务「删热区 + 置 completed」 |
| 步骤 5 部分失败 | 事务回滚 → `indexed` | 同上，重跑幂等 |
| 全部完成 | `completed` | 校验条数与文件，缺失报 `ARCHIVE_PAYLOAD_MISSING` / `ARCHIVE_DIGEST_MISMATCH` |
| 任意失败 | `failed` | 只报告；**绝不删除热区事件**；可重试 |

三条硬不变式：

1. 只有 `completed` 才代表「热区已删、载荷已固化」；
2. 删除热区与置 `completed` 同事务，不允许半步；
3. 归档失败永不丢弃热区原始事件——删的前提是文件已落盘且 digest 已校验。

### 2.4 孤立文件与缺载荷

- 有文件、无 `archives` 记录 → 补一条 `file_written` 后走正常恢复，**不静默删除**。
- 有 `archive_events`、文件缺失或 digest 不符 → 报错并保留索引，供人工/重导出，不假装成功。

## 3. 投影协议统一

- §4.2 只保留「事件/账本在一个事务里」「文件投影见 §7」两行，删除重复定义。
- §7 是唯一定义：事件型 = 按 eventId 幂等追加；汇总型 = 从库整文件重建（`.tmp` → fsync → rename，保留一份 `.bak`）。
- §7.1 细化 `growth/style.md`：`<!-- summary:start/end -->` 之间整段重建，`<!-- events:start/end -->` 之后只追加；重建 = 读文件 → 保留 events 区 → 替换 summary 区 → 原子替换。旧文件缺少分区时补齐骨架并把旧内容并入 events 区（`<!-- migrated -->`），不删除原文。

## 4. 检索描述纠正

- §12 风险行改为：两套 FTS，均索引 `text + title`，`data` 不入 FTS；体积待用真实归档样本实测。
- §12.1 短查询：`LIMIT` 只限返回行数，不等于扫描行数；按 `at DESC` 分批（每批 500 行）、每侧最多 2000 行；合并排序 `at DESC, id DESC`；触顶返回 `truncated:true` + 侧别 + 已扫行数，不允许静默遗漏。
- 未决仍留一条：归档 FTS 体积/写入成本需实测，超预算的降级方案是归档只索引 `text`、标题改走 `event_keywords`。

## 5. 验证记录

- `schema.sql` 在临时目录用 `node:sqlite` 建库：**表 33 张**（含 FTS shadow），`archives` 列 = `name,fp,status,expected_count,indexed_count,count,from_at,to_at,digest,path,error,created_at,updated_at,completed_at`；`ix_archives_fp_status` 存在；建库后已删除临时目录。
- §11 的 O–R 是**测试计划条目**，未写实现代码、未新增测试文件（本阶段只做设计，避免超出「不写迁移脚本/adapter」的边界）。

## 6. 未做（按边界）

未写迁移脚本、未写 adapter、未创建生产数据库、未修改 JSON 存储、未部署、未触碰生产运行目录、未恢复桃桃、未改 `main`。
