# MomoBit

MomoBit 是桃桃（MomoBit）的专用仓库：一个有长期身份、跨会话记忆、能自己刷 B 站并与主人互动的 Agent。

仓库由两部分组成，平级独立、互不阻塞：

| 目录 | 是什么 | 跑在哪 |
|---|---|---|
| `feishu/` | 飞书机器人（Python，lark_oapi 长连接）：会议预订、代发消息、私聊分级、定时任务、以我身份读 | 独立进程 `bridge.py` |
| `whale/` | B 站养鱼插件（Node，DSH 插件）：巡查、阅读、三级池、UP 名单、兴趣画像、五层记忆、评论/私信 | DSH 桌面进程内 |
| `docs/` | 架构审查、方案与设计文档 | — |

飞书只是 Momo 的一个入口和通道，不是全部；B 站也只是她的一项工作。她的身份与记忆在两边共用同一套约定（见 `docs/ARCH-REVIEW-2026-12-05.md` 与 `whale/docs/MEMORY-ARCH.md`）。

## 快速开始

### 飞书侧

```bash
cd feishu
cp .env.example .env      # 填 App ID / App Secret
pip install -r requirements.txt
python bridge.py
```

### B 站侧

```bash
cd whale
npm install
node tools/bili.mjs deps   # 依赖体检
node tools/bili.mjs session
```

B 站插件需要 DSH 宿主：把 `whale/` 作为 bundle link 进 profile（`plugin_manager install_bundle` → `link:.../whale`），并准备 `~/.dsh/bili-whale.config.json` 与 `~/.bili-ai/` 下的数据目录。

## 架构

- 总览图：[docs/architecture-momobit.mmd](docs/architecture-momobit.mmd)
- 架构审查（第一阶段，11 节完整报告）：[docs/ARCH-REVIEW-2026-12-05.md](docs/ARCH-REVIEW-2026-12-05.md)
- 宿主层审查：[docs/HOST-ARCH-REVIEW.md](docs/HOST-ARCH-REVIEW.md)
- 记忆系统：[whale/docs/MEMORY-ARCH.md](whale/docs/MEMORY-ARCH.md)
- 评论与语言学习：[docs/COMMENT-LANG-PLAN.md](docs/COMMENT-LANG-PLAN.md)

## 安全约定（不要为了自动化绕开）

1. 只发**一级评论**，不回复别人的评论、不带 `root/parent`；接口层能区分就校验，不能区分就拒绝。
2. 所有写操作（评论 / 私信 / 动态）先 `--dry` 再 `--go`，发前确认账号、发后回读。
3. 私信、桌面弹窗、webhook 三路推送，飞书只当作其中一条通道。
4. 密钥、`.env`、`.cache/`、日志、截图一律不进仓库。
5. 长期记忆保留修正历史，以最新确认的信息为准。

## 许可

见 `whale/LICENSE` 与 `whale/NOTICE.md`（B 站插件部分沿用上游条款）。
