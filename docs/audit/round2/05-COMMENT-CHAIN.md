# 第二轮审查 · 05 评论发布接口的真实参数与调用链

## CLI 参数面（`tools/commands/comment.mjs`）

```
usage: --oid <aid|comment_id_str> [--bvid <BV...> | --referer <url>] --message "<text>"
       [--type 1|11|17] [--root <rpid> --parent <rpid>] [--dry | --go] [--check]
```

- `--type`：`1` 视频、`11` 动态、`17` 动态图 —— **默认 1**。
- `--root` / `--parent`：**自由参数**，传了就发二级回复（`root` 是楼，`parent` 是被回的那条）。
- `--dry` / `--go`：必须显式二选一，否则直接退出（exit 2）。
- `--check`：只回读，不发。
- 分享型附加：`--share` 必须与 `--auto` 同传，正文必须以 `@<owner.name>` 开头（没写会自动补），还要 `--reason`（≥8 字）、`--score`（0–20）、`--rank`（默认 1）；`share.enabled=false` 时直接 exit 3 不发。
- `--once`：只在二级回复时生效，同一人 30 天内不回第二次。

## 调用链（从模型到 B站）

```
模型跑 node tools/bili.mjs comment …
  → comment.mjs 解析参数、校验（share/once/type/oid）
  → traffic.mjs guardWrite()：本地写预算（writeHourly/writeDaily/writeGapSec）+ 平台限流
  → lib/client.js：POST /x/v2/reply/add（带 csrf=bili_jct）
  → 成功后 lifeStore().record('sent', {...})（账本 + 去重）
  → 可选 check-comment 回读
```

失败点与症状：本地预算 → `已达到本地写操作预算`；未确认发送 → life 里 `status: uncertain`，下一轮被她自己挡住（本次实测 BV1Ssk8zdEcg 就是被这条挡的）。

## 和你要的 `publishVideoComment({videoId, content})` 差在哪

| 要求 | 现状 | 缺口 |
|---|---|---|
| 只对视频、强制一级 | 靠模型**自觉不传** `--root/--parent`；CLI 不拦 | ❌ 可以传二级 |
| 不接受模型传入 root/parent | 参数直接透传 | ❌ |
| 权限与预算检查 | `traffic.mjs` 有 | ✅ |
| 去重检查 | life 账本（同视频同内容） | ✅ 基本可用 |
| 保存发布记录 | life `sent` 事件 | ✅ |
| 失败重试 | 无 | ❌ |

## 建议实现（最小改动、不动现有命令）

在 `dsh-bili-runner` 的工具层加一个**独立动作**，而不是给模型一个新参数：

```
bili { "command": "publish-video-comment", "args": ["--bvid", "<BV>", "--message", "<text>", "--go"] }
```

runner 侧只拼出固定 argv：`comment --bvid <BV> --type 1 --message <text> --go`（**永不拼 `--root`/`--parent`/`--type 11/17`**），并复用现有 CLI 的全套校验。这样：

- 模型可以自由决定「说什么」，但**改不了「对谁、哪一层」**；
- 不需要改 B站 插件内部（避免又动线上代码）；
- 将来把它换成 `publishVideoComment` 的正式实现时，模型侧接口不变。

同时把「评论前预检」写成工具内部前置：先 `comments <BV> --ps 5` 匿名可读才发（或直接走私信），避免再出现「发了但评论区对匿名关闭、主人看不到 @」的情况。
