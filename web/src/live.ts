/**
 * 读的实时生命周期 —— 「什么时候重读、旧响应怎么办、失败怎么退避、重读要不要保留旧值」
 * 的唯一 owner。
 *
 * 本模块 **DOM-free**：不碰 `window` / `document` / `EventSource` / `fetch`，只做决定，
 * 计时器与连接由调用方（`web/src/hooks.ts`）按 `LiveTransition` 施加。因此 Node 可以直接
 * import 并驱动转移表，而不需要浏览器或假 DOM。
 *
 * 四类读（Home 总览、Home 近期事件、任务列表、开发任务列表/日志）历史上各写了一份
 * debounce + 重连 + 轮询回退 + `requestSeq` 守卫，策略还互不相同；现在它们的差别只剩
 * 一份 `LivePlan`。
 *
 * 契约：每个事件 → 一个 `LiveTransition`：
 *  - `run`       本次要不要立刻重读
 *  - `clearData` 重读/失败时要不要丢掉旧值（`keepLastGood` 的反面）
 *  - `connect`   事件流要不要（重）连、关掉
 *  - `*InMs`     要施加的计时器：`number` = 重新计时，`null` = 清除，`'keep'` = 别动
 */

/** 页面读的三种实时状态（`connecting` 只在建立事件流期间出现）。 */
export type LiveMode = 'connecting' | 'sse' | 'polling';

/** 一份读的实时策略；未给的字段取 `DEFAULT_LIVE_PLAN`。 */
export interface LivePlan {
  /** 没有事件流（或只有轮询）时的重读间隔；`null`/省略/`<=0` = 不轮询。 */
  pollMs?: number | null;
  /** 把一串事件合并成一次重读的窗口；`0` = 立即重读。 */
  debounceMs?: number;
  /** 事件流断开后重新连线的延迟。 */
  reconnectMs?: number;
  /** 失败退避的封顶。 */
  maxBackoffMs?: number;
  /**
   * 重读时保留上一次成功的值（不闪骨架、不丢滚动位置）；默认 `true`，
   * 这是本模块存在的理由，只有确实要「清空再画」的读才关掉。
   */
  keepLastGood?: boolean;
  /** 挂载即首载（默认 `true`）。 */
  loadOnMount?: boolean;
  /** 用事件流（默认 `true`）；`false` = 纯轮询，不建连接。 */
  stream?: boolean;
}

/** 归一化后的策略：模块内部与调用方读同一份，不存在第二套默认值。 */
export interface ResolvedLivePlan {
  pollMs: number | null;
  debounceMs: number;
  reconnectMs: number;
  maxBackoffMs: number;
  keepLastGood: boolean;
  loadOnMount: boolean;
  stream: boolean;
}

export const DEFAULT_LIVE_PLAN: ResolvedLivePlan = {
  pollMs: null,
  debounceMs: 500,
  reconnectMs: 30_000,
  maxBackoffMs: 60_000,
  keepLastGood: true,
  loadOnMount: true,
  stream: true,
};

/** 默认值只在这里写一次；`nextLiveAction` 与 hook 都从这里读。 */
export function resolveLivePlan(plan: LivePlan = {}): ResolvedLivePlan {
  const rawPoll = plan.pollMs;
  const pollMs =
    rawPoll === undefined || rawPoll === null || !Number.isFinite(rawPoll) || rawPoll <= 0
      ? null
      : Math.trunc(rawPoll);
  const ceil = (value: number | undefined, fallback: number): number =>
    value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, Math.trunc(value));
  return {
    pollMs,
    debounceMs: ceil(plan.debounceMs, DEFAULT_LIVE_PLAN.debounceMs),
    reconnectMs: ceil(plan.reconnectMs, DEFAULT_LIVE_PLAN.reconnectMs),
    maxBackoffMs: Math.max(
      ceil(plan.maxBackoffMs, Math.max(pollMs ?? 0, DEFAULT_LIVE_PLAN.maxBackoffMs)),
      pollMs ?? 0,
    ),
    keepLastGood: plan.keepLastGood !== false,
    loadOnMount: plan.loadOnMount !== false,
    stream: plan.stream !== false,
  };
}

/** 机器状态（计时器本身不在状态里：它们是调用方的资源，不是决定）。 */
export interface LiveState {
  mode: LiveMode;
  /** `start` 之后为真；`stop` 之后为假（防止卸载后的事件再改状态）。 */
  started: boolean;
  /** 一个 debounce 窗口正在等待。 */
  debounce: boolean;
  /** 已经排了一次重连。 */
  reconnect: boolean;
  /** 轮询开着（事件流断开后的回退，或纯轮询读）。 */
  poll: boolean;
  /** 连续失败的次数（成功即归零），驱动退避。 */
  failures: number;
}

export const LIVE_IDLE: LiveState = {
  mode: 'connecting',
  started: false,
  debounce: false,
  reconnect: false,
  poll: false,
  failures: 0,
};

/** 机器能收到的全部输入（含卸载）。 */
export type LiveEvent =
  | 'start'
  /** 依赖变了：清空旧值并立刻重读（调用方发起，卸载后也安全）。 */
  | 'reset'
  /** 手动重读：立刻重读，是否保留旧值由 `keepLastGood` 决定。 */
  | 'reload'
  | 'stop'
  | 'configure'
  | 'stream-open'
  | 'stream-event'
  | 'stream-error'
  | 'reconnect-elapsed'
  | 'debounce-elapsed'
  | 'poll-tick'
  | 'load-success'
  | 'load-failure';

/** 计时器指令：`number` 重新计时、`null` 清除、`'keep'` 不动。 */
export type TimerCommand = number | null | 'keep';

/** 一次输入的完整后果。 */
export interface LiveTransition {
  state: LiveState;
  /** 立刻重读一次。 */
  run: boolean;
  /** 丢掉旧值（`keepLastGood` 关掉时，重读与失败都是这个后果）。 */
  clearData: boolean;
  /** 事件流的副作用。 */
  connect: 'none' | 'open' | 'close';
  debounceInMs: TimerCommand;
  reconnectInMs: TimerCommand;
  pollInMs: TimerCommand;
  retryInMs: TimerCommand;
}

function transition(
  state: LiveState,
  patch: Partial<Omit<LiveTransition, 'state'>> = {},
): LiveTransition {
  return {
    state,
    run: false,
    clearData: false,
    connect: 'none',
    debounceInMs: 'keep',
    reconnectInMs: 'keep',
    pollInMs: 'keep',
    retryInMs: 'keep',
    ...patch,
  };
}

/** 失败后等到下一次重试要多久：`base * 2^attempt`，封顶 `maxMs`。 */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number): number {
  if (!Number.isFinite(baseMs) || baseMs <= 0) return 0;
  const ceiling = Number.isFinite(maxMs) ? Math.max(baseMs, maxMs) : baseMs;
  const steps = Number.isFinite(attempt) ? Math.min(Math.max(0, Math.trunc(attempt)), 30) : 0;
  return Math.min(baseMs * 2 ** steps, ceiling);
}

/**
 * 一个响应还行不行：`latest` 是已经发起的最大序号，比它小的响应都属于被超越的旧读。
 */
export function isStale(seq: number, latest: number): boolean {
  return !Number.isFinite(seq) || seq < latest;
}

/**
 * 状态转移：`state + event + plan → transition`。
 *
 * 未 `start` 的状态只接受 `start`（其余输入原样返回），所以卸载后飞来的
 * 事件、或首次渲染时的 `configure` 都不会改任何东西。
 */
export function nextLiveAction(
  state: LiveState,
  event: LiveEvent,
  plan: LivePlan | ResolvedLivePlan = {},
): LiveTransition {
  const resolved = isResolved(plan) ? plan : resolveLivePlan(plan);
  const clearDataOnReload = !resolved.keepLastGood;

  if (event === 'start') {
    const polled = !resolved.stream && resolved.pollMs !== null;
    return transition(
      {
        mode: resolved.stream ? 'connecting' : polled ? 'polling' : 'connecting',
        started: true,
        debounce: false,
        reconnect: false,
        poll: polled,
        failures: 0,
      },
      {
        run: resolved.loadOnMount,
        clearData: clearDataOnReload,
        connect: resolved.stream ? 'open' : 'none',
        debounceInMs: null,
        reconnectInMs: null,
        pollInMs: polled ? resolved.pollMs : null,
        retryInMs: null,
      },
    );
  }

  if (event === 'stop') {
    return transition(LIVE_IDLE, {
      clearData: true,
      connect: resolved.stream ? 'close' : 'none',
      debounceInMs: null,
      reconnectInMs: null,
      pollInMs: null,
      retryInMs: null,
    });
  }

  if (event === 'reset') {
    // 依赖变了（换页、换状态、换任务）：立刻重读，旧值不再适用。
    return transition(state, { run: true, clearData: true });
  }

  if (event === 'reload') {
    // 手动/按钮触发的重读：数据策略与轮询一致，但不看当前 mode。
    return transition(state, { run: true, clearData: clearDataOnReload });
  }

  if (!state.started) return transition(state);

  switch (event) {
    case 'configure': {
      // 策略换了（例如「自动刷新」开关）：只重排轮询，不触发重读。
      // 纯轮询读按计划走；事件流读只在已经回退（`state.poll`）时才排节拍。
      const polling = resolved.pollMs !== null && (!resolved.stream || state.poll);
      return transition(
        { ...state, poll: polling },
        {
          pollInMs: polling ? resolved.pollMs : null,
          retryInMs: polling ? 'keep' : null,
        },
      );
    }

    case 'stream-open':
      // 流连上了：停轮询、停重连，`sse` 成为唯一的重读来源。
      return transition(
        { ...state, mode: 'sse', poll: false, reconnect: false },
        { pollInMs: null, reconnectInMs: null },
      );

    case 'stream-event': {
      if (!resolved.stream) return transition(state);
      if (resolved.debounceMs <= 0) {
        return transition({ ...state, debounce: false }, { run: true, clearData: clearDataOnReload });
      }
      return transition(
        { ...state, debounce: true },
        { debounceInMs: resolved.debounceMs },
      );
    }

    case 'debounce-elapsed':
      if (!state.debounce) return transition(state);
      return transition(
        { ...state, debounce: false },
        { run: true, clearData: clearDataOnReload, debounceInMs: null },
      );

    case 'stream-error': {
      if (!resolved.stream) return transition(state);
      const polling = resolved.pollMs !== null;
      return transition(
        { ...state, mode: polling ? 'polling' : 'connecting', reconnect: true, poll: polling },
        {
          connect: 'close',
          reconnectInMs: resolved.reconnectMs,
          pollInMs: polling ? resolved.pollMs : null,
        },
      );
    }

    case 'reconnect-elapsed':
      return transition(
        { ...state, reconnect: false },
        { connect: 'open', reconnectInMs: null },
      );

    case 'poll-tick':
      // `sse` 活着时轮询不参与（回退只属于断流期间）。
      if (state.mode === 'sse') return transition(state);
      return transition(state, { run: true, clearData: clearDataOnReload });

    case 'load-success':
      // 有失败史就把节拍拉回正常；一直正常的轮询不动（不重置相位）。
      return transition(
        { ...state, failures: 0 },
        {
          pollInMs: state.failures > 0 ? (resolved.pollMs ?? null) : 'keep',
          retryInMs: null,
        },
      );

    case 'load-failure': {
      const failures = state.failures + 1;
      if (!state.poll || resolved.pollMs === null) {
        return transition({ ...state, failures }, { clearData: clearDataOnReload });
      }
      return transition(
        { ...state, failures },
        {
          clearData: clearDataOnReload,
          pollInMs: null,
          retryInMs: backoffDelay(failures - 1, resolved.pollMs, resolved.maxBackoffMs),
        },
      );
    }

    default:
      return transition(state);
  }
}

const RESOLVED_KEYS = ['keepLastGood', 'loadOnMount', 'stream'] as const;

function isResolved(plan: LivePlan | ResolvedLivePlan): plan is ResolvedLivePlan {
  return RESOLVED_KEYS.every((key) => typeof (plan as ResolvedLivePlan)[key] === 'boolean');
}
