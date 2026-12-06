# 进度读口径显式化，集格暂不接 ADR-0007

ADR-0007 把 `verify_state <> 'missing'` 定为全链唯一的可用性规则，并要求「这个 unit 是否已经拥有了」只走 `units.alreadyHave()`。2026-12 的收深把「这部剧到哪儿了」收进 `services/drama-progress.ts`、把「一集显示成什么」收进 `web/src/drama-grid.ts`，两者都碰到了同一道岔口：**旧的读口径把 `missing` 行算作「有」**，而 ADR-0007 说它不算。这一轮不改变任何用户可见的数字，只把口径变成显式参数，并把接线所需的缺口记录下来。

现在明确两条：

1. **读口径由调用点显式选择**。`progressOf(dramaIds, { availability })` 的默认值是 `'usable'`（ADR-0007 的正确答案）；唯一显式传 `'all'` 的是列表卡片（`catalog.listDramas`），因为它的历史口径把 `missing` 行也算进 `have` / `latest`。`routes/home.ts` 取默认，但它只消费 `missing`（来自 `subscription_missing` 缓存，两种口径同值）。
2. **集格暂不接 ADR-0007**。`drama-grid` 的 `hasUsableMedia()` 已实现并有用例，但页面仍走 wire 口径（`hasMedia` / `mediaFileId` / `mediaFiles`）：`GET /api/dramas/:id` 的 episodes **不携带 `verifyState`**，web 侧没有事实可依。要接线必须先在服务端补字段（或让 `alreadyHave()` 的结论进 wire），那是对外契约变更，另开切片。

## Consequences

- 「列表页的 `have` 为什么比详情页大」有了答案：一个走 `all`、一个走 `usable`，不是漂移。改列表口径是一次产品决定，改动点是 `catalog.ts` 里那一行显式参数，不需要动 module。
- `availability: 'usable'` **不等于** `coverage.have`：前者是「有至少一条可用媒体行的集」，后者是「整期完整」的集；split 期时会不同。这条已写在模块注释里，避免下一个调用方混用。
- 集格要接 ADR-0007 时，验收标准是：服务端 wire 出现可用性事实，`drama-grid` 只改一个判定函数，页面渲染随之变化，并有用例钉住「`missing` 行不算已入库」的单元格文案。
- `progressOf` 的 `all` 分支保留是**过渡态**：一旦列表卡片的计数改口径，`availability: 'all'` 应删除，`DramaProgress` 也不必再带两套语义。
