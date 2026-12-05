import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * 切片：大文件下载完成后，页面重载前 Web K 的消息解析整体失效时的二级补救。
 *
 * 事故现场（18:32:38 #171 2.2GB 入库完成 → 紧接着认领 #172）：
 * `getMessageByPeer` 恒返回 undefined，`getHistory` 只回 mid 不给消息体，按
 * `#@channel/mid` 跳转也拉不回 → 连续 3 条 `attachment_unavailable` → 18:33:25
 * 熔断器打开（暂停认领 10 分钟）。而进程重启 / 页面重载后同一批消息立刻可读
 * （09:41、10:20 两次重启后都恢复正常）。
 *
 * 修复：按链接强制加载仍拿不到消息体时，把页面 reload 一次并等 manager 就绪，
 * 再重跑**一次**启动下载；最多补救两次，绝不循环；数字 peer / bot token
 * 拼不出 `#@channel/mid`（hash 为 null）时保持原有失败语义、不重载。
 *
 * 验证边界：本机起不了 Chromium，`page.reload` 之后的消息解析恢复**只能靠真实
 * 队列验证**，由 18:43 熔断解除后的重试验证（观察事件
 * 「目标消息在页面重载后重试解析」/「页面已重载并恢复消息解析」）。这里钉的是
 * 可离线验证的源码级约束：两级补救的结构、hash 门禁、恰好一次、终态语义、
 * withTimeout 的 network 归类，以及 manager 轮询判据。
 */

const PLAYWRIGHT_URL = new URL('../src/adapters/playwright.ts', import.meta.url);

function readSource(url: URL): string {
  return readFileSync(url, 'utf8');
}

const SOURCE = readSource(PLAYWRIGHT_URL);

/** download() 方法体：从方法签名到页面重载方法之前的成员边界。 */
function extractDownloadBody(): string {
  const start = SOURCE.indexOf('  async download(request: DownloadRequest): Promise<DownloadResult> {');
  if (start < 0) throw new Error('源码里找不到 download()');
  const end = SOURCE.indexOf('  // ------------------------------------------------------- page recycle (lookup)');
  if (end < 0) throw new Error('源码里找不到页面重载方法的成员边界');
  assert.ok(end > start, '页面重载方法必须在 download() 之后');
  return SOURCE.slice(start, end);
}

/** recyclePageForMessageLookup() 方法体。 */
function extractRecycleBody(): string {
  const start = SOURCE.indexOf(
    '  private async recyclePageForMessageLookup(page: Page, context: string): Promise<void> {',
  );
  if (start < 0) throw new Error('源码里找不到 recyclePageForMessageLookup()');
  const end = SOURCE.indexOf('  // --------------------------------------------------------------------- probe');
  if (end < 0) throw new Error('源码里找不到 probe 区域边界');
  assert.ok(end > start, '页面重载方法必须在 probe 之前');
  return SOURCE.slice(start, end);
}

const DOWNLOAD = extractDownloadBody();
const RECYCLE = extractRecycleBody();

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/* --------------------------------------------------- 重载方法本身的结构与语义 */

test('recyclePageForMessageLookup: 存在且签名符合契约', () => {
  assert.match(
    SOURCE,
    /private async recyclePageForMessageLookup\(page: Page, context: string\): Promise<void>/,
  );
  assert.match(RECYCLE, /page\.isClosed\(\)/);
  assert.match(RECYCLE, /throw new AdapterError\('network', `\$\{context\}：页面已关闭，无法重载`\)/);
});

test('recyclePageForMessageLookup: reload 使用 domcontentloaded + 30s，并带原始 message', () => {
  assert.equal(count(RECYCLE, '.reload('), 1);
  assert.match(
    RECYCLE,
    /await page\.reload\(\{ waitUntil: 'domcontentloaded', timeout: 30_000 \}\)/,
  );
  assert.match(RECYCLE, /new AdapterError\('network', `\$\{context\}：页面重载失败（/);
});

test('recyclePageForMessageLookup: 轮询 readWebCapabilities 直到 hasManagers，每 500ms 最多 30s', () => {
  assert.match(RECYCLE, /const deadline = Date\.now\(\) \+ 30_000;/);
  assert.match(RECYCLE, /while \(Date\.now\(\) < deadline\)/);
  assert.match(RECYCLE, /await page\.evaluate\(readWebCapabilities\)/);
  assert.match(RECYCLE, /capabilities\.hasManagers/);
  assert.match(RECYCLE, /await sleep\(500\)/);
  assert.match(RECYCLE, /new AdapterError\('network', `\$\{context\}：页面重载后管理器未就绪`\)/);
});

test('recyclePageForMessageLookup: 恢复后写 warning 事件（best effort）', () => {
  const eventIndex = RECYCLE.indexOf('页面已重载并恢复消息解析');
  assert.ok(eventIndex > 0, '缺少恢复事件文案');
  assert.match(RECYCLE, /severity: 'warning'/);
  // recordEvent 必须被 try/catch 包住，事件审计失败不能阻断下载。
  const tryBefore = RECYCLE.lastIndexOf('try {', eventIndex);
  const catchAfter = RECYCLE.indexOf('} catch {', eventIndex);
  assert.ok(tryBefore > 0 && catchAfter > eventIndex, 'recordEvent 必须包在 try/catch 里');
});

/* --------------------------------------------- download() 的两段补救结构约束 */

test('download(): 页面重载只走 recyclePageForMessageLookup，且恰好一次', () => {
  assert.equal(count(DOWNLOAD, '.reload('), 0, 'download() 不应直接调用 page.reload');
  assert.equal(
    count(DOWNLOAD, 'this.recyclePageForMessageLookup('),
    1,
    'download() 里页面重载补救必须恰好一次（绝不循环）',
  );
  assert.equal(count(DOWNLOAD, "this.recyclePageForMessageLookup(page, '来源消息不可读')"), 1);
  // 适配器别处（重连/恢复）本来就有 reload；这里只锁 download() 不新增直连调用。
  assert.ok(count(SOURCE, '.reload(') >= 1);
});

test('download(): 重载分支位于 hash 非空的分支内（数字 peer / bot 不重载）', () => {
  const hashGuard = DOWNLOAD.indexOf('if (hash) {');
  const recycleCall = DOWNLOAD.indexOf('this.recyclePageForMessageLookup(');
  const terminal = DOWNLOAD.indexOf('\n      if (!start.ok) {');
  assert.ok(hashGuard > 0, '缺少 hash 门禁');
  assert.ok(recycleCall > hashGuard, '页面重载必须发生在 if (hash) 分支内');
  assert.ok(terminal > 0 && recycleCall < terminal, '页面重载必须发生在终态映射之前');
  // hash 门禁之前的代码（含 messageHashForChannel 取值）不得出现重载调用。
  assert.equal(count(DOWNLOAD.slice(0, hashGuard), 'recyclePageForMessageLookup'), 0);
});

test('download(): 补救顺序是「按链接强制加载 → reload → 重跑一次」', () => {
  const forceLoad = DOWNLOAD.indexOf('page.evaluate(forceLoadMessageByLinkInPage');
  const loadedOk = DOWNLOAD.indexOf('if (loaded.ok) {');
  const recycle = DOWNLOAD.indexOf('this.recyclePageForMessageLookup(');
  assert.ok(forceLoad > 0 && loadedOk > forceLoad);
  assert.ok(recycle > loadedOk, '重载必须在按链接加载之后');
  // 二级补救的进入条件同样是 message_not_loaded，避免对其它失败码重载。
  const gate = DOWNLOAD.slice(recycle - 400, recycle);
  assert.match(gate, /if \(!start\.ok && start\.code === 'message_not_loaded'\) \{/);
});

test('download(): 两次重跑都用同一个 startArg，且 withTimeout 归 network', () => {
  assert.equal(count(DOWNLOAD, 'page.evaluate(startDownloadInPage, startArg)'), 3);
  assert.match(DOWNLOAD, /let start: StartDownloadResult;/);
  // 首跑 + 按链接后重跑 + 重载后重跑，共 3 处 30s 启动超时，全部按 network 归类。
  assert.equal(count(DOWNLOAD, "'启动浏览器下载超时'"), 3);
  const networkPairs = DOWNLOAD.match(
    /'启动浏览器下载超时',(\s*\/\/[^\n]*\n)?\s*'network'/g,
  );
  assert.equal(networkPairs?.length ?? 0, 3);
  // 3 处启动下载失败 + 写入阶段 + 方法外层兜底。
  assert.ok(count(DOWNLOAD, "throw this.classify(error, 'download')") >= 3);
});

test('download(): 每次重跑只调用一次 page.evaluate，没有循环', () => {
  assert.equal(/while \(/.test(DOWNLOAD), false, 'download() 不应出现循环');
  const recycleCall = DOWNLOAD.indexOf('this.recyclePageForMessageLookup(');
  const tail = DOWNLOAD.slice(recycleCall, DOWNLOAD.indexOf('\n      if (!start.ok) {'));
  assert.equal(count(tail, 'page.evaluate(startDownloadInPage, startArg)'), 1);
  assert.equal(count(tail, 'this.recyclePageForMessageLookup('), 1);
});

test('download(): 重载后重试仍失败时，终态仍是 attachment_unavailable 且 reason 带前缀', () => {
  assert.match(DOWNLOAD, /\(recycledForLookup \? '页面重载后仍不可读：' : ''\)/);
  assert.match(DOWNLOAD, /按消息链接强制加载后仍不可读：\$\{start\.reason\}/);
  // 终态映射：message_not_loaded 依旧收敛为 attachment_unavailable（不落 unknown）。
  const mapStart = SOURCE.indexOf('  private mapPageFailure(');
  assert.ok(mapStart > 0);
  const mapBody = SOURCE.slice(mapStart);
  const caseIndex = mapBody.indexOf("case 'message_not_loaded':");
  assert.ok(caseIndex > 0, 'mapPageFailure 缺少 message_not_loaded 分支');
  const caseBody = mapBody.slice(caseIndex, mapBody.indexOf("case 'unsupported':", caseIndex));
  assert.match(caseBody, /new AdapterError\('attachment_unavailable'/);
  assert.equal(/new AdapterError\('unknown'/.test(caseBody), false);
});

test('download(): 重载前写「目标消息在页面重载后重试解析」事件（best effort）', () => {
  const eventIndex = DOWNLOAD.indexOf('目标消息在页面重载后重试解析');
  assert.ok(eventIndex > 0, '缺少重载重试事件');
  const recycleCall = DOWNLOAD.indexOf('this.recyclePageForMessageLookup(');
  assert.ok(eventIndex > recycleCall, '事件必须在重载成功后写');
  const tryBefore = DOWNLOAD.lastIndexOf('try {', eventIndex);
  const catchAfter = DOWNLOAD.indexOf('} catch {', eventIndex);
  assert.ok(tryBefore > 0 && catchAfter > eventIndex, 'recordEvent 必须包在 try/catch 里');
});

test('download(): 重载发生在 mkdir/open 之前（不会碰到目标文件）', () => {
  const recycleCall = DOWNLOAD.indexOf('this.recyclePageForMessageLookup(');
  const mkdirIndex = DOWNLOAD.indexOf('await mkdir(path.dirname(request.destPath)');
  const openIndex = DOWNLOAD.indexOf("open(request.destPath, 'wx')");
  assert.ok(mkdirIndex > 0 && openIndex > mkdirIndex);
  assert.ok(recycleCall < mkdirIndex, '页面重载必须早于创建目标文件');
  assert.ok(recycleCall < openIndex);
});

/* --------------------------------------------------------------- 不可测部分说明 */

test('说明：页面重载后的解析恢复只能靠真实队列验证', () => {
  // 纯函数层面无新可测点：payload hash、messageHashForChannel 的 null 门禁已由
  // 116-download-message-load.test.ts 锁定；page.reload 的真实效果依赖
  // web.telegram.org 的 K 页面缓存失效行为，离线无法模拟。
  // 由 18:43 熔断解除后的重试验证：事件里应出现
  // 「目标消息在页面重载后重试解析」与「来源消息不可读：页面已重载并恢复消息解析」。
  assert.ok(true);
});
