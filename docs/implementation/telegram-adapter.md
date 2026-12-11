# Telegram Web 适配器实现说明（Playwright + 官方 Web K）

日期：2026-10-26。对应任务：`task-5`「真实 Playwright Telegram Web 适配器」。
实现文件：

- [server/src/adapters/playwright.ts](../../server/src/adapters/playwright.ts)
- [server/src/adapters/playwright/browser.ts](../../server/src/adapters/playwright/browser.ts)
- [server/src/adapters/playwright/web-state.ts](../../server/src/adapters/playwright/web-state.ts)
- [server/test/10-playwright-adapter.test.ts](../../server/test/10-playwright-adapter.test.ts)

接口契约保持不变：[server/src/adapters/types.ts](../../server/src/adapters/types.ts) 的 `WebAdapter` / `AdapterError` 未改动。本适配器不新增 npm 依赖（仅使用已安装的 `playwright-core`），不使用 TDLib、不申请 API ID/Hash。

> **状态声明：真实扫码授权、真实频道分页、真实附件下载、profile 跨重启保持、授权失效恢复、Linux amd64/arm64 双架构，全部为「待验收」。**
> 本仓库当前只在 Windows 开发机完成了编译、单元测试与「启动 Chromium → about:blank → 关闭」的最小探测；
> 本机没有可用的真实 Telegram 账号测试链路，也没有 Linux 容器与目标架构证据，不得据此声称 VS02/VS03/VS04 通过。

---

## 1. 架构

```
WebAdapter 调用方（services/routes/worker）
        │  connect / getQr / submitPassword / status / listChannels / resolveChannel / scan / download / probe / shutdown
        ▼
PlaywrightTelegramAdapter（playwright.ts）
   ├── 生命周期与状态机：connect / disconnect / status / probe / shutdown
   ├── 单实例 profile 锁：<dataDir>/browser-profile/.adapter-profile.lock
   ├── Chromium 发现与最小探测：browser.ts
   ├── QR / 密码 / 页面能力页面探针：web-state.ts（page.evaluate）
   ├── 频道解析、分页、附件元数据映射
   └── 下载：页面侧 Service Worker 流 + Node 侧边写边算 SHA-256、AbortSignal、onProgress
        ▼
playwright-core chromium.launchPersistentContext(<dataDir>/browser-profile, { headless: true, executablePath, args })
        ▼
官方 Telegram Web K（https://web.telegram.org/k/）
```

关键边界：

1. **浏览器是日常执行依赖。** 扫码后浏览器不能退出；授权状态留在完整持久化 profile（localStorage/IndexedDB 等由官方 Web 自己管理），业务库和日志不保存 token、密码、二维码。
2. **绝不回退引擎。** 没有 Chromium、页面对象缺失或超时，一律抛 `AdapterError` 失败关闭，不伪装成功、不切回 mock、不拼接旧下载字节。
3. **单写者。** 同一 `browser-profile` 目录同一时间只允许一个受管进程写入；第二个实例在启动 Chromium 之前就被拒绝。
4. **页面是唯一事实源。** 适配器只读取页面可观察状态与页面内官方管理器对象，不复制其凭据，不调用私有协议。

### 1.1 Chromium 与 profile

- profile 目录：`path.join(config.dataDir, 'browser-profile')`。
- 启动方式：`chromium.launchPersistentContext(profileDir, { headless: true, executablePath, args, locale:'zh-CN', serviceWorkers:'allow', acceptDownloads: true, viewport:{1280,900} })`；首次连接访问 `https://web.telegram.org/k/`。
- 可执行文件发现顺序（`findChromiumExecutable`）：
  1. `CHROMIUM_EXECUTABLE`（必须真实存在，否则视为未找到，**不会静默回退**）；
  2. 当前 `playwright-core` 注册的 Chromium 路径；
  3. Playwright 浏览器缓存（`PLAYWRIGHT_BROWSERS_PATH` / `%LOCALAPPDATA%\ms-playwright` / `~/.cache/ms-playwright` / macOS 缓存）中的 `chromium-*`、`chromium_headless_shell-*`；
  4. 系统浏览器（Windows Chrome/Edge/Chromium、Linux `/usr/bin/chromium` 等、macOS Chrome/Chromium/Edge）。
- 默认 headless 参数包含 `--no-first-run`、`--disable-dev-shm-usage`、`--disable-gpu`、`--mute-audio` 等；容器需要关闭沙箱时显式设置 `CHROMIUM_NO_SANDBOX=1` 才追加 `--no-sandbox`（默认不关闭）。
- `disconnect()` / `shutdown()` 只正常 `context.close()`，**不点击退出登录**，因此 profile 保留授权；普通停机不等于注销。

### 1.2 单实例 profile 锁

- 锁文件：`<profileDir>/.adapter-profile.lock`，内容 `{ pid, host, startedAt, adapter }`，以 `flag:'wx'` 原子创建。
- 已存在锁时：
  - 同主机且 `process.kill(pid, 0)` 表明进程存活（或报 `EPERM`）→ `AdapterError('unsupported')`，原因包含 pid/主机/启动时间与处理建议；
  - 同主机但进程已退出（`ESRCH`）→ 视为陈旧锁，删除后重试；
  - 来自其它主机（容器重建、卷迁移）无法核实 → **保守拒绝**，要求人工确认；
  - 锁文件内容损坏 → 拒绝并提示人工清理，避免误删活跃写入者。
- 进程退出钩子会尽力删除自己持有的锁；`releaseProfileLock` 还会核对 pid + startedAt，避免误删他人重建的锁。

### 1.3 页面生命周期与状态机

`TelegramConnectionState`：`disconnected → starting → (qr_pending → password_pending) → ready`，异常时 `error`。

```
connect()
  ├─ 已在运行 → 刷新页面快照后返回
  ├─ 无 Chromium → AdapterError('unsupported')，state=error（失败关闭）
  ├─ 取 profile 锁失败 → AdapterError('unsupported'|'storage')，state=error
  ├─ 启动持久上下文 → goto https://web.telegram.org/k/
  ├─ 轮询页面快照（最长 60s）
  │    ├─ 识别到 appImManager.managers + getHistory → ready（读取账号、build fingerprint）
  │    ├─ 识别到二维码画布/图片或扫码文案 → qr_pending
  │    └─ 识别到可见密码输入框 → password_pending（已扫码，需两步验证）
  └─ 超时/无法识别 → AdapterError('web_changed')
getQr()
  ├─ 非连接/已 ready → null
  ├─ 页面快照为 qr → 轮询提取二维码（canvas / img / svg）→ { dataUrl, expiresAt }
  └─ 8s 内提取不到 → AdapterError('web_changed')（QR 提取点失效）
submitPassword()
  ├─ 非 password_pending → AdapterError('not_connected')
  ├─ 在页面密码卡输入并提交（form.requestSubmit / 按钮 / Enter，不记录密码）
  ├─ 等待 ready → 成功
  ├─ 页面出现密码错误提示 → AdapterError('unauthorized')
  └─ 60s 未进入 ready → AdapterError('web_changed')
status()
  ├─ 浏览器运行中：轻量刷新页面快照（10s 超时），同步状态/账号/fingerprint
  └─ 未运行：返回内存中的状态（初始 disconnected）
```

状态语义补充：

- 已 `ready` 后如果页面回到二维码/密码界面，视为授权失效：清空账号标识，`qr_pending` + `lastError='授权已失效，请重新扫码登录'`。
- 页面崩溃（`page.on('crash')`）→ `error`；浏览器上下文被外部关闭 → `disconnected` + 原因，并释放锁。
- `status()` 读取页面失败不会把状态硬切为 error，只更新 `lastError`，避免一次抖动造成任务侧误判。

### 1.4 二维码过期时间（近似，不是官方 API）

官方 Web 的登录二维码 token 会自动轮换，页面不会暴露过期时间。适配器按「最近一次观测到 QR dataURL 变化的时间 + TTL」给出 `expiresAt`，TTL 默认 30 秒，可用 `TELEGRAM_QR_TTL_MS`（≥5000）覆盖。这是**适配器侧近似值**，不是从页面读取的权威时间；前端应把它当作轮询提示，过期后重新 `GET /api/telegram/qr` 即可拿到新二维码。该行为属于「待验收」项。

### 1.5 运行期自动恢复（会话自愈）

实现文件：

- [server/src/services/telegram-recovery.ts](../../server/src/services/telegram-recovery.ts)（判定/退避/tick/健康态）
- [server/src/workers/telegram-recovery.ts](../../server/src/workers/telegram-recovery.ts)（槽位注册，`everyMs: 15_000`）
- [server/test/135-telegram-recovery.test.ts](../../server/test/135-telegram-recovery.test.ts)

#### 1.5.1 为什么需要它（2026-12-11 事故背景）

运行期 P1（incident id=3，occurrences=18）时间线：

| 时间（Z） | 事件 |
| --- | --- |
| 04:55 | 进程重启，启动恢复开始 |
| 05:01:06 | 启动恢复 4 次尝试全部失败（`net::ERR_TIMED_OUT`），记 final error |
| 05:01–10:39 | **5 小时 38 分钟没有任何 connect/restore 尝试**：`telegram_profile.state='error'` 一直不动，scheduler 每 2 分钟以 `adapter_offline` 跳过全部订阅 |
| 10:39 | 人工 `systemctl restart` |
| 10:40:31 | 回到 `ready` |

根因不是「一次连接失败」，而是**失败之后没有任何运行期重试路径**：`restoreTelegramSessionOnStartup()`（§上文「服务重启后自动恢复」）只覆盖进程刚启动的那一刻，退避用尽就彻底停下。于是网络/代理恢复、页面崩溃、浏览器被外部关掉，都只能靠人工重启解决。

#### 1.5.2 判定表（每 15 秒一拍，**按下列顺序**判断）

| 顺序 | 条件 | 结论 |
| --- | --- | --- |
| 1 | `adapter.mode !== 'playwright'` | 直接返回：mock 没有持久登录，**绝不**为此启动浏览器 |
| 2 | 未 `arm`（启动恢复还没结算） / 本轮 `inFlight` | 返回（单飞；15s 槽位自带互斥，这里再保一层） |
| 3 | `telegram_profile.state === 'ready'` | 清零 streak / 退避 / pause / lastError，**不 connect**（人工扫码恢复也算） |
| 4 | `pausedReason !== null` | **不 connect**，只做一次低频状态复核后返回（见 §1.5.4） |
| 5 | `state ∈ {error, disconnected}` | 才进入重连判定 |
| 6 | `state ∈ {starting, qr_pending, password_pending}` | 一律不碰：这三个状态需要人 |
| 7 | `connectedAt === null`（从未授权）或 `isTelegramSessionRevoked()` | 返回（只能人工扫码） |
| 8 | `nextAttemptAt` 未到期 | 返回（15s 拍只意味着「最多晚 15 秒尝试」） |

**第 3 条必须排在第 4 条之前**（不是排版问题，是判定顺序问题）：pause 的来源之一是「connect 后落到二维码/两步验证界面」，而管理员随后在页面上扫码/输密码把会话拉回 `ready` 时**不经过 `POST /connect`**——镜像由 UI 轮询 `/api/telegram/status` 更新。若 paused 先返回，镜像永远等不到 `ready`，这次 pause 会一直留到进程重启，之后任何运行期崩溃都不再自愈（等于把切片的价值全部抵消）。

#### 1.5.3 退避表与事件文案

同一轮连续失败次数 `streak`：

| streak | 1 | 2 | 3 | 4 | ≥5 |
| --- | --- | --- | --- | --- | --- |
| 下次尝试 | +1 分钟 | +2 分钟 | +5 分钟 | +10 分钟 | +15 分钟（封顶） |

- 码属于 `unsupported` / `browser_launch_failed` / `unauthorized` → 改走 **30 分钟**（`HARD_FAILURE_DELAY_MS`）：等网络不会让 Chromium 变得可运行，用 1 分钟的节奏重试只会把同一个错误刷进 events。
- `connect()` 成功但 `refreshStatusFromAdapter()` 回报的状态不是 `ready` → 记一次失败并继续退避（不当作成功）。
- 事件（`category: 'telegram'`）：
  - 成功：`Telegram 会话已在运行期自动恢复（第 N 次尝试）`（info，一条，N = 进程内累计尝试数）；
  - 失败：`Telegram 会话自动重连失败：<reason>；约 X 分钟后重试`（warning，**同一轮失败链只记第一条**，后续失败只更新健康态）；
  - 转入人工：`Telegram 会话需要人工处理：当前状态 qr_pending（需要重新扫码/两步验证），自动重连已暂停`（warning，一条）。
- 成功恢复后 `applyAdapterStateToSources('ready')` 把来源从 `reauth_required` 恢复为 `unknown`（等下一次扫描重新判定）。

#### 1.5.4 转人工与暂停

| 触发 | 处理 |
| --- | --- |
| `connect` 后落到 `qr_pending` / `password_pending` | `pauseTelegramRecovery('需要重新扫码/两步验证')` + 一条 warning，停止自动重连，等人工扫码/两步验证 |
| `POST /api/telegram/connect` 成功 | `armTelegramRecovery()`：解除扫码/两步验证暂停，自愈重新接管 |
| `POST /api/telegram/password` 进入 `ready` | `armTelegramRecovery()` |
| `POST /api/telegram/disconnect` | **先** `pauseTelegramRecovery('管理员主动断开')` **再** `disconnect()`：否则下一拍（≤15 秒）的自动重连会把管理员的注销立刻抵消 |
| 启动恢复 promise 结算（成功或失败） | `armTelegramRecovery()`（[server/src/index.ts](../../server/src/index.ts)，仍是「先启动恢复、再 `startWorkerLoop`」且不 await HTTP） |

**paused 不是「什么都不做」，而是「不 connect，只做低频状态复核」**（判定表第 4 条）：

- 管理员主动断开的场景，`state` 仍是 `disconnected` → 复核只是重复写回 `disconnected`，**不会被自动拉起**；
- 扫码/两步验证的场景，人把页面拉到 `ready` 后镜像由 UI 轮询写回，下一拍走判定表第 3 条清掉 pause，再下一拍起恢复正常自愈——pause 不会留到进程重启。

#### 1.5.5 崩溃/被关掉/人工恢复的可见性（低频复核）

`telegram_profile.state` 是适配器状态的**镜像**，只在有人调用 `refreshStatusFromAdapter()` 时更新：`/api/telegram/status`、`/api/diagnostics`、`/api/sources` 的同步、启动恢复。

而这两条路径**只改内存态、不写库**：

- 页面崩溃：`playwright.ts` 的 `attachPageEvents`（`page.on('crash')`）→ 内存 `error`；
- 浏览器被外部关掉：`wireContextEvents` 的 `context.on('close')`（[playwright.ts:2294–2312](../../server/src/adapters/playwright.ts)）→ 内存 `disconnected` 并释放 profile 锁。

没有任何 worker 周期性把适配器状态写回镜像，所以「谁都不刷新 → 库一直是 `ready`」是默认结果。因此 tick 在 `ready` 与 `paused` 两个分支都做一次 **5 分钟节流**的真实状态复核（12 次/小时，低于调度扫描本身的 `status()` 调用量）：

- `ready` 分支：崩溃/被关掉 → 镜像变 `error`/`disconnected` → 下一拍进入重连路径；
- `paused` 分支：人工扫码已恢复 → 镜像变 `ready` → 下一拍清掉 pause。

复核失败只吞掉，不改变任何结论；两个分支都**不会**因此发起 `connect`。

正向副作用（保留，不改规则）：镜像被及时刷新后，自愈反复失败时的 `error`/`lastError` 也会正常出现在镜像里，值守侧的 `network.telegram_error` 规则因此不会因为「库一直停在 ready」而沉默——本切片没有改动任何 watchdog 规则。

#### 1.5.6 观测

`GET /api/health` 新增 `telegramRecovery`（纯内存，不读库、不碰适配器，因此适配器离线时健康检查照样成功——离线正是它要报告的事实）：

```json
{
  "telegramRecovery": {
    "armed": true,
    "pausedReason": null,
    "inFlight": false,
    "streak": 0,
    "attempts": 3,
    "nextAttemptAt": null,
    "lastAttemptAt": "2026-12-11T05:41:12.000Z",
    "lastError": null
  }
}
```

`armed=false` + `pausedReason=null` 表示「启动恢复还没结算」；`pausedReason` 非空表示人在接管；`streak>0` + `nextAttemptAt` 就是下一次重连时间。

---

## 2. 页面对象依据与能力探测点

依据来源：

- [docs/research-headless-telegram.md](../research-headless-telegram.md)：官方 Web K 的扫码/两步验证流程、持久化 profile、页面可独立更新因此必须做能力探测。
- `research/appMessagesManager.ts` / `research/web-index.js`：页面内管理器对象与页面状态痕迹（`appImManager.managers`、`rootScope`、`downloads` 计数等）。
- 仓库根旧 Windows 脚本 `tracker.mjs`（**已跑通的旧原型，历史证据；该脚本已于 2026-10-27 移除**，当时经 CDP 驱动桌面 Chrome）：证明下列对象在线上页面确实存在且用法如下：
  - `window.appImManager.managers`（登录后可用）；
  - `managers.appUsersManager.resolveUsername(username)`；
  - `managers.appMessagesManager.getHistory({ peerId, limit, offsetId })`：**当前 Web K 构建对非搜索的全量历史只返回 `{count, history:[mid...], isEnd}`，`messages` 为 `undefined`**；完整消息需要逐条 `await getMessageByPeer(peerId, mid)` 取回。旧构建与搜索路径仍返回 `result.messages`。两种形状都消费 `result.isEnd.top` / `result.flood`，实现见 §2.3；
  - `window.appDownloadManager.downloadToDisc(options, true)` → `options.downloadId` → `fetch('d/' + downloadId)` → `response.body.getReader()`。

适配器中的探测点（缺失即 `web_changed`，不猜）：

| 能力 | 探测内容 | 缺失时 |
| --- | --- | --- |
| 已授权 | `appImManager.managers` + `appUsersManager` + `appMessagesManager.getHistory` | 继续识别登录页，超时即 `web_changed` |
| 账号标识 | `managers.rootScope.myId`（仅接受数字/数字字符串）；否则 `await appUsersManager.getSelf()`；用户资料用 `getUser`（需 await）的 `username/first_name/last_name` | 账号字段为 null，不阻塞登录判定 |
| 频道解析 | `resolveUsername`；数字 id 走 `await appChatsManager.getChat(chatId)`，不可用时回退 `await appPeersManager.getPeer(peerId)` | `web_changed`（或对已知错误映射为 not_found/unauthorized） |
| 频道列表 | 当前构建 `dialogsStorage.getFolderDialogs` 已不存在；回退到聊天列表 DOM 的 `[data-peer-id]`，每条用 `await getChat/getPeer` 补全标题、用户名与访问权限（旧构建仍优先 dialogs API） | 两种来源都无 → `web_changed` |
| 历史分页 | 优先 `result.messages`（旧构建/搜索）；否则 `result.history` mid 数组 + ≤8 并发 `await getMessageByPeer`；`result.isEnd.top` 判定结束；`result.flood` 映射限流 | `web_changed` / `flood_wait`；**history 非空但 0 条可组装 → `web_changed`（全部抛错则 `network`），绝不静默返回 0 条** |
| 附件元数据 | `message.media.document` 的 `id`、`size`、`mime_type`、`documentAttributeFilename` | 无文档附件的消息返回空 attachments（图片消息暂未映射） |
| 附件下载 | `appDownloadManager.downloadToDisc` 存在且返回 `downloadId`；`navigator.serviceWorker.controller` 已接管；`fetch('d/<id>')` 返回 body | `unsupported`（Service Worker/下载管理器不可用）或 `network` |
| build fingerprint | 页面 `script[src]`（带哈希 bundle 名）+ manifest href + title，SHA-256 取前 16 位，形如 `webk-xxxxxxxxxxxxxxxx` | 资源列表为空则为 null |

页面侧实现全部是 `page.evaluate` 的函数；这些函数**不引用模块作用域变量**（Playwright 只序列化函数体，引用模块变量会在页面内报未定义），参数显式传入，返回值均为可序列化对象。

### 2.1 消息、附件与链接映射

- `messageKey` = `String(message.mid)`；`link` = `https://t.me/<username>/<message.id>`（仅当频道有公开 username 时，否则 null，避免伪造）。
- `postedAt` = `message.date`（Unix 秒）转 ISO；`text` = `message.message`。
- `attachmentKey` = 文档 `document.id`；`fileName` 优先 `documentAttributeFilename.file_name`，否则按 mime 生成 `telegram-<id>.mp4/.mkv/.webm`；`sizeBytes` = `document.size`；`mimeType` = `document.mime_type`。
- 分页游标 = 本页页面顺序中的最后一条（最旧一条）消息的 `mid`；`history` 路径下即使个别 mid 暂时取不到消息也按页尾 mid 推进，避免死循环。`nextCursor=null` 当且仅当 `isEnd.top`、本页 0 条、或游标没有推进（防御死循环）。返回值按 `postedAt` 升序排列，便于上层匹配器/展示稳定。
- 已知限制：图片消息（`messageMediaPhoto`）与相册/多附件消息的下载暂未映射为附件；当前只保证文档/视频附件（追剧主场景）。这是实现边界，真实频道验证时需确认。

### 2.3 当前 Web K 构建差异与适配点（2026-10-27 实测）

诊断（[diagnostics-0messages.md](diagnostics-0messages.md)）与真实频道验证（§6.1）确认了以下构建差异，均已在代码中适配：

1. **全量历史分页只给 mid**：`getHistory({peerId, limit, offsetId})` 返回 `{count, history:[number mid...], isEnd, offsetIdOffset, messages: undefined}`。旧实现把 `undefined` 当空数组，导致「扫描 0 条 + 来源 healthy」的静默假成功。现在优先 `result.messages`（旧构建/搜索），否则用 `history` + `await getMessageByPeer` 组装；history 非空却 0 条可组装时失败关闭。
2. **manager 方法代理为 Promise**：当前构建把 `getChat` / `getPeer` / `getMessageByPeer` 等代理到 worker，返回 thenable，必须 `await`。同步消费会得到 Promise 对象（自身是 object，因此旧代码的 `isObj` 判断不会报错，而是静默拿不到 `.media`）。
3. **`dialogsStorage.getFolderDialogs` 不再暴露**：频道列表不可再用 dialogs API；改为「能力探测 + DOM `[data-peer-id]` 回退 + await getChat/getPeer 补全」。DOM 只覆盖已渲染会话，原因字段会明确标注来源，不会伪装成完整列表。
4. **`rootScope.myId` 可能是代理函数**：不再把函数源码 `String(myId)` 写进账号标识；仅接受数字/数字字符串，否则用 `await appUsersManager.getSelf()` 取当前用户。
5. **`inputFilter` 不是全量历史的必要条件**：扫描请求已移除 `inputFilter`，语义明确为「按 mid 偏移读全量历史」，而不是搜索命中集。

回归防线：`server/test/16-scan-history.test.ts`（15 例）用 fake globals / fake `page.evaluate` 直接调用页面探针与适配器 `scan()`，覆盖 `messages`/`history` 双路径、`peer_mid` 字符串、history 非空但全空/全抛错（页面级与 AdapterError 级）、部分缺失、游标推进、DOM/dialogs 频道列表、数字 id await、下载回退 await。


### 2.2 下载实现

1. 从扫描缓存（页面内 `__dramaAdapterMessages`，按 `channelKey:mid` 缓存，上限 4000 条）取原始消息；缓存缺失时回退 `appMessagesManager.getMessageByPeer(peerId, mid)`；仍取不到 → `attachment_unavailable`。
2. 调 `appDownloadManager.downloadToDisc({ media: document, fileName }, true)`，读取同步写回的 `options.downloadId`；取不到 → `unsupported`（Service Worker 未就绪/Web 构建变更）。
3. `fetch('d/' + downloadId)` 得到响应流，分片读取（每批最多约 1 MiB / 2 秒），base64 传回 Node。
4. Node 侧以 `open(destPath, 'wx')` 打开目标（**拒绝覆盖已存在文件**），逐片 `hash.update` + `write`，累计字节并调用 `onProgress(bytes, totalBytes)`。
5. 结束条件：流 `done`；若附件声明了 `size` 而收到字节不等 → `network`（提前结束/超长都失败；不拼接旧文件，不复用截断内容）。
6. 失败/取消时关闭句柄并删除本次创建的目标文件（避免把截断文件当成完整下载），`finally` 里始终停止页面侧流。
7. `AbortSignal`：每批之间检查 `aborted`；同时注册 abort 监听立刻取消页面 reader，最终抛 `AdapterError('network','下载已取消')`（与 mock 语义一致）。
8. 同一浏览器会话只允许一个下载进行中，第二个请求直接 `unsupported`，避免多个 Service Worker 流互相覆盖。
9. **下载流无响应阈值（task-14）**：页面侧每批读取默认 **60s** 无响应才判 `network`（原 15s 对 2.8GB 大文件过于激进）；
   Node 侧外层读超时 = 阈值 + 5s。env `DOWNLOAD_STREAM_IDLE_TIMEOUT_MS` 可配（夹取 15s–300s），
   下载开始/附件刷新会写 `adapter` 事件记录实际阈值。**其它 30s 超时（启动下载/扫描）不变。**
10. **附件引用刷新（task-14）**：页面返回的 `attachmentKey` 与请求不一致时，若扫描缓存 meta 的
   `fileName` 或 `sizeBytes` 与页面返回的文件名/大小一致，视为「同一附件的新引用」继续下载，
   并写 `adapter` 事件（旧/新 key 脱敏）；只有完全匹配不上才抛 `attachment_unavailable`。

#### 2.2.1 为什么不做断点续传（重要）

Telegram Web K 的下载通道是页面内 `appDownloadManager.downloadToDisc` + Service Worker
`fetch('d/<downloadId>')` 的流：

- 没有可持久化的 URL/ETag/`Range` 语义：`downloadId` 是页面内会话态，页面刷新或应用重启即失效；
- 流一旦中断只能重新 `downloadToDisc` **从头**拉取，无法从已写字节偏移续传；
- 伪造 resume（拼接旧 `.part`）会产出无法用 size+SHA-256 校验的混合文件，风险高于收益。

因此 task-14 **不做 resume**，改用「独立网络/恢复/硬失败预算 + 60s 流空闲阈值 + 附件引用刷新 +
重启重排」提高大文件成功率；每次重试从头下载，最终仍由大小与 SHA-256 校验保证正确性。

#### 2.2.2 阶段级恢复矩阵（task-21，不是字节续传）

下载与发布被拆成可判定的阶段；只有**完整且已校验**的暂存文件会被跨重启保留，partial 下载仍然重下：

| 中断阶段 | 磁盘状态 | 恢复动作 | 是否重新下载 |
| --- | --- | --- | --- |
| downloading（流中断/重启） | 暂存不完整、无 sha256 | 清理暂存，重新排入下载队列 | **是**（Web K 流无 Range，不能字节续传） |
| verifying（已下完未校验） | 字节可能完整但未记录 verified | attempt 有 bytes+sha 且文件 size/sha 匹配 → 复用；否则清理重下 | 视校验结果 |
| archiving（已 verified，归档中断） | attempt.state=verified + 完整暂存文件 | 保留暂存；启动对账/重排后**跳过 adapter.download**，直接重新校验/归档 | **否** |
| published（目标已写入，DB 未更新） | `task.target_path` 目标存在且 size/SHA 与 intent/verified attempt 一致 | **启动对账优先直接写 media_files、任务 completed、清暂存**，不 requeue、不覆盖目标 | **否** |
| published 但目标 hash 不符 | 同名目标内容不同 | 转 `needs_review` 冲突，**保留暂存**，不重下、不覆盖 | 否 |

实现要点：`processTask` 下载前用 `latestStagedAttempt` 校验 size+SHA，命中则新建 attempt 指向同一
`staged_path` 并直接进入 verifying/archiving（事件「复用已校验暂存文件，跳过重新下载」）；
`requeueExpiredLeases` 只删除 partial 暂存（无 sha / 大小不符 / 文件缺失），verified 暂存保留并记事件；
`reconcileOnStartup` **先**用 archive intent / 已存在目标做「已发布目标」判定并完成，**再** requeue
剩余过期租约，避免把已完成的发布任务降级为重下。

#### 2.2.3 归档阶段进度与心跳（task-23）

下载完成后写 NAS 可能持续数分钟（真实案例 2.85GB：copy 424s + 远端校验/rename 127s），期间下载进度
已是 100%，必须单独暴露归档进度，否则任务页/状态回复看起来像卡死：

- `download_tasks.archive_phase`：`copying` → `verifying` → `publishing`（非归档时为 NULL）；
- `archive_progress_bytes/archive_total_bytes`：copy 阶段按流式字节累计，**节流 2s 写库**；完成时
  progress=total、phase 清空；失败/重试/cancel/needs_review 时 phase+bytes 清零；
- 每 30s 一条 `archive` 心跳事件（phase/bytes/total），便于区分「慢」与「真卡住」；
- QQ 状态回复口径：archiving 时用「正在写入媒体库，已完成约 N%，再稍等一下」，**不得说「正在下载/100%」**；
  LLM 输出若在 archiving 下说「下载」或谎报 100%，校验直接拒用并回退模板。

---

## 3. 错误映射

所有错误都是 `AdapterError`，`message` 为可读中文；不包含密码；密码只存在于该次 `page.evaluate` 的参数中，不落库、不写日志。

| 场景 | code | 说明 |
| --- | --- | --- |
| 未 connect / 未 ready 就 scan/download/listChannels | `not_connected` | 「浏览器尚未连接」/「Telegram 尚未完成授权」 |
| 页面内管理器对象缺失、页面结构识别不到、迁移后能力缺失、等待页面超时 | `web_changed` | 明确要求「更新适配器」，不伪装成功、不自动切引擎 |
| 历史返回非空 mid、但一条消息都组装不出来 | `web_changed` / `network` | 全部返回空 → `web_changed`；全部抛错 → `network`；**绝不返回“成功 0 条”** |
| 找不到 Chromium、启动失败、Service Worker 下载通道缺失、同 profile 活跃写入者/损坏锁 | `unsupported` | 无法在本环境继续；同 profile 场景附 pid/主机/启动时间 |
| 网络导航失败、浏览器会话被关闭、下载流中断/长度不符、下载取消 | `network` | 下载取消沿用 mock 语义 |
| 密码错误、`AUTH_KEY_*`/`SESSION_*`/`USER_DEACTIVATED`、频道无权访问 | `unauthorized` | 授权失效时状态回到 `qr_pending` 并提示重新扫码 |
| Telegram `FLOOD_WAIT_<n>` | `flood_wait` | `retryAfterSeconds` 解析自错误文本 |
| 消息不存在/频道已不可见（扫描、下载定位失败） | `message_deleted` | 下载时消息不在缓存/历史亦可能先触发 attachment_unavailable |
| 附件缺失、消息无文档附件、下载 0 字节、附件标识与请求不一致且无法用文件名/大小证明是同一附件（task-14：能匹配则视为新引用继续下载） | `attachment_unavailable` | |
| 目标文件已存在、目标目录不可写、profile 锁文件写入失败 | `storage` | 下载目标一律 `wx`，拒绝覆盖 |
| 其它页面异常 | `unknown` | 附阶段与截断后的原始原因 |

`status().capabilities` 返回 `{ qrLogin: true, scan: true, download: true, linkProbe: true }`，表示适配器实现了这些能力；**当前是否可用/是否已授权由 `status().state`、`lastError` 与 `probe()` 表达**。

---

## 4. 所需外部条件

以下条件缺一不可，本仓库当前**没有全部满足**，因此真实链路只能标「待验收」：

1. **Linux 容器 + 无头 Chromium**：`node:24-bookworm-slim` 级镜像，安装 Chromium 所需系统库与浏览器本体；非 root 用户运行；`--no-sandbox` 仅在确需时通过 `CHROMIUM_NO_SANDBOX=1` 开启。Windows 开发机不能替代 Linux 容器验收。
2. **可执行路径**：`CHROMIUM_EXECUTABLE` 指向容器内浏览器，或镜像内安装与 `playwright-core` 匹配的 Chromium；本机若两处都没有，连接会 `unsupported`。
3. **专用持久化 profile 卷**：`<dataDir>/browser-profile` 必须在本地持久化卷上、单实例独占、不可放远程共享；备份时先停浏览器。
4. **真实 Telegram 账号**：能扫码、必要时有可输入的两步验证密码；只能用专用测试账号，不得使用生产账号。
5. **允许保存的测试频道/群**：至少一个当前账号有权访问、含可保存小附件的频道；准备跨页（≥205 条消息）、跨季/同名不同剧/集合包等受控样本，才可验证 VS03 的分页与匹配。
6. **网络**：容器能直连（或经已支持代理）访问 `web.telegram.org` 与 Telegram 下载域名；无显示环境不影响 headless。
7. **目标双架构运行环境**：原生 `linux/amd64` 与 `linux/arm64` 各一台（或各自容器）用于留证；QEMU 只能算构建辅助证据。

本机（Windows）已验证的只有：

- Node 24 strip-only TypeScript 编译（本适配器文件无 TS 错误）；
- `node --test server/test/10-playwright-adapter.test.ts` 9/9 通过（含真实 Chromium 启动探测，因本机 Playwright 缓存中恰有可用的旧版本 Chromium；**这不能证明 Linux 容器/官方 Web 页面可用**）；
- profile 锁互斥、陈旧锁接管、异主机保守拒绝、损坏锁拒绝、无浏览器时 `connect` 失败关闭。

---

## 5. 验证步骤（逐条对应 vertical-delivery-plan）

> 状态一律按 [vertical-delivery-plan.md](../vertical-delivery-plan.md) §3.3 使用：未开始 → 实现中 → 待验收 → 已验收。
> 本文件所有真实链路条目当前均为**待验收**；下列步骤是验收清单，不是通过记录。

### 5.1 VS02：Telegram 授权与频道接入

对应 [vertical-delivery-plan.md §5](../vertical-delivery-plan.md)。VS02 端到端场景与本适配器关系：

1. **Linux 空 profile 扫码 → 读取频道 → 重建容器保持**
   - 准备：Linux 容器、空 `<dataDir>/browser-profile`、`CHROMIUM_EXECUTABLE` 生效、专用测试账号。
   - 步骤：`POST /api/telegram/connect` → 前端展示 `GET /api/telegram/qr` 的 dataURL → 手机扫码 → 若 `status=password_pending` 则 `POST /api/telegram/password` → 轮询 `GET /api/telegram/status` 至 `ready`，检查 `accountLabel/accountId/buildFingerprint` → `GET /api/telegram/diagnostics` 的 `probe.ok=true` → `POST /api/sources` 添加测试频道 → 正常关闭容器 → 重建 → 不重新扫码，`connect` 后 `status=ready` 且能再次扫描该频道。
   - 通过判据：账号标识正确、频道可读、profile 重建后仍授权；日志/响应不出现 profile 路径、二维码 token、密码。
   - 当前状态：**待验收**（本机无 Linux 容器与真实账号）。
2. **二维码过期、错误密码、两步验证分支**
   - 步骤：等待二维码自动轮换后刷新 QR（新 dataURL/新 expiresAt）；构造 2FA 账号，先提交错误密码（应 `401` 且 `lastError` 为中文、不含密码），再提交正确密码进入 ready。
   - 通过判据：界面可恢复、不泄露敏感输入；未真实出现过的状态不得写成已实测。
   - 当前状态：**待验收**。
3. **添加无权/不存在频道 → 不创建来源；重复添加幂等**
   - 步骤：`POST /api/sources` 用不存在用户名、私有频道、用户/群组标识分别验证：`resolveChannel` 返回 null 或 `accessible:false`，路由落 422 且不建来源；重复添加同一频道返回既有来源。
   - 当前状态：**待验收**（取决于真实账号权限）。
4. **退出账号/撤销授权 → 明确待授权**
   - 步骤：在手机端终止该 Web 会话 → 下一次 `scan`/`status` 应识别回二维码界面，状态 `qr_pending`，来源 health 变为重新授权；旧任务停止。
   - 当前状态：**待验收**。
5. **浏览器崩溃、加载中、能力不匹配、旧 Chromium 未退出**
   - 步骤：容器内 kill 渲染进程验证 `error`/`disconnected`；断网启动验证 `network`；对同一 profile 启动第二个受管适配器验证 `unsupported`（带 pid/启动时间）；旧 Chromium 仍在时 profile 锁必须生效。
   - 当前状态：**部分本机可复现**（锁互斥已单测通过，崩溃/断网需 Linux 真实环境，**待验收**）。

### 5.2 VS03：建剧、规则预览与真实频道分页

对应 [vertical-delivery-plan.md §6](../vertical-delivery-plan.md)。适配器需要证明的是「分页推进与结束条件」，不是只测一页：

1. 准备 ≥205 条消息的测试频道（含不同剧/季、相似标签、同一附件重发）与人工只读基准清单。
2. 用 `POST /api/dramas/:id/preview`（内部调用 `adapter.scan`）连续翻页：每次记录 `cursor`、`messages` 数量、`end`；确认多页均推进、最后 `end=true` 且不重复、不丢页。
3. 对照基准清单核对候选与理由；修改排除词后重扫结果变化；重复预览不重复候选。
4. 消息编辑/重发场景：确认 Web 消息 ID 与原始消息 ID 的映射有证据，编辑后重扫能得到应有修订或明确状态；不得依赖「恰好只有一页」。
5. 当前状态：**部分验证 / 待验收**（2026-10-27 用真实频道 `tengxun4k` 预览 10 页/200 条消息得到 186 个候选、游标推进，见 §6.1；≥205 条人工基准对照、结束条件边界与消息编辑重算仍未验）。

### 5.3 VS04：手动下载一集到 NAS

对应 [vertical-delivery-plan.md §7](../vertical-delivery-plan.md)。适配器需要证明的是「下载流真实落盘 + 长度/哈希正确 + 关闭上下文后文件仍可入库」：

1. 准备允许保存的小附件（含已知 SHA-256 的测试视频），确认当前账号可下载、频道未限制保存。
2. 从界面触发下载 → 观察 `onProgress` 进度 → 应用暂存目录出现文件 → 独立读取核对字节数与 SHA-256 → 归档到测试媒体目录 → 库存页可见。
3. 关闭/重建浏览器上下文后，已写入暂存的完整文件仍可校验入库；下载流中断（断网、kill 浏览器、取消）时不得标记入库成功，暂存不得被当成完整文件。
4. 代表实际单集体积的大文件与内存占用单独留证（小附件成功不证明大文件链路）。
5. 当前状态：**实现中/待验收**（下载代码已实现并做长度/哈希/取消/不覆盖校验，但没有真实 Telegram 下载证据）。

### 5.4 建议的证据记录

按主方案 §3.2，每片真实接入 E2E 至少保留：任务 ID、应用修订、镜像 digest、Node/Playwright/Chromium 实际版本、`buildFingerprint`、适配器版本、OS/CPU 架构、脱敏状态轨迹、trace/截图、关联请求与任务 ID、数据库只读断言、文件大小与 SHA-256、结果与已知缺口。profile、会话密钥、手机号、密码、授权二维码、私有频道数据不得写入公开报告与 trace。

---

## 6. 本环境未验证项清单（全部「待验收」）

| 项 | 证据状态 | 说明 |
| --- | --- | --- |
| 真实扫码授权（首次登录、二维码轮换） | **待验收** | 本机无真实账号；`getQr` 提取逻辑仅在编译与页面结构推断层面完成，未对官方线上页面执行 |
| 两步验证密码交互 | **待验收** | 选择器与提交流程按 tweb 常见结构实现，未在真实 2FA 账号上执行 |
| 账号标识 / build fingerprint 与线上构建对应 | **部分验证 / 待验收** | 2026-10-27 profile 副本真实会话取到数字型 `account_id`（已脱敏）与 `webk-9d9a97f986f97caa`（与线上库一致），见 §6.1；扫码前状态、多账号、重启后标识稳定性未验 |
| 真实频道列表与 `resolveUsername` | **部分验证 / 待验收** | `resolveUsername('tengxun4k')` 与添加来源已真实通过；频道列表当前只走 DOM 回退，完整列表/分页渲染未验证 |
| 真实频道分页（跨页、结束条件、消息编辑） | **部分验证 / 待验收** | 2026-10-27 真实频道验证连续 10 页（200 条）、游标推进；≥205 条人工基准、结束条件边界与消息编辑未验 |
| 真实附件下载（Service Worker 流、大文件、进度） | **待验收** | 仅按旧原型机制实现，未在 Linux 无头环境实测 |
| profile 跨重启保持授权 | **待验收** | 依赖 Playwright persistent context 语义与官方 Web 存储，未在容器重建场景验证 |
| 授权失效恢复（手机端撤销、页面回二维码） | **待验收** | 状态机已处理，没有真实撤销事件证据 |
| 浏览器崩溃/断网/磁盘写满的恢复 | **待验收** | 错误映射已完成，真实故障未注入 Linux 容器 |
| Linux amd64 原生运行 | **待验收** | 无 Linux 容器证据 |
| Linux arm64 原生运行 | **待验收** | 无设备证据；QEMU 不能代替 |
| 图片消息/相册多附件下载 | **未实现（边界）** | 当前只映射文档/视频附件；需在真实频道验证后决定是否扩展 |
| 本地 passcode（Web 本地密码锁）解锁 | **待验收** | 若 profile 开启本地 passcode，浏览器启动后仍需单独解锁；适配器未实现该分支 |

### 6.1 2026-10-27 真实接入验证（部分）：频道 `tengxun4k`

- 证据目录：[artifacts/e2e/VS03/2026-10-27T035600Z](../../artifacts/e2e/VS03/2026-10-27T035600Z/)（`report.json`、`summary.md`、`run.log`、`verify-real-scan.mjs`）。
- 方式：复制线上 `data/browser-profile` 到临时目录（robocopy，部分被占用文件未复制；清除 `.adapter-profile.lock` 与 Chromium `SingletonLock` 后仅启动一个副本会话），在**临时数据目录**内以真实服务/真实 SQLite/真实适配器运行，验证结束删除副本；线上 8787 进程未重启（`startedAt=2026-10-27T03:22:04.770Z` 不变）。
- 结果（构建指纹 `webk-9d9a97f986f97caa`，与线上库一致）：
  - 直接扫描 1 页 50 条消息，47 条含 `video/mp4` 文档附件，`nextCursor` 推进；
  - 来源扫描 20 条，`health=healthy`，`cursor_json` 推进；
  - 预览 10 页共 200 条消息，得到 186 个候选（matched 174 / needs_review 7 / excluded 5）；
  - 「立即扫描补集」`scanned=100 / ingested=93 / tasksCreated=34`，独立 SQLite 读回 `sources=1 / candidates=186 / download_tasks=34`；
  - 账号标识修复生效：`telegram_profile.account_id` 已是数字型（已脱敏；不再是代理函数源码）。
- 口径说明：预览用的剧名关键词由真实消息推导（该频道不用 `#`/`《》`，回退为高频短语「电视剧」，`totalEpisodes=300`），只用于证明「扫描→匹配→候选→建任务」链路；不代表具体剧目的业务匹配准确度。
- 仍未验证：真实附件下载与入库（VS04）、重新扫码/两步验证、Linux 容器与双架构、频道全部历史与编辑重算、跨重启 profile。

再次声明：本仓库当前提交不能把 VS02/VS03/VS04 标记为已验收；真实接入 E2E 必须在 Linux 容器 + 真实测试账号 + 测试频道上按 §5 逐条留证。
