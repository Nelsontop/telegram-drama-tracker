# 按集自动补源计划（2026-10-29）

Lead 侧规划/契约。实现与验证由子 agent 执行。用户确认：**按集自动补源**（主订阅源不变，
缺集时自动用其他已配置源补这一集；已入库的 4K 不受影响，后续仍用主源追 4K）。

## 1. 目标

当主订阅源的某一集因附件不可用/重试耗尽被退休时，系统自动：
1. 为主源之外的已配置源创建**备用订阅**（同一部剧，`kind='fallback'`），只针对目标集；
2. 由调度器对备用源做受控回补（沿用初始回补，最多 100 页，只发现不建任务，扫完批量建）；
3. 找到目标集的候选后建任务；任务下载/归档用备用源候选，主订阅源保持不变；
4. 目标集已有任务或媒体后，备用订阅自动停用，避免长期扫描。

V1 触发条件：任务因 `attachment_unavailable` / 重试 3 次被退休时触发。
（V2 可扩展为“主源回补到底仍无候选的已播缺集”，本次不做。）

## 2. 数据模型

迁移 `server/src/db/migrations/015_episode_fallback.sql`：

```sql
ALTER TABLE subscriptions ADD COLUMN kind TEXT NOT NULL DEFAULT 'primary';
ALTER TABLE subscriptions ADD COLUMN fallback_episodes_json TEXT NOT NULL DEFAULT '[]';
CREATE INDEX IF NOT EXISTS idx_subscriptions_kind ON subscriptions (kind, drama_id);
```

- 存量行 `kind='primary'`。
- 备用订阅复用现有 `subscriptions` 表（`UNIQUE(drama_id, source_id)` 已允许一源一行）。
- `fallback_episodes_json` 形如 `[{"season":1,"episode":2}]`。

## 3. 主/备查找

- `catalog.getSubscriptionRowByDrama`、`scheduler.findSubscriptionByDrama`、
  `getSubscriptionForDrama` 必须只返回 `kind='primary'`（旧行用默认值）。
- `saveSubscription` 只更新主订阅。
- `listDramas`/home summary 的 `missing_json` 汇总：备用订阅写 `missing_json='[]'`，
  不参与覆盖率/首页缺集统计（避免双计）。
- `queryDownloadableEpisodes` 仍 join 该剧所有订阅，备用候选计入“可补”。

## 4. 触发与创建

在 `retireExhaustedTask`（scheduler.ts）成功退休任务后：

- 仅 TV、有 episode 行；查询主订阅与所有 `sources`。
- 排除：主订阅源、以及刚失败的订阅/候选的源（避免同一坏源再次尝试）。
- 对剩余每个备用源（最多 2 个，按 source id 升序；可 env 调整）：
  - 若该剧该源已有订阅行：`kind='fallback'`，`enabled=1`，
    `fallback_episodes_json` 合并目标集，更新规则；
  - 否则插入 `kind='fallback'`、`enabled=1`、`missing_json='[]'`、规则复制主订阅。
  - 不需要手工建游标：调度器首次扫描时 `ensureSubscriptionCursor` 会创建，
    `initial_catchup_remaining=100`。
- 记录事件：`任务 #X 退休，已自动开启备用源补集：来源 A/B，目标 S01E02`。

## 5. 调度器行为

- `computeMissingEpisodes(subscription, ...)`：当 `kind='fallback'` 时，只考虑
  `fallback_episodes_json` 中的集；其余逻辑（aired boundary、媒体、live task、
  候选匹配）不变。
- `runSubscription`：备用订阅的 `missing_json` 写 `'[]'`；覆盖率事件可写但标注 fallback。
- 初始回补（100 页、5 页/tick、2s）对备用订阅同样生效；扫完批量建目标集任务。
- 备用订阅建出任务或发现媒体后：若所有目标集都已有 media 或 live task，
  将备用订阅 `enabled=0`、`fallback_episodes_json='[]'`，记录事件并停止扫描。
- 备用任务再次失败/退休：`ensureFallbackSubscriptions` 排除该源，继续尝试下一个源；
  所有源都失败后不再创建，事件记录“无可用的备用源”。

## 6. UI/QQ

- 主订阅展示不变；备用订阅不出现在详情页“订阅规则”里（只查 primary）。
- 任务中心会显示备用源建出的任务；事件注明备用源。
- 覆盖率 `downloadableMissingCount` 会包含备用候选（join 所有订阅），符合“可补”。
- 详情页候选列表当前只查主订阅；V1 不要求显示备用候选（后续可扩展）。

## 7. 测试

- 主任务退休 → 为其他源创建 fallback 订阅（目标集正确、主订阅 source 不变）。
- fallback 源回补找到目标集 → 建任务，任务 candidate 的 source_id 为备用源；
  主源不变；目标集有任务/媒体后 fallback 自动停用。
- fallback 任务再退休 → 尝试下一个源；所有源失败后不再创建；无死循环。
- `kind='fallback'` 的 `missing_json='[]'`，首页/列表缺集不双计。
- `getSubscriptionRowByDrama`/`findSubscriptionByDrama` 仍返回 primary；
  手动下载/QQ 路径不受影响。
- 全量 `npm test` 与基线相比零新增失败。

## 8. 验收

```bash
node --test --test-concurrency=1 server/test/<new>.test.ts server/test/05-schedule.test.ts server/test/32-missing-episode-governance.test.ts server/test/39-task-retirement.test.ts
npx tsc -p tsconfig.json --noEmit
npm test
```

证据：`artifacts/e2e/episode-fallback/<runId>/`；
独立验收：`artifacts/lead-acceptance/<runId>/`。

## 9. 状态

| 项 | 状态 |
|---|---|
| 契约确认 | 已确认（按集自动补源） |
| 实现 | 已验收（含主/备换源冲突修复） |
| 独立验收 | 已验收（ACCEPT WITH CAVEATS） |
| 线上部署 | 待重启部署（迁移 015 尚未应用） |

验收记录：`artifacts/lead-acceptance/20261029T065619Z/report.md`
（定向 34/28/6，6 个均为既有基线失败；tsc exit 0；全量 416/359/57，零新增失败）。
