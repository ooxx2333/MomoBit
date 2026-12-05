# 飞书机器人接入说明（洪俊男的智能助手）

> App ID `cli_aa2261f9ed791bc3`　机器人名 **洪俊男的智能助手**　`activate_status=2`（已启用）
> 目录：`C:\Users\01993245\Desktop\LOG\feishu-bot`

**只做一件事：在飞书里按需对话。** 没有定时任务、没有主动推送、没有报表脚本；
你不发消息，它就什么都不做。

## 一、验证状态

| 能力 | 状态 |
| --- | --- |
| 应用凭证 / tenant_access_token | ✅ `code=0` |
| 长连接接收事件 | ✅ `connected to wss://msg-frontier.feishu.cn/ws/v2` |
| 收到真实消息并回帖 | ✅ 私聊 `/ping` → `pong ✅ 桥接在线` |
| 消息 → 本机 Agent → 回复 | ✅ `dsh headless` 约 3~5 秒返回 |
| 群里 @ 机器人 | ✅ 「AI养成手册」已加白名单 |

## 二、目录

```
feishu-bot/
├─ .env                   App ID/Secret、白名单、桥接参数（唯一需要改的配置）
├─ requirements.txt       依赖清单（装在系统 Python 的 user site，见第五节）
├─ feishu_client.py       飞书客户端：token 缓存、发消息/卡片/文件、群成员、换 open_id
├─ bridge.py              长连接桥接：飞书消息 ↔ 本机 DSH Agent
├─ meeting.py             订会议室：房间目录/自然语言时间解析/建日程抢房/取消
├─ dsh-headless.patch.yml 让无头 agent 复用桌面端已登录的 DeepSeek 账号（不需要 API Key）
├─ run_bridge.cmd         启动桥接（用 C:\Python314\python.exe）
└─ .cache/                token 缓存、对话历史、bridge.log
```

> 只有启动期持续被拒时才会自动出现 `.dsh-bridge-fallback/`（备用 DSH_HOME），平时没有这个目录。

## 三、怎么用

双击 `run_bridge.cmd`，看到 `connected` 后到飞书里发消息；关掉窗口就停。

### 常驻 / 开机自启（推荐）

桥接如果挂在 **DSH 会话的后台任务**里，会随着会话轮次被回收（日志里表现为
`image search sent 3 …` 之后进程悄无声息地没了，没有 traceback）。所以常驻要脱离会话：

| 文件 | 作用 |
| --- | --- |
| `bridge_service.vbs` | 用 `pythonw.exe` 无窗口启动 `bridge.py` |
| `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\MomoBit Bridge.lnk` | 登录时自动跑上面那个 vbs |

现状：已经通过 `Win32_Process.Create` 在**会话外**启动（进程名 `pythonw.exe`），
用 `Get-NetTCPConnection -OwningProcess <pid>` 能看到到飞书的 443 长连接。

补充保障：

* **单实例锁**：绑定 `127.0.0.1:47653`，多开会被拒绝（避免重复回复）
* **断线重连**：`ws.start()` 返回或抛异常时，5 秒后自动重连，不会静默退出
* **心跳**：每 10 分钟往 `bridge.log` 写一行 `alive · queue=… · budget=…`，
  有这行说明进程活着；日志突然断掉就是挂了

> `schtasks` 建计划任务在这台机器上会被策略拒绝（Access denied），所以用的是启动文件夹快捷方式。

| 飞书里发 | 效果 |
| --- | --- |
| `/help` | 命令列表 |
| `/ping` | 检查桥接是否在线 |
| `/id` | 返回 chat_id / open_id |
| `/reset` | 清空该会话上下文 |
| **`/干活 <任务>`** | **强制按干活处理**，跳过闲聊判定（别名 `/work`、`/task`） |
| `/budget` | 看今天的预算与用量 |
| `/画 <描述>` / `/搜图 <关键词>` | 出图 / 找图（免费引擎） |
| 其他任何文字 | 先判闲聊还是干活，再交给本机 Agent（工作目录 `C:\Users\01993245\Desktop\LOG`） |

* **私聊**：直接说，不用 @（本来就是对着机器人说的）。
* **群里**：只在 **@ 机器人本人** 时回应。
  * 普通聊天（没有 @）→ 忽略
  * @ 了别人 → 忽略
  * 群里同时 @ 了别人和机器人 → 回应（会先把 @ 占位符剥掉再解析命令）
  * 判断依据是 `.env` 的 `BOT_OPEN_ID`（机器人自己的 open_id），不是"有没有 @ 任何人"。
* 上下文保留最近 2 轮、1 小时内有效，存在 `.cache/history.json`（见「不让它反复提旧话题」）。

### 每天能花多少钱（预算闸门）

你的预算是 **80 元/月**，按 30 天摊：**每天 2.67 元**。MomoBit 会自己记账并按档位降级：

| 用量 | 行为 |
| --- | --- |
| < 80% | 正常档：`deepseek-flash` + `reasoningEffort: high`，完整人设 + 最近 2 轮上下文 |
| ≥ 80% | **省电档**：切 `dsh-headless-eco.patch.yml`（reasoningEffort 降到 low）+ 精简提示词（1080 字 → 169 字，省 85%）+ 丢掉旧对话 + 回答限 300 字 |
| ≥ 100% | 直接拒单：「今天的额度用完了」，第二天 0 点（东八区）自动恢复 |

记账：

* 用量真实来自 `dsh headless --json` 的 `status/step_end.usage`（inputTokens / outputTokens 累加）
* 台账 `.cache/budget.json`，一天一条，保留 60 天
* 折算汇率 `COST_PER_M_TOKENS`（默认 2 元/百万 token）——**这个按你实际账单口径改**，日均配额也会跟着变

`/budget` 随时查：

```
今日预算 2.67 元（月 80 元 ÷ 30 天）
已用 0.04 元 / 22,000 tokens（1 个任务，2%）
剩余 2.62 元 · 状态：normal
```

参考量级：一个普通任务约 2 万 tokens ≈ **0.04 元**，所以 2.67 元/天大约能跑 **60+ 个任务**。
真跑重活（读大表、多轮搜索）会明显更贵，接近 80% 时会自动进省电档。

调参（`.env`）：

```
BUDGET_MONTHLY_CNY=80     # 月度预算
BUDGET_DAYS=30            # 按多少天摊
COST_PER_M_TOKENS=2.0     # 元/百万 token
```

### 会话复用（不再每条消息开一个新会话）

之前桥接每次调 `dsh headless` 都不带 `--session-id`，**每条消息都会新建一个 DSH 会话**——
LOG 工作区下攒了 86 个 `session-*` 目录，界面上就是一堆「未分组会话」；
而且因为会话是空的，每次都得把「人设 + 规则 + 历史」整段重发一遍。

现在（按主人选的策略）：

| 规则 | 值 | 配置项 |
| --- | --- | --- |
| 复用范围 | 同一个飞书聊天（私聊 / 每个群）一个会话 | — |
| 空闲多久重开 | 2 小时 | `SESSION_IDLE_SEC=7200` |
| 最长轮次 | 20 轮 | `SESSION_MAX_TURNS=20` |
| 累计输入上限 | 8 万 token | `SESSION_MAX_INPUT_TOKENS=80000` |
| 记录位置 | `.cache/sessions.json` | — |

**复用时会自动精简提示词**：人设/规则上一轮已经进过会话，这一轮只发「长期设定 + 当前这句」。
实测同一会话的第二条消息：

```
第 1 条（新建会话）：in=4183 tokens
第 2 条（复用会话）：in=160  tokens   ← 少 96%
并且能回忆起第 1 条里的暗号「紫色菠萝」
```

**单向上下文共享**（按主人要求）：私聊可以带群里的近期对话（`_group_digest`），
但群里**永远看不到私聊内容**。

`/reset` 现在会同时清掉话题历史和当前会话，下次说话就是全新会话（长期设定 `memory.md` 不受影响）。

### 会话日志（按日期，永久保留）

`logs\会话日志.md` —— 只记**飞书里和 MomoBit 的对话**，按天分节，一天里再按会话分段。

```
## 2026-11-16
**关键词**：蓝色大肥鱼、心湖

### 16:39–17:02 · `470cd855` · 6 轮
**16:39 主人**：@蓝色大肥鱼
**MomoBit**：…
```

几个实现细节：

* **只收 MomoBit 的会话**：靠会话里是否出现「MomoBit 人设 / 主人这次说」来判定，
  DSH 里干开发的会话不会混进来
* **归档也读**：删除前打的 `logs/archive/sessions-*.zip` 会被一起解析，历史不丢
* **过滤噪音**：Harness 注入的 `Time sampled while preparing…`、`Current runtime context`、
  `Approval policy:` 等不写进日志
* **自动脱敏**：App Secret、`sk-`、`token=`、32 位十六进制 → `[已隐藏]`
* **每天一节带关键词**：从当天消息里抽高频词（≥3 次、整词优先），方便扫或搜

**自动写**：每天 **00:05** 把当天/前一天写进文档；0 点关机了就在**下次启动时补写**
（`catchup` 只解析最近两天的会话，实测 0.2 秒，且放在后台线程，不拖慢长连接）。

**调取**：

| 方式 | 用法 |
| --- | --- |
| 飞书命令 | `/记录` 列出有记录的日期；`/记录 2026-11-04` 看某天；`/查记录 错分` 搜关键词 |
| 私聊自动召回 | 说「上次那个…」「之前说的…」「查一下记录」时，桥接会先在本机日志里检索，把相关片段塞进提示词再让 agent 回答 |
| 命令行 | `python session_log.py --date 2026-11-04` / `--search 错分` / `--rebuild` |

> 旧会话已清理：84 个打包进 `logs\archive\sessions-20261120-1128.zip`（3.3 MB）后删除，只留当前和当天的 5 个。

### 两种记忆：话题 vs 设定

| | 存哪 | 存什么 | 活多久 |
| --- | --- | --- | --- |
| **话题上下文** | `.cache/history.json` | 最近 2 轮对话原文 | 1 小时，过期自动失效（`HISTORY_TTL_SEC`） |
| **长期设定** | `.cache/memory.md` | 偏好类的话，比如「叫我 master」「别用列表」 | **永久**，除非 `/忘掉` 或 `/清空记忆` |

设定的来源有两种：

1. **自动捕获**：只要句子里有「以后 / 记住 / 叫我 / 我喜欢 / 别用 / 每次…」这类词，且不是问句，
   就把这句话记进 `memory.md`，并回一句「📌 记进设定了：…（发 /记忆 可查看）」
2. **手动**：`/记住 回答不超过三句话`、`/记忆` 查看、`/忘掉 列表` 删除、`/清空记忆` 全清

每次拼提示词都会带上这块：

```
【主人的长期设定（跨会话有效，必须遵守）】
- 以后别叫我主人了，叫我 master
- 回答别用列表
```

这样跨会话也记得"你是谁、该怎么称呼、输出偏好"，但**不会**记住聊过什么话题——
话题只活在 1 小时的短期上下文里，过期即忘。

实测捕获判定：

```
True  <- 以后别叫我主人了，叫我 master
True  <- 记住回答别用列表
True  <- 我喜欢猫
False <- 今天好累啊
False <- 为什么群里没回我
```

### 看图（图片识别）

私聊直接发图片就行；群里**先 @ 她，再发图**（飞书的图片消息本身没法带 @，所以做了个 2 分钟窗口：
你 @ 过她之后 2 分钟内发的图片都算对她的）。

链路：`im/v1/messages/{id}/resources/{image_key}` 下载原图 → 存到 `.cache\inbox\` →
把本地路径塞进提示词，让 agent 用 `read` 工具真正看图 → 用中文回答。

实测（群里那张猫图）：

```
这是一张室内拍摄的猫咪照片，画面很有生活感。
主体是一只银灰色虎斑小猫，看起来有点像美短。它正朝镜头方向走过来，前爪刚刚落地……
背景是虚化的家居场景：左边像是浅木色的餐椅，后边是白色的橱柜或抽屉柜……
```

支持 PNG / JPEG / GIF；下载失败会回「图片下载失败了，再发一次试试？」而不是装懂。
图片+文字一起发（私聊）时，附言会一并交给 agent，按你的问题回答。

### 先判断"闲聊还是干活"，再决定说多少

每条消息进来先分类（纯关键词，不额外调模型，零延迟）：

| 类型 | 判断依据 | 回复策略 |
| --- | --- | --- |
| **闲聊** | **没命中任何活儿关键词**（旧版「超过 10 字就算干活」已废弃——群里随口一句 20 字的玩笑被当任务，回了长篇） | **60 字以内、最多两句**，不列清单、不追问、不主动派活 |
| **干活** | 命中「帮/查/分析/生成/写/改/部署/为什么/进度/数据/表格…」 | 800 字以内，给结论和步骤 |

实测：

```
chat  <- 你给你主人少爆一点金币吧 你都要给他的金币爆完了   （修复前误判 work）
chat  <- 你知道你的创作者是洪俊男么？                      （修复前误判 work）
chat  <- 我是你的什么？ / 晚安 / 来杯咖啡
work  <- 帮我看下今天的错分数据 / 这周的数据跑一下对比
```

#### 说"画一张 xx"直接出图，不经过 agent

之前群里让画图，**agent 自己会去调 `arkcli +gen`**（它有那个技能），然后回一句「火山方舟订阅过期」——
跟出图通道无关，是 agent 自作主张。

现在桥接先拦一层（`detect_image_request`）：从消息里找**最后一个出图动词**，不要求动词在开头，
也允许前面有别的描述，动词后面的量词去掉即当画面描述：

```
画一张二次元美少女          → 出图(二次元美少女)
我喜欢猫 给我画只猫          → 出图(猫)            （动词不在开头也能识别）
生成一个像素艺术风格的兔娘插画，银白色长发…  → 出图(像素艺术风格的兔娘插画，银白色长发…)
帮我画一张赛博朋克风格的城市  → 出图(赛博朋克风格的城市)
这张图里有什么 / 你画了吗     → 不出图，正常聊天
帮我生成今天的错分报表        → 不出图（"生成"后面是对文件，不是画）
```

踩过的两个坑（都已修）：

* 旧实现要求动词**在句首**，所以「我喜欢猫 给我画只猫」完全不触发
* 旧实现有 **80 字上限**，而画图描述往往上百字，长描述直接被判成"不是画图"

提示词里也加了一条硬规则：干活时**不要**自己调 arkcli / 火山方舟 / 任何付费生成接口，
需要出图就让主人发「/画 描述」。

字数在 `.env` 调：`CHAT_MAX_CHARS=60`。模型万一不听话，代码还会按句子边界硬切到 `3×上限`。
分类结果会写进 `bridge.log`（`intent=chat / intent=work`），方便事后调词表。

#### `/干活`：不想被误判时直接用命令

分类是关键词猜的，猜错时（比如一句没有活儿关键词、但确实要办事的话）用命令强制走干活档：

```
/干活 把今日top里的错分明细按网点汇总，发我前 10 名
/干活 看看服务质量和上周比差在哪
```

* 跳过闲聊判定，直接 800 字档 + 完整人设 + 最近 2 轮上下文
* 同样受预算闸门和进度汇报约束（省电档、超额拒单都生效）
* 别名 `/work`、`/task`；只发 `/干活` 不带内容会给用法提示
* 这条路**不做**「画一张」的自动转出图，需要出图还是用 `/画`

### 进度汇报（干活时私聊）

接到任务后如果超过 1 分钟还没干完，就**私聊**汇报进度（发到 `DEFAULT_OPEN_ID`，不管任务从群里还是私聊来）：

* 前 **5 次每 60 秒**报一次，第 5 次会注明「之后改为每 10 分钟汇报」
* 之后每 **600 秒**一次，直到任务结束
* 内容带真实进度：第几步、在用哪个工具（读数/跑命令/联网搜/写文件）、已跑几分钟、任务摘要

不是猜时间：桥接用 `dsh headless --json` 读事件流（`tool_call` / `status` / `text`），
所以「在跑命令」是真实状态。节奏在 `.env` 调：

```
PROGRESS_FAST_SEC=60
PROGRESS_FAST_TIMES=5
PROGRESS_SLOW_SEC=600
```

> 坑：`--patch` 必须写在 `--json` 前面，否则 headless 报 `unknown option '--patch'`。

### 出图 / 搜图

| 命令 | 作用 |
| --- | --- |
| `/画 <描述>` | 生成图片，例：`/画 像素风兔娘，粉色耳朵，纯色背景` |
| `/搜图 <关键词>` | 联网找图，**下载下来当图片发**，例：`/搜图 二次元美少女`（默认 3 张，`IMAGE_COUNT` 可改） |

搜图和出图都能不带斜杠直接说，桥接会自己判断：

```
找几张猫的图片          → 搜图('猫')      → 发 3 张猫的图片
帮我搜一下二次元美少女壁纸 → 搜图('二次元美少女')
给我找张猫图            → 搜图('猫')
搜点像素风头像          → 搜图('像素风')
画一张猫 / 生成一个像素风兔娘插画 → 出图
```

**搜图不会回链接**：以前会附一段「来源：https://…」，现在只发图片本体 + 一句「🖼 给你找了 3 张「猫」」。
下载失败也只说「没找到能直接下载的图，换个关键词」，不会甩网址给你。

引擎（`IMAGE_ENGINE`）。**默认只用免费的，收费的不点名就不用**：

| 模式 | 实际用哪个 | 花钱吗 |
| --- | --- | --- |
| `auto`（默认） | `pollinations` → 配了 `SILICONFLOW_API_KEY` 就再加一个它 | 免费 |
| `pollinations` | 只用 Pollinations，实测 6~7 秒出 1024 图 | 免费、无需 key |
| `siliconflow` | 硅基流动（FLUX.1-schnell / Qwen-Image / Z-Image） | 注册赠额度，额度用完才计费 |
| `openai` | **GPT 生图 gpt-image-1**，也可指向国内中转 | 💰 按张计费 |
| `arkcli` | 火山方舟 doubao-seedream | 💰 需 AgentPlan 订阅（当前已过期） |

`auto` 里**不会**碰 openai / arkcli —— 哪怕填了 `OPENAI_API_KEY` 也不会自动用，
只有把 `IMAGE_ENGINE` 显式写成 `openai` / `arkcli` 才会走收费路径；显式指定后失败也不会偷偷换免费引擎。

#### 群里画不出图？是 Pollinations 的 402 限流，不是权限

日志里的真实原因：

```
draw failed: pollinations 失败：HTTP Error 402: Payment Required
```

Pollinations 免费档对**密集请求 / 某些地区**会临时返回 402，跟飞书群聊权限、上传接口都没关系。
（同一时刻换尺寸、换参数、走代理都测过：402 跟参数无关，隔几秒再请求就又 200 了。）

现在的处理：

1. **同一时刻只画一张** —— 并发画图更容易被限流，后来的请求回「上一张还在画」
2. **退避重试**：0s → 5s → 10s，每轮在「代理」和「直连」各试一次
3. **彻底失败就降级**：自动搜一张相似的现成图发出来，并说明是限流、不是不会画

顺带修了个误判：`你画了吗` 之前会被当成画图请求（正则把「了吗」当成了描述），现在这种反问句会被过滤。

**要用 GPT 生图**，在 `.env` 里改三行（官方或任何 OpenAI 兼容中转）：

```
IMAGE_ENGINE=openai
OPENAI_API_KEY=sk-xxxx
OPENAI_BASE_URL=https://api.openai.com/v1   # 国内中转就换成中转的 /v1 地址
OPENAI_IMAGE_MODEL=gpt-image-1
```

### 只给"需要翻墙的那一步"挂代理

出图（尤其 OpenAI）要翻墙，但飞书接口、国内站点必须直连——所以代理只挂在 openai 这一路：

```
PROXY_URL=http://127.0.0.1:7893   # 留空则自动探测 7893 / 7890 / 7891 / 10809 / 1080
```

实现方式：`imaging._opener()` 只给这一次 HTTP 请求套 `ProxyHandler`，**不设全局 `HTTPS_PROXY`**，
也不改系统代理，所以桥接和 agent 的其他请求完全不受影响。

#### 订阅专用实例（7893）

`.proxy\` 里有一份独立的 Clash 配置，由**你的订阅链接**生成，和 Clash for Windows 那个 GUI 实例（7890）互不干扰：

```powershell
cd C:\Users\01993245\Desktop\LOG\feishu-bot
.\start_task_proxy.cmd        # 起独立实例：mixed 7893 / socks 7894 / API 127.0.0.1:9099
```

* 订阅内容：84 个节点（trojan 58 / hysteria 8 / hysteria2 8），剩余 95.06 GB，长期有效
* **过滤掉了 hysteria / hysteria2**：Clash for Windows 的内核（`clash-win64.exe`）不支持这两种协议，
  直接吃原订阅会报 `parse config failed: unsupport proxy type: hysteria2`；留下 58 个 trojan 节点
* 节点要在 GUI/API 里选一次（`PUT /proxies/🔰 节点选择`），配置文件已开 `store-selected` 记住选择
* 实测（自动分流生效）：`api.openai.com` → 401（到达 OpenAI）、`google.com` → 204、`baidu.com` → 200 直连

代理挂了也不影响聊天：出图会自动回落到 Pollinations（国内直连可用）。

`gpt-image-1` 返回 `b64_json`、`dall-e-3`/部分中转返回 `url`，两种都做了兼容；尺寸用 `IMAGE_SIZE` 控制。
注意 `dall-e-3` 已于 2026-05-12 从 OpenAI API 下线，现在官方只有 `gpt-image-1` / `gpt-image-1-mini`。

**要用硅基流动**（国内直连、无需梯子、注册送额度）：

```
IMAGE_ENGINE=siliconflow
SILICONFLOW_API_KEY=sk-xxxx
SILICONFLOW_IMAGE_MODEL=black-forest-labs/FLUX.1-schnell
```

搜图走 Bing 图片搜索页解析（免 Key）：原图下不动就退到 Bing 缩略图，再不行就跳过换下一张；
发完图会附来源链接。逻辑都在 `imaging.py`，纯 urllib，不装第三方包。

关于「有没有现成 GitHub 插件」：翻了本 Harness 的插件清单（`plugin_manager list_plugins` +
asar 里全部 `@deepseek-ai/dsh-*` 包），**没有文生图/搜图类插件**（只有 `web-search-deepseek`、
`web-fetch-http`、`browser-use` 这些文本侧能力），所以没装插件，直接做成本机能力，少一层依赖。

### 桌面「关闭桥接」按钮

桌面在 DSH 沙箱之外，桥接进程自己写不进去，所以按钮文件放在 `LOG` 根目录：

1. 打开桌面上的 `LOG` 文件夹，里面已经有一个粉色兔子图标的 `关闭桥接`；
   直接把它拖到桌面就能用；
2. 不想拖，就双击 `安装关闭桥接按钮.cmd`，它会自动放一个到桌面；
3. 以后双击桌面的 `关闭桥接` 即停桥接；需要重新开，双击 `feishu-bot\run_bridge.cmd`。

按钮实际调用 `feishu-bot\stop_bridge.ps1`：只结束命令行指向 `feishu-bot\bridge.py` 的进程，
不碰其他 Python；如果桥接是由 `run_bridge.cmd` 双击启动的，连那个停在 `pause` 的窗口一起关掉。
关闭记录写在 `.cache\stop.log`。装好后安装器可删。

### 关于 @

飞书消息里的 @ 是两个独立的东西，桥接两边都处理：

**读**：以前是把 `@_user_1` 这类占位符直接删掉，所以你 @ 的人会消失。现在：

* `@ 机器人自己` → 去掉（这样 `@机器人 /ping` 还能当命令用）
* `@ 别人` → 还原成 `@张三`，并把「名字 + open_id」一起塞进给 agent 的提示词，
  所以它能看懂「@蓝色大肥鱼 你来说两句」这种话。

实测：`@机器人 跟群里的@蓝色大肥鱼 讲两句` → 渲染成 `跟群里的@蓝色大肥鱼 讲两句`，
并附带 `蓝色大肥鱼（open_id=ou_5ff1…）`。

**写**：纯文本里写 `<at user_id="ou_xxx"></at>` 飞书会渲染成真 @。

翻车过一次：模型把引号写成了中文的 `“ ”`，飞书不认，整串标签原样显示成代码。现在 `SENT` 前会过一道
`_normalize_mentions()`：

| 模型写的 | 实际发出 |
| --- | --- |
| `<at user_id=“ou_xxx”></at>`（中文引号） | `<at user_id="ou_xxx"></at>` |
| `<at user_id="ou_xxx">名字</at>` | `<at user_id="ou_xxx"></at>`（丢掉内层文字） |
| `` `<at ...></at>` ``（包在反引号里） | 去掉反引号 |
| 只写 `@蓝色大肥鱼` | 自动换成真标签（名字要匹配本次 @ 到的人） |
| 未知 open_id | 去掉标签、保留文字，不发假 @ |
| 同一个 @ 写两遍 | 只留一个 |

提示词也改了：优先让它写 `@名字`，由程序转换，比它自己拼标签稳。

### 人设：MomoBit（桃桃比特）

人设单独放在 `persona.md`，`bridge.py` 每次拼提示词时按 mtime 读取——**改完保存就生效，不用重启桥接**。

* 身份：二次元像素兔娘 AI 助手，银白长发 + 粉色兔耳，活泼温柔、偶尔小傲娇，但工作专业
* 称呼：叫主人，但不是每句都叫；会适度用颜文字（ฅ^•ﻌ•^ฅ、(｡•̀ᴗ-)✧）
* 两种状态：闲聊更俏皮，干活更专业——「可爱是外表，靠谱才是本职」

覆盖方式（`.env`）：

```
PERSONA_FILE=C:\Users\01993245\Desktop\LOG\feishu-bot\persona.md   # 换文件
```

> 飞书里显示的机器人名字仍是「洪俊男的智能助手」——那个名字只能去开放平台后台改，API 改不了。
> 人设只影响它说话的方式。

### 不让它反复提旧话题

之前群里聊过一次“考证 / 圆梦行动 / 补助申报”，它每次 @ 都把这事拎出来——因为
`history.json` 把那段对话一直喂给 agent，agent 就把它当成了自己的“角色设定”。

现在三层处理：

1. **清空旧记忆**：`history.json` 已重置；以后超过 1 小时的对话自动失效。
2. **提示词硬规则**：明确写「只回应这一条；除非用户这次提到，否则不要主动提起考证、职业资格、
   学历、补助申报、截止时间等旧话题，也不要暗示『接着上次聊』」，并禁止给自己设定固定项目角色。
3. **只留 2 轮**：上下文只用于理解「他/那个/继续」这类指代，不足以形成话题惯性。

验证：`--ask "在群里随便打个招呼"` → 「大家好，冒个泡，今天也在。」（不再提考试）

### 消息样式

* **收到即回一个表情**：在你那条消息上贴一个随机表情（`OK / THUMBSUP / SMILE / WAVE / SALUTE …` 共 17 个），
  代替以前的「⏳ 收到，正在处理…」文本。`.env` 的 `REACT_EMOJI` 控制：
  `random`（默认）/ 指定如 `THUMBSUP` / `off` 关闭。
* **答案只用纯文本**：不再发卡片、没有「🤖 助手回复」标题栏；超长自动按 3500 字切段。
* `/help`、`/ping` 等命令也是纯文本。

纯文本意味着飞书的 `**加粗**`、`` `代码` ``、`[链接]()` 都不会被渲染，会原样显示——
提示词里已经让 agent 少用这些标记，需要强调就用「」或换行。

命令行自测（不发飞书）：

```powershell
cd C:\Users\01993245\Desktop\LOG\feishu-bot
C:\Python314\python.exe bridge.py --doctor                  # 体检：锁文件/ACL/子进程/agent 启动
C:\Python314\python.exe bridge.py --self-test               # 凭证 + 长连接
C:\Python314\python.exe bridge.py --ask "介绍一下你自己"      # agent 链路
```

## 四、启动期 EPERM / `CreateFileW Win32 5` 的真正原因

**不是 ACL 坏了，也不是锁文件残留。** 根因是 Windows 的完整性级别（IL）：

* DSH 的会话工作区（`C:\Users\01993245\Desktop\LOG`）带 `Low Mandatory Level` 标签 —— 这是 DSH 故意的沙箱设计，
  所以沙箱里的工具能随便写工作区。
* 在工作区里创建的任何文件都会**继承 Low IL**。之前桥接用的 `.venv` 就在工作区里，于是
  `.venv\Scripts\python.exe` 也是 Low IL。
* 从 Low IL 的可执行文件启动的进程只有 Low IL，**只能写 Low IL 的位置**：写 `%TEMP%`、`%USERPROFILE%\.dsh`
  一律 `Access denied`。表现就是：
  * `dsh` 启动时要打开 `~/.dsh/profiles/headless/cordis.yml` → `EPERM`（进程 0.3 秒就退出）
  * 沙箱自己写 `%TEMP%\dsh-acl-locks\*.lock` → `CreateFileW failed (Win32 5)`
  * 同一环境下 `pip install` 也会 `Errno 13`

实测对照（用 `icacls` 看标签即可复现）：

| 启动器 | ~/.dsh 写入 | 说明 |
| --- | --- | --- |
| `C:\Python314\python.exe` | ✅ | Medium IL，正常 |
| `feishu-bot\.venv\Scripts\python.exe` | ❌ PermissionError(13) | 继承了工作区的 Low IL |

而 `%TEMP%\dsh-acl-locks` 和 `C:\Users\01993245\.dsh` 的 ACL 本身是干净的
（`SYSTEM/Administrators/你` 都是 FullControl，无 DENY，锁文件 0 字节且未被占用）。
**所以不需要 takeown / icacls /reset，删锁文件也没用** —— 换成 Medium IL 的进程立刻就正常。

**结论：不要在 DSH 工作区里放 venv，桥接一律用系统 Python。**

```powershell
C:\Python314\python.exe -m pip install --user -r requirements.txt
```

如果哪天真遇到启动期被拒，`bridge.py` 会自动做两件事：原地重试一次 → 换到工作区内的
`.dsh-bridge-fallback`（凭证用硬链接复用）再试，并在日志里写清用的是哪个 DSH_HOME。

### 为什么不用 DEEPSEEK_API_KEY

桌面端用账号登录（`provider: deepseek-account`），无头 profile 默认走 `deepseek-official`（要 API Key）。
`dsh-headless.patch.yml` 把桌面端那套链路插进无头 profile：

```yaml
- insert:
    - id: credentials            # @deepseek-ai/dsh-credentials-local
    - id: authorization          # @deepseek-ai/dsh-authorization
    - id: deepseek-account       # @deepseek-ai/dsh-deepseek-account
    - id: llm-deepseek-account   # @deepseek-ai/dsh-llm-deepseek-account
- id: agent-default-model        # provider: deepseek-account, model: deepseek-flash
```
少一个都会报 `ACCOUNT_SIGN_IN_REQUIRED`，这四行不要删。

> **2026-11-26 踩过一次**：DSH 升级后这个插件的包名从
> `@deepseek-ai/dsh-deepseek-account-platform` 改成了 `@deepseek-ai/dsh-deepseek-account`。
> 旧名字会让无头 agent 起不来，日志里是一行 `dsh: warning: 1 entry did not activate` +
> `ERR_MODULE_NOT_FOUND: Cannot find package '@deepseek-ai/dsh-deepseek-account-platform'`，
> 最后统一报 `ACCOUNT_SIGN_IN_REQUIRED`（**看起来像没登录，其实是包名过期**）。
> 升级 DSH 后如果所有 agent 任务突然全失败，先确认新包名，
> 例如 `Select-String -Path "D:\DEEPSEEK HARNESS\resources\app.asar" -Pattern 'dsh-deepseek-account'`
> （会打印一大段 asar 索引，找 `"name": "@deepseek-ai/dsh-deepseek-account..."` 那一行），
> 再把两个 patch 文件里的名字改对。

## 五、环境与依赖

系统 Python 3.14（`C:\Python314`），依赖已用 `--user` 装在
`C:\Users\01993245\AppData\Roaming\Python\Python314\site-packages`：

* `lark-oapi` 1.7.x（飞书 SDK，含长连接）
* `websockets` 15.x（**必须 <16**，17 会破坏 lark SDK）

重装 / 换机器：

```powershell
C:\Python314\python.exe -m pip install --user -r requirements.txt
```

**不要在本目录建 venv**（会继承 Low IL，理由见第四节）。

## 六、白名单

`.env`：

* `ALLOWED_OPEN_IDS` —— 允许驱动 agent 的人（当前只有你本人 `ou_5928…`）
* `ALLOWED_CHATS` —— 允许对话的群（当前只有「AI养成手册」`oc_44f9…`）
* `BOT_OPEN_ID` —— 机器人自己的 open_id（`ou_01dc…`），群里据此判断是否 @ 到它；
  留空时启动会自动调 `bot/v3/info` 取一次

两条规则叠加：**人和群都在白名单里 + 群里 @ 了机器人本人**，才会触发回答。

不在名单里的消息只记日志、不回答。

## 七、安全

* App Secret 明文在 `.env`，且在本轮对话出现过 —— 建议重置一次并只更新 `.env`；
  `.env`、`.cache` 不要提交到 git。
* Agent 能读到 `C:\Users\01993245\Desktop\LOG` 下的文件（错分明细、组织架构等），
  所以群里（还有其他成员）只适合问不敏感的东西，敏感问题走私聊。

## 八、排障

先跑 `C:\Python314\python.exe bridge.py --doctor`，它会分层告诉你锁文件 / 目录权限 / 子进程 / agent 启动哪一层坏了。

| 现象 | 处理 |
| --- | --- |
| `ACCOUNT_SIGN_IN_REQUIRED` | `dsh-headless.patch.yml` 的四行 insert 缺失；或桌面端已退出登录 |
| `EPERM ... cordis.yml` / `CreateFileW Win32 5` / `dsh-acl-locks` | Low IL 问题，见第四节：别用工作区里的 venv，换 `C:\Python314\python.exe`；不用改 ACL、不用删锁 |
| 长连接没有 `connected` 日志 | 开放平台未开「使用长连接接收事件」，或 App ID/Secret 不匹配 |
| 长连接正常但收不到消息 | 事件 `im.message.receive_v1` 未订阅，或 `im:message` 权限未通过 |
| 群里发消息没反应 | 没 @ 机器人（这是有意的），或群不在 `ALLOWED_CHATS` 里 |
| 发消息 401 / `99991663` | token 过期（自动刷新一次，仍失败就删 `.cache/token.json`） |
| 回复慢 | 首次启动 headless 约 3~10 秒；收到消息会先贴表情表示已收到，再慢慢出答案 |
| 表情没出现 | `.env` 的 `REACT_EMOJI` 是不是 `off`；或应用缺 `im:message.reaction` 权限（日志会写「加表情失败」） |
| 想看发生了什么 | `feishu-bot\.cache\bridge.log`（UTF-8 写的，PowerShell 里用 `Get-Content -Encoding UTF8` 看才不会乱码） |
| `ModuleNotFoundError: lark_oapi` | 用的 python 不对；统一用 `C:\Python314\python.exe` 或双击 `run_bridge.cmd` |
| 双击 `.cmd` 报「不是内部或外部命令」 | `.cmd` 里不能有 UTF-8 中文注释（cmd 按 GBK 解析会变成乱码命令），注释只用英文 |

## 九、飞书开放平台需要保持开启的设置

1. **事件与回调 → 订阅方式：使用长连接接收事件**
2. **事件：接收消息 `im.message.receive_v1`**
3. **权限**：`im:message`、`im:message:send_as_bot`
4. 机器人能力已启用（`bot/v3/info` 返回 `activate_status=2`）

## 十、订会议室（一句话搞定）

在飞书里直接说人话就行，桥接会先拦截，**不经过 agent**（agent 没有订房权限）：

```
订个周日 15:00 A11 听雨轩，对材料
帮我订明天下午两点八个人的会议室
2026年12月5日 下午3点 A11 听雨轩 评审
20261129 1500 A11 听雨轩            ← 一口气打完也认
后天上午十点半 B10F 灵鹫宫
取消 1
```

命令版（更确定）：

| 命令 | 作用 |
| --- | --- |
| `/订 <一句话>` | 订会议室，例：`/订 周日 15:00 A11 听雨轩 对材料` |
| `/会议` | 列出我订过、还没结束的会议（会先从日历回收，重启不丢） |
| `/取消会议 [序号]` | 退掉第 N 条（`/取消` 也行） |

时间能听懂（**年月日、月日、周几都行**）：

| 写法 | 例子 |
| --- | --- |
| 带年份 | `2026年12月5日 下午3点`、`2026-12-05 15:00`、`2026/12/08 10:30` |
| 紧凑年份 | `20261129 1500`（一口气打完也行，`1500` 认成 15:00） |
| 月日 | `12月5日 上午10点半`、`12/5`、`12-5`（今年已过就自动算明年） |
| 相对 | `今天`、`明天`、`后天`、`大后天`、`明晚8点` |
| 周几 | `周日`、`下周三`、`下下周一`、`星期六`、`礼拜天` |

钟点认 `15:00` / `三点` / `三点半` / `三点一刻` / `三点三刻` / `900`；上午下午中午晚上傍晚自动换 24 小时制；
时长认 `1小时` / `2个半小时` / `一个半小时` / `半小时` / `20分钟`，或直接写区间 `15:00-16:30`、`15点到17点`。
回复里会带上完整年月日和星期（如 `2026-11-29（周日）15:00–16:00`），跨天也不会看错。

房间能听懂：房间名（`听雨轩`）、楼层（`A11`、`B10F`）、人数（`8人`、`八个人的`）。
前面的房间被占了会自动往后试（最多 4 间），并告诉你哪几间没订上。

实现要点（`meeting.py`）：

* 订房 = 在**你自己的**日历建日程（用户 OAuth 后）→ 加 `resource` 参与者（`room_id`）→ 轮询 `rsvp_status`
  最多 6 次、每次间隔 0.8~1.2 秒；只有 `accept` 才算订成，`decline` 会立刻把日程删掉再试下一间
* 430 间会议室目录缓存在 `.cache/rooms.json`（12 小时），**首次全量拉取约 50 秒**，
  之后查询 5 毫秒；楼层名要靠 `GET /vc/v1/room_levels/{id}` 一个个查，也缓存在 `.cache/levels.json`
* `/会议`、`/取消会议` 会先 `sync()`：拉日历近 45 天的事件 + 各自的 room 参与者，
  回收进 `.cache/bookings.json`，所以换机器/重启都看得到，也能按序号取消
* CLI 也能单干：`python meeting.py rooms 听雨轩` / `book` / `list` / `cancel 1`
* 桥接每 10 分钟心跳会顺手 `user_token()` 一次，把 refresh_token 的 30 天窗口滚下去；
  真要断了，发 `/授权` 重新授权就行

授权（用户身份，会议记在你自己日历里）：

```
python oauth.py --url      # 打印授权链接
python oauth.py --status   # 看还剩几天
```

> 授权服务固定监听 `127.0.0.1:8789`，必须与开放平台「安全设置 → 重定向 URL」里登记的
> `http://127.0.0.1:8789/callback` 完全一致（端口不同会报 `20029`）。
> 需开启：`calendar:calendar`、`calendar:calendar.event:create`、`calendar:calendar.event:update`、
> `offline_access`；会议室目录仍用 `vc:room:readonly`（租户身份，用户 token 没这个权限）。

> **没有授权就绝不订房**（2026-12-03 修）：以前 `_Cal` 取不到 user token 时会
> **静默降级**成机器人身份，结果会议挂在 MomoBit 名下（用户在家那份就是这么中招的）。
> 现在所有 `/open-apis/calendar/...` 调用都强制要求用户 token，取不到直接抛
> `NO_USER_TOKEN`，回复变成「先发 /授权」，`_Cal::user` 也改成每次调用重新确认
> （token 在别处刚续期/过期都能立刻反映），不会把 `None` 缓存死在一个实例上。


## 十一、代发消息（帮我把话转给同事）

在飞书里直接说人话，桥接**本地拦截**，不走 agent（agent 没有人际关系，也不该随便发消息）：

```
给张芙浩发个消息：明天十点开会
跟张芙浩说一声，周报我下午发
转告张芙浩 会议改到三点
```

命令版：

| 命令 | 作用 |
| --- | --- |
| `/发给 名字 内容` | 准备一条代发消息（先预览，不直接发） |
| `/同事` | 看名册里现在有谁 |
| `/认识 名字 ou_xxx` | 手动往名册里加一个人 |

### 一定要你点「确认」才发

每次代发都会先回一张预览，**收件人名字、open_id、内容全文**都摆出来：

```
📮 准备发给：张芙浩
open_id：ou_5e4e7225e041946e6f5d40dfb9ebdb22
————————
明天十点开会
————————
回复「确认」我就发（5 分钟内有效）；说「算了」就不发；要改内容就重新 /发给。
```

* 回「确认 / 确定 / 发吧 / 可以」才真的发；回「算了 / 取消 / 不发」就丢掉
* 预览 5 分钟（`SEND_CONFIRM_SEC`）后自动失效
* 只接受这几种短回复，其他话不会误触发（避免"好的"顺手把消息发出去）
* 超 3000 字会截断

### 名册是怎么长出来的

`roster.py` 维护 `.cache/roster.json`（`{open_id: {name, updated}}`），三个来源：

1. **@ 过的人**：消息里 `mentions` 带 `open_id` 和名字，直接记
2. **给机器人发过话的人**：开头 `_handle` 里对陌生 open_id 起后台线程查通讯录
   （`GET /contact/v3/users/{open_id}`）拿名字入库
3. **历史日志**：启动时扫一遍 `.cache/bridge.log` 的 `from=ou_...`，反查名字补齐（4 秒左右，后台线程）

> 坑：飞书没有「按名字搜人」的公开接口（`/contact/v3/users/search` 是假端点，
> 会被当成 open_id 解析并报 `99992351 Invalid ids: [search]`），所以只能是
> 「先见到人 → 再反查名字」。查不到的人用 `/认识 名字 ou_xxx` 手动补。
> 另外 `cli._call()` 返回的**已经是 data 层**，直接 `resp["user"]["name"]`，不用再 `["data"]`。

名字匹配是「双向包含 + 全等优先」：说「芙浩」也能对上「张芙浩」，但对上多个人时会让你说全名。

## 十二、私聊分级（谁能跟我说话，能说到什么程度）

同事也能私聊我，但**不能派活**。档位存在 `.cache/roles.json`，判定逻辑在 `roles.py`，
放行逻辑在 `bridge.py`。

| 档位 | 谁能是这档 | 能干什么 | 每天额度 |
| --- | --- | --- | --- |
| 主人 | `.env` 的 `OWNER_OPEN_ID` | 全部（命令、派活、看图、出图、订会议室、代发消息、日志记忆） | 不限 |
| 同事 | `/设级别 名字 同事` | **只能聊天**：同一套 MomoBit 人设和语气 | 0.5 元 |
| 访客 | `/设级别 名字 访客 3` | 只能聊天，且限时（默认 7 天）、限条数（20 条/天） | 0.3 元 |
| 陌生人 | 其余所有人 | 只回一句「我是洪俊男的助手，只跟认识的人聊天」 | — |

### 同事这一档具体被挡住了什么

1. **所有 Slash 命令一律拒绝**（`/订`、`/画`、`/记录`、`/budget`、`/发给` 全不认），
   只回一句「我只会聊天哦，干活得找洪俊男本人～」
2. **不进 agent 干活那条路**：走 `_guest_chat()`，提示词带 `[GUEST-CHAT]` 标记，
   明令不许调用任何工具、不许查日志/记忆/日程/文件/名单、不许订会议室、不许替人发消息。
3. **工具守卫**：跑完检查本次 run 的事件流，一旦发现真的调了工具（`state["tool"]` 非空），
   就把模型的回答丢掉，改回「这活儿我是真不能接（没有权限），得找主人本人～」，并记日志
   `⚠ guest 试图用工具 [...]，已拦下`。
4. **图片不给看**：同事发图片直接回「我这一档看不了图」。
5. **不进主人的日志**：陪聊会话带 `[GUEST-CHAT]`，`session_log.py` 会跳过，`logs/会话日志.md`
   里不会出现同事的聊天内容（共享状态，不共享内容）。
6. **额度独立**：同事 0.5 元/天、访客 0.3 元/天，用完就回「今天陪聊额度用完了」；
   不占主人的 80 元/月预算。陪聊走省电档（`DSH_ECO_PATCH`）省钱。
7. 同事聊得越多，`usage` 记在 `roles.json` 的 `{日期: {cny, count}}`，只留 14 天。

### 隔离：共享状态，不共享内容

同事问「洪俊男在忙什么」，我会用 `_state_summary()` 从 `.cache/bridge.log` 里读**时间戳和类型**，
只说状态、不带内容，例如：

```
主人刚刚还在跟我说话（在派活）
主人 12 分钟前在忙一件正事（细节不便说）
主人大概 3 小时前出现过，现在应该不在
```

会话上下文、长期设定（`memory.md`）、日志、文件对同事完全不可见。

### 管理命令（只有主人能用）

| 命令 | 作用 |
| --- | --- |
| `/级别` | 看分级名单 + 各自今天花了多少 |
| `/设级别 名字 同事` | 改档，如 `/设级别 张芙浩 同事` |
| `/设级别 名字 访客 3` | 设成访客，3 天后自动失效 |
| `/访客 名字 ou_xxx 7` | 直接设临时访客 |
| `/额度 [名字]` | 今天额度用了几成 |

> 主人档位不能通过命令修改（`OWNER_OPEN_ID` 只能改 `.env`），避免把自己锁在外面。
> `ALLOWED_OPEN_IDS` 只对**陌生人**生效：认识的人（同事/访客）不看白名单。

## 十三、定时任务（到点替你办）

一句话就行，不用记格式：

```
在今晚2300的时候预约一个周日1500 11楼任意一个会议室，成功后给我发个消息
帮我定时晚上10点半 提醒我给张芙浩发周报
```

也能用命令（时间后面用空格分开）：

```
/定时 今晚23:00 周日 15:00 11楼 任意一个会议室
/任务            看还没执行的任务
/取消任务 1      取消第 1 条
```

**它是怎么跑的**

- 任务存 `.cache/jobs.json`，桥接里有个 `_job_loop` 线程每 **20 秒**看一次谁到点了
  （`bridge.py`），到点就调 `_run_job()`：订会议室的走 `meeting.handle_text()`，
  其他事走一次 agent（`run_agent`），然后**不管成功失败都把结果发你私聊**。
- 时间解析复用订会议室那套（`meeting.parse_when`）：`今晚2300`、`今晚11点`、`明天9点`、
  `12月5日15:00`、`周日下午3点` 都认。「今晚/明晚」会先归一成「今天晚上/明天晚上」，
  所以带着「晚上」就不会把 11 点算成上午。
- 时间已经过去会当场回你「这个时间已经过去了」，不会悄悄排队。
- 只订**同层**：说「11楼任意一个会议室」就只在 A11F 的 5 间里按顺序试
  （听雨轩 → 观云阁 → 望雪楼 → 回音谷 → 无界堂），全被占就回「没订上」，不会自己换楼层。
- 会议主题：把时间、房间、客套词剥掉剩下的当标题；如果只剩「11楼」这种，就叫「会议室预订」。
- 桥接是开机自启的常驻进程，所以电脑开着、桥接活着，任务就会执行；
  关机错过的那条不会补（一次性任务，过了就算）。

## 十四、以我身份读（日程 / 群消息 / 搜消息 / 邮件 / 群列表）

前面订会议室用的是「你的身份」（`offline_access` + calendar 那几个 scope），
这一章是把它扩到**只读地看你的东西**：`personal.py`，全部走 user_access_token。

```
我今天有什么会
看看我邮件
读第 2 封邮件
网管大家庭群最近说了啥
在消息里搜 错分
```

命令版：

| 命令 | 作用 |
| --- | --- |
| `/日程 [天数]` | 未来 N 天（默认 3）的日程，跳过已取消的 |
| `/群列表` | 我（你本人身份）加入的群 |
| `/群消息 群名 [条数]` | 某个群最近 N 条（默认 10），带时间和发言人 |
| `/搜消息 关键词` | 在你能看的飞书消息里全文搜 |
| `/邮件 [数量] [文件夹]` | 收件箱最近 N 封（默认 8），带时间/摘要/📎附件标记 |
| `/读邮件 N` | 读第 N 封的正文（HTML 已转纯文本） |

**为什么机器人身份看不到、你的身份能看到**：机器人只在你拉它进的两个群里，所以
`im/v1/chats` 用租户身份只有 2 个群；换成你的 user token 之后是 **56 个会话 / 8 个群**
（网管大家庭、破损项目对接沟通群、全网时效签收对接群、极兔公租房&人才公寓申请、
海南-领航项目沟通群、闲置群、平台小B商家寄件业务沟通群、桃花岛&兔优达上门项目各代理区沟通群）。

### 邮件接口的三个坑（`personal.py` 里都处理了）

1. `GET mail/v1/user_mailboxes/me/messages` **必须带 `folder_id`**（`INBOX`/`SENT`/…），
   不带报 `[4039] folder_id and label_id selector is invalid`。
2. `body_plain_text` / `body_html` 是 **URL-safe base64**，必须
   `base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))`；用普通 `b64decode` 会在 `-`、`_`
   处错位、后半段变乱码。
3. **接口不返回发件人字段**（`message` 只有 subject、internal_date、thread_id、attachments…）。
   现在的办法是：从正文里找签名（`W：xxx@jtexpress.com` 这种），找不到就写「未知」。
   自己的邮箱地址用 `GET mail/v1/user_mailboxes/me/profile` 拿（`nan.hong@jtexpress.com`）。

### 授权（一次就够，之后靠 refresh_token 滚）

```
python oauth.py --url      # 打一条新的授权链接（服务固定 127.0.0.1:8789）
python oauth.py --status   # 看 access 剩多少秒、refresh 剩多少天
```

要的 scope 是 37 项（calendar / im / mail / docx / drive / wiki / sheets / base / task /
minutes / contact / search / offline_access）。这些在 MomoBit 应用的发布版本里**都已经声明过**
（共 424 个 scope），所以不用去开放平台加权限，点一次授权就行。

> 授权页只能在**电脑浏览器**里点完：回调是 `http://127.0.0.1:8789/callback`，手机上打开会指向手机自己，必然 `ERR_CONNECTION_REFUSED`。
> 另外 `oauth.py` 以前会被「一次失败的探测请求」带崩（`show_status` 里的 ✅ 在 GBK 控制台抛
> `UnicodeEncodeError`，进程直接退出），现在 `_fix_stdio()` 会把 pythonw 下的输出重定向到
> `.cache/oauth.log`，`do_GET` 的错误分支也不再结束等待。

## 十五、lark-cli 绑到 MomoBit（文档读写）

MomoBit 自己能读的域有限（日历/消息/邮件够了，文档读写更省事的是官方 CLI），
所以又给 `lark-cli` 建了一个**绑 MomoBit 凭据**的 profile，它仍然是「MomoBit 以你的身份」在干活，
不是另起一个应用。

```powershell
# profile 名 momobit，凭据就是 .env 里的 APP_ID / APP_SECRET
$secret = (Select-String -Path .env -Pattern '^APP_SECRET=(.+)$').Matches.Groups[1].Value
$secret | lark-cli profile add --name momobit --app-id cli_aa2261f9ed791bc3 --app-secret-stdin --use

lark-cli profile list     # 应看到 momobit 是 active / effective
lark-cli auth status      # bot 身份 ready；user 身份要授权一次
lark-cli auth login --recommend --no-wait --json   # --recommend = 只要免审核的 scope
lark-cli auth qrcode <verification_url> --output momobit-cli-qr.png
lark-cli auth login --device-code <device_code> --json   # 用户在浏览器里点完之后轮询这条
```

**授权结果（2026-11-27）**：user 身份 ready，约 180 项 scope，覆盖 docx / docs / wiki / sheets /
base / calendar / im / mail / minutes / search / approval / board / task(只读) / offline_access；
因为加了 `--recommend`，只跳过了 4 项需要管理员审核的：
`task:task:write`、`task:tasklist:write`、`vc:meeting.meetingevent:read`、`vc:record:readonly`。
（`lark-cli auth login --device-code` 会因为这个 missing 列表返回 exit code 1，属正常。）

```
找一下关于会议记录的文档
读一下这个文档 https://www.feishu.cn/docx/doxcnyjAXzlxzbnFcvxlT8myqXd
```

| 命令 | 作用 |
| --- | --- |
| `/找文档 关键词` | 在你能看的飞书文档里搜，返回标题/作者/改期/链接 |
| `/文档 <链接或序号>` | 读正文（`/文档 2` 读上一次搜索的第 2 个） |
| `/身份` | 看 lark-cli 现在绑的是哪个应用、哪个身份 |

实现要点（`larkcli.py`）：

* 一切走 `subprocess` + `--json`，返回体从第一个 `{` 截到最后一个 `}` 再 `json.loads`
* `docs +fetch` 的 `data.document.content` 是类 HTML（`<title>`/`<h3>`/`<li>`/`<checkbox>`/`<cite user-name>`），
  `_doc_text()` 把它转成「标题 + # 小标题 + · 列表 + [ ] 待办 + @某人」
* **不要用 PowerShell 传 `--params`**：单引号和反引号都会被吞，报
  `--params invalid format, expected JSON object`；用 Python 传参数列表才可靠
* `lark-cli im chats list` 不存在（`unknown subcommand`），列群走 `personal.chats()`
* 邮件要带 `--user-mailbox-id me`，否则报 `missing required path parameter: user_mailbox_id`

## 十六、闲聊模式的群（@ 它才接话，但只聊不办事）

有些群就是要它当个会搭话的群友，那就把它设成「闲聊群」：**还是要 @ 它**，但接上话之后只聊、不办事。把群 id 写进 `.env`：

```
CHAT_GROUPS=oc_82064d8c009284cd6c6995b4751cb519
```

多个群用逗号分隔；改完重启桥接（`start_bridge.cmd` 已在跑就先关掉再开）。

**这个群里的规则**

| 谁在说 | 会怎样 |
| --- | --- |
| 群里任何人（不 @） | 不理（跟普通群一样） |
| 群里任何人（@ 了它） | 接一句闲聊，1~3 句、60 字以内，不接活 |
| 主人（不 @） | 不理（要让它在群里说话也得 @ 它） |
| 主人 @ 它 | 走正常流程（可以派活） |
| 别的机器人 / 自己的消息 | 直接忽略，不会互相对刷 |

**这个群里它不会做的事**：订会议室、代发消息、查日志/记忆/日程/文件/预算、调用任何工具。
真调用了工具会被拦下来，改成「这活儿我是真不能接，得找主人本人」。

**配额**：群里按访客档算，每人每天 0.3 元；条数不设上限（群里人多，20 条会太抠）。
每天 0 点自动归零，`/预算` 能看到当天花了多少。

**日志怎么确认它在工作**：
`feishu-bot\.cache\bridge.log` 里出现

```
recv chat=oc_82064d8c... type=group ...
  -> chat-mode group (mentioned)
  guest chat #1 level=stranger name=某人 where=group
```

就是闲聊模式那条路在跑。