import { useCallback, useEffect, useRef, useState } from 'react';
import { toApiError, type ApiError } from './api.ts';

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
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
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
