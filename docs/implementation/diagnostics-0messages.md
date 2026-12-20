# 诊断报告：来源频道 `demo_channel` 扫描返回 0 条消息

> 公开版已对频道名、用户名、peerId 与 URL 做脱敏替换。

- **归档说明（2026-12-20）**：本报告根因已定位并修复；现行适配器行为见 `telegram-adapter.md`，以下保留 2026-10-27 诊断原文与当时下一步。
- 诊断日期：2026-10-27（Asia/Shanghai，UTC+8）
- 任务：`task-7`「诊断：频道扫描 0 条消息根因（只读）」
- 执行者：diagnostician（子 Agent）
- 运行 ID：`diag-0msg-20261027T112955`
- 性质：**只读诊断**。未修改 `server/`、`web/`、测试、配置、`package.json`；未写 `data/app.db`；未写入真实 `data/browser-profile`；未重启/停止 8787 线上进程；未做 git 操作；未新增依赖。
- 实测方式：把线上 `data/browser-profile` 复制到 `artifacts/diagnostics/diag-0msg-20261027T112955/profile-copy/`，用 `playwright-core` 以 `chromium.launchPersistentContext(副本)` + 同款代理启动**副本会话**，直接 `page.evaluate` 调用仓库内的页面探针函数（与生产同一份代码）。3 次短时会话，未观测到线上状态变化（见 §7）。

## 0. 结论（一句话）

**根因在适配层：`scanMessagesInPage` 读取 `appMessagesManager.getHistory()` 返回值的 `result.messages`，但当前 Web K 构建对「非搜索式历史分页」只返回 `{count, history: [mid...], isEnd}`，`messages` 恒为 `undefined`**；适配器把 `undefined` 当 `[]`，于是「读取 0 条消息、`nextCursor=null`、`end=true`」且**不抛异常**，来源还被标成 `healthy`。频道与账号均正常可读（同一 peer 实测 `count=8563`，修复路径实测每页 50 条、47/50 含视频文档）。

## 1. 现象与时间线（`data/app.db` 只读快照）

快照：`artifacts/diagnostics/diag-0msg-20261027T112955/db-snapshot/`（复制 `app.db` + `-wal` + `-shm` 后只读打开，见 `db-query.mjs` / `db-query-output.txt`）。时间为 UTC，括号内为本地时间。

| 时间（UTC） | 事件（`events` / `sources` / `telegram_profile`） |
| --- | --- |
| 02:27:31 / 02:27:57 | 首次连接：`disconnected` → `qr_pending` |
| 02:52:35 → 02:52:56 | `qr_pending` → **`ready`**（`telegram_profile.connected_at=02:52:56.182Z`，扫码登录成功） |
| 02:53:09.413 | 新增来源「演示频道」，`channel_key=demo_channel`（`resolveChannel` 通过并可访问） |
| **02:53:11.729** | `来源「演示频道」扫描完成，读取 0 条消息`，`data={"messages":0,"cursor":null}` |
| **02:53:28.487** | 同上，第二次 0 条 |
| 02:56:55 | `ready` → `disconnected`（服务重启窗口） |
| 03:04:55 | 重启后自动恢复 `ready` |
| 03:05:05.998 | `订阅 #1 扫描完成：1 页 / 0 条消息，覆盖率缺集 0 个，可自动下载 0 个` |
| 03:22:06.040 | 再次重启并恢复 `ready`；`build_fingerprint=webk-9d9a97f986f97caa` |
| **03:30:07.117/03:30:07.636** | `手动 #1 扫描完成：1 页 / 0 条消息`（本地 11:30，即用户/Lead 在 UI 点「立即扫描补集」的结果） |

当前库状态：`sources` 1 行（`health=healthy`、`last_scan_at=03:30:07`、`last_error=null`、`cursor_json="null"`）；`candidates` 0 行；`subscriptions` 1 行（`enabled=1`、`next_run_at=04:05:05.538Z`、`missing_json="[]"`）；`telegram_profile.state=ready`。

结论性观察：**每次扫描都"成功"返回 0 条，从未有一次 >0**，且跨 3 次进程重启 + 扫码会话重建后稳定复现——不是偶发网络/限流问题。

## 2. 复现步骤（副本实测，可重复）

前置：Karing 代理可用（`curl.exe -x socks5h://127.0.0.1:3067 https://web.telegram.org/k/` → `200`）；证据目录 `ART=artifacts/diagnostics/diag-0msg-20261027T112955`。

1. 复制 profile（线上进程持有锁 → 复制只读副本；仅 2 个被占用文件未复制成功，均为非会话数据）：
   `robocopy data/browser-profile $ART/profile-copy /E` → 986 个源文件中复制 984 个；缺失 `Default/Network/Cookies`、`Default/Sessions/Tabs_*`；`Default/IndexedDB/*`、`Default/Local Storage/leveldb/*` 均在。
2. 以副本为 `userDataDir` 启动 Chromium（`headless`、`TELEGRAM_PROXY_SERVER=socks5://127.0.0.1:3067`、`defaultLaunchArgs()`），打开 `https://web.telegram.org/k/`：
   - `auth-snapshot.kind=ready`、`hasManagers=true`、`hasServiceWorkerActive=true`；`capabilities.hasGetHistory=true`、`hasGetMessageByPeer=true`、`hasDownloadManager=true`。
3. `page.evaluate(resolveChannelInPage, {username:'demo_channel', numericId:null})`：
   ```json
   { "ok": true, "channel": { "kind": "channel", "peerId": "-1001234567890", "title": "演示频道", "username": "demo_channel" } }
   ```
4. 以**生产同款参数**调用生产函数 `scanMessagesInPage`（`{peerId:"-1001234567890", limit:50, offsetId:0, cachePrefix:"demo_channel"}`）：
   ```json
   { "ok": true, "rowCount": 0, "count": 0, "isEndTop": false, "firstMid": null, "lastMid": null }
   ```
   → 与线上事件「读取 0 条消息」完全一致的本地复现。
5. 对 `getHistory` 做参数矩阵（同一 peer、同一会话）——`probe1-evidence.json` `getHistory-variants`：

   | 变体 | 参数 | `messages` | `history` 长度 | `count` |
   | --- | --- | --- | --- | --- |
   | V1 生产原样 | `{peerId, inputFilter:{_:'inputMessagesFilterEmpty'}, limit:50, offsetId:0}` | **`undefined`** | 50 | **8563** |
   | V2 | V1 + `searchType:'uncached'` | `undefined` | 50 | 8563 |
   | V3 | 去掉 `inputFilter`：`{peerId, limit:50, offsetId:0}` | `undefined` | 50 | 8563 |
   | V6 | V3 + `fetchIfWasNotFetched:true` | `undefined` | 50 | 8563 |
   | V5 旧原型式 | `{peerId, query:'#尚公主', inputFilter:{...}, limit:50, offsetId:0}` | **array(19)** | 19 | 19 |
   | V4 | V3 + `isCacheableSearch:true` | 抛错 `e.split is not a function`（本构建 history 存的是数字，代码按 `"peer_mid"` 字符串切分） | — | — |

   V1/V3 的完整键集合为 `["count","history","isEnd","offsetIdOffset","messages"]`，`messages` 键存在但值为 `undefined`；`isEnd={"top":false,"bottom":true}`。V5 的 19 条消息带 `messageMediaDocument` + `documentAttributeVideo` + `documentAttributeFilename`（`textLength≈50`、`video/mp4`）——说明**附件/消息本身完全可解析**。
6. 修复路径验证（`probe3-evidence.json`）：
   - `getHistory({peerId, limit:50, offsetId:0})` → `history` 为 50 个**数字 mid**；对每个 mid `await getMessageByPeer(peerId, mid)`（**本构建该方法是异步代理，返回 thenable，必须 await**）→ `mapped=50`、`missing=0`、`withDocument=47`，字段 `mid/id/date/message/media.document(mime_type,size,attributes)` 全部可读；耗时 **415 ms/50 条**。
   - 第二页：`offsetId=<上页最后 mid>` → `mapped=50`、`lastMid 4294977350 → 4294977276`（游标推进）、`isEnd={"top":false,"bottom":false}` → 分页逻辑成立；`midMonotonic=true`。
7. 旁证（公网、未登录）：`https://t.me/s/<channel>`（跟随 302 到 `https://t.me/<channel>`）返回公开频道页：标题「演示频道」、`38 683 subscribers`、简介非空（`tme-public-preview.html/.headers.txt`）。证明频道为公开频道且长期有内容。

## 3. 逐条假设判定

| # | 假设 | 判定 | 证据 |
| --- | --- | --- | --- |
| 1 | 账号未加入频道 → resolve 到 peer 但无权限/空结果 | **排除** | 同一 peer 上 `getHistory` 返回 `count=8563`、可翻页取到 50 条/页的真实消息（含附件）；chat 对象 `pFlags` 为 `broadcast/has_link/stories_unavailable`，**无 `left`/`kicked`/`restricted`**（`probe3` `getChat.afterAwait`）。即便"加入状态"无法 100% 断言，`getHistory` 无权限问题已被实测否定。 |
| 2 | 频道本身没有可解析消息 | **排除** | `count=8563`；修复路径实测一页 50 条中 **47 条**带 `messageMediaDocument`（`video/mp4` + `documentAttributeVideo` + `documentAttributeFilename`）；含文本消息 `textLength≈50~62`。公网页 3.8 万订阅者亦证明频道有内容。 |
| 3 | resolveChannel 得到 peer 类型/标识错误（username→id、频道 vs 群组、`channelKey` 与 getHistory 入参不匹配） | **排除** | `kind="channel"`；`peerId=-1001234567890` 被 `getHistory`/`getMessageByPeer` 正常接受并返回该频道的 8563 条历史；同 peerId 下 `mid/id/date` 映射正常（`id` 10119→10054、`mid` 10 位、`link` 可由 username+id 生成），`cachePrefix` 与 peerId 无冲突。 |
| 4 | getHistory/分页调用方式与当前 Web K 构建不匹配（返回空数组但无异常，或被判空逻辑吞掉） | **确认（根因）** | 见 §0、§4：`messages` 键存在但为 `undefined`；`Array.isArray(undefined) → []`；`isEnd.top=false` 但 `count=8563`，`history` 已有 50 个 mid 却未被消费。 |
| 5 | 附件/消息解析过滤导致 messages 被丢弃 | **排除** | 适配器现有映射字段（`raw.mid`、`raw.id`、`raw.message`、`raw.date`、`raw.media.document.*`）在真实消息上全部存在（`probe1` V5 与 `probe3` await 修复路径均验证）；一旦拿到 message 对象，附件不会丢。 |
| 6 | 其他：Service Worker 未就绪 / 限流静默 / 代理下 WebSocket 部分失败 | **排除（本次）** | `hasServiceWorkerActive=true`、`hasDownloadManager=true`；`getHistory` 无 `flood`（`flood=null`）且能返回 `count=8563`；代理由 curl 验证 200、页面 `kind=ready`；无网络类异常（仅 2 条与本次无关的 `MP-MTPROTO postMessage data clone error` console 记录）。 |

关联但独立的缺陷（**不是**本次 0 条的直接原因，另见表 §5-B/C）：本构建把 manager 方法代理到 worker，`getChat` / `getPeer` / `getMessageByPeer` 等返回 **thenable**，而适配器多处按同步对象消费。

## 4. 根因链（代码级）

1. `server/src/adapters/playwright/web-state.ts:618` `scanMessagesInPage` 在 :646-651 调用：
   ```ts
   getHistory.call(messagesManager, { peerId, inputFilter: { _: 'inputMessagesFilterEmpty' }, limit, offsetId })
   ```
   ——**没有 `query`**。
2. 当前 Web K 的 `getSearchType`（`research` 同源上游文件 `src/lib/appManagers/utils/messages/getSearchType.ts`，已存 `$ART/upstream/getSearchType.ts`）：
   ```ts
   const isSearch = !!(options.inputFilter || options.savedReaction || options.query || options.isPublicHashtag);
   if (!isSearch) return;                       // 无 filter/query → searchType=undefined
   if (options.isCacheableSearch) return 'cached';
   return options.query || !options.peerId || options.fromPeerId ? 'uncached' : 'cached';
   ```
   本例：有 `inputFilter` + 有 `peerId` + 无 `query` → **`searchType='cached'`**。
3. Web K `getHistory` 只在 `searchType==='uncached'`（或调用方传 `isCacheableSearch`）时填充返回值 `messages`；普通/`cached` 历史路径返回 `{count, history:[mid...], isEnd, offsetIdOffset, messages: undefined}`（`research/appMessagesManager.ts:13299-13418`；`cached` 分支在 :13410-13416 明确 `messages: options.isCacheableSearch ? ... : undefined`）。实测 V1/V3 与该源码完全一致。
4. `web-state.ts:671` 的 `const rawMessages = Array.isArray(result.messages) ? result.messages : []` 把 `undefined` 归零 → :675-740 循环不执行 → 返回 `{ok:true, rows:[], count:0, isEndTop:false, firstMid:null, lastMid:null}`。
5. `server/src/adapters/playwright.ts:613-631`：`advanced=false`、`nextCursor=null`、`end=true`；`server/src/services/sources.ts:263-269` 记录 info 事件「读取 0 条消息」并把 `health='healthy'`、`cursor_json='null'`；`server/src/services/scheduler.ts:138-146` 同样拿到 0 条 → 无候选、无任务。

**为什么旧原型能工作、新适配器不能**：仓库根 `tracker.mjs:107-136`（旧原型，**已于 2026-10-27 移除**，引文保留作历史证据）的已跑通原型调用是
```js
getHistory({ peerId, query: config.query, inputFilter:{_:'inputMessagesFilterEmpty'}, limit:100, offsetId })
```
`config.query` 为 `#尚公主`（非空）→ `searchType='uncached'` → `result.messages` 有值（实测 V5：19 条）。`docs/implementation/telegram-adapter.md:118` 记录的调用签名也**包含 `query`**，但落地实现把它丢了（同时把"搜索命中集"变成了"全量历史分页"，语义已经改变，不能简单把 query 加回去）。

## 5. 影响范围

- **直接**：`demo_channel`（及任何真实频道来源）的「来源扫描」「预览候选」「立即扫描补集」「定时订阅补集」全部读到 0 条 → 候选表永远为空 → 追更/手动建任务永远无候选。`sources.health` 仍为 `healthy`，**静默失败**（用户只看到 0 条）。
- **受影响的同源缺陷（本构建实测）**：
  - **A. `listChannelsInPage` 的 dialogs 分支已失效**：本构建 `dialogsStorage.getFolderDialogs` 为 `undefined`（不是函数），且 `chatsManager.getChat` 返回 Promise（同步消费得到 `isObj` 但取不到 `_`），因此永远回退 DOM；实测只列出左侧已渲染的 12 个会话，**不含 `demo_channel`**（`probe1-channels-raw.json`）。影响 `/api/telegram/diagnostics` 的频道列表与 UI 频道选择/诊断能力。
  - **B. `startDownloadInPage` 回退路径**（`web-state.ts:769-779`）同步调用 `getMessageByPeer` 会拿到 Promise，`.media` 为空 → 可能误报 `attachment_unavailable`（当前扫描不产出消息，故尚未暴露；扫描修好后若页面重载仍需该回退）。
  - **C. `resolveChannelInPage` 数字 id 分支**（`web-state.ts:442-462`）同样同步消费 `getChat`（Promise）→ 数字频道 id 会被误判 `not_found`。
  - **D. `telegram_profile.account_id` 被写入 worker 代理函数源码字符串**（不是账号 id），"账号标识"读取同样踩到异步代理，属展示型缺陷。
- **未受影响**：登录/扫码/会话恢复、下载管理器/Service Worker 能力、`npm test` 的 mock 路径（mock 不经过页面探针）。
- **流程性原因**：`docs/implementation/verification.md:37` 明确「真实接入 E2E ❌ 未执行（待验收）」；现有测试均基于 mock adapter，无任何用例约束真实页面的 `getHistory` 返回形状，因此该回归在真实接入前无人发现。

## 6. 建议修复方案（交由 telegram-browser 适配层子 Agent 实施）

> 修复只需要改 `server/src/adapters/playwright/web-state.ts`（必要时同步 `playwright.ts` 的错误/健康语义）；**不需要用户账号侧操作**（账号可读全部 8563 条历史）。

**主修（必做）— 全量历史分页改用 `history` + 异步 `getMessageByPeer`**

- 位置：`web-state.ts` `scanMessagesInPage`（:618-741）。
- 做法：
  1. 先取 `result.messages`；当其为数组且非空时直接使用（兼容 `uncached` 搜索场景）。
  2. 否则取 `result.history`（本构建为 number mid；兼容 `"peerId_mid"` 字符串：`String(v).split('_').pop()` 再 `Number(...)`），对每个 mid 执行 `await managers.appMessagesManager.getMessageByPeer(peerId, mid)`（**本构建返回 Promise，必须 await**；建议 `Promise.all`，实测 50 条 415 ms）。
  3. 过滤空值后进入现有缓存/映射逻辑（`__dramaAdapterMessages`、`mid/id/date/message/media.document` 字段映射无需改动，已实测可用）。游标/`isEndTop` 逻辑保持：`result.isEnd.top` 在两种路径下都返回布尔对象。
  4. 可顺带移除 `inputFilter: {_: 'inputMessagesFilterEmpty'}`（全量历史不需要；保留也不会再影响结果，但语义更清晰）。
- 风险：仍依赖 Web K 内部对象（保留能力探测，取不到消息时按"跳过并计数"处理而不是整页失败）；每页 50 条约 0.4 s，调度/手动扫描超时（45 s）余量充足；`getMessageByPeer` 并发打满时可能触发 worker 序列化压力，建议顺序或小并发（如 ≤10）。
- 验证方式：
  1. 离线：用 `artifacts/diagnostics/diag-0msg-20261027T112955/probe3.mjs` 的"await 修复路径"在同一 profile 副本上断言 `mapped=50 / missing=0 / withDocument>0 / 第二页游标推进`；
  2. 单测：为 `scanMessagesInPage` 增加 page-shape 用例（stub `page.evaluate` 返回 `{count:8563, history:[...], isEnd:{top:false,bottom:false}}` 与 `getMessageByPeer` 异步 stub），断言 0 条不再被当成成功；保持 `npm test` 全绿；
  3. 真实实例（变更窗口内，一次即可）：UI「立即扫描补集」或 `POST /api/sources/1/scan` → 事件应变为「读取 50 条消息」且 `cursor_json` 推进；`POST /api/dramas/1/scan` → `candidates` 出现、缺集/任务按 matcher 规则生成；
  4. `npx tsc -p tsconfig.json --noEmit`、`npm run build:web`（若改前端才需要）。

**次修（建议同批，均在本构建实测已坏）**

- `listChannelsInPage`：`dialogsStorage.getFolderDialogs` 已不存在 → 改为能力探测 + 其他可用 dialogs API，或明确降级；`chatsManager.getChat` 需要 `await`。否则 `/api/telegram/diagnostics` 与频道选择器不可靠。
- `startDownloadInPage` 回退 `getMessageByPeer`、`resolveChannelInPage` 数字 id 分支 `getChat`：改为 `await`。
- `telegram-adapter.md:118/128/129`：把"历史分页"文档改为 `history`(mids) + `getMessageByPeer`（并注明本构建 manager 方法异步化），不要继续写成 `result.messages`。
- 可观测性（可选）：`scanSource`/`runSubscription` 在"读到 0 条但 `result.count>0`"时记 `warning` 而不是 `healthy` 静默；或把 `getHistory` 的 `count` 透传到事件 `data`，便于今后一眼识别同类假成功。

## 7. 只读性与线上影响自证

- 线上进程未被重启：诊断前后 `GET /api/health` 的 `startedAt=2026-10-27T03:22:04.770Z` 不变、`uptimeSeconds` 连续增长（442 → 1137 → 1163）。
- 线上会话未被扰动：诊断前后两次 DB 快照中 `telegram_profile.state=ready`、`last_state_at=03:22:06.040Z` 均未变化；`events` 无新增 telegram/sources 事件（诊断窗口内唯一新增事件是诊断开始前的 03:30:07 手动扫描）。
- 未写真实数据：所有 SQLite 查询都针对 `$ART/db-snapshot*/` 副本（`node:sqlite` `readOnly:true`）；浏览器只用 `profile-copy/`。
- 风险声明：**并发使用同一 Telegram 会话的 profile 副本存在理论上的会话冲突风险**（本次 3 次短会话未观测到异常）。后续真实验证建议在变更窗口内一次性完成，不要反复并发启动副本会话。
- 脱敏：报告不含会话 key、手机号、账号标识、消息正文；频道标题/用户名/peerId 与相关 URL 属于公开版已脱敏字段；证据里的消息只记录 `mid/id/时间戳/媒体类型/文件名字符数`，不落正文；`profile-copy/` 属敏感副本，验证完成后建议由 Lead 决定删除。

## 8. 手动触发按钮核对结果

| 项 | 结果 | 证据 |
| --- | --- | --- |
| 源码是否存在 | **存在**：详情页「立即扫描补集」（`web/src/pages/DramaDetail.tsx:730-737`，`handleScanNow` :279-298）、「预览候选」（:712-714）、来源页「扫描」（`web/src/pages/Sources.tsx:469`） | `grep` 结果 |
| 线上部署是否包含 | **包含**：`public/assets/index-bl_O_MX0.js`（mtime 2026-10-27 11:21:03，8787 于 11:22 启动）内含「立即扫描补集」×1、「预览候选」×6 | UTF-8 解码后检索 |
| 是否可点/是否真的触发 | **可触发**：按钮链路 `DramaDetail.handleScanNow → api.scanDrama → POST /api/dramas/:id/scan → scheduler.scanSubscriptionNow → runSubscription → adapter.scan`；DB 中确有 `03:30:07「手动 #1 扫描完成：1 页 / 0 条消息」`，说明按钮可用、请求已到达适配层 | `db-query-output.txt` |
| 结论 | 按钮本身无问题；它只是把同一故障再执行一遍（0 条）。无需改 UI。 | — |
| 未做项 | 未起临时 mock 实例做点击断言（任务标注非必须）；按钮存在性已由"源码 + 已部署产物 + 真实触发事件"三重证据核对。若需交互级验收，建议验收子 Agent 在 mock 实例补一次点击断言。 | — |

## 9. 证据路径清单

运行目录：`artifacts/diagnostics/diag-0msg-20261027T112955/`

| 文件 | 内容 |
| --- | --- |
| `db-snapshot/`、`db-snapshot-after/` | 诊断前/后 `app.db`+`-wal`+`-shm` 只读副本（未动线上） |
| `db-query.mjs`、`db-query-output.txt`、`db-query-after.txt`、`db-after.mjs`、`db-after-summary.txt` | 只读 SQL 查询脚本/原始输出（sources/candidates/events/subscriptions/telegram_profile） |
| `probe1.mjs`、`probe1-stdout.txt`、`probe1-evidence.json`、`probe1-channels-raw.json` | 副本会话：auth/capabilities、resolve、getHistory 参数矩阵（V1-V6）、生产 `scanMessagesInPage` 复现 0 条、listChannels、DOM 观察 |
| `probe2.mjs`、`probe2-stdout.txt`、`probe2-evidence.json` | 首次修复方向尝试（暴露本构建 manager 方法异步化） |
| `probe3.mjs`、`probe3-stdout.txt`、`probe3-evidence.json` | **修复路径验证**：thenable 检测、`history`+`await getMessageByPeer` 两页分页、raw `messages.getHistory`、membership 信号、线上健康复检 |
| `upstream/getSearchType.ts` | Web K 同源 `getSearchType` 源码（判定 `cached/uncached` 的依据） |
| `tme-public-preview.html/.headers.txt` | 公网频道页旁证（标题/订阅数/简介存在） |
| `channel-dom.png`、`channel-dom-recheck.png` | 副本会话中打开 `#@demo_channel` 的页面截图（仅公开频道界面） |
| `profile-copy/` | 线上 profile 的只读副本（**含会话凭据，敏感，勿外传，验证后可删**） |

## 10. 未决项与下一步

1. **账号是否已加入该频道**：证据倾向"已加入/不受限"（`getHistory` 无权限错误、chat 无 `left/kicked/restricted`），但副本会话无法 100% 断言（`getFolderDialogs` 在本构建已不可用，无法核对 dialogs）。**与根因无关**：公开频道未加入也能读历史（已实测 8563 条）。
2. **DOM 打开频道 0 个气泡**：副本页面 `#@demo_channel` 头部正常渲染但消息列表为空（可能为 Web K 虚拟列表/加载时序），未深究；不影响结论（`getHistory` 已取到全部历史）。
3. **修复实施方**：建议派"telegram-browser 适配层"子 Agent 按 §6 主修 + 次修改 `server/src/adapters/playwright/web-state.ts`（`playwright.ts` 如需调整错误语义一并改）；**不需要用户侧操作**。
4. **独立验收方**：修复后另派验收子 Agent，在真实实例上跑一次「来源扫描 → 预览候选 → 立即扫描补集」，断言事件消息数 >0、`candidates` 增长、`cursor_json` 推进，并把结果补进 `docs/implementation/verification.md` 的「真实接入 E2E」列（目前该列为"未执行"）。
5. **同类回归防线**：为页面探针返回值形状加离线契约用例（fixture 形式），避免下次 Web K 构建变更再次静默归零。
