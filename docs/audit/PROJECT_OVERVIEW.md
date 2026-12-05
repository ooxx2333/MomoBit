# PROJECT_OVERVIEW — MomoBit 项目整体介绍

> 审查对象：`https://github.com/ooxx2333/MomoBit`（Private）
> 审查分支：`audit/initial-architecture`
> 基准：`main` = `d8ed781`（仅飞书机器人）；本分支基于 `restructure/momobit-v1` = `1c94bb2`（= `d8ed781` + 仓库合并重构 2 个提交）
> 审查方式：只读。未修改生产代码、未改配置、未发评论、未改巡查频率、未删除数据。
> 说明：`main` 尚未并入 `whale/`，因此本分支以 `restructure/momobit-v1` 为代码基线；这一选择已在本文件与提交说明中标注。

---

## 1. 项目是什么

MomoBit 是「桃桃（MomoBit）」这个 AI 角色的**运行工程**，由两个原本独立的子系统合并而成：

| 子系统 | 形态 | 职责 |
|---|---|---|
| `feishu/` | Python 3 常驻进程（飞书长连接机器人） | 在飞书里当助手：聊天、日程/会议室预订、文档、图片、个人消息检索、定时提醒、多人权限与额度 |
| `whale/` | Node.js DSH 插件（DeepSeek Harness bundle） | 在 B站 上「养鱼」：定时苏醒、刷视频、读字幕、评论、私信、写日记、维护兴趣画像与三级内容池 |

两者目前**没有代码级耦合**：不共享数据库、不共享进程、不共享会话；唯一共用的是「同一份人设文本」的思路（`feishu/persona.md` 与 `whale` 的 `~/.bili-ai/persona.md` 各存一份，内容不同步）。

## 2. 技术栈与运行环境

### feishu/
- 语言：Python 3.11+（代码使用了 `X | None` 等新语法）
- 框架/依赖：`lark_oapi`（飞书官方 SDK，长连接 + 开放平台 API）、`requests`、`python-dotenv`、`Pillow` 等，见 `feishu/requirements.txt`
- 运行方式：`python feishu/bridge.py`（`run_bridge.cmd` / `start_bridge.cmd` 封装；`安装桌面按钮.cmd` 生成桌面快捷方式）
- 入口：`feishu/bridge.py` → `main()` → `Bridge(settings).start()`（约 3014 / 3044 行）
- 配置：`feishu/.env`（`FEISHU_APP_ID` / `FEISHU_APP_SECRET` / `DSH_*` / `SESSION_IDLE_SEC` 等，未在仓库中提供明文）
- 状态与缓存：`feishu/.cache/`（`memory.md`、session 映射、jobs、roster 等）

### whale/
- 语言：JavaScript（ESM）
- 运行环境：Node.js `^22.13.0 || >=23.4.0`（`whale/package.json` engines）；依赖为空（`dependencies: {}`），仅用 Node 内置模块 + `node:sqlite`
- 形态：DSH bundle 插件。`whale/cordis.patch.yml` 声明 `id: dsh-bili-whale` / `name: dsh-bili-whale`；`package.json` 的 `dsh.bundle.patch` 指向该文件，`main: lib/index.js`
- 入口：
  - 插件侧：`whale/lib/index.js`（注册设置页与 API 路由，启动调度器）
  - CLI 侧：`whale/tools/bili.mjs`（约 60 个子命令，`node tools/bili.mjs <cmd>`）
- 配置：`~/.dsh/bili-whale.config.json`（默认值在 `whale/tools/lib/config.mjs`）
- 状态与数据：`~/.bili-ai/`（凭据、内容池、UP 名单、兴趣画像、traffic 状态、记忆目录等），`~/.dsh/whale-work/`（工作区、回合存档、日志），`~/.dsh/whale-life/`（上游 life 状态库）

## 3. 目录结构（要点）

```
MomoBit/
├─ README.md
├─ feishu/                     # 飞书机器人（Python）
│  ├─ bridge.py                # 主程序：长连接、消息分发、dsh headless 调用、定时任务、日志
│  ├─ feishu_client.py         # 飞书 API 客户端
│  ├─ sessions.py              # 群/用户 → DSH session 映射与额度
│  ├─ memory.py                # 长期设定 memory.md（≤40 条）
│  ├─ jobs.py                  # 定时提醒/日程任务的持久化队列
│  ├─ meeting.py / personal.py # 会议室、日程、消息检索、邮件
│  ├─ roles.py / roster.py     # 多人权限等级、通讯录
│  ├─ session_log.py           # 会话日志 → 飞书文档归档
│  ├─ dsh-headless*.patch.yml  # 调 DSH 时用的 profile 补丁
│  └─ .cache/                  # 运行态数据
├─ whale/                      # B站养鱼插件（Node）
│  ├─ lib/                     # 插件运行层：scheduler / session-delivery / client(设置页) / workers
│  ├─ tools/                   # CLI：commands/*.mjs + lib/*.mjs
│  ├─ behavior/                # 提示词规范（browse / public-comment / memory / tools …）
│  ├─ vendor/bilibili-mcp/     # 第三方 MCP 源码（未在主链路直接使用）
│  ├─ stickers/                # 表情包素材（12.8MB）
│  ├─ docs/                    # 设计与审查文档
│  └─ tests/                   # 仅 2 个单测（audio-parse / motion-parse）
└─ docs/                       # 根文档（含本审查报告）
```

## 4. 主要外部依赖与接口

- B站 Web API：`api.bilibili.com`（WBI 签名、Cookie 登录、搜索/热门/排行/关注、字幕、评论、私信、动态、收藏）
- 飞书开放平台：消息、文档、日历、会议室、通讯录
- 模型调用：DSH 宿主提供的 `ctx.llm`（whale 后台 worker 用 `lib/host-text-complete.js` 直调，不建会话）；feishu 用 `dsh headless --json` 子进程
- 通知：B站私信、桌面自绘弹窗、Webhook（飞书/钉钉/企微，按域名适配）

## 5. 启动与最小可运行条件

whale：
1. 已安装 DSH（桌面端），profile 中存在 `include:dsh-bili-whale`
2. `~/.bili-ai/credentials.json`（SESSDATA / bili_jct / buvid3）
3. `~/.dsh/bili-whale.config.json`（self/owner、作息、推送方式）
4. `node tools/bili.mjs deps` 全绿（cookie、node、ffmpeg、数据目录可写、限流、生物钟）

feishu：
1. `feishu/.env` 填 app id/secret 与 DSH 路径
2. 飞书应用已开启事件订阅（长连接）与相应权限
3. `python feishu/bridge.py`

## 6. 本轮审查的边界与不确定性

- 未实际启动 feishu 长连接（需要飞书应用凭据与网络），故飞书侧的「实际在线行为」属**无法确认**，只能按代码判定。
- 未执行任何 B站写操作；whale 的推送效果按代码与本地状态文件判定。
- 仓库内 `docs/*.md` 有大量设计说明，本审查**不把文档当实现**，一律回溯到代码行。
