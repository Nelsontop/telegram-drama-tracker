import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { api, isUnauthorized, setUnauthorizedHandler, toApiError } from './api.ts';
import { AppShell, MorePage } from './components/AppShell.tsx';
import { Button, EmptyState, PageHeader, Spinner } from './components/Ui.tsx';
import { Icon } from './components/Icons.tsx';
import { RouterProvider, useRouter } from './router.tsx';
import { SessionContext, type SessionValue } from './session.ts';
import type { AdminDTO, SetupStatus } from './types.ts';
import { LoginPage } from './pages/Login.tsx';
import { SetupPage } from './pages/Setup.tsx';

// Authenticated pages are route-level chunks: the shell, login and setup stay
// in the main bundle so first paint never waits for a page module.
const HomePage = lazy(() => import('./pages/Home.tsx').then((module) => ({ default: module.HomePage })));
const LibraryPage = lazy(() =>
  import('./pages/Library.tsx').then((module) => ({ default: module.LibraryPage })),
);
const DramaDetailPage = lazy(() =>
  import('./pages/DramaDetail.tsx').then((module) => ({ default: module.DramaDetailPage })),
);
const TasksPage = lazy(() =>
  import('./pages/Tasks.tsx').then((module) => ({ default: module.TasksPage })),
);
const SourcesPage = lazy(() =>
  import('./pages/Sources.tsx').then((module) => ({ default: module.SourcesPage })),
);
const InventoryPage = lazy(() =>
  import('./pages/Inventory.tsx').then((module) => ({ default: module.InventoryPage })),
);
const BackupPage = lazy(() =>
  import('./pages/Backup.tsx').then((module) => ({ default: module.BackupPage })),
);
const SettingsPage = lazy(() =>
  import('./pages/Settings.tsx').then((module) => ({ default: module.SettingsPage })),
);
const DevTasksPage = lazy(() =>
  import('./pages/DevTasks.tsx').then((module) => ({ default: module.DevTasksPage })),
);
const WatchdogPage = lazy(() =>
  import('./pages/Watchdog.tsx').then((module) => ({ default: module.WatchdogPage })),
);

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
    let status: SetupStatus;
    try {
      status = await api.getSetupStatus();
    } catch (reason) {
      setBoot({ phase: 'error', message: toApiError(reason).message });
      return;
    }
    if (!status.initialized) {
      setBoot({ phase: 'setup', status });
      return;
    }
    try {
      const admin = await api.getMe();
      setBoot({ phase: 'ready', admin, status });
    } catch (reason) {
      if (isUnauthorized(reason)) {
        setBoot({ phase: 'login', status });
        return;
      }
      setBoot({ phase: 'error', message: toApiError(reason).message });
    }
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
      await api.logout();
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
      <SetupPage status={boot.status} onDone={handleSetupDone} onRefreshStatus={() => void bootstrap()} />
    );
  }
  if (boot.phase === 'login' || !session) {
    return (
      <LoginPage
        adminUsername={boot.phase === 'login' ? (boot.prefilled ?? boot.status.adminUsername) : null}
        onAuthenticated={handleAuthenticated}
      />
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
