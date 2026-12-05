# 「想看」的机器人兜底是 ADR-0004 的唯一例外

ADR-0004 规定 `想看 X` 先扫描再落库，0 命中就只回「没找到」，不建剧/订阅/任务；原因是 LLM 把闲聊误判成追剧会污染数据。用户现在要求：频道里都没有时，再用 `@Youxiu_bot` 索引查一次，查得到就自动建剧并开始下载。

ADR-0004 **继续成立**，本 ADR 只登记一个窄口子：

> 仅当 `executeWatchPlan` 走到 `no_match` / `no_sources` 两个零命中分支，
> 且机器人在第 1 页给出**确定性匹配**时，才允许建剧/候选/下载任务。

## 触发条件（全部满足才落库）

1. 只来自 `no_match` / `no_sources` 且该计划 `allowBotFallback: true`（只有用户原话
   `想看 X` 的主计划会置真）：`subscribe` / `resume` / `ask_size` / `选 N` / 选源 /
   已有剧 continue / 尺寸确认 / 其它指令都不走兜底；每个 watch 命令最多触发一次。
2. `settings.qqWatchBotFallbackEnabled !== false`（默认开）。
3. 只读机器人第 1 页结果（不翻页：翻页在机器人里是原地编辑同一条消息，成本高、
   收益低，且会拖长群里的等待）。
4. 标题归一化后（NFKC、小写、去空白/标点/`#`、剥掉尾部「第N集/EPn/年份」）
   满足**两条同时成立**才算命中：
   - 一方包含另一方，且 `min(len)/max(len) ≥ 0.5`；
   - 较短一方长度 `≥ 4` 字。

   命中多个不同标题 = 歧义，不猜。

## 阈值为什么是「0.5 + 短边 ≥4 字」

只靠一条比值会掉进两个坑之一：

- 比值太严会漏掉真实命中：真实探针里查询 `白色黑手党时代`（7 字）返回的条目标题是
  `Doctor X：白色黑手党时代`（归一化 14 字），7/14 = 0.5。这是旗舰场景，必须命中，
  所以下限取 0.5。
- 比值太松会让短词误命中：`白色`、`复仇` 这类两字短词几乎能被任何同题材标题包含；
  即使比值达标（`黑手党` 3 字 vs `黑手党时代` 5 字 = 0.6），3 字也不足以确认是同一部剧，
  所以再加「短边 ≥4 字」。

边界被测试钉住：`7/14` 命中、`4/8 = 0.5` 且 4 字命中、`2/9` 不命中、`3/5` 因短边不足不命中。
需要调整时改的是两个常量（`BOT_FALLBACK_LENGTH_RATIO` /
`BOT_FALLBACK_MIN_MATCH_LENGTH`），不是散落的判断。

## 触发闸门（G1）

`no_match` / `no_sources` 计划带 `allowBotFallback`：**只有**用户原话 `想看 X` 的主计划
（`workflow.startWatchForNewTitle`）传 `true`；`选 N`、选源、已有剧 continue 传 `false`，
`runBotFallback` 以此为第一判据（第二判据才是设置开关）。所以「选 N 落到零命中」与
「已有剧再想看」都保持改造前的回复与零写入，即使它们走的是同一对分支。

## 失败一律不落库

搜索、解析、确定性匹配、`/start` 取资源、机器人订阅门槛，全部发生在
`importBotResource` 之前；这些阶段的任何一种结论都不写 `dramas` /
`subscriptions` / `candidates` / `download_tasks`：

| 结论 | 触发 | 群里看到 |
| --- | --- | --- |
| `no_result` | 0 条命中 / 机器人 0 条可解析结果 | 原「频道没找到」+「机器人里也没找到《X》。」 |
| `ambiguous` | 多个不同标题都过阈值 | 「机器人里有多个相近结果（A / B / C），请回复更完整的片名。」 |
| `subscription_required` | 机器人要求先订阅它的频道 | 「机器人能搜到，但需要先在 Telegram 订阅它要求的两个频道。」 |
| `not_connected` | Telegram 会话未就绪 | 「Telegram 未连接，暂时无法用机器人兜底。」 |
| `cooldown` | 同群同片 60s 内重复触发（还没问机器人） | 原「频道没找到」+「刚查过《X》，请稍后再试。」 |
| `busy` | 适配器页面被扫描/下载占用 | 「当前有下载/扫描在跑，稍后再试。」 |
| `failed` | 其它错误 | 「机器人查询失败，稍后再试。」 |

`bot_no_result`（机器人回复里没有可解析片单）**明确**按 `no_result` 处理，而不是
§1.6 的「其它 → failed」：产品语义是「机器人里也没有这部片」，不是查询故障；映射成
failed 会让 PRD 的「频道和机器人都没找到」永远无法成立。其余非白名单错误码
（`reauth_required` / `network` / `web_changed` / `bot_disabled` …）仍归 `failed`。
内部错误 message 只进 `events`，且先抹掉 token 形状的长串；群里的文案是固定句子，
永不带错误码、URL 或 token。

## 冷却与幂等

- 冷却：进程内 `<groupOpenId>:<归一化片名>` → 时间戳，60s 内重复触发直接
  `cooldown`（文案「刚查过《X》，请稍后再试。」，与适配器忙的 `busy` 分开），
  不碰适配器（一次查询就是一条真实消息）。失败也计一次冷却，避免连打。
- 幂等：任务只经 `queueUnit(mode:'manual', candidateId)`；重复触发时
  `importBotResource` 命中同一候选、`queueUnit` 命中同一 idempotency key，结果
  `duplicate: true`，不会建第二个任务。命令侧用 `taskIds:[taskId]` 记账。

## Consequences

- `dramas` / `subscriptions` / `candidates` 的三条 ADR-0004 断言不变：零命中 + 无
  确定性匹配仍然零写入。
- 机器人资源导入后若 `queueUnit` 拒绝（已入库 / 低于体积下限 / 竞态），剧与候选
  已经存在但任务不建：群里只看到「查询失败，稍后再试」。导入是确定性匹配的产物，
  不做回滚（回滚会删掉用户可能正需要的剧），这是接受的代价。
- `GET /api/settings` 会自然带出 `qqWatchBotFallbackEnabled`（settings 全量返回），
  但本轮没有 `PUT` 字段：设置页切片再加写入入口。
- 机器人查询开关（`botQueryEnabled`）关闭时兜底同样失败，不改 ADR-0004 语义。
- **G2（有意为之）**：频道侧只要最终是 0 命中就会兜底，包括「部分频道扫描失败」的情况——
  某个频道暂时打不开时仍给机器人一次机会。群里回复先说明哪些频道打不开，再给机器人结论。
- **G4（接受）**：兜底模块自身抛异常时只降级成群可见的 `failed` 文案，不写 `events`
  （`runBotFallback` 的 catch）；真正的内部错误才在 `bot-fallback.ts` 内记事件。
- **G6（接受）**：本切片的验证到 mock QQ 传输层为止（`QQ 入口` 用例断言最终回复文本与
  命令记账）；真实 QQ 群发消息、真实 Telegram 会话由验证阶段在代理恢复后单独执行。
