/**
 * 候选分页窗口 — 详情页候选区块「下一页取哪儿」的唯一规则。
 *
 * DOM-free、React-free on purpose：整个候选区块里，只有这一步会**悄悄跳行或重复
 * 行**，所以它放在 `.ts`（不是 `.tsx`）里，由
 * `server/test/57-candidate-verdict-filter.test.ts` 直接 `import` 单测 —— 与
 * `web/src/drama-grid.ts`、`web/src/library-periods.ts` 的既有做法一致（node
 * `--test` 只能加载 `.ts`，`.tsx` 需要 JSX 变换）。
 *
 * 两种窗口都是服务端的（`services/catalog.ts` 的 `listCandidatesPage`）：
 * `offset` 是一次跳过，`afterId` 是 keyset 游标（O(limit) 而不是 O(offset)）——
 * 后者正是 `offset` 有上限的原因。
 */

/**
 * 服务端 `offset` 的上限（`services/catalog.ts` 的 `CANDIDATE_OFFSET_MAX`）。
 * 更大的 offset 是 400，文案让你改用 `afterId`。
 *
 * 这里镜像一份，因为「什么时候换窗口模式」是**调用方**的决定，不是服务端的；
 * 镜像值与源值的漂移由 `server/test/57` 的断言拦住（它同时导入两个常量比较）。
 */
export const CANDIDATE_OFFSET_MAX = 5000;

/** 正在读的窗口：一跳（`offset`）或一游标（`afterId`），永不同时。 */
export interface CandidateWindow {
  mode: 'offset' | 'keyset';
  offset: number;
  afterId: number | null;
}

/** 每个分段/刷新后的起始窗口。冻结，避免被当成可变初值共享。 */
export const FIRST_CANDIDATE_WINDOW: CandidateWindow = Object.freeze({
  mode: 'offset',
  offset: 0,
  afterId: null,
});

/**
 * 给定刚渲染的那一页，算出下一个窗口。
 *
 * 纯函数：无 DOM、无 React、无 I/O。规则只有服务端那三条，写在这里一次：
 *
 * - `offset` 按**本页实际返回行数**推进（不是请求的 `limit`），所以短页永远不会
 *   把下一个 offset 推过尾巴；
 * - `truncated`（服务端按模式算好的答案）决定有没有后继 —— `total` 故意**不**作为
 *   入参：拿 offset 跟 total 比正是服务端已经做过的事，再比一次就是末页丢掉的原因；
 * - 将要越过 `CANDIDATE_OFFSET_MAX` 时切到 keyset 游标，锚在本页最后一行的 id 上，
 *   也就是服务端 400 文案指的那条路。只有在没有锚点（空页）时才停下并给出说明，
 *   而不是假装到底。
 */
export function nextCandidateWindow(
  window: CandidateWindow,
  page: { count: number; truncated: boolean; lastId: number | null },
): { next: CandidateWindow | null; blocked: string | null } {
  if (page.count === 0 || !page.truncated) return { next: null, blocked: null };
  if (window.mode === 'keyset') {
    if (page.lastId === null) return { next: null, blocked: null };
    return { next: { mode: 'keyset', offset: 0, afterId: page.lastId }, blocked: null };
  }
  const nextOffset = window.offset + page.count;
  if (nextOffset <= CANDIDATE_OFFSET_MAX) {
    return { next: { mode: 'offset', offset: nextOffset, afterId: null }, blocked: null };
  }
  if (page.lastId === null) {
    return {
      next: null,
      blocked: `候选超过 ${CANDIDATE_OFFSET_MAX} 条可翻页范围，本页没有可用游标；请换其他判定或重新抓取后再翻页。`,
    };
  }
  return { next: { mode: 'keyset', offset: 0, afterId: page.lastId }, blocked: null };
}
