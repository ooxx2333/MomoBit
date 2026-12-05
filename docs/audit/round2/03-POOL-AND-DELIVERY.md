# 第二轮审查 · 03 池子与投递账本的真实行为

## content-pool.json

**结构**（`tools/lib/pool.mjs`）：

```json
{ "version": 1,
  "items": {
    "BV1XXXXXXXXX": {
      "bvid": "BV1XXXXXXXXX", "tier": "fish|tasty|treasure",
      "score": 0, "title": "", "up": "", "mid": "",
      "reason": "", "note": "",
      "addedAt": 0, "updatedAt": 0, "pushedAt": null
    }
  } }
```

- key 是**大写 BV**（`upsert` 里 `toUpperCase()`），所以 `pool list` 传入小写也能命中。
- `tier` 只有三个值；`pushedAt` 为 `null` 表示「还没推给主人」。

**CLI**（`tools/commands/pool.mjs`）：

```
pool add <BV> --tier fish|tasty|treasure [--score 0-20] [--title …] [--up …] [--mid …] [--reason …] [--note …]
pool list [--tier …] [--json]
pool move <BV> --to <tier>
pool push <BV>          # 标记已推（写 pushedAt）
pool prune [--json]     # 普通鱼 7 天清、优质鱼 3 天没推降级
pool stats [--json]
```

**实测现状（本机）**：47 条，三级都有（treasure 例 `BV1XTK2ZGEL3` 16 分），**`pushedAt` 非空 0 条**。

### 三个缺口

1. **宝藏鱼不会真的越级推**：`pool push` 只有提示词里让模型自己调，`scheduler.js` 从不读池子，`pushedAt` 永远是 null → 池子目前只是「模型自己记的笔记本」。
2. **自动入池没有分数**：`debrief.mjs` 的自动入池写的是 `score: null`、`note: '自动入池（未评分）'`，所以 `tasty/treasure` 的分类完全依赖模型另外手写 `pool add --score`，而它经常不写。
3. **池子与投递账本互不相认**：投递账本按 `requestId` 去重，池子按 BV 去重；同一视频既可能被推两次（不同轮），也可能入了宝藏池却从没进过投递。

## whale-delivery.json（投递账本）

**结构**（`lib/delivery-state.js`，`schema: 1`）：

```json
{ "schema": 1, "records": [
  { "requestId": "bili-whale-wake:2026-12-05|17:10–17:20:1796462206463:wake",
    "attempt": "<uuid>", "sessionId": "<uuid>", "sessionRole": "...", "channel": "wake|comment|dm",
    "status": "dispatching|unconfirmed|accepted|failed",
    "taskKind": "...", "startedAt": 0, "updatedAt": 0,
    "retained": false, "noticeClaimedAt": 0 }
] }
```

- **去重键是 `requestId`**：唤醒是 `bili-whale-wake:<日期>|<窗口>:<触发毫秒>:wake`，监听类是 `bili-whale-listen-<sha>`，评论投递是 `bili-whale-comment-<sha>`。重复触发同一个 requestId 不会产生第二条记录。
- **保留策略**：`dispatching` / `unconfirmed` 永久保留；普通记录按 `updatedAt` 只留最近 256 条；总数超 768 直接报错「未确认投递记录过多，请核查宿主会话；本轮不再投递」。
- **写入是原子的**：临时文件 + `rename`，权限 0600。
- **`deliveryStatus()`** 给调度器判断「最近连续失败」和「未确认数」。

**实测现状**：44 条记录，**全部 `accepted`**，分布 `wake 32 / comment 12`，没有 `failed` 也没有 `unconfirmed`。

### 结论

- 账本能证明「同一 requestId 不重复投递」，但**它只管到「把 prompt 交给会话」这一步**。之后会话里发生了什么（有没有真的发评论、有没有失败）由 life 账本记，两个账本没有 join 键（只有 requestId 勉强能对）。
- 它**没有队列**：`taskKind` 只是标签，失败不会重试，宝藏鱼/周报这类「必须送达」的任务没有落点——这正是你说的「投递依赖 Conversation prompt，失败可能丢失」。

## 给 Task Scheduler 的落点

- 新增 `tasks` 表/文件（`~/.dsh/whale-tasks.json` 或 life 里新建 `tasks` 域），字段：`id / type / priority / payload / status(pending|running|done|failed) / attempts / lastError / createdAt / updatedAt / dedupeKey`。
- 池子推宝藏时只写任务（`type=treasure_delivery, dedupeKey=BV`），由 Dispatcher 在下一个唤醒窗口消费并 `pool push` 标记；投递账本记录 `taskId`，形成闭环。
- 周报改成 `type=weekly_report, dedupeKey=YYYY-Www`，到期由 Dispatcher 生成，不再靠「唤醒时判断一下」。
