# 性能基线 harness

一个命令跑完一次可复现的基线：冷启动、带鉴权的 HTTP 端点延迟、直接对 SQLite 的查询/写吞吐微基准、前端静态资源。输出一份固定 schema 的 JSON，用来和优化后的同一份 JSON 逐字段对比。

```
node tools/perf/bench.mjs --target <项目目录> --out <json路径> [--port 8791] [--db <db文件>]
```

- `--target` 必填：被测 checkout（必须含 `server/src/index.ts` 和 `data/app.db`）。
- `--out` 必填：结果 JSON 路径，目录会自动创建。
- `--port` 可选：省略时在 **8801-8899** 里自动挑一个空闲端口，实际端口记在 `options.port`。
- `--db` 可选：换一份数据源（默认 `<target>/data/app.db`）。**跨 checkout 对比时用它把数据集钉死**，否则两边库里的行数会随时间漂移（实测基线快照 58185 条 candidates、主仓库活库已 58321 条）。
- 脚本自己完成：复制 db 副本 → 造登录态 → spawn 服务 → 等 `/api/health` 200 → 测量 → kill 进程 → 清理临时目录 → 写 JSON。`try/finally` 保证异常时也会 kill + 清理。

## 跑基线（未优化代码）

```bash
cd /vol3/1000/workspace/telegram-drama-tracker

node tools/perf/bench.mjs \
  --target /vol3/1000/workspace/trash/tmp/perf-baseline-20261208 \
  --out artifacts/perf/baseline-$(date -u +%Y%m%dT%H%M%SZ).json \
  --label baseline
```

约 4-8 分钟（本机实测 4.4 分钟；取决于磁盘和机器负载）。中途会起 8 次左右的 Node 进程，全部由脚本自己 kill。

## 跑优化后

同一条命令，把 `--target` 指向优化后的 checkout（主仓库自己就是）：

```bash
# 用 --db 指向基线快照那份 db，保证两边是同一份数据
node tools/perf/bench.mjs \
  --target /vol3/1000/workspace/telegram-drama-tracker \
  --db /vol3/1000/workspace/trash/tmp/perf-baseline-20261208/data/app.db \
  --out artifacts/perf/optimized-$(date -u +%Y%m%dT%H%M%SZ).json \
  --label optimized
```

对比时只比 `groups.*` 里的数值，`harness`/`target`/`load`/`startedAt` 只作为上下文。**两次运行必须在同一台机器、同样空闲的状态下跑**（见"可比性"一节）。

## 结果文件

- `artifacts/perf/baseline-<UTC>.json` —— 当前基准记录（harness 最终版本跑出来的）。
- `artifacts/perf/repeats/` —— 同机器重复跑，用来判断哪些指标可复现；见其中的 README。

## 指标定义

### 0. Schema 预热（每次运行的准备步骤，不计入任何指标）

被测代码如果带新迁移（比如优化分支加索引），直接量"启动到 200"会把建索引算进冷启动。所以脚本先拿一份 db 副本、用**被测代码自己**起一次服务，把副本迁移到最新 schema，再用这份已迁移的文件做后面所有测量的数据源。记录在 `target.schemaWarm`（`schemaBefore`/`schemaAfter`/`appliedMigrations`/`bootMs`），`target.measuredDb` 指向实际测量用的那份文件。`--no-warm-schema` 可以关掉。

### A. 冷启动 `groups.coldStart`

| 字段 | 定义 |
| --- | --- |
| `primerMs` | 丢弃的预热启动。第一次 spawn 会额外付冷页缓存/冷模块缓存的代价（本机冷读约 0.8 MB/s，能差 10 倍），不预热就没法比较。**不计入统计**。 |
| `runs[].readyMs` | `spawn(node server/src/index.ts)` → `/api/health` 第一次返回 200 的毫秒数。每轮全新 `data` 目录 + 全新 db 副本。 |
| `medianMs` / `readyMs.p50` | `--cold-rounds`（默认 5）轮的中位数。 |
| `variance.high` | 轮间 p50 极差 >1.2x（且数值 >1ms）或轮间 p95 极差 >3x 时为 true。`cv` 只作参考：共享磁盘上一次停顿就能把 CV 拉到 1.0，而 p50 仍然稳定。对比时以 `p50` 为准，`p95` 只在这个共享机器上做数量级参考。 |

每轮的 data 目录是 `<target>/data/.perf-bench/<runId>/cold-N/`，里面有全新的 `app.db` 副本、`session-secret.key` 和指向 scratch 的 `media/`、`downloads/`。跑完删除。

### B. HTTP 端点 `groups.http`

- 服务只起一次（`groups.http` 与 A 用的是同一个端口，串行执行）。
- 每个端点：预热 `--warmup`（默认 5）次，再采 `--samples`（默认 30）次；共 `--rounds`（默认 3）轮 → 默认 90 个样本。
- 采样顺序是 round-major：每轮把所有端点各打一遍再进下一轮。这台机器是共享的，别的租户来一次 2 秒停顿，round-major 会把它摊到所有端点上（p50 基本不动），而不是把某个端点的一整轮打爆。
- 顶层 `p50/p95/max/mean` 基于**全部样本**算；`rounds[]` 记录每轮自己的 p50/p95/max；`variance` 是轮间 p50 极差和全体样本变异系数。
- 请求头 `accept-encoding: br`（浏览器同样会发），所以 `bodyBytesDecoded` 是解压后大小、`bodyBytesEncoded` 是 br 压缩后大小。这个值会受 `app.ts` 的 onSend 钩子（>1 KiB JSON 现场 brotli q4）影响，属于真实链路成本。
- 鉴权：在 **db 副本** 的 `admin_sessions` 里插入一条已知 token 的行（`sha256(token)` 作 `token_hash`），请求带 `cookie: drama_session=<token>`。不跑登录、不改密码，也不碰真实库。

端点清单（`id` → path）：`home_summary` `/api/home/summary`、`dramas` `/api/dramas`、`library` `/api/library`、`tasks` `/api/tasks`、`sources` `/api/sources`、`settings` `/api/settings`、`events_recent_limit_100` `/api/events/recent?limit=100`、`watchdog_summary` `/api/watchdog/summary`、`drama_detail` `/api/dramas/<首个drama id>`、`drama_candidates` `/api/dramas/<id>/candidates`、`drama_episodes` `/api/dramas/<id>/episodes`、`task_detail` `/api/tasks/<最大 task id>`。id 全部从 db 副本里查，写进 `ids`。

`groups.http.skipped` + 顶层 `skipped[]` 记录测不了的端点及实测证据：

- `/api/events?limit=100` —— `routes/events.ts` 里这个路径是 SSE（`reply.hijack()` + `text/event-stream`），响应不会结束，不能计入请求/响应延迟。脚本会真发一次请求并记录 `timeout`，同时用同一份数据的 REST 版本 `/api/events/recent?limit=100` 作为可比指标。
- `/api/scan-plan` —— `server/src/routes/` 下没有这个路由（只有 `POST /api/dramas/:id/scan`），实测 404。

### C. DB 微基准 `groups.db`

直接 `node:sqlite` 打开 db 副本（`PRAGMA journal_mode=WAL`、`busy_timeout=5000`，与 `server/src/db/index.ts` 一致），绕过应用层。

每个查询：

| 字段 | 定义 |
| --- | --- |
| `plan` | `EXPLAIN QUERY PLAN` 的 detail 串（多条用 ` \| ` 连接）。**这是判断索引是否生效的硬证据**，优化前后必须逐条对比。 |
| `planStable` | 3 轮 plan 是否完全一致；不一致时 `plan` 是数组。 |
| `coldMs` | 冷值：`prepare()` + 第一次执行，**只取第 1 轮**——第 2、3 轮的副本已经和原文件共享页缓存，再叫它"冷"就是假的。 |
| `coldMsAllRounds` | 各轮的首次执行值，用来暴露页缓存/磁盘抖动的影响（第 2、3 轮通常小一个数量级）。 |
| `warm` | 复用 stmt 连跑 `--warm-iterations`（默认 10）次的 min/median/mean/p95/max，3 轮共 30 个样本；`warm.roundMedians` 是每轮自己的中位数。 |
| `rows` | 返回行数（防止查询被改写成空结果还"变快")。 |
| `prepareMs` | 单次 `prepare()` 耗时中位数。 |

查询与参数来源（都从 db 副本现查，记在 `ids`）：`subscription_id` 取候选最多的订阅；`message_key`/`drama_id`/`source_id`/`episode_number` 取最新一条有集号的候选；`download_tasks.state` 取最大 id 任务的状态。

### 写吞吐 `groups.write`

对 `events` 表插 `--write-rows`（默认 2000）行，三种模式：

1. `prepare_each_row_no_txn` —— 每行 `db.prepare()` + `run()`，无显式事务（每行一次隐式提交）。
2. `reuse_stmt_no_txn` —— 复用 stmt，单行 `run()`，无显式事务。
3. `reuse_stmt_single_txn` —— 复用 stmt，全部包在一个 `BEGIN/COMMIT` 里。

每轮开始前 `PRAGMA wal_checkpoint(TRUNCATE)` 统一 WAL 起点（`checkpointMs` 单独记录，不计入写耗时），`synchronous` 保持 SQLite 默认（WAL 下 = FULL，与应用一致）。记录 `totalMs`、`rowsPerSecond`，3 轮取中位数。模式 1/2 的耗时基本等于 fsync 次数 × 磁盘提交延迟，**在同一台机器上比才有意义**。

### D. 前端资源 `groups.static`

用 `curl -o /dev/null -w '%{http_code} %{size_download} %{time_starttransfer} %{time_total}'` 分别测 `/`、主 JS chunk（`public/assets/index-*.js` 的实际文件名）、主 CSS。

| 字段 | 定义 |
| --- | --- |
| `disk.rawBytes` / `brBytes` / `gzipBytes` | 磁盘上原文件 / 预压缩 `.br` / `.gz` 的大小。 |
| `raw` | 不带 `accept-encoding`：200 时 `bytes` = 原文件大小，`ttfb.p50` = `time_starttransfer`。 |
| `br` | 带 `accept-encoding: br`：`@fastify/static` 命中预压缩兄弟文件，`bytes` 应等于 `disk.brBytes`。 |
| `ttfb` / `total` | 每个资源每个编码采 `--samples` 次（默认 30）的 stats（ms）。 |

## JSON schema

```jsonc
{
  "schemaVersion": "perf-bench/1",
  "harness": { "script", "version", "node", "platform", "osRelease", "hostname",
               "cpuModel", "cpuCount", "memTotalMb" },
  "target":  { "path", "label", "gitHead", "serverEntry", "sourceDb", "sourceDbBytes",
               "sourceDbMtime", "sourceDbSha256Before", "sourceDbSha256After",
               "sourceDbUnchanged", "measuredDb",
               "schemaWarm": { "bootMs", "error", "schemaBefore", "schemaAfter",
                               "appliedMigrations" } },
  "options": { "port", "rounds", "coldRounds", "warmup", "samplesPerRound",
               "warmIterations", "writeRows", "acceptEncoding", "copyMode", "only" },
  "dataset": { "candidates", "events", "download_tasks", "subscriptions", "dramas",
               "episodes", "sources", "candidatesByVerdict": [{ "verdict", "n" }] },
  "ids":     { "subscriptionId", "messageKey", "dramaId", "sourceId", "episodeNumber",
               "taskState" },
  "environment": { "serverEnv", "fixture" },
  "load":    { "start", "afterCold", "afterHttp", "afterDb", "afterWrite", "afterStatic" },
             // /proc/loadavg 的 {one, five, fifteen}，用来说明这次跑的时候机器有多忙
  "groups": {
    "coldStart": { "primerMs", "runs": [...], "readyMs": {...}, "medianMs", "variance",
                   "errorCount" },
    "http":      { "endpoints": [...], "skipped": [...], "ids" },
    "db":        { "queries": [...], "warmIterations", "rounds", "dataset" },
    "write":     { "modes": [...], "rowsPerRound", "eventsRowsAfter" },
    "static":    { "assets": [...] }
  },
  "skipped": [{ "id", "path", "skipped", "probe" }],
  "varianceSummary": { "noisyGroups": [...], "threshold" },
  "warnings": [...],
  "startedAt": "...", "finishedAt": "...", "durationMs": 0
}
```

统计对象统一是 `{ samples, min, p50, p95, max, mean }`；`variance` 统一是 `{ roundP50, roundP50Spread, roundP95, roundP95Spread, cv, high }`（DB 查询的 `high` 只比较轮间 warm 中位数，不混入冷值）。`--only cold,http,db,write,static` 可以只跑一部分（调试用）。

## 安全边界

- **只读 `<target>/data/app.db`**：脚本只 `cp` 它，从不 `new DatabaseSync(<target>/data/app.db)`。运行前后各算一次 sha256，写进 `target.sourceDbUnchanged`。
- 所有会写的动作（清 `instance_lock`、插入 session、改 `mediaDir`/`downloadsDir`）都发生在 `<target>/data/.perf-bench/<runId>/*/app.db` 这份副本上。
- 副本里的 `instance_lock` 会被清空：活库带的是**正在运行**的实例锁（同 host、活 PID），不清会让服务直接拒启（exit 1）。基线快照的锁是过期的，所以两边都必须清，否则不可比。
- 临时目录全部在 `<target>/data/.perf-bench/` 下，结束（含异常）时 `rm -rf`；`--keep-scratch` 可保留排障。
- 不写 `<target>` 里的任何 `.ts`/`.sql`；不写主仓库 `data/app.db`。
- 服务的 `APP_DATA_DIR` 指向副本目录，`APP_ADAPTER=mock`、`APP_WORKER_ENABLED=0`、`APP_HOST=127.0.0.1`、`APP_LOG_LEVEL=warn`，日志留在 scratch 里。
- `app_settings` 的 `mediaDir`/`downloadsDir` 被改到 scratch，避免 `/api/home/summary` 的存储探针往真实媒体库（`/vol4/1000/影视/...`）写探针文件。这是唯一的 fixture 语义改动，两端一致，不影响对比。

## 可比性

1. **同一台机器、同样空闲**。这台 NAS 是共享的：跑之前 `cat /proc/loadavg`，跑完看 JSON 里的 `load`。冷读带宽实测约 0.8 MB/s，只要别的进程在读写盘，冷启动和写吞吐会成倍漂移。`varianceSummary.noisyGroups` 非空时，这份 JSON 的重跑价值高于对比价值。
2. **页缓存**。OS 不允许非 root drop_caches，所以冷启动用"先跑一次 primer 再测 5 轮"把缓存状态拉平；DB 的 `coldMs` 只取第 1 轮（真正磁盘冷），后续轮次共享页缓存、只用于 warm 统计。
3. **db 副本**用 `cp --reflink=auto`（btrfs 上是 CoW，秒级），所以每轮都能拿到全新文件而不产生几百 MB 写回。`--copy-mode copy` 可退回朴素复制。
4. **鉴权、fixture、请求头、WAL PRAGMA、schema 预热** 全部写死在脚本里，两次运行只差被测 checkout（和 `--db`，如果要用来说"同一份数据"）。
5. **schema 必须先对齐**：优化分支若带新迁移，`target.schemaWarm.appliedMigrations` 会列出它；这份迁移在预热阶段一次性应用，之后的冷启动/DB 查询都不含建索引成本。两边都开着这个预热才不会把 schema 差异算成性能差异。
6. 端点返回体大小（`bodyBytesDecoded`/`bodyBytesEncoded`）和 DB `rows` 要一起比：只快在小返回体上通常意味着语义变了。

## 已知不可比 / 不可测

- `/api/events`（SSE）与 `/api/scan-plan`（不存在）：见上文 `skipped`。
- DB 查询的 `coldMsAllRounds[1..]` 不是磁盘冷，别拿它们当冷值。
- 写吞吐的 `prepare_each_row_no_txn`/`reuse_stmt_no_txn` 完全由 fsync 延迟决定，换盘/换机器不可比。
- 首次 `node` 进程本身的热身（V8 代码缓存、模块解析）已被 primer 吸收；如果要测"冷机器上的第一次启动"，删掉 primer 再跑，但那不是可比指标。

## CSS 层叠等价检查（拆分/移动样式后必跑）

`cascade-check.mjs` 回答一个拆分 CSS 后最容易漏的问题：**把规则从一个大文件搬进「入口 + 页面」多个文件后，层叠的赢家还是同一个吗？** 它按实际加载顺序（入口 CSS 在前、页面 CSS 在后）解析两侧 CSS，对每个 `(选择器, 属性)`、每个代表宽度（320–1440 共 24 档）和明/暗两种配色求出胜出声明，逐项对比；胜者不同即报差异并以非零码退出。

```bash
# 推荐：自动发现 web/src/styles.css + 全部 styles/*.css（手写文件列表一定会漏）
node tools/perf/cascade-check.mjs --before /tmp/before.css --tree web/src

# 只比两个指定文件（按加载顺序传 --after）
node tools/perf/cascade-check.mjs --before /tmp/before.css --after web/src/styles.css web/src/styles/home.css

# 按路由拆分比较（入口 + 该路由的页面文件；页面文件可逗号列多个，如组件 CSS）
node tools/perf/cascade-check.mjs --before /tmp/before.css \
  --routes web/src/styles.css \
    home:web/src/styles/home.css \
    library:web/src/styles/library.css,web/src/styles/bot-query.css \
    settings:web/src/styles/settings.css
```

- `--before` 通常是拆分前的单文件（例如 `git show HEAD:web/src/styles.css > /tmp/before.css`）。
- `--tree` 自动发现分片，**不要手工列**：以前手工列漏了 `watchdog.css`，示例命令本身就会假报 160 条差异。
- **`skipped` 摘要每次都会打印**（默认输出和 `--json` 都有）：`@container`、`@supports`、`@layer`、`@keyframes`、`@font-face` 里的规则**不参与比较**，只统计块数与声明数，并额外打一行 `WARNING`；最后一行 `OK/FAIL` 末尾也会带上 `[skipped: @container×9/83decl …]`，防止只 grep `OK` 的人误以为全覆盖。
- 只比较两侧都存在的 `(选择器, 属性)`；被删除的选择器单独计数（`only-before`），不算失败——删规则该由“引用计数 + 声明完整性”检查负责，这里只盯层叠顺序。
- 选择器若只属于某个页面文件，只在该页路由上比较（`--routes` 模式）；`--tree` 模式把所有分片放在一起比，不受此限制。
- 宽度类 `@media`、`prefers-color-scheme` 求值；`prefers-reduced-motion` / `prefers-reduced-transparency` **本脚本不评估**（两侧同样按“不匹配”处理，因此不会因此产生差异，但这不等于检查过它们）。

退出码：`0` 无差异；`1` 有差异；`2` 用法错误。

### 不覆盖什么（读输出前先看这一节）

1. **`@container` 不求值**：容器尺寸没有被建模。script 只统计块数/声明数并在摘要里报 `@container N block(s) / M declaration(s)`；容器内规则的顺序反转**不会**被本脚本发现（仓库现有 9 块 / 83 条声明）。要看容器内行为，用浏览器快照在对应容器宽度下比。
2. **`@supports` / `@layer` / `@keyframes` / `@font-face` 不求值**：整块跳过并计数；嵌套在其中的层叠关系不在覆盖范围。
3. **跨选择器竞争不建模**：本脚本比较的是「同一个 `(选择器, 属性)` 在两个状态里的胜者」。两个不同选择器命中同一元素（例如 `.x .y` 与 `.p .q` 特异性相同）时的先后反转需要 DOM 匹配，这里不比较——这类反转确实会改渲染，靠 10 路由 × 3 条件的浏览器快照兜底。
4. **`--routes` 模式下的 `only-before` 不是删除信号**：该计数会被“其它路由的页面选择器”灌满（每个路由只加载自己的分片），只能用于排查，不能据此判断某条规则被删除。
5. **不评估 `prefers-reduced-motion` / `prefers-reduced-transparency` 的实际效果**：脚本把这两个特性按“不匹配”处理，两侧一致因此不会报差异；它们的实际渲染需要真机/浏览器验证。
