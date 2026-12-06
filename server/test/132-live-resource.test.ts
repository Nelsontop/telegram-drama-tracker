/**
 * Slice c6 — 读的实时生命周期（`web/src/live.ts`）。
 *
 * 本模块是 DOM-free 的决定表：什么时候重读、旧响应怎么办、失败怎么退避、
 * 重读要不要保留旧值。`web/src/hooks.ts` 只按 `LiveTransition` 施加副作用
 * （EventSource / 计时器 / setState），所以这里不需要浏览器或假 DOM：
 * 直接喂状态与事件，断言转移。
 *
 * 覆盖：
 *  - 事件 debounce 合并（两次事件只重读一次；`debounceMs: 0` 立即重读）
 *  - 事件流与轮询并存（`sse` 活着时 polling 不参与；断流才回退）
 *  - 重连（`stream-error` → `reconnectInMs`，`reconnect-elapsed` → 重开）
 *  - 旧响应丢弃（`isStale`）
 *  - 失败退避（`load-failure` 清掉节拍 + 指数退避封顶；成功后恢复节拍）
 *  - keep-last-good（重读/失败时 `clearData` 决定相反）
 *  - 页面卸载清理（`stop` 关流、清四个计时器，之后再来的事件是 no-op）
 *  - 策略归一（`resolveLivePlan` 的默认值与 `pollMs <= 0`）
 *
 * Run: node --test --test-concurrency=1 server/test/132-live-resource.test.ts
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_LIVE_PLAN,
  LIVE_IDLE,
  backoffDelay,
  isStale,
  nextLiveAction,
  resolveLivePlan,
  type LivePlan,
  type LiveState,
} from '../../web/src/live.ts';

/** 已经 `start` 过的状态：多数转移只在这个前提之后才有意义。 */
function started(plan: LivePlan = {}): LiveState {
  return nextLiveAction(LIVE_IDLE, 'start', plan).state;
}

/* ------------------------------------------------------- 1. start / stop */

test('132: start 按计划开流并首载；loadOnMount=false 不首载', () => {
  const begin = nextLiveAction(LIVE_IDLE, 'start', { debounceMs: 500 });
  assert.equal(begin.connect, 'open');
  assert.equal(begin.run, true);
  assert.equal(begin.state.mode, 'connecting');
  assert.equal(begin.state.started, true);
  assert.equal(begin.state.poll, false);
  assert.equal(begin.debounceInMs, null);
  assert.equal(begin.reconnectInMs, null);

  const lazy = nextLiveAction(LIVE_IDLE, 'start', { loadOnMount: false });
  assert.equal(lazy.run, false);
  assert.equal(lazy.connect, 'open');
});

test('132: stream:false 的计划是纯轮询——不建连接，只排节拍', () => {
  const begin = nextLiveAction(LIVE_IDLE, 'start', { stream: false, pollMs: 5000 });
  assert.equal(begin.connect, 'none');
  assert.equal(begin.state.mode, 'polling');
  assert.equal(begin.state.poll, true);
  assert.equal(begin.pollInMs, 5000);
  assert.equal(begin.run, true);

  const state = begin.state;
  // 没有流，事件与断流事件都不该改任何东西。
  const onEvent = nextLiveAction(state, 'stream-event', { stream: false, pollMs: 5000 });
  assert.equal(onEvent.run, false);
  assert.equal(onEvent.connect, 'none');
  assert.equal(onEvent.debounceInMs, 'keep');
  const onError = nextLiveAction(state, 'stream-error', { stream: false, pollMs: 5000 });
  assert.equal(onError.connect, 'none');
  assert.equal(onError.state.reconnect, false);
});

test('132: stop 关流并清掉四个计时器，卸载后再来的事件是 no-op', () => {
  const state: LiveState = {
    mode: 'polling',
    started: true,
    debounce: true,
    reconnect: true,
    poll: true,
    failures: 2,
  };
  const stop = nextLiveAction(state, 'stop', { pollMs: 3000 });
  assert.equal(stop.connect, 'close');
  assert.equal(stop.state.started, false);
  assert.equal(stop.state.debounce, false);
  assert.equal(stop.state.poll, false);
  assert.equal(stop.state.reconnect, false);
  assert.equal(stop.state.failures, 0);
  assert.equal(stop.clearData, true, '卸载即丢弃数据');
  for (const timer of [stop.debounceInMs, stop.reconnectInMs, stop.pollInMs, stop.retryInMs]) {
    assert.equal(timer, null);
  }

  for (const event of ['stream-event', 'stream-open', 'poll-tick', 'load-failure'] as const) {
    const after = nextLiveAction(stop.state, event, { pollMs: 3000 });
    assert.equal(after.run, false, `${event} 卸载后不该触发重读`);
    assert.equal(after.connect, 'none');
    assert.equal(after.debounceInMs, 'keep');
  }
});

/* ------------------------------------------- 2. 事件合并 + 与轮询并存 */

test('132: 一串事件被 debounce 合并成一次重读', () => {
  const plan: LivePlan = { debounceMs: 500 };
  let state = started(plan);

  const first = nextLiveAction(state, 'stream-event', plan);
  assert.equal(first.run, false, '事件不直接重读');
  assert.equal(first.debounceInMs, 500);
  assert.equal(first.state.debounce, true);
  state = first.state;

  const second = nextLiveAction(state, 'stream-event', plan);
  assert.equal(second.run, false, '第二次事件仍不重读');
  assert.equal(second.debounceInMs, 500, '窗口重新计时');
  state = second.state;

  const fire = nextLiveAction(state, 'debounce-elapsed', plan);
  assert.equal(fire.run, true, '窗口结束后只重读一次');
  assert.equal(fire.debounceInMs, null);
  assert.equal(fire.state.debounce, false);

  const late = nextLiveAction(fire.state, 'debounce-elapsed', plan);
  assert.equal(late.run, false, '没有窗口时再触发不重读');
});

test('132: debounceMs=0 时事件立即重读，不排计时器', () => {
  const plan: LivePlan = { debounceMs: 0 };
  const event = nextLiveAction(started(plan), 'stream-event', plan);
  assert.equal(event.run, true);
  assert.equal(event.state.debounce, false);
  assert.equal(event.debounceInMs, 'keep');
});

test('132: sse 活着时 poll-tick 不参与；断流后轮询才接管', () => {
  const plan: LivePlan = { pollMs: 3000, reconnectMs: 30_000 };
  const open = nextLiveAction(started(plan), 'stream-open', plan);
  assert.equal(open.state.mode, 'sse');
  assert.equal(open.pollInMs, null, '流连上就停轮询');

  const tickWhileSse = nextLiveAction(open.state, 'poll-tick', plan);
  assert.equal(tickWhileSse.run, false);

  const dropped = nextLiveAction(open.state, 'stream-error', plan);
  assert.equal(dropped.connect, 'close');
  assert.equal(dropped.state.mode, 'polling');
  assert.equal(dropped.pollInMs, 3000, '回退到 3s 轮询');
  assert.equal(dropped.reconnectInMs, 30_000, '同时排一次重连');

  const tick = nextLiveAction(dropped.state, 'poll-tick', plan);
  assert.equal(tick.run, true, '断流期间轮询负责重读');
});

test('132: 无 polling 计划时（Home）断流只重连，不回退', () => {
  const plan: LivePlan = { reconnectMs: 30_000 };
  const dropped = nextLiveAction({ ...started(plan), mode: 'sse' }, 'stream-error', plan);
  assert.equal(dropped.state.mode, 'connecting');
  assert.equal(dropped.pollInMs, null);
  assert.equal(dropped.state.poll, false);
  assert.equal(dropped.reconnectInMs, 30_000);

  const reconnected = nextLiveAction(dropped.state, 'reconnect-elapsed', plan);
  assert.equal(reconnected.connect, 'open');
  assert.equal(reconnected.reconnectInMs, null);
  assert.equal(reconnected.state.reconnect, false);
});

/* ------------------------------------------------------ 3. 旧响应丢弃 */

test('132: isStale 只把被超越的序号判为旧响应', () => {
  assert.equal(isStale(3, 4), true, '有更新的读已经发起');
  assert.equal(isStale(4, 4), false, '最新一次读的响应仍然有效');
  assert.equal(isStale(5, 4), false, '更大序号不可能是旧的');
  assert.equal(isStale(0, 0), false);
  assert.equal(isStale(Number.NaN, 1), true, '序号丢了就当旧响应');
});

test('132: reset 让在途读全部作废（依赖变化时序号被超越）', () => {
  const plan: LivePlan = { keepLastGood: true };
  const reset = nextLiveAction(started(plan), 'reset', plan);
  assert.equal(reset.run, true);
  assert.equal(reset.clearData, true, '依赖变了，旧值不再适用');
  // hook 在 dispatch('reset') 时把序号推进，随后旧响应命中 isStale。
  assert.equal(isStale(7, 8), true);
});

/* ---------------------------------------------------------- 4. 失败退避 */

test('132: 轮询失败 → 停节拍 + 指数退避（封顶），成功后恢复节拍', () => {
  const plan: LivePlan = { pollMs: 3000, stream: false, maxBackoffMs: 20_000 };
  let state = nextLiveAction(LIVE_IDLE, 'start', plan).state;

  const first = nextLiveAction(state, 'load-failure', plan);
  assert.equal(first.pollInMs, null, '失败后固定节拍停掉');
  assert.equal(first.retryInMs, 3000, '第一次失败按 base 重试');
  assert.equal(first.state.failures, 1);
  state = first.state;

  const second = nextLiveAction(state, 'load-failure', plan);
  assert.equal(second.retryInMs, 6000);
  state = second.state;

  const third = nextLiveAction(state, 'load-failure', plan);
  assert.equal(third.retryInMs, 12_000);
  state = third.state;

  const fourth = nextLiveAction(state, 'load-failure', plan);
  assert.equal(fourth.retryInMs, 20_000, '封顶 maxBackoffMs');
  state = fourth.state;

  const recovered = nextLiveAction(state, 'load-success', plan);
  assert.equal(recovered.state.failures, 0);
  assert.equal(recovered.retryInMs, null);
  assert.equal(recovered.pollInMs, 3000, '成功后把 3s 节拍拉回来');
});

test('132: 正常轮询成功后不重置节拍相位（pollInMs 保持 keep）', () => {
  const plan: LivePlan = { pollMs: 5000, stream: false };
  const fresh = nextLiveAction(LIVE_IDLE, 'start', plan).state;
  const success = nextLiveAction(fresh, 'load-success', plan);
  assert.equal(success.pollInMs, 'keep', '一直健康的轮询不该被重启');
});

test('132: sse 模式下失败不退避（由重连负责）', () => {
  const plan: LivePlan = { pollMs: 3000, reconnectMs: 30_000 };
  const open = nextLiveAction(started(plan), 'stream-open', plan);
  const failed = nextLiveAction(open.state, 'load-failure', plan);
  assert.equal(failed.retryInMs, 'keep', 'sse 模式没有节拍可退避');
  assert.equal(failed.pollInMs, 'keep');
  assert.equal(failed.state.failures, 1);
});

test('132: backoffDelay 是 base·2^n 且封顶', () => {
  assert.equal(backoffDelay(0, 3000, 30_000), 3000);
  assert.equal(backoffDelay(1, 3000, 30_000), 6000);
  assert.equal(backoffDelay(2, 3000, 30_000), 12_000);
  assert.equal(backoffDelay(3, 3000, 30_000), 24_000);
  assert.equal(backoffDelay(4, 3000, 30_000), 30_000);
  assert.equal(backoffDelay(99, 3000, 30_000), 30_000, '大 attempt 不溢出');
  assert.equal(backoffDelay(2, 0, 30_000), 0);
  assert.equal(backoffDelay(-1, 1000, 500), 1000, '封顶不低于 base');
});

/* ------------------------------------------------------ 5. keep-last-good */

test('132: keepLastGood 决定重读与失败时是否丢旧值', () => {
  const keep: LivePlan = { pollMs: 3000, keepLastGood: true };
  const drop: LivePlan = { pollMs: 3000, keepLastGood: false };

  for (const event of ['poll-tick', 'load-failure', 'reload'] as const) {
    const kept = nextLiveAction(started(keep), event, keep);
    const dropped = nextLiveAction(started(drop), event, drop);
    assert.equal(kept.clearData, false, `${event}: 默认保留旧值（不闪骨架）`);
    assert.equal(dropped.clearData, true, `${event}: 关掉 keepLastGood 就清空`);
  }

  // 事件本身只开窗口（不重读、也不动数据）；真正重读时的策略在窗口结束时生效。
  const windowOpen = nextLiveAction(started(drop), 'stream-event', drop);
  assert.equal(windowOpen.clearData, false, '开窗口不动数据');
  const fired = nextLiveAction(windowOpen.state, 'debounce-elapsed', drop);
  assert.equal(fired.run, true);
  assert.equal(fired.clearData, true, '窗口结束时才按策略清空');

  // 手动重读（按钮）与后台重读的数据策略一致。
  const manual = nextLiveAction(started(keep), 'reload', keep);
  assert.equal(manual.run, true);
  assert.equal(manual.clearData, false);
});

/* ------------------------------------------------ 6. 策略归一与 configure */

test('132: resolveLivePlan 的默认值只有一份', () => {
  const resolved = resolveLivePlan();
  assert.equal(resolved.debounceMs, 500);
  assert.equal(resolved.reconnectMs, 30_000);
  assert.equal(resolved.maxBackoffMs, 60_000);
  assert.equal(resolved.pollMs, null);
  assert.equal(resolved.keepLastGood, true, '默认就是 keep-last-good');
  assert.equal(resolved.loadOnMount, true);
  assert.equal(resolved.stream, true);
  assert.equal(DEFAULT_LIVE_PLAN.debounceMs, resolved.debounceMs);

  assert.equal(resolveLivePlan({ pollMs: 0 }).pollMs, null, '0 = 不轮询');
  assert.equal(resolveLivePlan({ pollMs: -5 }).pollMs, null);
  assert.equal(resolveLivePlan({ pollMs: 2500 }).pollMs, 2500);
  assert.equal(
    resolveLivePlan({ pollMs: 90_000 }).maxBackoffMs,
    90_000,
    '退避封顶不低于节拍',
  );
});

test('132: configure 只重排轮询（自动刷新开关），不触发重读', () => {
  const off: LivePlan = { pollMs: null, stream: false };
  const on: LivePlan = { pollMs: 3000, stream: false };

  const before = nextLiveAction(started(off), 'configure', off);
  assert.equal(before.run, false);
  assert.equal(before.pollInMs, null);

  const armed = nextLiveAction(started(off), 'configure', on);
  assert.equal(armed.run, false, '开关不触发重读');
  assert.equal(armed.pollInMs, 3000);
  assert.equal(armed.state.poll, true);

  const unarmed = nextLiveAction({ ...started(on), poll: true }, 'configure', off);
  assert.equal(unarmed.pollInMs, null);
  assert.equal(unarmed.state.poll, false);

  // 还没 start 的 configure 什么也不做（首帧的两个 effect 顺序无关）。
  const cold = nextLiveAction(LIVE_IDLE, 'configure', on);
  assert.equal(cold.state, LIVE_IDLE);
  assert.equal(cold.pollInMs, 'keep');
});

test('132: 事件流读在连上之前不被 configure 提前开轮询', () => {
  const withStream: LivePlan = { pollMs: 3000, stream: true };
  const connecting = started(withStream);
  const early = nextLiveAction(connecting, 'configure', withStream);
  assert.equal(early.pollInMs, null, '流还没断，轮询不该被提前打开（也不排节拍）');
  assert.equal(early.state.poll, false);

  const dropped = nextLiveAction(
    { ...connecting, mode: 'sse' },
    'stream-error',
    withStream,
  );
  assert.equal(dropped.state.poll, true);
  const afterDrop = nextLiveAction(dropped.state, 'configure', withStream);
  assert.equal(afterDrop.pollInMs, 3000, '已回退的读按新计划重排节拍');
});
