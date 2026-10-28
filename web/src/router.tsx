/** Minimal history-based router — no routing dependency allowed (contract §9). */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type AnchorHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from 'react';

export interface RouterValue {
  path: string;
  search: string;
  navigate: (to: string, options?: { replace?: boolean; scroll?: boolean }) => void;
  back: () => void;
}

const RouterContext = createContext<RouterValue | null>(null);

const NAVIGATE_EVENT = 'dsh:navigate';

function readLocation(): { path: string; search: string } {
  const raw = window.location.pathname.replace(/\/+$/, '');
  return {
    path: raw === '' ? '/' : raw,
    search: window.location.search,
  };
}

export function RouterProvider({ children }: { children: ReactNode }) {
  const [location, setLocation] = useState(readLocation);

  useEffect(() => {
    const sync = () => setLocation(readLocation());
    window.addEventListener('popstate', sync);
    window.addEventListener(NAVIGATE_EVENT, sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener(NAVIGATE_EVENT, sync);
    };
  }, []);

  const value = useMemo<RouterValue>(() => {
    const navigate = (to: string, options?: { replace?: boolean; scroll?: boolean }) => {
      const url = new URL(to, window.location.origin);
      const next = `${url.pathname}${url.search}${url.hash}`;
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (next === current) return;
      if (options?.replace) window.history.replaceState(null, '', next);
      else window.history.pushState(null, '', next);
      setLocation(readLocation());
      window.dispatchEvent(new Event(NAVIGATE_EVENT));
      if (options?.scroll !== false) window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    };
    return {
      path: location.path,
      search: location.search,
      navigate,
      back: () => window.history.back(),
    };
  }, [location]);

  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export function useRouter(): RouterValue {
  const value = useContext(RouterContext);
  if (!value) throw new Error('useRouter must be used inside RouterProvider');
  return value;
}

/**
 * Reads one query parameter as local state. Writes go through `replace` +
 * `scroll: false`, so typing in a search box updates the URL without adding
 * history entries or jumping the page to the top.
 */
export function useSearchParam(key: string): [string, (value: string) => void] {
  const { search, navigate } = useRouter();
  const value = useMemo(() => new URLSearchParams(search).get(key) ?? '', [search, key]);

  const setValue = useCallback(
    (next: string) => {
      // Read the live URL so rapid keystrokes never overwrite each other with
      // a stale parameter snapshot.
      const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
      const params = new URLSearchParams(window.location.search);
      if (next === '') params.delete(key);
      else params.set(key, next);
      const query = params.toString();
      const target = `${pathname}${query ? `?${query}` : ''}${window.location.hash}`;
      navigate(target, { replace: true, scroll: false });
    },
    [key, navigate],
  );

  return [value, setValue];
}

/**
 * Query parameter constrained to a fixed set of values. Missing or unknown
 * values fall back to `fallback`; selecting the fallback removes the parameter.
 */
export function useEnumSearchParam<T extends string>(
  key: string,
  allowed: readonly T[],
  fallback: T,
): [T, (value: T) => void] {
  const [raw, setRaw] = useSearchParam(key);
  const value = (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
  const setValue = useCallback(
    (next: T) => setRaw(next === fallback ? '' : next),
    [setRaw, fallback],
  );
  return [value, setValue];
}

export type LinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & { to: string };

/** Anchor that keeps normal open-in-new-tab behaviour but routes in-app clicks. */
export function Link({ to, children, onClick, ...rest }: LinkProps) {
  const { navigate } = useRouter();
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    if (event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={handleClick} {...rest}>
      {children}
    </a>
  );
}
