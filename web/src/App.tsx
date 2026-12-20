import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentType,
} from 'react';
import {
  getMe,
  getSetupStatus,
  isUnauthorized,
  logout,
  setUnauthorizedHandler,
  toApiError,
} from './api.ts';
import { AppShell, MorePage } from './components/AppShell.tsx';
import { Button, EmptyState, PageHeader, Spinner } from './components/Ui.tsx';
import { Icon } from './components/Icons.tsx';
import { RouterProvider, useRouter } from './router.tsx';
import { SessionContext, type SessionValue } from './session.ts';
import type { AdminDTO, SetupStatus } from './types.ts';

type PageModule<T> = { default: T };

// Every page is loaded through one named loader so the router and the prefetch
// table cannot drift; `React.lazy` and `prefetchRoute` share the same import.
const loadHome = () => import('./pages/Home.tsx');
const loadLibrary = () => import('./pages/Library.tsx');
const loadDramaDetail = () => import('./pages/DramaDetail.tsx');
const loadTasks = () => import('./pages/Tasks.tsx');
const loadSources = () => import('./pages/Sources.tsx');
const loadInventory = () => import('./pages/Inventory.tsx');
const loadBackup = () => import('./pages/Backup.tsx');
const loadSettings = () => import('./pages/Settings.tsx');
const loadDevTasks = () => import('./pages/DevTasks.tsx');
const loadWatchdog = () => import('./pages/Watchdog.tsx');
const loadEnvironment = () => import('./pages/Environment.tsx');

function page<M, T extends ComponentType<any>>(loader: () => Promise<M>, pick: (module: M) => T) {
  return lazy(() => loader().then((module): PageModule<T> => ({ default: pick(module) })));
}

// Every page is a route-level chunk: the entry keeps the shell, the router and
// the boot reads, so first paint never waits for page code.
const HomePage = page(loadHome, (module) => module.HomePage);
const LibraryPage = page(loadLibrary, (module) => module.LibraryPage);
const DramaDetailPage = page(loadDramaDetail, (module) => module.DramaDetailPage);
const TasksPage = page(loadTasks, (module) => module.TasksPage);
const SourcesPage = page(loadSources, (module) => module.SourcesPage);
const InventoryPage = page(loadInventory, (module) => module.InventoryPage);
const BackupPage = page(loadBackup, (module) => module.BackupPage);
const SettingsPage = page(loadSettings, (module) => module.SettingsPage);
const DevTasksPage = page(loadDevTasks, (module) => module.DevTasksPage);
const WatchdogPage = page(loadWatchdog, (module) => module.WatchdogPage);
const EnvironmentPage = page(loadEnvironment, (module) => module.EnvironmentPage);

// Login and setup only exist for a visitor who is not signed in yet; nobody
// authenticated needs their bytes.
const LoginPage = lazy(() =>
  import('./pages/Login.tsx').then((module) => ({ default: module.LoginPage })),
);
const SetupPage = lazy(() =>
  import('./pages/Setup.tsx').then((module) => ({ default: module.SetupPage })),
);

const ROUTE_LOADERS: Record<string, () => Promise<unknown>> = {
  '/': loadHome,
  '/library': loadLibrary,
  '/tasks': loadTasks,
  '/dev-tasks': loadDevTasks,
  '/watchdog': loadWatchdog,
  '/sources': loadSources,
  '/inventory': loadInventory,
  '/backup': loadBackup,
  '/settings': loadSettings,
  '/environment': loadEnvironment,
};

/**
 * Start the current route's chunk as soon as `/api/auth/me` confirms a session.
 *
 * Called only from the authenticated branch: a logged-out visitor gets the
 * login screen, so page code for the requested route is bytes nobody can use.
 * `React.lazy` finds the module already in the module map when the route renders.
 */
function prefetchRoute(path: string): void {
  const loader = path.startsWith('/dramas/') ? loadDramaDetail : ROUTE_LOADERS[path];
  void loader?.().catch(() => undefined);
}

type BootState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'setup'; status: SetupStatus }
  | { phase: 'login'; status: SetupStatus; prefilled?: string | null }
  | { phase: 'ready'; admin: AdminDTO; status: SetupStatus };

function routeTitle(path: string): string {
  if (path === '/') return '首页';
  if (path === '/library') return '追剧库';
  if (path.startsWith('/dramas/')) return '剧集详情';
  if (path === '/tasks') return '任务';
  if (path === '/dev-tasks') return '开发任务';
  if (path === '/watchdog') return '自动值守';
  if (path === '/sources') return '来源';
  if (path === '/inventory') return '媒体库';
  if (path === '/backup') return '备份';
  if (path === '/settings') return '设置';
  if (path === '/environment') return '环境向导';
  if (path === '/more') return '更多';
  return '未找到页面';
}

function RouteContent({ path }: { path: string }) {
  if (path === '/') return <HomePage />;
  if (path === '/library') return <LibraryPage />;
  if (path.startsWith('/dramas/')) {
    const id = Number.parseInt(path.slice('/dramas/'.length), 10);
    if (Number.isFinite(id) && id > 0) return <DramaDetailPage dramaId={id} />;
    return <NotFoundPage />;
  }
  if (path === '/tasks') return <TasksPage />;
  if (path === '/dev-tasks') return <DevTasksPage />;
  if (path === '/watchdog') return <WatchdogPage />;
  if (path === '/sources') return <SourcesPage />;
  if (path === '/inventory') return <InventoryPage />;
  if (path === '/backup') return <BackupPage />;
  if (path === '/settings') return <SettingsPage />;
  if (path === '/environment') return <EnvironmentPage />;
  if (path === '/more') return <MorePage />;
  return <NotFoundPage />;
}

function NotFoundPage() {
  return (
    <>
      <PageHeader title="页面不存在" subtitle="检查地址或从导航重新进入" />
      <EmptyState
        icon="search"
        title="未找到这个页面"
        description="链接可能已失效，或者该功能尚未提供。"
        action={
          <a className="btn btn-secondary" href="/">
            回到首页
          </a>
        }
      />
    </>
  );
}

function AuthedApp() {
  const { path } = useRouter();
  useEffect(() => {
    document.title = `${routeTitle(path)} · 追剧`;
  }, [path]);
  return (
    <AppShell>
      <Suspense
        fallback={
          <div className="state" role="status">
            <Spinner size="lg" />
          </div>
        }
      >
        <RouteContent path={path} />
      </Suspense>
    </AppShell>
  );
}

function BootScreen() {
  return (
    <div className="boot-screen" role="status">
      <span className="brand-mark brand-mark-lg" aria-hidden="true">
        <Icon name="play" size={22} />
      </span>
      <h1 className="boot-title">追剧</h1>
      <Spinner />
      <p className="muted">正在连接服务…</p>
    </div>
  );
}

function BootError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="boot-screen">
      <span className="brand-mark brand-mark-lg" aria-hidden="true">
        <Icon name="alert" size={22} />
      </span>
      <h1 className="boot-title">无法连接追剧服务</h1>
      <p className="boot-message">{message}</p>
      <p className="muted">请确认 NAS 上的服务已启动，并且浏览器可以访问当前地址。</p>
      <Button variant="primary" icon="refresh" onClick={onRetry}>
        重试
      </Button>
    </div>
  );
}

export function App() {
  const [boot, setBoot] = useState<BootState>({ phase: 'loading' });

  const bootstrap = useCallback(async () => {
    setBoot({ phase: 'loading' });
    // Both reads are independent: the status decides setup-vs-app, the session
    // probe decides login-vs-app. Firing them together removes one round trip
    // from every cold load; the losing branch is simply ignored.
    const statusRead = getSetupStatus();
    // Settled, not awaited: the session probe must never surface as an
    // unhandled rejection while the status read is still in flight.
    const meRead = getMe().then(
      (admin) => ({ ok: true as const, admin }),
      (reason: unknown) => ({ ok: false as const, reason }),
    );
    let status: SetupStatus;
    try {
      status = await statusRead;
    } catch (reason) {
      setBoot({ phase: 'error', message: toApiError(reason).message });
      return;
    }
    if (!status.initialized) {
      setBoot({ phase: 'setup', status });
      return;
    }
    const me = await meRead;
    if (me.ok) {
      // Only a confirmed session may pull the route chunk: a logged-out visitor
      // must not download page code for a page they cannot see.
      prefetchRoute(window.location.pathname);
      setBoot({ phase: 'ready', admin: me.admin, status });
      return;
    }
    if (isUnauthorized(me.reason)) {
      setBoot({ phase: 'login', status });
      return;
    }
    setBoot({ phase: 'error', message: toApiError(me.reason).message });
  }, []);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setBoot((current) => {
        if (current.phase !== 'ready') return current;
        return { phase: 'login', status: current.status };
      });
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await logout();
    } catch {
      /* The cookie may already be gone; still return to the login screen. */
    }
    window.history.replaceState(null, '', '/');
    setBoot((current) =>
      current.phase === 'ready'
        ? { phase: 'login', status: current.status }
        : { phase: 'login', status: { initialized: true } },
    );
  }, []);

  const handleSetupDone = useCallback((result: { admin: AdminDTO | null; username: string }) => {
    // Setup succeeded: land on the environment wizard, even when the automatic
    // login failed and the visitor still has to sign in first.
    window.history.replaceState(null, '', '/environment');
    if (result.admin) {
      setBoot({
        phase: 'ready',
        admin: result.admin,
        status: { initialized: true, adminUsername: result.admin.username },
      });
      return;
    }
    setBoot({
      phase: 'login',
      status: { initialized: true, adminUsername: result.username },
      prefilled: result.username,
    });
  }, []);

  const handleAuthenticated = useCallback((admin: AdminDTO) => {
    setBoot({
      phase: 'ready',
      admin,
      status: { initialized: true, adminUsername: admin.username },
    });
  }, []);

  const session = useMemo<SessionValue | null>(
    () => (boot.phase === 'ready' ? { admin: boot.admin, logout: handleLogout } : null),
    [boot, handleLogout],
  );

  if (boot.phase === 'loading') return <BootScreen />;
  if (boot.phase === 'error') return <BootError message={boot.message} onRetry={() => void bootstrap()} />;
  if (boot.phase === 'setup') {
    return (
      <Suspense fallback={<BootScreen />}>
        <SetupPage status={boot.status} onDone={handleSetupDone} onRefreshStatus={() => void bootstrap()} />
      </Suspense>
    );
  }
  if (boot.phase === 'login' || !session) {
    return (
      <Suspense fallback={<BootScreen />}>
        <LoginPage
          adminUsername={boot.phase === 'login' ? (boot.prefilled ?? boot.status.adminUsername) : null}
          onAuthenticated={handleAuthenticated}
        />
      </Suspense>
    );
  }

  return (
    <SessionContext.Provider value={session}>
      <RouterProvider>
        <AuthedApp />
      </RouterProvider>
    </SessionContext.Provider>
  );
}
