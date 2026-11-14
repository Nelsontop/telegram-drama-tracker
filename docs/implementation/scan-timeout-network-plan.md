# 切片 H5：扫描期页面超时归为可重试网络错误

- 状态：已验收（2026-11-14）
- 背景：2026-11-13 08:08–08:12Z，source 3 连续 3 次「读取频道消息超时（scan_error）」，
  08:13:45 重试成功。H2 已把**下载期**的页面超时归为 `network`，但扫描期仍是
  `web_changed`（`withTimeout` 默认值），语义上会被读成「页面改版」，与事实不符。
- 目标：页面在扫描阶段超时 = 可重试的网络/繁忙抖动；调度重试策略保持不变
  （失败后 120s 重试，见 `ERROR_RECHECK_SECONDS`）。

## 1. 改动定稿（`server/src/adapters/playwright.ts`）

1. `scan()` 的 `withTimeout(..., 45_000, '读取频道消息超时')` 显式传 `'network'`。
2. `classifyAdapterFailure` 的超时分支：`phase === 'scan'` 与 `navigation`/`connect`/`download`
   一样归 `network`（覆盖 Playwright 自己抛的 `Timeout of 45000ms exceeded`）。
3. `search()`、头部探针、页面结构判定（`mapPageFailure` 的 `web_changed`）一律不动。
4. `stale_history`（H1）不动：头部落后仍是显式失败，不与超时混同。

## 2. 不变量

- 不改调度重试间隔、`sources.health` 语义、任务状态机、DTO/wire/DB/前端。
- 扫描失败事件的 reason 仍是 `scan_error`；变化只在 adapter 错误码/文案。
- 搜索超时仍 `web_changed`（搜索用于 QQ 绑定定位，失败语义另行评估）。

## 3. 测试

新增 `server/test/99-scan-timeout.test.ts`：

1. `classifyAdapterFailure(Error('Timeout of 45000ms exceeded'), 'scan')` → `network`；
   `phase='page'` 仍是 `web_changed`。
2. fake-page（复用 `test/16` 的 `adapterWithFakePage`）：
   - `scanMessagesInPage` 抛 `Timeout of 45000ms exceeded` → `adapter.scan()` 抛
     `AdapterError('network')`，且不触发头部探针；
   - 正常返回时行为不变（1 次 resolve + 1 次 scan）。
3. 回归：`test/95`（头部守卫）、`test/96`（下载超时）保持全绿。

定向命令：

```bash
node --test server/test/99-scan-timeout.test.ts server/test/95-scan-head-guard.test.ts \
  server/test/96-download-timeout.test.ts server/test/16-scan-history.test.ts
npx tsc -p tsconfig.json --noEmit
```

验收方需额外做一次**真实 45s 接线验证**（只读、独立脚本）：fake page 的
`scanMessagesInPage` 返回永不 resolve 的 promise，断言 45s 后抛 `AdapterError('network')`
（证明调用点第 4 参数真的接上，而不是只改了 `classify`）。

## 4. 不在范围

- 连续失败升级为 P0 告警（现有 warning 事件已可见；如需另开切片）。
- 搜索期超时归因。
- 页面持续繁忙时的扫描限速。

## 5. 实现备注（2026-11-14）

改动只落在 `server/src/adapters/playwright.ts` 三处：

1. `readScanPage()` 的 `this.withTimeout(page.evaluate(scanMessagesInPage, …), 45_000, '读取频道消息超时', 'network')`：
   adapter 自己的硬超时直接抛 `AdapterError('network', '读取频道消息超时')`。
2. `classifyAdapterFailure` 超时分支新增 `phase === 'scan'` → `network`，文案
   `扫描频道消息等待页面响应超时：<原始错误>`；覆盖 Playwright 自己抛的
   `Timeout of 45000ms exceeded`（此时 `error` 不是 AdapterError，需靠 classify 归类）。
3. `classifyAdapterFailure` 顶部注释同步阶段清单；`search()`、`readPeerHead`、
   `mapPageFailure`、`stale_history`、调度重试间隔均未改动。

测试：新增 `server/test/99-scan-timeout.test.ts`（9 条），覆盖 classify 两相、
fake-page 的 evaluate 超时 → `AdapterError('network')` 且调用序列只有 `resolve`/`scan`
（未触发头部探针）、正常路径 `resolve`+`scan`+`head` 各一次、非超时的页面结构失败仍是
`web_changed`、搜索超时仍 `web_changed`。调用点 4 参接线用一个「只缩短定时器、参数原样
转交」的 `withTimeout` 替身断言 `{45_000, '读取频道消息超时', 'network'}`，避免测试真等 45s。

定向回归：

```bash
node --test server/test/99-scan-timeout.test.ts server/test/95-scan-head-guard.test.ts \
  server/test/96-download-timeout.test.ts server/test/16-scan-history.test.ts
# 51 pass / 0 fail（含 99 新增 9 条）
npx tsc -p tsconfig.json --noEmit   # exit 0
```

证据：`artifacts/e2e/scan-timeout-20261114-034258/`（`node-test.log`、`tsc.log`）。

留给验收方：真实 45s 接线的计时验证（fake page 的 `scanMessagesInPage` 返回永不 resolve
的 promise，断言 45s 后抛 `AdapterError('network')`）；本切片未跑全量 `npm test` 与 e2e。
