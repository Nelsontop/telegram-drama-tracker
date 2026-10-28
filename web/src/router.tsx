/** Minimal history-based router — no routing dependency allowed (contract §9). */
import {
  createContext,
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
  navigate: (to: string, options?: { replace?: boolean }) => void;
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
    const navigate = (to: string, options?: { replace?: boolean }) => {
      const url = new URL(to, window.location.origin);
      const next = `${url.pathname}${url.search}${url.hash}`;
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (next === current) return;
      if (options?.replace) window.history.replaceState(null, '', next);
      else window.history.pushState(null, '', next);
      setLocation(readLocation());
      window.dispatchEvent(new Event(NAVIGATE_EVENT));
      window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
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
