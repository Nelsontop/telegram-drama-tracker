import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { openEventStream, toApiError, type ApiError } from './api.ts';
import {
  LIVE_IDLE,
  isStale,
  nextLiveAction,
  resolveLivePlan,
  type LiveEvent,
  type LiveMode,
  type LivePlan,
  type LiveState,
  type TimerCommand,
} from './live.ts';

export interface AsyncState<T> {
  data: T | null;
  error: ApiError | null;
  loading: boolean;
  reload: () => void;
  setData: (value: T | null) => void;
}

/**
 * Loads a resource and exposes loading/error state. The loader is kept in a ref
 * so callers can pass an inline closure without re-triggering on every render.
 */
export function useAsyncData<T>(loader: () => Promise<T>, deps: readonly unknown[] = []): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    setLoading(true);
    loaderRef
      .current()
      .then((value) => {
        if (cancelled) return;
        setData(value);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setError(toApiError(reason));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // `deps` is controlled by the caller; `nonce` forces an explicit reload.
  }, [...deps, nonce]);

  const reload = useCallback(() => setNonce((value) => value + 1), []);
  return { data, error, loading, reload, setData };
}

/* ------------------------------------------------------------------ */
/* live lifecycle (see ./live.ts for the decisions)                    */
/* ------------------------------------------------------------------ */

/** 一个事件流生命周期：`mode` 给 UI，`onRefresh` 给各个要重读的资源订阅。 */
export interface EventStreamHandle {
  mode: LiveMode;
  /** 订阅「该重读了」；回调收到本轮的 `clearData` 决定与触发来源。 */
  onRefresh: (listener: LiveRefreshListener) => () => void;
}

export type LiveRefreshListener = (clearData: boolean, trigger: LiveTrigger) => void;
export type LiveTrigger = 'stream' | 'poll';

interface LiveEngine extends EventStreamHandle {
  dispatch: (event: LiveEvent) => void;
}

interface LiveTimers {
  debounce: number | null;
  reconnect: number | null;
  poll: number | null;
  retry: number | null;
}

/**
 * 把 `live.ts` 的转移表接到真实世界：EventSource、计时器、订阅者。
 *
 * 本函数是唯一碰浏览器 API 的地方；`live.ts` 仍然是 DOM-free 的决定表。
 * `active=false` 时完全惰性（既不开连接也不排计时器），供「共用别人的流」的读使用。
 */
function useLiveEngine(plan: LivePlan, active: boolean): LiveEngine {
  const resolved = resolveLivePlan(plan);
  const [mode, setMode] = useState<LiveMode>('connecting');
  const stateRef = useRef<LiveState>(LIVE_IDLE);
  const listenersRef = useRef<Set<LiveRefreshListener>>(new Set());
  const timersRef = useRef<LiveTimers>({ debounce: null, reconnect: null, poll: null, retry: null });
  const closeRef = useRef<(() => void) | null>(null);
  const planRef = useRef(resolved);
  planRef.current = resolved;
  const activeRef = useRef(active);
  activeRef.current = active;
  const dispatchRef = useRef<(event: LiveEvent) => void>(() => undefined);

  const dispatch = useCallback((event: LiveEvent) => {
    if (!activeRef.current && event !== 'stop') return;
    const previous = stateRef.current;
    const next = nextLiveAction(previous, event, planRef.current);
    stateRef.current = next.state;
    if (next.state.mode !== previous.mode) setMode(next.state.mode);

    const timers = timersRef.current;
    const apply = (
      key: keyof LiveTimers,
      command: TimerCommand,
      repeat: boolean,
      followUp: LiveEvent,
    ): void => {
      if (command === 'keep') return;
      const armed = timers[key];
      if (armed !== null) {
        if (repeat) window.clearInterval(armed);
        else window.clearTimeout(armed);
        timers[key] = null;
      }
      if (command === null) return;
      timers[key] = repeat
        ? window.setInterval(() => dispatchRef.current(followUp), command)
        : window.setTimeout(() => {
            timers[key] = null;
            dispatchRef.current(followUp);
          }, command);
    };
    apply('debounce', next.debounceInMs, false, 'debounce-elapsed');
    apply('reconnect', next.reconnectInMs, false, 'reconnect-elapsed');
    apply('poll', next.pollInMs, true, 'poll-tick');
    apply('retry', next.retryInMs, false, 'poll-tick');

    if (next.connect === 'close') {
      closeRef.current?.();
      closeRef.current = null;
    }
    if (next.connect === 'open') {
      closeRef.current?.();
      closeRef.current = openEventStream({
        onOpen: () => dispatchRef.current('stream-open'),
        onEvent: () => dispatchRef.current('stream-event'),
        onError: () => dispatchRef.current('stream-error'),
      });
    }

    if (next.run) {
      const trigger: LiveTrigger = event === 'poll-tick' ? 'poll' : 'stream';
      for (const listener of [...listenersRef.current]) listener(next.clearData, trigger);
    }
  }, []);
  dispatchRef.current = dispatch;

  useEffect(() => {
    if (!active) return;
    dispatchRef.current('start');
    return () => dispatchRef.current('stop');
  }, [active]);

  /**
   * 页面不可见时停掉事件流和所有计时器，回到前台再按计划重开并补一次读。
   *
   * 不加这一段，被切走的标签页会一直保持 SSE 连接；断流后的 3s 轮询也会
   * 继续打接口。`stop` 会清掉计时器并关掉连接，`start` 会重新打开并按
   * `loadOnMount` 补读一次，所以回前台看到的是当前数据，不是离开时的快照。
   */
  useEffect(() => {
    if (!active) return;
    const sync = () => {
      dispatchRef.current(document.visibilityState === 'hidden' ? 'stop' : 'start');
    };
    document.addEventListener('visibilitychange', sync);
    if (document.visibilityState === 'hidden') dispatchRef.current('stop');
    return () => document.removeEventListener('visibilitychange', sync);
  }, [active]);

  // 策略变化（例如「自动刷新」开关）只重排轮询，不触发重读。
  useEffect(() => {
    if (!active) return;
    dispatchRef.current('configure');
  }, [
    active,
    resolved.pollMs,
    resolved.debounceMs,
    resolved.reconnectMs,
    resolved.maxBackoffMs,
  ]);

  const onRefresh = useCallback((listener: LiveRefreshListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  return { mode, onRefresh, dispatch };
}

/**
 * 一个共享的事件流生命周期（Home 的两块统计共用一个 SSE，而不是各开一条）。
 * 只想重读、不自己读数据的场景也用它。
 */
export function useEventStream(plan: LivePlan = {}): EventStreamHandle {
  const engine = useLiveEngine(plan, true);
  // 稳定引用：订阅方（`useLiveData`）把它放进 effect 依赖，换身份就白重订阅一次。
  return useMemo(
    () => ({ mode: engine.mode, onRefresh: engine.onRefresh }),
    [engine.mode, engine.onRefresh],
  );
}

export interface LiveDataOptions<T> {
  load: () => Promise<T>;
  plan?: LivePlan;
  /** 复用另一个读的事件流/轮询生命周期（共用一条 SSE）。 */
  stream?: EventStreamHandle;
  /** 变化即清空旧值并重读（默认 `[]`：只在挂载时）。 */
  deps?: readonly unknown[];
  /** 关掉时既不读也不排计时器（例如 sheet 没打开）。 */
  enabled?: boolean;
  /** 轮询触发的重读在标签页隐藏时跳过。 */
  pauseWhenHidden?: boolean;
  /** 内容没变就不触发重渲染（日志这类带滚动位置的读）。 */
  equals?: (previous: T, next: T) => boolean;
  /** 每次成功读之后（例如打时间戳）。 */
  onLoaded?: (value: T) => void;
}

export interface LiveDataState<T> {
  data: T | null;
  error: ApiError | null;
  /** 还没有任何值时的首载：骨架只属于它。 */
  loading: boolean;
  /** 有值时的后台/手动重读：不闪骨架。 */
  refreshing: boolean;
  mode: LiveMode;
  /** 静默重读（保留旧值）。 */
  reload: () => void;
  /** 手动重读（`refreshing` 为真，供按钮转圈）。 */
  refresh: () => void;
  setData: (value: T | null | ((previous: T | null) => T | null)) => void;
  setError: (value: ApiError | null) => void;
}

/**
 * 一个读的完整实时生命周期：首载、事件/轮询触发的静默重读、过期响应丢弃、
 * 失败退避、以及「重读时保留旧值」。策略全部来自 `live.ts`，这里只施加后果。
 */
export function useLiveData<T>(options: LiveDataOptions<T>): LiveDataState<T> {
  const { enabled = true, pauseWhenHidden = false } = options;
  const resolved = resolveLivePlan(options.plan);
  const shared = options.stream;
  // 内部引擎不负责首载（下面的依赖 effect 负责），否则 start 与首载会各读一次。
  const engine = useLiveEngine(
    { ...(options.plan ?? {}), loadOnMount: false },
    enabled && shared === undefined,
  );
  const source: EventStreamHandle = shared ?? engine;

  const loadRef = useRef(options.load);
  loadRef.current = options.load;
  const equalsRef = useRef(options.equals);
  equalsRef.current = options.equals;
  const onLoadedRef = useRef(options.onLoaded);
  onLoadedRef.current = options.onLoaded;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const planRef = useRef(resolved);
  planRef.current = resolved;

  const [data, setDataState] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [refreshing, setRefreshing] = useState(false);
  /** 已发起的最大读序号；比它小的响应属于被超越的旧读（`live.isStale`）。 */
  const seqRef = useRef(0);

  const run = useCallback((kind: 'initial' | 'silent' | 'manual', clearData: boolean) => {
    if (!enabledRef.current) return;
    const seq = (seqRef.current += 1);
    if (clearData) setDataState(null);
    if (kind === 'initial') setLoading(true);
    if (kind === 'manual') setRefreshing(true);
    loadRef.current().then(
      (value) => {
        if (isStale(seq, seqRef.current)) return;
        setDataState((previous) => {
          if (previous !== null && equalsRef.current?.(previous, value) === true) return previous;
          return value;
        });
        setError(null);
        setLoading(false);
        setRefreshing(false);
        onLoadedRef.current?.(value);
      },
      (reason: unknown) => {
        if (isStale(seq, seqRef.current)) return;
        setError(toApiError(reason));
        setLoading(false);
        setRefreshing(false);
      },
    );
  }, []);

  // 依赖变化 = 旧值不再适用：按 `live.ts` 的 `reset` 后果清空并重读。
  const deps = options.deps ?? [];
  useEffect(() => {
    if (!enabled) {
      seqRef.current += 1;
      setDataState(null);
      setError(null);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const action = nextLiveAction(LIVE_IDLE, 'reset', planRef.current);
    seqRef.current += 1;
    if (action.clearData) setDataState(null);
    setError(null);
    setRefreshing(false);
    run('initial', false);
    // `deps` 由调用方控制；这里只跟随它和开关。
  }, [...deps, enabled, run]);

  // 事件/轮询触发的重读：`clearData` 与触发来源都是 `live.ts` 的决定。
  useEffect(() => {
    if (!enabled) return undefined;
    return source.onRefresh((clearData, trigger) => {
      if (pauseWhenHidden && trigger === 'poll' && document.hidden) return;
      run('silent', clearData);
    });
  }, [enabled, pauseWhenHidden, source.onRefresh, run]);

  // 卸载后到达的响应不再改状态（序号进位让 `isStale` 全部命中）。
  useEffect(() => () => {
    seqRef.current += 1;
  }, []);

  const reload = useCallback(() => {
    run('silent', nextLiveAction(LIVE_IDLE, 'reload', planRef.current).clearData);
  }, [run]);

  const refresh = useCallback(() => {
    run('manual', nextLiveAction(LIVE_IDLE, 'reload', planRef.current).clearData);
  }, [run]);

  const setData = useCallback(
    (value: T | null | ((previous: T | null) => T | null)) => {
      setDataState((previous) =>
        typeof value === 'function' ? (value as (previous: T | null) => T | null)(previous) : value,
      );
    },
    [],
  );

  return {
    data,
    error,
    loading,
    refreshing,
    mode: source.mode,
    reload,
    refresh,
    setData,
    setError,
  };
}

export interface FlashMessage {
  tone: 'success' | 'error' | 'info';
  text: string;
}

export interface FlashApi {
  flash: FlashMessage | null;
  showFlash: (tone: FlashMessage['tone'], text: string) => void;
  clearFlash: () => void;
}

/** Page-level inline feedback (success auto-dismisses, errors linger longer). */
export function useFlash(): FlashApi {
  const [flash, setFlash] = useState<FlashMessage | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const showFlash = useCallback((tone: FlashMessage['tone'], text: string) => {
    setFlash({ tone, text });
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(
      () => setFlash(null),
      tone === 'error' ? 8000 : 4000,
    );
  }, []);

  const clearFlash = useCallback(() => setFlash(null), []);
  return { flash, showFlash, clearFlash };
}

export function useDebouncedValue<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

/** Re-renders on an interval while `active`, for live elapsed-time labels. */
export function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!active) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}

/** Returns true after the component has mounted (for client-only affordances). */
export function useMounted(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}
