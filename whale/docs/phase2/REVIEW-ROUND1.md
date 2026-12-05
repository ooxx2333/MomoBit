# SQLite 迁移设计 · 第一轮评审修订记录

- 评审对象：`86c13bf`（设计 v1）
- 修订产物：设计 v2 + `schema.sql` v2
- 修订方式：**只改文档与 DDL**；未写实现、未建库、未改生产

---

## 一、五项问题的处理

### 问题 1：SQLite 事务管不到文件归档

**采纳**。原 §4.2 的伪代码容易让人以为「同一个事务里连文件一起提交」。

**修订**：设计 §4.2 改为「跨存储原子性协议」，明确三条硬规则 + 四条恢复规则：

- 文件投影**只允许幂等追加**，每行带 `<!-- ev:<eventId> -->`；
- 账本 `completed` 只在文件写成功后提交；
- 事务失败必须返回失败，不得因为文件已写而报成功；
- `repair` 同时检查「账本 pending/failed」与「文件有标记、账本无记录」，并新增 `MIRROR_FILE_MISSING`（库说完成了但文件被删）。

### 问题 2：备份范围不完整

**采纳**。原文档只写「整目录 ZIP」，隐含了只备份 `whale-life/<fp>`。

**修订**：设计 §8.1 新增**备份清单表**，覆盖两个目录：`whale-life/<fp>` 整目录、`~/.bili-ai/memory` 整目录、`persona.md`/`personas/`、三个池子/兴趣文件、`growth/style.md`、限流状态、配置文件；明确排除 credentials、api-cache、日志。备份产物带 `manifest.json`（逐文件 sha256）。

### 问题 3：schema 未完整表达现有状态

**采纳**。原 DDL 缺 cognition / affect / dynamicMemory / relations / settings / session boundary。

**修订**：

- 新增 `runtime_state(fp, key, value, digest, updated_at)`，把这些复杂结构**按原始 JSON 整块保存**，不拆表、不裁剪；
- 设计 §5 新增**字段映射表**，并规定兜底规则：迁移时**未知顶层字段一律写入 `runtime_state('extras')`**，不允许丢弃；
- 迁移校验新增「`state.json` ↔ DB 双向逐字段等价」测试（§11 H）。

### 问题 4：中文检索

**采纳**。原方案 `unicode61` 不适合连续中文。

**修订**：改为 trigram 主检索 + 关键词表 + 短查询 LIKE 回退，并在本机实测（Node 24.21 + 临时库）：

```
trigram 3 字命中（"绝区零"）= 1
trigram 3 字子串（"区零里"）= 1
trigram 2 字（"键盘"）= 0  → 触发回退
LIKE 2 字（%桃桃%）= 1
LIKE 1 字（%猫%）= 1
英文子串（"harness"）= 1
```

DDL 中 `events_fts` 用 `tokenize='trigram'`，另建 `event_keywords` 精确匹配表；设计 §4.3 写清三层检索策略与回退条件。

### 问题 5：WAL 持久性

**采纳**。原 `synchronous=NORMAL` 没有说明数据风险。

**修订**：DDL 默认改 `synchronous=FULL`；设计 §4.5 写明取舍：FULL 为默认（权威记忆，断电不丢最近已提交事务）；若选 NORMAL 必须①配置项标注风险②每日备份 + 每日 `integrity_check`③备份保留 ≥14 天。

---

## 二、四项拍板结论的落地

| 结论 | 落地位置 |
| --- | --- |
| 每账号一库 `whale-life/<fp>/momo.sqlite` | 设计 §3、§4.7 |
| 中文检索用 trigram（保留关键词与短查询回退） | 设计 §4.3、DDL `events_fts` + `event_keywords` |
| checkpoint 分三阶段退出日常链路 | 设计 §9 |
| 双写连续 7 天、六项指标全 0（含模拟写入） | 设计 §8.3 |

同步 API 的并发问题也补了一节（§4.6）：`BEGIN IMMEDIATE`、有上限指数退避、长查询不进写事务、单进程单连接。

---

## 三、DDL 验证

在临时目录用 `node:sqlite` 执行 `schema.sql`，并做了最小行为验证（随后删除，未留库文件）：

```
tables: 27
trigram 命中: 1
LIKE 回退: 1
keyword: 1
runtime_state 就绪: 1
```

---

## 四、本轮未做的事

- 未写迁移脚本、未写 adapter、未改现有 JSON 存储、未部署、未触碰生产目录、未恢复桃桃。
- 未生成任何 `momo.sqlite` 文件。
- 未修改 `main`。
