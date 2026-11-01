# 电影以「有可用媒体」判完结

电影是单资源，没有集数与播出边界；沿用电视剧的「已观测集数 ≥ 总集数」规则会让电影永远停在「追更中」。现在改为：`media_type='movie'` 且存在可用归档媒体（`media_files.verify_state <> 'missing'`）即 `status='completed'`，入库成功后立即落库，详情读路径同时派生。

## Consequences

- 电影不自动回退：媒体文件丢失或手动删除不会把已完结改回追更中；`paused/dropped/planned` 不被改写。
- 完结判定与覆盖率、QQ 统计、崩溃对账统一使用 `verify_state <> 'missing'`；`missing` 行不算入库。
- 存量由迁移 022 静默回填（不改 `updated_at`、不写事件），之后由 `syncAiredCompletion` 负责审计。
- `reconcile`/`import` 绕过归档链路直接写 `media_files` 时不会立即同步，这类电影要等下一次扫描或重算；详情页因读路径派生不会显示错状态。
- 追剧库按类型分开浏览（`?type=all|tv|movie`）是客户端筛选，不改变 `GET /api/dramas` 契约；数据量增长到需要分页时，这个筛选要迁回服务端。
