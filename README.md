# 《尚公主》Telegram 自动追剧

通过已扫码登录的 **Chrome / Telegram Web K** 读取频道，无需申请 API ID、API hash，也不需要每次收验证码。

## 新系统：NAS Telegram 追剧与入库（VS01–VS09，实施中）

> 本仓库正在把旧的 Windows 单剧脚本改造成「NAS 常驻 + 网页管理」的新系统。本节是新系统的
> 运行方式；**再往下的章节是旧 Windows 脚本的历史说明（旧脚本已于 2026-10-27 移除，仅作迁移对照）**，
> 新系统验收前不要让两个执行器同时写同一个媒体目录（切换步骤见旧数据导入）。

### 组成

- 后端 `server/src/`：Fastify 5 + Node 24 原生 TypeScript（strip-only）+ `node:sqlite`；API、下载 worker、
  调度、备份/恢复、旧项目导入。默认端口 `8787`。
- 前端 `web/src/`：React 19 + Vite，iOS 风格；构建产物输出 `public/`，生产模式由后端同源提供并做 SPA 回退。
- Telegram 接入：Playwright + 专用无头 Chromium 承载官方 Web K（受控测试用 mock 适配器；真实扫码仍需人工验收）。
- 存储：SQLite 业务库在数据目录（本地文件系统），视频在媒体目录；二者分离，备份不含视频。

### 本机开发

```powershell
npm ci
npm run build:web                 # 生成 public/（生产模式前端）
npm run dev                       # http://127.0.0.1:8787 ，首次打开进入初始化
npm test                          # node --test server/test/**/*.test.ts
npm run typecheck
node scripts/e2e-controlled.mjs   # 受控应用 E2E：mock Telegram + 真实 SQLite/HTTP/文件
```

首次初始化（也可用 API）：设置管理员用户名/密码（≥8 位）、时区、下载目录与媒体目录；
媒体目录必须是已存在且可写的路径（应用不会为媒体目录自动创建同名回退目录）。

### Telegram 真实扫码（本机/非 Docker）

默认 `TELEGRAM_ADAPTER=mock` 时，来源页的二维码是测试夹具画的占位图，**手机扫不出内容**（页面会显示黄色提示）。
要真实扫码，用 Playwright 适配器启动，并确保服务器能访问 `web.telegram.org`。

网络代理有两种配置方式，**应用内设置优先于环境变量**：

- 推荐：登录网页 →「设置 → 网络代理」→ 打开开关，填 `IP:端口`（例如 `127.0.0.1:3067`），协议默认 `socks5`；
  保存后到「来源」页重新连接 Telegram 即生效（无需重启服务）。
- 或者部署时用环境变量（Docker/Compose 常用）：`TELEGRAM_PROXY_SERVER=socks5://127.0.0.1:3067`，
  可选 `TELEGRAM_PROXY_USERNAME` / `TELEGRAM_PROXY_PASSWORD` / `TELEGRAM_PROXY_BYPASS`。

```powershell
# 本机示例：Chromium 与 Playwright 适配器，代理在网页设置里填 127.0.0.1:3067
$env:CHROMIUM_EXECUTABLE = 'C:\Users\<你>\AppData\Local\ms-playwright\chromium-1234\chrome-win64\chrome.exe'
$env:TELEGRAM_ADAPTER = 'playwright'
node server/src/index.ts
```

打开「来源」页点「连接 Telegram」：后端会启动无头 Chromium → 打开官方 Web K → 把真实登录二维码
转成 PNG 交给前端；二维码会随官方页面轮转，前端每 3 秒刷新，用手机 Telegram
「设置 → 设备 → 扫描二维码」在有效期内扫码即可。若账号开启两步验证，会再要求输入密码。
授权成功后完整 profile 持久化在 `data/browser-profile`（Docker 中为 `/browser-profile` 卷），
重启服务无需重新扫码。

排错：若页面提示“页面已打开但未能提取登录二维码”，先确认服务器到 Telegram 的连通性（直连被墙时
必须配代理）；代理不可用时连接会失败关闭并给出中文原因，不会伪装登录成功。`GET /api/diagnostics`
的 `networkProxy` 字段会显示当前生效的代理来源（设置/环境变量）。

### Docker（NAS 部署）

```bash
# 先准备宿主路径；/media 必须是已存在的 NAS 共享或已由宿主挂载的路径
CONFIG_DIR=/volume1/docker/drama/config \
BROWSER_PROFILE_DIR=/volume1/docker/drama/browser-profile \
DOWNLOADS_DIR=/volume1/docker/drama/downloads \
MEDIA_DIR=/volume1/media/drama \
docker compose up -d --build
```

四卷与容器内目录约定见 [方案 §10](docs/nas-drama-system-plan.md)；镜像内以非 root `node`
（uid 1000）运行，共享目录需给该 UID/GID 写权限（或用 `user:` 覆盖）。业务库与浏览器 profile
不能放在远程 SMB/NFS 上。**注意：当前未在真实 Docker/NAS 上构建验证**，状态见
[验证记录](docs/implementation/verification.md)。

### 旧项目导入（VS08）

**仓库不再内置旧 JSON 样本**（`config.json` / `episodes.json` / `state.json` /
`archive-state.json` 已于 2026-10-27 清理时删除）。导入时请把旧 JSON 放到任意可访问目录
（如仓库外的 `legacy-data/`，容器内建议 `/config/legacy`），并把该目录传给导入接口/页面：

- 网页「导入」页先 dry-run 预览（不写库），或 `GET /api/import/legacy/preview?dir=/config/legacy`；
- `POST /api/import/legacy/run { dir, confirm: true }` 正式导入；同一输入（目录 + 旧 JSON 哈希）
  重复导入返回原批次，不重复建剧/集/媒体。
- 未显式传 `dir` 时预览会回退到默认目录；仓库根已无旧 JSON，会返回“没有可识别的旧项目数据文件”，
  属预期，请改用 `dir` 指定包含旧 JSON 的目录。

认领规则：只有「文件存在 + 大小一致 + 旧记录可信 SHA-256 与实际文件一致」才记为已入库；
缺文件、缺哈希、state 与 archive-state 记录冲突一律进入待核对；旧 JSON 与旧视频只读，
不移动、不改名；导入的订阅默认未启用，需人工确认后开启。切换写入方前务必停掉旧调度与旧归档执行器。

预览扫描有边界：只扫描当前媒体根与可本地解析的旧媒体根，显式跳过 `node_modules`、`.venv`、
`.git`、`research`、`artifacts`、`public`、`data`、`docs`、`web`、`server`、`tools`、`scripts` 等目录，
最多索引 5000 个媒体文件（超出会截断并在 `warnings` 说明）；不可达的 UNC/NAS 路径不会被主动探测，
旧文件按文件名映射到当前媒体目录。响应中的 `scan` 字段可查看本次扫描的根与文件数。

### 备份 / 恢复（VS09）

- 网页「备份」页或 `POST /api/backup`：进入维护态 → `VACUUM INTO` 一致性快照 → 生成
  `manifest.json`（版本、schema、文件清单 + SHA-256、是否含 profile、恢复步骤）→ 写 `backups` 行。
  浏览器 profile 为**冷备**，必须已停止 Chromium。
- `GET /api/backups` 列表；`POST /api/backups/:id/verify` 逐文件校验哈希。
- 恢复到空数据目录：
  `node scripts/restore-backup.mjs --backup <id|备份目录> --data-dir <空目录>`；
  非空目录需 `--force`（覆盖前把已有 `app.db` 另存为 `app.db.pre-restore-<时间戳>`）。
  恢复后按输出提示重新登录；浏览器授权可能需要重新扫码。
- 备份**不含**媒体视频；恢复前确认 `/media`、`/downloads` 绑定路径仍正确。

### Windows UNC / SMB 媒体目录（NAS 网络共享）

媒体目录可以直接使用 Windows 网络共享（UNC），例如 `\\jingqi-nas\影视\电视剧`（本机已实测可达、
可写、可读、可建身份标识）。**只有媒体目录可以放网络盘**：

- ✅ 可放网络盘：媒体目录 `mediaDir`（归档最终文件）。
- ❌ 必须留在本地磁盘：业务数据库 `app.db`（SQLite/WAL 在 SMB/NFS 上不安全）、浏览器 profile、
  下载暂存 `downloadsDir`（归档前的大量写入不应走网络盘）。应用不会自动把这三者放到网络盘。
- 设置路径后**需要重启应用**才生效（设置行落库即可，内存缓存随重启刷新）。保存时页面会做真实
  写入/读取探针；网络路径的剩余空间通过 `fs.statfs`（`bavail × bsize`）读取，取不到时显示“—/未知”
  而不是 0。
- 媒体目录根会写一个 `.drama-storage-id` 身份标识文件，`settings.mediaIdentityLabel` 必须与它一致；
  页面显示“目录标识不匹配”说明两者不一致（换盘/重装/未写标识），修复方式见下。

迁移与回退（保守做法，已用于 2026-10-27 的 NAS 切换）：

1. 先备份本地业务库：`VACUUM INTO` 生成一致性快照（不要直接复制运行中的 `app.db`+WAL）。
2. 对 `media_files` 的每条相对路径核对 NAS 上是否已有同名文件：存在且 `size`+`sha256` 与库一致
   → 不复制；不一致 → **禁止覆盖**，停止切换并排查；缺失 → 复制后逐个校验 SHA-256，本地文件保留。
3. 在 NAS 根写 `.drama-storage-id`（新 label），只把 `settings` 行里的 `mediaDir` /
   `mediaIdentityLabel` 改为新值，`downloadsDir` 保持本地；重启应用后在设置页确认探针全绿。
4. 回退：把 `settings.mediaDir`/`mediaIdentityLabel` 改回原本地目录与旧 label 并重启即可——本地媒体
   文件在切换时未删除，可直接回退。
5. 风险：SMB 断连/延迟会让归档进入 `waiting_storage`（保留暂存、不会静默写本地回退目录），恢复连接
   后由调度/对账继续；大文件归档耗时取决于网络带宽；NAS 端权限/凭据（Win32 53/1326）需先解决。

### QQ 群机器人（指令触发）

`server/src/services/qq/` 提供官方 QQ 机器人入口：群里 @机器人 发送纯文本即可触发追剧流程。
默认只用固定指令规则解析；在网页端开启「自然语言指令（LLM）」后，每条消息会先由 LLM 做
**意图分类**，再落到同一套白名单（追剧 / 查进度 / 选候选 / 帮助），白名单之外一律拒绝且不写业务数据。

- `想看 <剧名>` / `追 <剧名>` / `订阅 <剧名>`：复用或创建剧集 → 自动绑定现有来源频道（优先「默认来源」，
  否则按命中集数打分）→ 建订阅并立即扫描下载；出现多个候选剧集或候选来源时回复 `选 N`。
- `状态 [剧名]`：覆盖率、缺集、下载中/失败、最近入库；不写剧名则看本群最近一次追剧。
- `帮助`：指令说明与权限说明。
- 自然语言（需先启用 LLM 并保存 API Key）：如「我想追庆余年」「帮我看看更新到哪了」会被分类成
  `watch/status/choose/help/unsupported/reject`；属于追剧但系统暂未开放的操作（停止追剧、列表、
  补单集等）回复「暂不支持」，闲聊/写代码/系统操作等一律拒绝。LLM 未配置、超时、报错或输出非法
  JSON 时**自动回退规则解析**，机器人不会因此不可用。LLM 只输出一个受校验的 JSON 意图，不执行
  工具、不访问数据库/文件/网络，执行层只认 6 种意图（提示注入最多导致误判，不会越权操作）。
- 其它文本在 LLM 关闭时按「未识别指令」回复用法提示，不产生业务副作用。
- 每条指令都会记录意图来源（`llm` / `rules` / `fallback`）与脱敏后的意图 JSON，网页「指令日志」可查。

配置在网页「设置 → QQ 机器人」：启用开关、AppID/AppSecret（Secret 只存 AES-256-GCM 密文，接口只返回掩码）、
群白名单（留空表示任意群可用）、默认来源频道、默认画质（默认 4K，无 4K 时自动降级到可用画质并说明）、
主动通知开关与成员/群限流；以及「自然语言指令（LLM）」分区：启用开关、接口地址、模型、API Key
（password 输入，留空保持既有密文，接口只返回 `****abcd` 掩码）、超时（毫秒）、清除已保存 Key、
「测试解析」（只分析不执行，不写指令/业务表）。指令与回复均落 `qq_commands`/`qq_replies` 供网页审计。
真实 QQ 平台接入（AppID/AppSecret + 机器人进群 @ 测试）与真实公网 LLM 调用属待验收项。

LLM 相关环境变量（仅作为**设置默认值**，网页保存后以设置为准）：

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `QQ_LLM_ENABLED` | 默认是否启用自然语言意图分析（`1/true/yes/on`） | 关闭 |
| `QQ_LLM_BASE_URL` | OpenAI 兼容接口地址（请求发往 `<baseUrl>/chat/completions`） | `https://api.deepseek.com/v1` |
| `QQ_LLM_MODEL` | 模型名 | `deepseek-chat` |
| `QQ_LLM_TIMEOUT_MS` | 单次请求超时毫秒（1000–15000） | `6000` |
| `QQ_LLM_API_KEY` | API Key 回退来源；网页保存的 Key 只以 AES-256-GCM 密文存于 `qq_llm_credentials` | 无 |

如果使用 **OpenCode Go**：在「自然语言指令（LLM）」里把接口地址填
`https://opencode.ai/inference/go/openai/v1`、模型填 `deepseek-v4.1-flash`。服务端检测到
`opencode.ai` 域名时会自动附加 `x-opencode-session` 请求头（按 QQ 群稳定派生，避免网关返回
`400 MissingSessionID`），并对所有 LLM 请求发送固定 `User-Agent: drama-tracker-qq-bot/1.0`。
其它 OpenAI 兼容服务（DeepSeek 官方 / OpenAI / 本地 Ollama 等）照常填接口地址与模型即可，不会附加
该自定义头。

契约与实现细节见 [QQ 自然语言指令契约](docs/implementation/qq-llm-intent.md)；
真实端到端仍待（真实 QQ 群 / 真实公网 LLM Key）。

### 关键文档

- [实施契约](docs/implementation/api-contract.md)：API、数据与文件所有权
- [系统方案](docs/nas-drama-system-plan.md)、[垂直任务与逐片验收](docs/vertical-delivery-plan.md)
- [验证记录与证据矩阵](docs/implementation/verification.md)：已通过项、待验收项与外部条件

## 已启用的配置

> **历史说明（2026-10-27）**：以下章节描述的旧 Windows 脚本（`tracker.mjs`、`archive.mjs`、
> `check_startup.mjs`、`install_task.ps1`、`run.ps1`、`立即检查.cmd` 及其测试）以及旧状态 JSON
> 样本已于 2026-10-27 移除，**相关命令/路径不再存在，仅作历史迁移参考**。新系统请使用上面的
> 「新系统」章节。

| 项目 | 设置 |
|---|---|
| 频道 | https://t.me/tengxun4k （4K影视剧场） |
| 话题 | `#尚公主` |
| 画质 | `4K` |
| 首次运行 | 补齐第 1–8 集，约 9.0 GB |
| 后续运行 | 每天北京时间 **22:30** 检查新增集数 |
| 本地下载暂存 | `D:\电视剧\尚公主` |
| NAS 保存目录 | `\\jingqi-nas\影视\电视剧\尚公主` |
| Windows 任务名 | `TelegramDramaTracker-ShangGongZhu` |

2026-10-25 已在登录后的频道验证：第 1–8 集均为 Telegram 视频附件，尺寸为 3840×2160，无需进入评论区寻找网盘。程序排除同集的 `#1080` 版本和没有视频的合集消息。

## 使用

- 自动执行：Windows 任务计划程序每天 22:30 启动。
- 手动执行：双击本目录的 `立即检查.cmd`。
- 查看进度：`status.json` 和 `tracker.log`；视频目录中的 `.part` 表示尚未完成。
- 查看已完成集数：`state.json`。
- 当前批次 NAS 迁移进度：`archive.log`、`archive-state.json`。
- 查看最近搜索结果：`episodes.json`。
- 停用：在 Windows 任务计划程序中禁用上述任务，已下载的视频会保留。
- 重新安装任务：在 PowerShell 7 中运行 `./install_task.ps1`。

电脑需要开机且 Windows 用户保持登录，锁屏可以。Chrome 未运行时会尝试启动它。请保留此次扫码使用的 Chrome 用户配置、Telegram 登录状态和远程调试开关；运行时不要关闭程序创建的 Telegram 标签页。网络需要能够连接 Telegram。

关机或未登录时无法下载，错过执行时间后会在设备恢复可运行状态时补跑。网页登录过期会在 `last_error.json` 和日志中记录“请重新扫码”，届时打开 https://web.telegram.org/k/ 再登录。

调试连接会复用常驻的 web-access Proxy。新建 Telegram 标签页也使用同一条已授权连接，不再额外建立激活标签页的调试连接。日常保持 Chrome 与 Proxy 运行时，无需为每次检查重新确认。按照用户选择保留当前浏览器；Chrome 重启、Proxy 重启或连接断开后，Chrome 仍可能要求重新确认调试权限。

## 下载与去重

按集数从小到大下载，文件名如 `尚公主.E01.4K.mp4`。完整接收、MP4 文件头有效且字节数与 Telegram 声明一致后，才移除 `.part` 后缀并记录成功。已完整保存的剧集会跳过，同集同画质重发只排队一次。

下载完成后自动迁移到 NAS 的剧名子目录。先复制为临时文件，核对源文件与 NAS 文件的大小及 SHA-256，一致后发布正式文件并删除本地副本。NAS 同名文件内容不符时不会覆盖，本地副本会保留。下一次检查会识别 NAS 中已有的完整剧集，不会因本地文件已迁走而重复下载。Windows 当前用户需要保有该 SMB 共享的访问权限。

2026-10-25 正在运行的旧下载进程由独立迁移进程逐集处理，无需中断或重新下载当前剧集。迁移进程仅在原下载进程结束后合并它的状态文件，避免覆盖正在下载的进度。后续每日任务直接在每集下载完成后迁移。

单集失败尝试三次，仍失败则记录错误并继续其它集数，下次运行重新尝试未完成的集数。**目前不支持断点续传**，重试会重新下载该集，已完成的其它集不会重下。首次补齐耗时取决于 Telegram 和本机网络速度。

`config.json` 只含频道、话题、画质、目录等设置，不保存 Telegram API 凭据。程序通过本机 web-access CDP Proxy 复用浏览器会话，登录凭据留在 Chrome，不会发送消息或自动关注其它频道。

## 验证

```powershell
node --test tracker.test.mjs archive.test.mjs
node tracker.mjs --scan
node check_startup.mjs
```

已验证话题和画质筛选、同集去重、排序、文件名和不完整文件校验；真实频道扫描找到 8 集。已检查真实视频流的 HTTP 200、`video/mp4`、声明长度及 MP4 文件头。新标签页后台初始化问题已复现，激活标签页后初始化及真实搜索的回归检查通过。

依据：[Telegram Web K 官方源码](https://github.com/morethanwords/tweb)、[Windows 每日触发器](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasktrigger)。Telegram 网页升级可能改变内部接口，届时程序会记录失败，需要更新适配代码。
