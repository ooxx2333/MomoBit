# SQLite 迁移设计 · 第二轮评审修订记录

- 评审对象：`7191467`（设计 v2 + DDL v2）
- 修订产物：设计 v3 + `schema.sql` v3
- 方式：只改文档与 DDL；未写实现、未建库、未改生产、未恢复桃桃

---

## 一、五项问题的处理

### P1-1：历史归档事件没有进入检索索引

**采纳**。v2 里 `events_fts` 只索引热区，归档只能逐文件扫——迁移后检索覆盖不到完整记忆。

**修订**：

- 新增 `archive_events(id PK, fp, at, seq, kind, text, title, archive_name, hash)` + `archive_fts`（trigram，外部内容表）；
- 归档动作改为「写文件（digest）→ 写 `archive_events` → 从 `events` 删除（FTS 触发器同步清理）」，热区保持有界；
- 检索四层（设计 §4.3）：热区 FTS → 归档 FTS → 合并排序；<3 字走热区/归档 `LIKE`；标签走 `event_keywords`；命中归档后按 `archive_name` 读原始文件并**校验 digest**；
- `archive_events` 只存检索最小字段，完整事件（含 `data`）仍在文件里——索引负责「找到」，文件负责「是什么」。

### P1-2：文件投影的幂等协议不够具体

**采纳**。v2 只有一句「只允许幂等追加」，没区分日记/任务/owner/style 的实际写法的差异。

**修订**：设计 §7 改为**两类协议**：

| 类型 | 文件 | 写入 |
| --- | --- | --- |
| 事件型 | `diary/*.md`、`tasks/*.md`、`growth/style.md` 的追加行 | 按 eventId 幂等追加，带 `<!-- ev:id -->`，写前查标记 |
| 汇总型 | `owner.md`、`identity.md`、`state.md`、`style.md` 的汇总段 | 由库权威数据**整文件重建**：`.tmp` → fsync → 原子 rename，保留一份 `.bak`；不在旧文件上修补 |

并明确底线：投影失败只影响派生文件，不影响已提交的库内记忆；`memory rebuild-projections` 可从库完整重建任意投影。

### P2-1：`settings` 双重映射

**采纳**。v2 把 `settings` 同时写 `meta('settings')` 与 `runtime_state('settings')`，等于两个权威。

**修订**：`settings` **只落 `meta('settings')`**；`runtime_state` 只保留 cognition / affect / dynamicMemory / relations / sessionBoundary / extras。映射表已同步。

### P2-2：`synchronous=FULL` 是连接级设置

**采纳**。v2 的 DDL 写 PRAGMA 容易让人以为「建库时设一次就永久生效」。

**修订**：

- 设计 §4.5 明确 PRAGMA 属连接级，DDL 里的值只对建库连接生效；
- §4.6 增加**连接初始化契约**：每次 `open` 依次设置 `journal_mode/synchronous/foreign_keys/busy_timeout`，并**读回断言**（`synchronous=2`、`foreign_keys=1`、`journal_mode=wal`、`busy_timeout=5000`），不符即打开失败；
- 测试新增 M 用例：新建连接后断言四个值。

### P2-3：标题入检索

**采纳拍板**：不索引整个 `data`，但把标题纳入检索。

**修订**：

- `events` 与 `archive_events` 增加 `title` 列；两张 FTS 均索引 `(text, title)`；
- 标题提取**可选**：提取不到留空，不因缺标题中止迁移，也绝不修改原始 `data`；
- 测试新增 N 用例：无标题事件迁移成功；有标题事件可被 `title` 命中；`data` 原样。

---

## 二、备份配置白名单

v2 只写「不含凭证」，不够。v3 §8.1 改为**字段白名单**：

```
night, listen, share, quota, risk, pools, ups, preferences, persona,
reportLevel, searchSort, searchPages, excludeWords, commentLength,
modelProvider, modelName, storage, transcribe, asrModel
```

白名单过滤后再扫一遍，命中 `credentials/sessdata/bili_jct/dedeuserid/buvid3/token/apiKey/*secret*/*token*/*key*` 即中止备份并报错（宁可不备份，也不泄漏）。

---

## 三、DDL 验证（v3）

临时目录 `node:sqlite` 执行 + 最小行为验证（随后删除，未留库文件）：

```
表数量：33（含 FTS shadow 表）
热区 text trigram 命中（"区零里"）：1
热区 title trigram 命中（"绝区零第三章"）：1
归档 text trigram 命中（"键盘上"，3 字）：1
归档 title trigram 命中（"猫咪日常"）：1
归档 2 字查询 trigram：0（符合预期）→ LIKE '%猫%' 回退：1
PRAGMA 读回：journal_mode=wal, synchronous=2, foreign_keys=1, busy_timeout=5000
```

---

## 四、本轮未做

- 未写迁移脚本、未写 adapter、未创建数据库、未修改 JSON 存储、未部署、未触碰生产目录、未恢复桃桃。
- 未修改 `main`。
- 未改 `persona` 加载方式。
