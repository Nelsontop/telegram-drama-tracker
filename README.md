# Telegram 追剧与入库

用浏览器自动化读取 Telegram 频道里的影视资源，按订阅规则自动匹配、下载、校验并归档到本地/NAS 的常驻服务。自带网页管理端和 QQ 群机器人入口：你在群里说「想看某部剧」，它就去找来源、建订阅、补齐缺集。

- **不需要** Telegram API ID / API hash，也不收验证码：登录一次官方 Web K，profile 持久化后重启免扫码。
- **不做** 云端依赖：业务数据在 SQLite，视频在你自己的媒体目录；备份不含视频。
- **有据可查**：每条候选都有中文判定理由与原消息链接，每次下载、归档、校验都留库表记录与日志。

## 功能

| 模块 | 能力 |
| --- | --- |
| 追剧库 | 剧集 / 季 / 综艺期 / 电影统一按 unit 管理；订阅规则、候选预览、人工确认、完结与覆盖率 |
| 来源 | Telegram Web K 扫码授权、频道增删、两套游标（最新位 + 补集位）、手动扫描与回补 |
| 任务 | 下载队列、重试预算、断网/媒体不可用/同名冲突分类、失败任务重新下载、自动换源 |
| 媒体库 | 已归档媒体清单、SHA-256 校验、同名不同内容保护、相邻分段合并（需 ffmpeg） |
| 备份 | 维护态 + `VACUUM INTO` 快照 + manifest 哈希校验 + 空目录恢复脚本 |
| 设置 | 管理员、时区、目录与存储诊断、网络代理、画质与体积下限、告警、QQ 机器人、自动开发 |
| QQ 机器人 | 群内自然语言或固定指令追剧、查进度、选候选；指令与回复全量审计 |
| 自动开发 | QQ 群提需求 → 沙箱内 OpenCode 执行 → 出分支 → 确定性验收 → 自动合并/重启/失败回滚 |

## 快速开始（本机）

要求 **Node.js ≥ 24**（使用原生 TypeScript strip-only 与 `node:sqlite`，没有构建步骤）。

```bash
npm ci
npm run hooks:install    # 一次性：挂上 pre-commit 格式/类型门禁（只写本仓库 .git/config）
npm run build:web        # 生成 public/，生产模式由后端同源提供
npm run dev              # http://127.0.0.1:8787 ，首次打开进入初始化
```

首次初始化要设置管理员账号（密码 ≥ 8 位）、时区、下载暂存目录与媒体目录。媒体目录必须**已存在且可写**——应用不会自动创建同名回退目录。

前端改动用 `npm run dev:web`（Vite 5173，`/api` 代理到 8787）。

## 目录结构

```
server/src/         Fastify 5 + node:sqlite：路由、worker、调度、归档、备份
  adapters/         Telegram：playwright（官方 Web K）与 mock（受控测试）
  routes/           HTTP 接口
  services/         领域逻辑（matcher / scan-plan / coverage / queueing / qq / dev …）
  db/migrations/    只增不改的迁移
web/src/            React 19 + Vite 管理端（构建产物进 public/）
shared/             前后端共享的线格式与默认值
scripts/            e2e、备份恢复、日志轮转、开发任务 finalizer
deploy/systemd/     日志轮转等 systemd 单元样例
docs/               方案、契约、验证记录
```

业务库、浏览器 profile、下载暂存都属于**本地磁盘**；只有媒体目录可以放 SMB/NFS 网络盘（SQLite/WAL 与浏览器 profile 在远端不安全）。改目录后需重启服务生效。

## 环境变量

网页「设置」保存后以数据库设置为准；环境变量主要用于首次部署与默认值。

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `APP_HOST` / `APP_PORT` | 监听地址与端口 | `0.0.0.0` / `8787` |
| `APP_DATA_DIR` | 持久数据目录（库、会话密钥、profile） | `<repo>/data` |
| `APP_DOWNLOADS_DIR` / `APP_MEDIA_DIR` | 下载暂存 / 媒体根目录 | `<data>/downloads`、`<data>/media` |
| `APP_TIMEZONE` | 调度时区默认值 | `Asia/Shanghai` |
| `APP_LOG_LEVEL` | `fatal`…`silent` | `info` |
| `APP_WORKER_ENABLED` / `APP_WORKER_INTERVAL_MS` | 后台 tick 开关与间隔 | `true` / `1000` |
| `APP_SESSION_SECRET` | 会话密钥；不设则生成并写 `<data>/session-secret.key`（0600） | 自动 |
| `APP_ALLOW_TEST_ROUTES` | 暴露 `/api/_test/*` | 仅 mock 适配器下开启 |
| `APP_METADATA_ENRICH` | 元数据自动补全；生产默认开，mock/测试模式默认关 | 自动 |
| `TELEGRAM_ADAPTER` | `mock` / `playwright` | `mock` |
| `CHROMIUM_EXECUTABLE` | Chromium 路径；默认依次找 playwright 缓存与系统浏览器 | 自动发现 |
| `CHROMIUM_NO_SANDBOX` | 容器/受限环境下关闭沙箱 | 关闭 |
| `TELEGRAM_PROXY_SERVER` | `socks5://host:port` 或 `http://host:port` | 无 |
| `TELEGRAM_PROXY_USERNAME` / `_PASSWORD` / `_BYPASS` | 代理凭据与绕过列表 | 无 |
| `FFMPEG_PATH` / `FFPROBE_PATH` | 分段合并所需二进制 | 走 `PATH` |
| `MEDIA_MERGE_ENABLED` | 设为 `0` 关闭分段合并 worker | 开启 |

网络代理也可以直接在网页「设置 → 网络代理」里填 `IP:端口`，应用内设置优先于环境变量，保存后到「来源」页重新连接即可生效（无需重启）。

## 部署（Linux / NAS 常驻）

服务是单进程 Node 应用，推荐用 systemd 用户级单元托管，`Restart=always`：

```ini
# ~/.config/systemd/user/drama-tracker.service
[Unit]
Description=Telegram Drama Tracker
After=network-online.target

[Service]
WorkingDirectory=/srv/drama-tracker
Environment=APP_DATA_DIR=/srv/drama-tracker/data
Environment=APP_HOST=0.0.0.0
Environment=APP_PORT=8787
Environment=APP_TIMEZONE=Asia/Shanghai
Environment=TELEGRAM_ADAPTER=playwright
Environment=CHROMIUM_EXECUTABLE=/usr/bin/chromium
Environment=CHROMIUM_NO_SANDBOX=1
# 健康检查 build.commit 的唯一可靠来源：部署目录没有 .git 时必须显式设置，否则报 null
Environment=APP_BUILD_COMMIT=<commit>
# 备份 owner：有 systemd 时推荐只用 drama-backup.timer，这里保持 0；
# 只有"没有 timer 的部署"（容器/其它 init）才改成 1，让 worker 到点跑一次
Environment=APP_BACKUP_ENABLED=0
ExecStart=/usr/bin/node server/src/index.ts
Restart=always
RestartSec=5
StandardOutput=append:/srv/drama-tracker/logs/app.log
StandardError=append:/srv/drama-tracker/logs/app.log

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now drama-tracker
loginctl enable-linger "$USER"     # 未登录也常驻
```

- 部署机需要能访问 `web.telegram.org`，并自备 Chromium（`playwright-core` 不下载浏览器）。
- 每日备份：生产**二选一**，推荐 `deploy/systemd/drama-backup.{service,timer}` 每日 oneshot（默认 04:30，保留 7 份，
  备份后复核 SHA-256）；`APP_BACKUP_ENABLED=1` 只给**没有 systemd timer 的部署**（容器/其它 init）用，让主进程 worker 跑同一件事。
  两条都开也安全——靠"当天已有备份"去重，不会产出第二份。保留策略会连历史备份记录（`backups` 表行）一起清理，
  这是设计行为。`APP_BUILD_COMMIT` 与备份 timer 的完整说明见 `deploy/systemd/README.md`。
- **备份内容** = 业务库 `app.db` + 浏览器授权 `browser-profile/` + 海报 `posters/` + `manifest.json`（逐文件 sha256 + 恢复指引）；
  **不含**媒体视频、下载暂存、`logs/`、`session-secret.key`。manifest 里的 `posters` 段记录 `included/fileCount/bytes/note`，
  海报缺目录或个别文件复制失败都不会让整次备份失败（只在 note 里留痕）。
- **热拷语义**：`browser-profile/` 是在 Chromium 可能仍在写的情况下拷的——期间消失/被锁的文件（`ENOENT`/`EBUSY`/`EPERM`）
  只跳过并计入 `browserProfile.vanished`（note 写明"该 profile 可能不完整"），**不会**因此否掉整次备份；
  只有 `app.db` 快照失败才整体失败。所以恢复后浏览器**可能**需要重新扫码。
- **失败不留半成品**：任何在写出 `manifest.json` 之前失败的备份，都会把已创建的目标 `bk-*` 目录删掉；
  首次备份前遗留的旧孤儿（无 `manifest.json`、`backups` 表无行、且早于保留窗口）会在下次保留策略里被回收
  （`backup.auto.retention` 事件里报 `orphansRemoved`）。
- **恢复后行为**：`posters/` 随 `manifest.files` 逐条校验并复制回去，所以海报恢复后直接可用、不需要重新抓取
  （`poster_assets` 行随库恢复，两者一致）；`session-secret.key` 不在备份里 → 必须用备份中的管理员账号重新登录；
  媒体视频不在备份里 → `media_files` 行虽在，但需要对 `/media`、`/downloads` 重新指向正确路径并等启动对账（`media_files` 校验、租约回收）完成，
  再决定是否恢复自动下载。恢复脚本摘要会打印 `postersRestored` / `postersBytes`。
- 日志轮转：`deploy/systemd/drama-log-rotate.{service,timer}` + `scripts/rotate-logs.mjs`（按周 copy+truncate，运行中的服务不丢行）。
- 健康检查：`GET /api/health`（含 schema 版本、build commit、worker 最后 tick）、`GET /api/health/ready`。
- 浏览器 profile 首次扫码后持久化在数据目录，重启服务无需重新扫码；换机/恢复备份后可能需要重新扫码。

## QQ 机器人

默认只解析固定指令（`想看 <剧名>` / `状态 [剧名]` / `选 N` / `帮助`）；在网页开启「自然语言指令（LLM）」后，先由 LLM 做意图分类，再落到同一套白名单，白名单外一律拒绝且不写业务数据。LLM 未配置、超时或输出非法 JSON 时自动回退规则解析。

- AppID / AppSecret 只有 AES-256-GCM 密文入库，接口只返回掩码。
- 指令与回复落 `qq_commands` / `qq_replies`，网页可查意图来源（`llm` / `rules` / `fallback`）与脱敏后的意图 JSON。
- 告警与每日汇总（默认 19:00）通过 QQ 主动消息推送，队列化、去重、失败退避，不丢消息。

真实 QQ 平台接入与真实公网 LLM 调用属待验收项，详见 [验证记录](docs/implementation/verification.md)。

## 自动开发（可选）

在设置里开启后，群主在 QQ 群提需求即可生成开发任务：独立 clone + bwrap 沙箱 + 模型凭据代理执行，产出分支后跑确定性验收；通过则自动合并、重启、校验健康，失败按原 SHA 回滚，连续失败可用 kill switch 关闭。所有步骤写 `dev_jobs` / `dev_job_events`，网页「开发任务」页可看状态、日志与暂停/重试。

前提是 Linux + `bwrap` + systemd 用户级单元（finalizer 用 `systemd-run --user` 启动）+ 可执行的 `opencode`（`OPENCODE_BIN` 指定）。高风险路径（`services/qq/**`、`services/dev/**`、认证、设置、依赖、迁移）只出分支，不自动合并。

## 测试与验证

```bash
npm run typecheck                 # tsc --noEmit
npm run build:web                 # 前端构建 + 预压缩
npm test                          # node --test，全量约 260s
node scripts/e2e-controlled.mjs   # 受控应用 E2E：mock Telegram + 真实 SQLite/HTTP/文件
```

受控 E2E 会启动真实服务进程与临时数据目录，用只读 SQL 与文件哈希独立断言结果（最近一次 9/9 片、239 条断言）。它**不**覆盖真实 Telegram 扫码、真实 NAS 语义、ARM64 原生与大文件表现——这些仍是待验收项。

`npm test` 默认不必全量：按 [AGENTS.md](AGENTS.md) §7 的模块 → 测试集合映射选择。

## 关键文档

- [实施契约](docs/implementation/api-contract.md)：API、数据与文件所有权
- [系统方案](docs/nas-drama-system-plan.md)、[垂直任务与逐片验收](docs/vertical-delivery-plan.md)
- [验证记录与证据矩阵](docs/implementation/verification.md)：已通过项、待验收项与外部条件
- [领域词汇](CONTEXT.md)、[术语表](GLOSSARY.md)、[架构决策](docs/adr/)

## 历史

2026-10-27 之前的实现是一套 Windows 单剧脚本（`tracker.mjs`、`archive.mjs`、任务计划程序、`state.json` 等），已全部移除；如需对照，见 git 历史与 `docs/nas-drama-system-plan.md`。旧项目 JSON 导入（VS08）也于 2026-11-01 随导入场景下线删除，`import_batches` / `import_mappings` 表仅保留既有批次记录。
