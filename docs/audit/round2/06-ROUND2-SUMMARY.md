# 第二轮审查 · 总结

> 本轮**只读**：没有改任何运行代码，只新增本目录四份文档。分支 `audit/round2-runtime`，基于 `2da94e1`。

## 七个问题，逐条给答案

| # | 问题 | 答案 | 详见 |
|---|---|---|---|
| 1 | 两套记忆的实际读写入口 | 实际是**三层**：life 事件流（SQLite，运行时主干）、memory 文件视图（只有 CLI 能写，运行时只有 `identityDigest` 读）、动态记忆编译层（`compileContext`/`assertScene`，投递时做场景过滤）。`owner.md` / `diary/` / `tasks/` **运行时不读**，全靠模型自觉跑 CLI | 02 |
| 2 | 三份人格文件差异 | `persona.md`（B站版 2961B，每轮全文注入）/ `memory/identity.md`（生成物 4021B，**末尾又嵌了一遍 persona 全文**）/ `feishu/persona.md`（1485B，旧版，无 B站规则）。`initIdentity` 不覆盖已存在文件 → identity 永远追不上 persona | 02 |
| 3 | content-pool.json 结构与 CLI | `{version:1, items:{BV:{bvid,tier,score,title,up,mid,reason,note,addedAt,updatedAt,pushedAt}}}`；CLI 有 add/list/move/push/rm/prune/stats。实测 47 条、三级都有、**`pushedAt` 全为 null**（池子从没被调度器消费过） | 03 |
| 4 | whale-delivery.json 去重机制 | `schema:1` 的 `records[]`，**按 `requestId` 去重**，状态 `dispatching|unconfirmed|accepted|failed`；未确认记录永久保留，普通记录留 256 条、总量 768 上限；原子写。实测 44 条全 `accepted`（wake 32 / comment 12）→ 去重有效，但**只覆盖「把 prompt 交给会话」，没有队列、没有重试** | 03 |
| 5 | bridge.py 与 B站进程可复用的通信方式 | 两边唯一共享介质是磁盘（`~/.dsh`、`~/.bili-ai`）；飞书无对外 HTTP（只有 OAuth 8789 回调、单实例锁 3005），靠 `dsh headless --json` 子进程驱动同一个 Agent。可复用：共享文件队列 / 本机 HTTP / `larkcli.py` 发送 / 复用 DSH 会话。建议**文件队列 + 发送适配器**，不合并进程 | 04 |
| 6 | 评论发布接口的参数与调用链 | `--oid/--bvid/--message/--type/--root/--parent/--dry/--go/--check`，分享型再加 `--share/--auto/--reason/--score/--rank`；链：comment.mjs → traffic.mjs 预算 → client.js `reply/add` → life 记录。**`--root/--parent` 是自由参数，CLI 不拦** → 需要 `publish-video-comment` 包装（固定 `--type 1`、永不传 root/parent） | 05 |
| 7 | 确认实际运行版本 | **是**：`plugins-src/dsh-bili-whale` 与仓库 `whale/` 逐文件一致（0 差异），版本 1.0.4 → 运行版 = `restructure/momobit-v1`（`1c94bb2`），`main`（`d8ed781`）落后两个提交 | 01 |

## 对你四个判断的复核意见

1. **记忆分裂 —— 同意，且比你说的更细**：不是两套而是三层；最危险的不是「两份数据」，而是 **`identity.md` 里嵌了旧版 persona 全文**，一旦被塞进上下文就会和现行人设打架。优先级 P0 的判断成立。
2. **调度缺执行能力 —— 同意，证据更硬**：`pushedAt` 全 null 证明「宝藏鱼越级推」从未真正发生；周报只是 `scheduler` 里的软判断；投递账本没有队列/重试。P0 成立。
3. **飞书与 B站 解耦 —— 同意，但要纠正一点**：飞书进程不是完全独立，它用 `dsh headless` 驱动**同一个 DSH**，所以「共享存储」已经有了（`~/.dsh`），缺的是**事件协议**，不是存储层。
4. **评论权限不够安全 —— 同意，且这是最容易补的一个**：不用动 B站插件，在 `dsh-bili-runner` 的工具层加一个固定 argv 的 `publish-video-comment` 就能封死 root/parent。

## 阶段 0 的结论（可以现在拍板）

- 运行基线 = `restructure/momobit-v1` / `1c94bb2`；建议先把 `main` 快进到 `1c94bb2`，之后一律从 `main` 拉阶段分支，避免再出现「审查分支领先 main」。
- 运行目录（`plugins-src/dsh-bili-whale`）建议初始化 git 并指向同一 remote，后续升级用 `git pull` 而不是手工拷贝。
- 每个阶段：独立分支 → 独立副本目录 + 临时 `DSH_HOME` 跑 `deps`/`selftest`/`round --dry` → 通过后替换运行目录并 `plugin_manager set_plugin` 重载 → 提交测试记录。

## 下一阶段（阶段 1：统一身份与记忆入口）最小的三件事

1. `memory.remember()` 统一写入口（同时写 memory 文件 + life 事件），旧 CLI 路径保留。
2. `memory.context({scene, query, budget})` 统一读入口，去掉「persona 全文注入两次」。
3. `identity.md` 去掉末尾的 persona 副本，`feishu/persona.md` 改为引用同一份人设的场景切片。

每件都带一个可跑的验收（模拟两次新会话，检查提示词里人设只出现一次、`memory boot` 摘要包含上一次任务状态）。

## 风险与不确定

- 文件队列的并发与清理需要单写者约定，否则会丢事件。
- `dsh headless` 进程与 GUI 主进程共享 `~/.dsh`，生命周期事件写入时要防范两边同时写同一个 json（建议事件目录 + 原子 rename，不碰对方的 state 文件）。
- 本轮所有结论基于**当前本机状态**（47 条池子、44 条投递记录、三份人设）；如果你在别的机器上跑，数字会不同，但代码路径一致。
