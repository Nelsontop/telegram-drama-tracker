# Telegram Drama Tracker

## 目录

- [快速开始](#快速开始) · [使用手册](#使用手册) · [配置与环境变量](#配置与环境变量) · [Linux systemd 部署](#linux-systemd-部署)
- [备份与恢复](#备份与恢复) · [常见问题](#常见问题) · [已知限制](#已知限制) · [文档索引](#文档索引)

自托管的 Telegram 追剧与自动入库服务：用无头 Chromium 读取 **Telegram 官方 Web K** 频道消息里的影视资源，按订阅规则匹配、下载、校验并归档到本地或 NAS 媒体目录。它不需要 Telegram API ID/hash，但仍需扫码登录；业务数据保存在 SQLite，媒体保存在自己的目录，不依赖云端服务。

> 项目已实现完整的管理端与后台任务链路，但真实 Telegram 扫码/下载、真实 QQ 平台等外部链路仍有未验收项，详见[已知限制](#已知限制)。

## 功能截图

截图来自 mock 隔离实例与虚构演示数据，海报为原创素材，不代表真实频道或账号内容。

![追剧总览](docs/assets/screenshots/dashboard.png)

*总览：追踪剧集、今日入库、已播缺集、待处理分类、Telegram/来源/存储状态与最近事件。*

| 追剧库 | 剧集详情 |
| --- | --- |
| ![追剧库](docs/assets/screenshots/library.png) | ![剧集详情](docs/assets/screenshots/drama-detail.png) |
| *类型/状态筛选、电视剧海报墙与入库进度。* | *海报、资料标签、入库/缺集统计与订阅规则上部。* |

| 候选资源 | 下载任务 |
| --- | --- |
| ![候选资源](docs/assets/screenshots/candidates.png) | ![下载任务](docs/assets/screenshots/tasks.png) |
| *三态页签、资源规格、原消息链接与确认/排除操作。* | *状态分组、优先级、ETA、失败分类与尝试记录。* |

| 订阅来源 | 媒体库 |
| --- | --- |
| ![订阅来源](docs/assets/screenshots/sources.png) | ![媒体库](docs/assets/screenshots/inventory.png) |
| *Telegram 连接状态、扫码入口、频道健康度与扫描游标。* | *占用空间、体检状态及缺失/冲突问题。* |

<p align="center">
  <img src="docs/assets/screenshots/mobile-dashboard.png" width="280" alt="移动端总览">
  <br>
  <sub>移动端总览：窄屏下的指标、待处理事项与最近事件。</sub>
</p>

## 核心能力

| 模块 | 能做什么 |
| --- | --- |
| 追剧库与详情 | 管理电视剧、综艺、电影与未分类条目；维护别名、总集数、状态和海报；详情页展示进度、缺集与候选。 |
| 候选审核 | 将资源分为匹配、待审、被拦；被拦候选展示中文原因，每条候选保留原消息链接；确认时可修正季/集/画质，也可排除（排除优先）。 |
| 下载任务 | 按优先级排队，显示进度与 ETA；区分网络、存储、授权、资源失效等失败；支持取消、重试、置顶/降级、删除与尝试记录。 |
| 来源与自动补集/换源 | 添加频道来源并扫描/回补；在已播或已观测范围内补缺；电视剧与非日期型（按集）综艺的主订阅参与自动换源，手动扫描不触发。 |
| 媒体库体检 | 只读扫描媒体目录，报告 missing、size_mismatch、hash_mismatch 与 conflict；按日期聚合上下期，合并完成后只展示 canonical 文件。 |
| 元数据与海报 | 从百科优先、豆瓣补缺地抓取简介/海报信息，best-effort；本地海报随数据目录保存。 |
| 多段综艺合并 | 同期的合法分段全部到齐后交给 ffmpeg 合并，校验通过才进入媒体目录；有缺口的分段不合并。 |
| 自动值守 | 默认关闭；按 13 类规则巡检（网络、适配器、任务停滞、重试风暴、存储等）。自动修复需启用自动开发，基础设施故障只告警。 |
| 通知与 QQ 机器人 | Webhook 默认关闭，使用 HMAC-SHA256 签名；QQ 机器人默认关闭，支持「想看 / 状态 / 选 N / 帮助」，LLM 可选且失败时回退规则解析。 |
| 自动开发与备份 | 自动开发默认关闭，仅在 Linux 等条件下可选，白名单为空即拒绝；备份包含 SQLite、profile、海报与 manifest，恢复需停服走 CLI。 |

## 工作方式

```text
频道 → 扫描/回补 → 候选池 → 下载并暂存 → 校验/合并 → 归档 → 媒体库
```

1. **来源**是已授权账号可读取的 Telegram 频道；定时 tick 或手动操作读取消息中的文档/视频附件，解析集号、期号或播出日期、画质并推进游标。
2. **候选池**保存匹配结果与审核状态。人工确认只修正集数/记录，不会直接创建下载任务。
3. **下载任务**由后台 worker 单车道认领：下载到暂存目录，校验文件大小、容器等，再把文件发布到媒体目录。合并任务走独立的单车道，不阻塞普通下载。
4. **归档结果**写入媒体记录并参与覆盖统计；媒体库体检以磁盘为准只读核对，`missing` 和 `conflict` 都不算可用入库。

## 环境要求

- **Node 24.x**：`engines` 为 `>=24 <25`，Node 23/25 均不在支持范围。`.nvmrc` 固定为 `24`。
- **Chromium**：真实 Telegram 与百科补全需要无头 Chromium；服务不会在运行期下载浏览器，也找不到浏览器时不会回退到 mock。
- **ffmpeg / ffprobe（可选）**：仅分段综艺合并需要，默认从 `PATH` 查找。
- **网络**：能访问 `web.telegram.org`（Web K），直连不通时可用应用内代理或 `TELEGRAM_PROXY_SERVER`。
- **系统**：Linux 推荐用于常驻部署；Windows/macOS 可运行主服务。仓库没有 Docker 文件，也未声明 ARM64 支持。

## 快速开始

要求已安装 Node 24.x 与 Git。Linux/macOS：

```bash
git clone https://github.com/Nelsontop/telegram-drama-tracker.git
cd telegram-drama-tracker
nvm install 24 && nvm use 24   # 或自行确认 node -v 为 v24.x
npm ci
npx playwright-core install chromium
# 也可以用系统 Chromium，并设置 CHROMIUM_EXECUTABLE=/usr/bin/chromium
npm run build:web
TELEGRAM_ADAPTER=playwright npm start
```

打开 `http://127.0.0.1:8787`。

Windows 同样需要 Node 24.x；先完成 clone、进入仓库并执行 `npm ci` 与 `npx playwright-core install chromium`，然后用下面的 PowerShell 块替换 Linux 示例的最后两步（构建与启动）：

```powershell
npm run build:web
$env:TELEGRAM_ADAPTER="playwright"; npm start
```

- **`TELEGRAM_ADAPTER` 默认是 `mock`**。不设置就启动会看到 mock 实例，其二维码不能用于真实登录；页面会提示“二维码无法用于真实登录”。
- `npm run dev` 同样是默认 mock 的 watch 模式；`npm run dev:web` 只启动监听 5173 的 Vite 前端，`/api` 代理到 8787。
- 应用**不会自动加载 `.env`**。需要时用 Node 24 的 `node --env-file-if-exists=.env server/src/index.ts`，或由 systemd/进程管理器注入环境变量。

## 首次初始化

首次打开会自动进入两步向导「初始化追剧服务」，初始化只能执行一次。

1. **管理员**：用户名 3–32 个字符；密码至少 8 个字符并二次确认。系统只有单管理员，没有注册入口。
2. **存储**：填写时区（默认 `Asia/Shanghai`）、下载暂存目录和媒体库目录。保持「建立媒体目录标识」勾选（默认开启）时，初始化会创建媒体目录并写入 `.drama-storage-id`；关闭该开关时，媒体目录必须已存在。运行期检查不会自动创建媒体目录。

任一步存储检查失败都会返回错误，且**不会写入管理员或设置**，修复后可重试；成功后页面会用同一账号自动登录。

目录放置建议：`data/`（SQLite 数据库、密钥与海报）、`browser-profile/`、`downloads/` 放在本地磁盘，媒体目录 `media/` 可放 SMB/NFS。SQLite 与浏览器 profile 不适合远程共享，下载暂存还承担合并工作区，不建议放在网络盘。

## 使用手册

### 1. 检查系统设置

登录后打开「设置」。在「下载与存储」确认调度间隔（默认 3600 秒）、最大尝试次数（默认 3）、最小文件体积（默认 500 MB）、自动归档（默认开）和两个目录。点目录旁的「检查」查看读写、目录标识与剩余空间；保存后目录设置即时生效，无需重启。

在「基础设置」配置网络代理，保存后需重新连接 Telegram。**「允许局域网访问」目前只保存开关，不改变服务监听或鉴权**，不能把它当作安全边界；真正的访问控制靠监听地址、防火墙或反向代理。

### 2. 连接 Telegram

进入「来源」，点击「连接 Telegram」，用手机 Telegram 的「设置 → 设备 → 扫描二维码」。账号开启两步验证时，在页面输入两步验证密码并提交。真实使用必须已用 `TELEGRAM_ADAPTER=playwright` 启动，且 Chromium 可用。

登录 profile 默认保存在数据目录下，重启后可复用，同一 profile 只应由一个服务实例使用。连接失败先用「诊断」检查网络、浏览器与页面探测；注销会停用依赖该账号的来源，之后需要重新扫码。

### 3. 添加来源

在「来源」点击「添加来源」，支持 `@username`、频道链接或标题输入，添加前会校验可访问性。来源卡的「扫描」只读取消息并推进游标，**不会创建下载**。删除被订阅规则引用的来源会返回 409，需要先改掉订阅来源。

### 4. 建立追剧库与订阅规则

在「追剧库」点击「添加剧集」，填写标题，按需补充年份、总集数、状态、类型、别名、海报地址和备注。保存后进入详情页，在「订阅规则」选择来源、包含词、排除词（排除优先）、画质偏好、起始集、调度间隔与时区，按需开启「启用自动追更」并「保存规则」。

总集数不在订阅表单中修改，需回到「编辑剧集」调整；它会直接影响缺集统计。保存规则本身不会立即创建下载任务。

### 5. 抓取资源与审核候选

详情页的「抓取资源」只抓取并合并候选，不下载。在「候选资源」中区分匹配、待审、被拦三类；被拦候选显示中文原因，每条候选保留原消息链接。点「确认」可修正季/集/画质（日期型综艺可改日期/上下），点「排除」填写原因；确认/排除都只更新集数或审核记录，此时仍不会创建下载任务。

- **补集/补期**：点「立即扫描补集」或「立即扫描补期」，会在已播/已观测范围内为有可用候选的缺集创建手动任务；未播出的格不会建任务。也可直接点某个缺集格手动创建单集任务。
- **电影**：不显示集数缺格，用「扫描电影资源」找候选，再点「下载电影资源」创建单资源任务；已入库后按钮会显示「已入库」。
- **小体积资源**：低于门槛的候选会被拦下并提示，可在提示中强制「下载」或「全部下载」（仅针对被体积门槛拦下的候选），也可把最小体积调低或设为 0。

### 6. 观察下载任务

在「任务」页查看进行中、等待、失败和已完成任务。任务可能处于等待网络、等待存储、等待授权、`needs_review`（同名但内容冲突）或 `awaiting_manual`（转人工）；下载中显示 ETA，详情里可看每次尝试。

可取消排队、下载中或校验中的任务；失败、已取消、等待或需人工核对的任务可「重试」，重试会从头重下当前集。可置顶或降级优先级，只有终态任务可删除（删除任务行和暂存，不会删除已发布媒体）。下载为单车道执行，关闭管理页面不会中断；合并是另一条独立车道。

### 7. 体检媒体库

「媒体库」的「扫描媒体库」是只读操作，不删除记录也不删除文件。问题分为文件缺失、大小不符、哈希不符与冲突：缺失可在所属剧详情页重新下载或把文件放回原路径；大小/哈希不符说明磁盘文件与归档记录不一致，按原路径修复或重新下载；`conflict` 表示目标位置被同名但并非该集的媒体占用，在纠正前该记录不可用。

普通剧按集展示，日期型综艺同一天的上/下按期聚合；分段综艺合并完成后分段行会被替换为 canonical 文件，合并前暂存文件不会出现在媒体库列表里。

### 8. 自动追更、补集、换源与元数据

- **自动追更**：开启订阅和后台 worker 后，到期订阅会按自己的间隔执行扫描。已播范围内缺集可由「立即扫描补集/补期」或符合条件的定时扫描补齐；未播出的集只显示待更新。
- **自动换源**：默认开启（可用 `AUTO_SWITCH_SOURCE=0` 关闭）。只对电视剧或非日期型（按集）综艺的 primary、enabled、watching 主订阅生效，只在定时 tick 扫描后触发，**手动扫描不触发**。至少还要有另一个已配置来源并搜到更靠前的候选；日期型综艺、电影和 fallback 不参与。
- **手动换源**：在订阅规则中改订阅来源并保存，会重置扫描游标、清理机器候选（保留人工决定）并重置自动换源基线。
- **元数据**：详情页「重新抓取」会先查百科、再用豆瓣补缺，属于 best-effort；失败不阻塞追剧与下载。
- **机器人搜片**：详情页搜索入口默认对接 Telegram 机器人 `@Youxiu_bot`。这是第三方能力，用户名、响应格式或可用性可能变化。

## 配置与环境变量

网页「设置」保存在数据库，保存后即时生效；其中下载/媒体目录改完无需重启。启动期环境变量只提供首次默认值，或控制只能由部署侧决定的行为。下面是最常用的部署变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `APP_HOST` | `0.0.0.0` | 监听地址。默认对网络可达且应用不提供 TLS；公网部署应改为 `127.0.0.1` 或放到带 TLS 的反向代理/访问控制之后。 |
| `APP_PORT` | `8787` | HTTP 监听端口。 |
| `APP_DATA_DIR` | `<仓库>/data` | SQLite、密钥、默认 downloads/media/backups/posters 的根目录。重启生效。 |
| `APP_DOWNLOADS_DIR` | `<dataDir>/downloads` | 首次初始化的下载暂存默认值；初始化后数据库设置优先。 |
| `APP_MEDIA_DIR` | `<dataDir>/media` | 首次初始化的媒体库默认值；初始化后数据库设置优先。 |
| `APP_TIMEZONE` | `Asia/Shanghai` | 初始化向导默认 `Asia/Shanghai`；`APP_TIMEZONE` 仅作为尚未保存数据库设置时的回退默认值。 |
| `APP_SESSION_SECRET` | 自动生成 `<dataDir>/session-secret.key` | 至少 16 字符才采用；用于派生敏感数据加密密钥。保持稳定，更改后旧 QQ 凭据可能无法解密；Webhook 签名密钥无法解密时，投递将不带签名。 |
| `TELEGRAM_ADAPTER` | `mock` | 设为 `playwright` 才启用真实 Telegram 适配器；失败不会回退 mock。 |
| `CHROMIUM_EXECUTABLE` | 自动发现 | 指定 Chromium/Chrome 路径；显式设置但文件不存在时直接判为未找到，不继续回退。 |
| `CHROMIUM_NO_SANDBOX` | 关闭 | `1/true/yes` 时追加 `--no-sandbox`，只用于确实受限的 Linux/容器环境。 |
| `TELEGRAM_PROXY_SERVER` | 无 | `http(s)://` 或 `socks4/5://host:port`；网页代理设置优先，此项作为部署兜底。 |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | 分段合并使用的可执行文件，默认从 `PATH` 查找。 |
| `MEDIA_MERGE_ENABLED` | 开启 | `0/false/off/no` 可关闭分段合并 worker。 |
| `APP_BACKUP_ENABLED` | `false` | 主进程内自动备份开关；只在使用进程内备份、且未配置 systemd timer 时设为 1。 |
| `APP_BACKUP_DIR` / `APP_BACKUP_RETENTION` / `APP_BACKUP_HOUR` / `APP_BACKUP_MINUTE` | `<dataDir>/backups` / `7` / `4` / `30` | 备份目录、保留份数与进程本地时钟的触发时刻。 |
| `APP_BUILD_COMMIT` | 尝试 `git rev-parse HEAD` | 写入 `/api/health` 的构建标识；无 `.git` 的部署建议显式设置。 |
| `APP_ALLOW_TEST_ROUTES` | mock 时开启，playwright 时关闭 | 暴露 `/api/_test/*`；生产环境应显式关闭。 |
| `APP_METADATA_ENRICH` | 生产默认开，mock 默认关 | 百科/豆瓣元数据自动补全开关。 |
| `APP_LOG_LEVEL` | `info` | `fatal/error/warn/info/debug/trace/silent`。 |
| `APP_WORKER_ENABLED` / `APP_WORKER_INTERVAL_MS` | `true` / `1000` | 后台 worker 总开关与循环间隔。 |

`APP_ALLOW_TEST_ROUTES` 在 mock 下默认开启，真实部署不要留下测试路由。若需要 `.env`，应用本身不会读取它：使用 `node --env-file-if-exists=.env server/src/index.ts`，或在 systemd 中配置环境变量。

## Linux systemd 部署

下面是通用的用户级 unit 示例。请把 `/opt/telegram-drama-tracker`、`/usr/bin/node` 和提交 SHA 替换为实际部署路径与值；NVM 用户的 node 通常不在 `/usr/bin`。仓库 `deploy/systemd/` 下的样例含机器专用路径且端口可能与默认值不同，**不能原样复制**。

```ini
# ~/.config/systemd/user/telegram-drama-tracker.service
[Unit]
Description=Telegram Drama Tracker
After=network-online.target

[Service]
WorkingDirectory=/opt/telegram-drama-tracker
ExecStart=/usr/bin/node server/src/index.ts
Environment=TELEGRAM_ADAPTER=playwright
Environment=APP_HOST=127.0.0.1
Environment=APP_BUILD_COMMIT=REPLACE_WITH_COMMIT_SHA
Environment=APP_BACKUP_ENABLED=0
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable --now telegram-drama-tracker.service
curl -fsS http://127.0.0.1:8787/api/health
curl -fsS http://127.0.0.1:8787/api/health/ready
```

`/api/health` 用于存活与版本/适配器/worker 心跳检查，`/api/health/ready` 检查数据库、前端产物和媒体目录可见性，可能返回 `degraded`。更新流程：

```bash
systemctl --user stop telegram-drama-tracker.service
# 先在网页创建备份，或运行维护脚本生成备份
git pull --ff-only
npm ci
npm run build:web
systemctl --user start telegram-drama-tracker.service
```

日志轮转不中断服务：`node scripts/rotate-logs.mjs`（默认按周保留最新 12 个文件）。自动备份二选一：要么设置 `APP_BACKUP_ENABLED=1` 让主进程执行，要么使用 `deploy/systemd/` 的 timer；两者默认都未启用，不要同时配置。仓库样例和参数说明见 [systemd 部署说明](deploy/systemd/README.md)。

## 备份与恢复

「备份与恢复」页可手动创建/校验快照；每日自动备份需在部署侧二选一：`APP_BACKUP_ENABLED=1` 由主进程执行，或启用 systemd timer，默认关闭。备份包含 `app.db`、`browser-profile/`、`posters/` 和带逐文件 SHA-256 的 `manifest.json`；**不包含**视频/媒体文件、下载暂存、`logs/` 和 `session-secret.key`。

恢复前先停止服务。以下命令按目标目录是否为空二选一，只执行一条：

```bash
node scripts/restore-backup.mjs --backup <备份ID或路径> --data-dir <空目录>
node scripts/restore-backup.mjs --backup <备份ID或路径> --data-dir <目标目录> --force
```

默认会校验 manifest；`--force` 允许非空目标并先把旧 `app.db` 另存为 `app.db.pre-restore-<时间戳>`，`--no-profile` 跳过浏览器授权，`--skip-verify` 跳过校验（排障时才用）。换机按备份 ID 恢复时，用 `--source-data-dir <备份所在数据目录>` 让脚本找到备份，或直接把 `--backup` 指向备份目录路径。恢复后用 `APP_DATA_DIR=<恢复目录>` 启动，重新登录管理员账号；浏览器 profile 的热拷贝可能不完整或跨 Chromium 版本失效，通常需要重新扫码。视频不在备份内，还要把媒体目录指回正确路径并等待媒体库对账完成。

## 可选高级功能

- **Webhook**：默认关闭。向配置的 http/https 地址 POST 告警/故障/日报，使用 `X-Drama-Signature` 的 HMAC-SHA256 签名；密钥加密保存，失败只记录分类状态。端点由操作者自行配置。
- **QQ 机器人**：默认关闭。填写 AppID/AppSecret、默认来源/画质、群白名单和限流后，解析「想看 / 状态 / 选 N / 帮助」等固定指令。LLM 默认关闭，仅做意图分类与措辞，失败/超时/非法输出会回退规则解析。
- **自动值守**：默认关闭。按 13 类规则巡检并展示待处理/修复中/观察中/需人工状态；自动修复还要求开启自动开发，网络、存储、授权等基础设施故障只告警，不会自动修。
- **自动开发**：默认关闭，依赖 Linux、bwrap、用户级 systemd 和 opencode。群与群主白名单默认全空即全部拒绝；自动上线默认关闭，高风险路径只产出分支。真实生产链路仍待验收。

## 常见问题

- **启动了却仍显示 mock / 二维码不能登录**：没有设置 `TELEGRAM_ADAPTER=playwright`，或只启动了 `npm run dev` 的默认 mock。用真实适配器重启，并在「来源」重新连接。
- **提示找不到 Chromium**：安装 Chromium，或运行 `npx playwright-core install chromium`；如用系统浏览器，设置真实存在的 `CHROMIUM_EXECUTABLE`。显式路径写错时不会自动回退。
- **扫码后要求两步验证**：在「来源」页的密码框输入账号的两步验证密码并提交；不是登录密码，也不要填到初始化管理员表单。
- **没有候选或没有下载**：检查包含/排除词、总集数、起始集、订阅是否启用、调度是否到期，以及 500 MB 最小体积是否为 0 或强制下载；手动扫描只读，确认候选也不会直接建任务。
- **任务卡在 waiting_storage**：检查媒体/下载目录是否已挂载、路径是否存在、权限与剩余空间。运行期不会自动创建媒体目录；修复后等待预检通过或重试。
- **任务出现 needs_review**：同名目标被不同内容的文件占用，先在任务详情与媒体库核对，再决定取消、清理冲突或重新下载；不要直接覆盖未知文件。
- **8787 端口被占用**：换 `APP_PORT` 或释放端口；端口属于启动配置，修改后需重启并访问新地址。
- **恢复后登录失效或要求重新扫码**：按恢复脚本提示重新登录管理员账号；浏览器 profile 热拷贝可能不完整或跨 Chromium 版本失效，通常需要重新扫码。
- **小文件被拦截**：把「最小文件体积」调低或设为 0，或在拦截提示中对需要的资源强制「下载 / 全部下载」。
- **能否直接暴露到公网**：默认 `0.0.0.0:8787` 无 TLS；请绑定回环地址并放在带 TLS 的反向代理与访问控制之后，同时关闭测试路由。设置页的「允许局域网访问」目前不改变服务端访问控制。

## 已知限制

- 真实 Telegram 的首次扫码、两步验证、附件下载、跨重启 profile 保持与失效恢复仍缺少完整真实环境验收；真实 QQ 平台、公网 LLM 调用、真实 NAS SMB/NFS 挂载也待验收。
- 适配器驱动的是官方 Web K 页面而非公开 API，页面改版或风控变化可能导致读取、扫码或下载失败，需要更新适配器。
- 仓库没有 Docker 文件；Linux 原生与 ARM64、容器内 Chromium 均未形成已验证的支持矩阵。
- 单管理员、无内建播放器。自动开发仅限 Linux，依赖 bwrap、用户级 systemd 与 opencode，完整上线链路仍待真实环境验收。
- `allowLanAccess`（允许局域网访问）当前只存储不生效，不能作为访问控制。
- 备份不含媒体视频与 `session-secret.key`；profile 热拷贝可能不完整，恢复后可能需要重新扫码和重新对账。
- 自动换源仅适用于电视剧与非日期型（按集）综艺的 primary、enabled、watching 主订阅且仅定时触发；日期型综艺、电影和 fallback 不参与。分段合并需要 ffmpeg，分段号有缺口时不合并；真实跨卷发布与部分失败场景仍缺完整验证。

## 开发与测试

```bash
npm run typecheck          # TypeScript 类型检查
npm run build:web          # 构建 web 到 public/
npm test                   # 全量约 6–7 分钟；日常按影响面定向执行
node scripts/e2e-controlled.mjs   # 受控 E2E；基于 mock，不覆盖真实 Telegram/NAS
npm run dev                # 服务端 watch，默认 mock
npm run dev:web            # Vite 5173，/api 代理到 8787
npm run hooks:install      # 安装仓库钩子
```

测试使用 Node 24，服务端为 Fastify + `node:sqlite`，前端为 React + Vite。新增依赖前请先确认现有工具链；提交前按改动影响面选择测试，并重建前端产物。目录约定：

- `server/src/`：服务端、路由、调度与 worker、SQLite 迁移与 Telegram/下载/备份实现。
- `web/src/`：管理端 React 页面与组件；`shared/` 共享类型与状态分类；`scripts/` 维护与 E2E 脚本。
- `docs/`：API 契约、模块地图、验证记录与设计说明；`deploy/systemd/`：Linux 单元样例。

贡献前请阅读 [AGENTS.md](AGENTS.md)，遵循其中的写域、测试选择与证据要求。

## 文档索引

- [API 契约](docs/implementation/api-contract.md)
- [模块地图](docs/implementation/module-map.md)
- [验证记录](docs/implementation/verification.md)
- [自动值守计划](docs/implementation/ops-watchdog-plan.md)
- [QQ 机器人与 LLM 集成](docs/implementation/qq-llm-integration.md)
- [Telegram 适配器](docs/implementation/telegram-adapter.md)
- [systemd 部署说明](deploy/systemd/README.md)
- [截图清单](docs/assets/screenshots/manifest.json)

## License

[MIT](LICENSE) © 2026 Nelsontop
