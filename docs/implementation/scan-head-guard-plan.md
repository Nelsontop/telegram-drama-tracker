# 切片 H1：扫描最新页头部校验与自愈（scan head guard）

- 状态：已验收（2026-11-12，见 `verification.md` 的 2026-11-12 H1 条目）
- 触发：2026-11-12《后会友期》未下载。只读诊断证明来源 3（`luolimeimei`）生产页面的
  「最新页」冻结在 mid 20174，而服务端 `messages.getPeerDialogs.top_message` 已是 20191；
  同一 profile 新起客户端立刻读到 20191。账号权限、规则、任务链路均正常。
- 诊断证据：`artifacts/diagnosis/houhuiyouqi-20261112-185600/`、
  `artifacts/diagnosis/head-freeze-20261112-190451/`（含 `messages.getPeerDialogs` 调用形状）。

## 1. 问题

`adapter.scan({cursor:null})` 走页面 `getHistory({offsetId:0})`，返回的是 Web K 客户端
**本地视图**的最新页。长期运行的页面进程可能对这个 peer 的头部不前进（update/缓存未 apply），
于是每次扫描都「成功」返回同一页旧消息：无候选、无任务、`health=healthy`、日志无错误。

## 2. 目标（本切片只做这一件事）

最新页扫描要么读到服务端真实头部，要么**明确失败**，不允许静默返回陈旧页。

## 3. interface（Lead 定稿）

### 3.1 页面探针 `readPeerHeadInPage`

位置：`server/src/adapters/playwright/web-state.ts`（与 `scanMessagesInPage` 同风格，自包含）。

```ts
readPeerHeadInPage(arg: { peerId: number }): {
  ok: true; topMessage: number | null; pts: number | null; reason?: undefined;
} | { ok: false; reason: string; topMessage?: undefined; pts?: undefined }
```

- 首选 `appImManager.managers.apiManager.invokeApi('messages.getPeerDialogs', { peers: [inputPeerChannel] })`
  → `dialogs[0].top_message` / `pts`；`inputPeerChannel` 由 `channels.getChannels` 或
  `appChatsManager.getChat` 拿到 `access_hash` 后组装。
- 探针**不得抛异常**；能力缺失、超时、返回形状不认识 → `{ok:false}`。
- 调用形状以 `artifacts/diagnosis/head-freeze-20261112-190451/probe*.mjs` 的实测为准。

### 3.2 纯判定 `decideHeadAction`

位置：`server/src/adapters/playwright/head-guard.ts`（新文件，无副作用，便于单测）。

```ts
type HeadAction = 'ok' | 'reload' | 'fail';
decideHeadAction(input: {
  localHead: number | null;
  serverHead: number | null;
  lastReloadAt: number | null;
  now: number;
  cooldownMs: number;
}): { action: HeadAction; reason: 'in_sync' | 'server_head_unknown' | 'local_unknown' | 'behind' | 'behind_cooldown' }
```

规则：

- `serverHead` 未知 → `ok`（没有证据就保持旧行为）；
- `localHead` 未知且 `serverHead` 已知 → `reload`；
- `localHead >= serverHead` → `ok`；
- 落后且（从未 reload 或 `now - lastReloadAt >= cooldownMs`）→ `reload`；
- 落后但在冷却内 → `fail`。

冷却常量 `HEAD_RELOAD_COOLDOWN_MS = 5 * 60_000`（按频道独立计）。

### 3.3 适配器接线（`server/src/adapters/playwright.ts` 的 `scan`）

仅在**最新页**（`offsetId === 0`）执行；`cursor != null` 的回补/搜索页不介入。

1. 先按现状 `scanMessagesInPage` 拿到页面与 `localHead`（首条的 mid；无消息则 null）。
2. 调 `readPeerHeadInPage`；按 `decideHeadAction` 处理：
   - `ok`：正常返回；
   - `reload`：记录 warning 事件 → `page.reload({waitUntil:'domcontentloaded'})` →
     重新 `waitForLoginSurface`（或等价的就绪等待）→ 清 `channelCache` → 重新 resolve peer →
     重跑一次 `scanMessagesInPage`；`lastReloadAt = now`；若重跑后仍落后 → 走 `fail`；
   - `fail`：抛 `AdapterError('stale_history', 中文原因, 60)`。
3. `AdapterErrorCode` 追加 `'stale_history'`（纯加法；`classify` 不需改变既有映射）。
4. 事件文案（中文、无路径/密钥）：
   - 检测到落后并重载：`来源「<channelKey>」最新页落后（本地 <local> / 服务端 <server>），已重载页面后重读`
   - 重载后仍落后：`…重载后仍落后（本地 … / 服务端 …），本轮扫描拒绝把旧页当成成功`
5. 有下载在飞时不得重载页面：实现者需检查下载状态字段；无法判定则跳过重载、按 `fail` 处理。
6. 探针不可用（`ok:false`）时**不重载、不失败**，保持现有行为（避免把未知能力变成线上回归）。

### 3.4 不变量

- 不改 `ScanRequest` / `ScanPage` / DTO / wire / DB / 迁移 / 前端。
- `search()` 路径不变。
- mock 适配器不变。
- 重载最多每频道每 5 分钟一次；同一 tick 内多个订阅共用冷却。
- 失败必须能定位到来源：`AdapterError` 文案含 channelKey、本地/服务端 mid 与「拒绝把旧页当成成功」。

## 4. 测试与验收

新增 `server/test/95-scan-head-guard.test.ts`：

- `decideHeadAction` 五条规则逐条断言（含冷却边界 `now - lastReloadAt === cooldownMs`）。
- 复用 `test/16` 的 fake Page（`adapterWithFakePage` + handler Map）：
  1. 头部一致 → 只扫 1 次、不 reload、正常返回；
  2. 落后 → reload 1 次并重扫，返回新页；断言 reload 在 `scanMessagesInPage` 之间发生；
  3. 重载后仍落后 → `AdapterError('stale_history')`，且事件已记录；
  4. 探针 `ok:false` → 不 reload、不失败；
  5. `cursor != null`（回补页）→ 完全不调探针。
- 断言事件：至少一条 warning 含本地/服务端 mid；无密钥/路径。

验收命令（由实现者与验收者各跑一次）：

```bash
node --test server/test/95-scan-head-guard.test.ts \
  server/test/16-scan-history.test.ts \
  server/test/10-playwright-adapter.test.ts \
  server/test/41-search-adapter.test.ts \
  server/test/93-scan-run.test.ts
npx tsc -p tsconfig.json --noEmit
```

真实页面冒烟（只读、profile 副本，按诊断报告的做法）：启动副本会话，对 `luolimeimei`
调 `readPeerHeadInPage` 与 `scanMessagesInPage(offsetId=0)`，断言两者头部一致且判定为 `ok`
（即不误报）。证据落 `artifacts/e2e/head-guard-<runId>/`。

验收要点：无 prod 写操作、无 wire/DTO 改动、冷却生效（连续两次 stale 只 reload 一次）、
失败文案可读、测试与 tsc 全绿。

## 5. 不在本切片范围

- 服务端 head 驱动的分页重写（本次只做校验+重载，不做 raw API 映射）。
- 头部停滞的独立告警策略（先复用 warning 事件；如后续需要 P1 告警另开切片）。
- 其它适配器静默成功问题（0 条消息已有 `test/16` 守护）。

## 6. 实现备注（2026-11-12，实现后追加）

- **mid 命名空间归一（实现期发现的必要修正）**：页面 `getHistory` 返回的 mid 在高 32 位
  带命名空间（实测 `4294987487.0001` = mid 20191，`4294987470.0001` = 20174，个别条目带
  浮点尾数），而 `messages.getPeerDialogs.top_message` 是原始 mid。§3 里 `localHead` 与
  `serverHead` 直接比较会让「永远同步」掩盖冻结，因此适配器在比较前把页面 mid 归一为
  `Math.trunc(mid % 2^32)`（原始 mid 的构建取模不变）。`ScanPage.messageKey` 仍是页面
  原始 mid（含命名空间），不改变既有契约与 DB 编码。
- **探针调用形状**：`readPeerHeadInPage` 先用实测形状
  `{peers:[{_: 'inputDialogPeer', peer:{_: 'inputPeerChannel', channel_id, access_hash}}]}`
  调 `messages.getPeerDialogs`；若被拒再回退裸 `inputPeerChannel`。`access_hash` 来自
  awaited `appChatsManager.getChat`，失败回退 `appPeersManager.getPeer`；内部 8s 超时，
  任何异常折叠成 `{ok:false}`。
- **下载在飞**：复用适配器已有的 `activeDownload` 字段（`download()` 期间为 true）。
  落后时若为 true，不 reload，直接 `AdapterError('stale_history')` 并说明「有下载任务在飞」。
- **冷却键**：`headReloadAt` 以频道的规范 `channelKey`（缓存里的 `info.channelKey`）为键，
  因此 `testchannel` / `@testchannel` / `https://t.me/testchannel` 共用同一冷却。
  连接/断开/关闭时清空。
- **失败文案**：`AdapterError('stale_history', …, 60)`，含 channelKey、本地/服务端归一 mid
  与「本轮扫描拒绝把旧页当成成功」；事件为 `category:'adapter'`、`severity:'warning'`，
  data 只含 channelKey / mid / action / reason / downloadInFlight，无路径与密钥。
- **验证**：`server/test/95-scan-head-guard.test.ts` 18 例（含 §4 五场景、冷却边界、
  连续两次落后只 reload 一次、下载在飞、mid 命名空间归一）；验收命令与真实页面冒烟
  见 `artifacts/e2e/head-guard-20261112-194726/`（本地 head 归一 20191 / 服务端 20191 /
  `in_sync`，不误报）。
