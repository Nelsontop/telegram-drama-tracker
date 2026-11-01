# 体积下限询问 + 临时豁免计划（2026-10-30）

Lead 侧规划/契约。实现与验证由子 agent 在独立 worktree 执行。

## 1. 目标

QQ「我想看 X」发现阶段，如果**只有**因为文件体积小于 `minDownloadSizeMb` 被过滤的匹配
（其余规则都通过），机器人不再直接回“没找到”，而是：

> 《X》找到了 N 集，但每集约 A–B MB，低于当前 600MB 下载下限。
> 接受这些小文件并开始下载吗？回复「接受」或「取消」。

- 接受：创建剧/订阅，给该订阅**临时**打开体积豁免（`allow_small_files=1`），
  初始回补扫完并一次性建任务后自动恢复为 0；不修改全局设置。
- 取消：无副作用，不建剧/订阅。
- 同时补上该频道的**裸数字集号**约定：`《#剧名 46》` / `46.mp4` → 第 46 集
  （标题命中时才接受，1–999）。

## 2. 数据模型

迁移 `016_size_floor_accept.sql`：

```sql
ALTER TABLE subscriptions ADD COLUMN allow_small_files INTEGER NOT NULL DEFAULT 0;
```

- 存量订阅 0；`saveSubscription` 支持 `allowSmallFiles?: boolean`（update 时 undefined 保留原值）。
- `buildMatchContext` / `pickBestCandidate` / 手动下载的体积检查：该订阅为 1 时 min=0。
- `SubscriptionDTO` 暴露 `allowSmallFiles`（web 类型可选，暂不做 UI 开关）。

## 3. 匹配器

- `MatchDecision` 增加 `blockedBy?: 'size'`；体积下限命中时设置。
- `parseEpisode` 增加：
  - 文件名 `^(\d{1,3})\.(mp4|mkv|webm|avi|mov)$` → 集号；
  - 文本 `《\s*#?[^》\n]{1,40}?\s+(\d{1,3})\s*》` → 集号（如 `《#破冰行动 46》`）；
  - 保留现有 `第N集/N集/EPn/SxxEyy/2x3` 优先。
- 画质：接受小文件的订阅创建时 `quality_pref=null`，未标注画质按可接受处理（不再 needs_review）。

## 4. 发现聚合（qq/bind.ts）

- `ScannedSource` / `BindCandidate` / `BindResult` 增加 `sizeBlocked`：
  `{ season, episode, quality, sizeBytes, fileName }[]`，去重。
- `collectMatches` 在 `decision.blockedBy==='size'` 时收集（title/include 已通过）。
- 体积下限用全局 `minDownloadSizeBytes()`（此时还没有订阅）。

## 5. QQ 流程

- `startWatchForNewTitle`：若没有 matched 候选但 `bind.sizeBlocked` 非空：
  - 选择 sizeBlocked 集数最多的来源；
  - 把当前 watch 命令置 `state='awaiting_size_accept'`，`args_json` 存
    `{kind:'size_accept', title, sourceId, sourceTitle, sizeFloorBytes, episodes:[...]}`；
  - 回复询问文案；**不创建剧/订阅**。
- 消息入口在正常解析/LLM 之前拦截待接受命令：
  - 文本匹配 `接受|同意|可以|行|好|要|下载|开始` → 接受；
  - `取消|不要|算了|不了|拒绝` → 取消；
  - 其他文本继续正常流程，待接受命令保留（超时 30 分钟视为过期）。
- 接受：
  1. 创建剧（`createDramaForTitle`），有界等待元数据（total/media_type）；
  2. `saveSubscription`：sourceId=待选来源，include=[title,...aliases]，exclude=[]，
     qualityPref=null，startEpisode=1，enabled=true，`allowSmallFiles=true`；
  3. 触发立即扫描/初始回补（新订阅首个扫描会种 `initial_catchup_remaining=100`）；
  4. 回复「好的，已接受小文件，正在为你回补/下载《X》…」；
  5. 原 watch 命令 state=done，记录新 drama/subscription。
- 取消：原命令 state=done/declined，回复「好的，不下载了」，无副作用。

## 6. 临时豁免生命周期

- 初始回补进行中：`allow_small_files=1`，matcher/pickBestCandidate 使用 min=0；
- 回补完成 tick（remaining=0 / backfill_done / 100 页上限）一次性建完任务后：
  `allow_small_files=0`，后续扫描恢复全局体积下限。
- 已建任务/已下载媒体不受影响；以后同剧新小文件需要再次「想看」触发询问（V2 可扩展
  到存量订阅扫描时主动询问）。

## 7. 测试

- 裸数字：`《#破冰行动 46》`+`46.mp4`（标题命中）→ ep46；`2019.mp4` 不误判。
- 小文件 + 600MB 下限 → `blockedBy='size'`，bind 收集 sizeBlocked，QQ 回询问文案，不建剧。
- 接受 → 建剧/订阅（allow_small_files=1、qualityPref=null），扫描建任务；回补完成后
  allow_small_files 回 0。
- 取消 → 无剧/订阅/任务。
- `buildMatchContext`/`pickBestCandidate` 尊重 flag。
- 全量 `npm test` 与基线零新增失败。

## 8. 交付

- 在独立 git worktree 实现并提交（不动主工作区 `refactor/json-to-tables`）。
- 证据：`artifacts/e2e/size-floor-accept/<runId>/`；独立验收后合并/部署由用户确认。

## 9. 状态（2026-10-30）

| 项 | 状态 |
|---|---|
| 契约确认 | 已确认（体积询问 + 临时豁免） |
| 实现 | 已验收（worktree `6274481` + `8d8f858` + `204ab96`） |
| 深历史 seed | 已验收（95 条破冰帖不依赖 100 页窗口） |
| accept/decline 语义 | 已修复并复验（拒绝优先、接受精确匹配） |
| 独立验收 | 已验收（ACCEPT WITH CAVEATS，477/477） |
| 线上部署 | 待集成（主工作区仍被另一会话的 refactor 占用；迁移 016 未应用） |

验收记录：`artifacts/lead-acceptance/20261030T061225Z/report.md`
