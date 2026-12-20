# 切片 H2：下载期超时归为可重试网络错误 + 保留 web_changed 原因

- 状态：已验收（2026-11-13，见 `verification.md` 的 2026-11-13 H2 条目）
- 触发：2026-11-12《后会友期》期下 seg1（task #129）在 19.99 MB 处失败：
  `page.evaluate` 卡在 65s 下载流读取超时（同期 7.15 GB 合并作业在做大文件 IO），
  被 `withTimeout` 一律抛成 `web_changed`；而 `web_changed` 在任务策略里是
  「终态、需人工核对、不自动重试」。且 `services/download.ts` 的 `web_changed`
  分支丢弃了原始错误文本，库里只剩「网页适配待更新，任务需要人工核对」。
- 证据：`artifacts/diagnosis/task129-20261112-122609/report.md`。

## 1. 目标

1. **下载期超时 = 可重试**：页面/下载流在下载阶段超时，归类为 `network`，
   走现有网络重试预算，而不是把一集资源钉死在 `needs_review`。
2. **可诊断**：`web_changed` 落库时保留原始错误（阶段、超时毫秒），与
   `attachment_unavailable` 的既有做法一致。
3. 真正的「页面结构/能力不匹配」仍是 `web_changed` + 人工核对，不得被本切片放宽。

## 2. 改动定稿

### 2.1 `server/src/adapters/playwright.ts`

- `withTimeout` 增加第四个参数 `code: AdapterErrorCode = 'web_changed'`，超时抛该 code。
- 下载链路两个调用点显式传 `'network'`：
  - `startDownloadInPage`（30s，「启动浏览器下载超时」）
  - `readDownloadBatchInPage`（`idleMs + 5s`，「读取浏览器下载流超时」）
- `classify(error, phase)` 的超时分支：`phase === 'download'` 与
  `navigation`/`connect` 一样归 `network`（覆盖 Playwright 自己抛的
  `Timeout of Nms exceeded`，不经过 `withTimeout` 的情况）。
- 扫描 `withTimeout`、页面结构判定、`mapPageFailure` 的 `web_changed` 一律不动。

### 2.2 `server/src/services/download.ts`

- `web_changed` 分支保留原始原因：
  `网页适配待更新，任务需要人工核对（<原始 error.message>）`。
- 仍返回 `{kind:'review', code:'web_changed'}`（不重试），只改善可诊断性。
- `network` 分支不变。

## 3. 不变量

- 不改 `FailureDisposition` 类型、任务状态机、重试预算、`SCAN_RETRYABLE_REVIEW_CODES`。
- 不改 DTO/wire/DB/迁移/前端/`shared/**`。
- 不改扫描与搜索的现有错误码。
- 文案不含绝对路径、密钥、消息正文；沿用 `AdapterError.message` 已有的 300 字截断。

## 4. 测试

新增 `server/test/96-download-timeout.test.ts`：

1. `withTimeout` 默认抛 `web_changed`；显式传 `'network'` 时抛 `network`（10ms 定时，不 sleep 长时）。
2. `classify`（经 internals 或导出 seam）对 `Error('Timeout of 30000ms exceeded')`：
   `phase='download'` → `network`；`phase='page'` → `web_changed`。
3. `classifyDownloadError(new AdapterError('web_changed', '等待页面结构超时（download）：…'))`
   → `kind='review'`、`code='web_changed'`、`message` 含原始细节。
4. 回归：`classifyDownloadError(new AdapterError('network', '下载已取消'))` 仍 `network`；
   `message_deleted` / `attachment_unavailable` 文案不变（后者已由 `test/69` 覆盖）。

定向命令：

```bash
node --test server/test/96-download-timeout.test.ts server/test/69-old-message-download.test.ts \
  server/test/10-playwright-adapter.test.ts server/test/16-scan-history.test.ts \
  server/test/95-scan-head-guard.test.ts
npx tsc -p tsconfig.json --noEmit
```

证据：`artifacts/e2e/download-timeout-<runId>/`；验收：`artifacts/lead-acceptance/h2-download-timeout-<runId>/`。

## 5. 不在范围

- 合并作业与下载的 IO 争用（7.15 GB 合并期间页面卡顿的根因）——本切片只保证
  这种卡顿不再把任务钉死，重试会在合并结束后自然成功。
- `needs_review(web_changed)` 的历史存量任务（如 #129）仍需人工删除后重下。
- 告警策略与合并限速。

## 6. 实现备注（2026-11-13）

- 可测接缝：`playwright.ts` 把两段私有逻辑提为模块级导出纯函数
  `withAdapterTimeout(promise, timeoutMs, message, code = 'web_changed')` 与
  `classifyAdapterFailure(error, phase)`；类内 `withTimeout`/`classify` 退化为
  一行委托，所有既有调用点（扫描、搜索、探测、页面状态）签名与行为不变。
  这样 `96` 用例无需构造浏览器，也不依赖对私有成员的强转。
- 下载链路两处显式传 `'network'`：启动下载 30s、读取下载流 `idleMs + 5s`。
  其它 `withTimeout` 调用点保持默认 `web_changed`。
- `classifyAdapterFailure` 超时分支：`navigation`/`connect` 文案不变；
  `download` 新增独立文案「下载阶段等待页面响应超时：<原始错误>」，同样归
  `network`；`page`/`scan`/`search`/`status` 仍 `web_changed`。
- `classifyDownloadError` 的 `web_changed` 分支改为
  `网页适配待更新，任务需要人工核对（<原始 error.message>）`，仍
  `kind:'review'`，不进入网络重试预算；原始文案沿用 `AdapterError.message`
  已有的 300 字截断。
- 未改动：`FailureDisposition`、任务状态机、重试预算、
  `SCAN_RETRYABLE_REVIEW_CODES`、扫描/搜索错误码、DTO/DB/前端。
- 证据：`artifacts/e2e/download-timeout-<runId>/`（定向 5 个测试文件
  61 pass / 0 fail；`tsc --noEmit` 0）。
