# 长期兴趣学习（interest）

> 2026-12-05 加。目标：让桃桃**跨重启**记住主人的口味，推荐越来越准，而不是每天从零开始。
> 设计原则：不编造、不猜、不因为一次点赞就翻盘；明确表达的偏好优先于模型推测。

## 1. 反馈入口

| 主人怎么表达 | 她执行 | 权重增量 |
| --- | --- | --- |
| 👍 喜欢 | `interest feedback <BV> --like` | 主题 +1.0 |
| ⭐ 宝藏 | `interest feedback <BV> --treasure` | 主题 +2.0 |
| 👎 不喜欢 | `interest feedback <BV> --dislike` | 主题 −1.2 |
| 🙈 不感兴趣 | `interest feedback <BV> --skip` | 主题 −1.5 |
| ❤️ 喜欢这个 UP | `interest like-up <mid> --name <昵称>` | UP +0.8 |

最简单的交互：主人在 B站私信里发「`👍 BV1xx`」这种一行字，她跑
`interest from-dm --text "原文"` 就能解析（认得 BV 号、UP mid、以及后面的备注）。

## 2. 数据结构

`<HOME>/.bili-ai/interest-profile.json`

```json
{
  "version": 1,
  "events": [{ "ts": 1796400000000, "bvid": "BV1xx", "signal": "like",
               "topic": "萌宠", "mid": "101562", "up": "棂",
               "title": "猫咪日常", "note": "主人原话" }],
  "topics": { "萌宠": { "score": 1.0, "lastAt": 1796400000000 } },
  "ups":    { "101562": { "name": "棂", "score": 0.8, "lastAt": 0, "good": 1, "bad": 0 } },
  "weekly": [{ "week": "2026-W50", "at": 1796400000000, "file": "…/2026-W50.md" }]
}
```

- `events` 是原始反馈（永不丢），`topics`/`ups` 是它的**衰减汇总**。
- 衰减：`有效权重 = score × 0.5^(天数/30)`。所以一次 👍 一个月后只剩一半，持续喜欢才会累积。
- 「其他」是认不出主题时的兜底桶，**不参与加减分**（否则一条 👎 会连坐所有视频）。

## 3. 主题识别

优先看 `config.preferences.like` 里的字面命中，再按内置近义词（`SYNONYMS`）扩展：
「猫咪/狗子/宠物」→ 萌宠，「绝区零/ZZZ」→ 绝区零，「实况/攻略/解说」→ 游戏实况……
认不出就是「其他」。这也是为什么「长期画像」记的不只是标签：`topicOf()` 把**标题特征**折算成主题，主题权重再反哺排序。

## 4. 怎么影响推荐

`feed` 的 `scoreOf` 在原来的「弹幕密度×3 + 关键词命中×4 + 偏好 boost」之上，加一项：

```
interestBoost = clamp(主题权重 × 2 + UP 权重 × 3, −6, +8)
```

- 喜欢某个主题 → 同类视频整体上浮；不喜欢 → 下沉。
- 喜欢某个 UP → 他的新作优先级更高（但不会因为一条好片就把该 UP 全部作品抬上来：UP 权重只和「主人对这个 UP 的反馈」有关）。
- 阈值：`clamp` 保证任何单一反馈都不会压过内容本身的质量信号。

## 5. 每周总结

- 生物钟每轮检查：距上次周报 > 6.5 天就提醒她「今天跑一次 `interest weekly --save`」。
- 周报内容只汇总数据，不编故事：反馈计数、被肯定/被否定的内容、主题计数、下周建议（按数据推导）。
- 落盘：`<HOME>/.bili-ai/weekly/YYYY-Www.md`，索引写回 `interest-profile.json.weekly`。
- 她只需要在私信里说一句结论，不必发长报告。

## 6. 命令

```bash
node tools/bili.mjs interest feedback <BV> --like|--dislike|--treasure|--skip \
     [--topic 萌宠] [--up <mid> --up-name <昵称>] [--note 原话] [--title 标题]
node tools/bili.mjs interest like-up <mid> --name <昵称>
node tools/bili.mjs interest from-dm --text "👍 BV1xx 真的很顶"
node tools/bili.mjs interest profile [--json]
node tools/bili.mjs interest weekly [--save] [--json]
node tools/bili.mjs interest reset --yes
```

在会话里对应工具调用：`bili {"command":"interest","args":["profile"]}`。

## 7. 和其它机制的关系

- **life**（`life-runtime`）：记「她经历了什么」（看过、评论过、pending 发送）。兴趣画像记「主人对什么有反应」。两者分开，避免自我经历被偏好标签污染。
- **pool**（三级鱼池）：兴趣影响**挑什么**，池子影响**什么时候推**。宝藏鱼仍然可以越过普通节奏单独私信。
- **ups**（UP 名单）：`interest ups` 是「主人对 UP 的反馈」，`up-pool` 是「她收藏的候选名单」，两者互补。

## 8. 验收记录（2026-12-05）

- `feedback` ✅ 三种信号写入、`profile` 读出主题/UP 权重。
- 近义词匹配 ✅ 「猫咪日常 vlog」→ 萌宠（+2.0 boost）；「某新闻」→ 0。
- `weekly --save` ✅ 生成 `C:\Users\123\.bili-ai\weekly\2026-W50.md`。
- `from-dm` ✅ 从「⭐ BV1TEST000001 这个真的顶」解析出 treasure。
- `feed` 接入 ✅ 新 scoreOf 下候选正常产出（82 条池子 → 40 条去重后 → 出 2 条）。
