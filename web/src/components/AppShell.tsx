import { useState, type ReactNode } from 'react';
import { Link, useRouter } from '../router.tsx';
import { useSession } from '../session.ts';
import { Icon, type IconName } from './Icons.tsx';

interface NavItem {
  to: string;
  label: string;
  icon: IconName;
}

const PRIMARY_NAV: ReadonlyArray<NavItem> = [
  { to: '/', label: '首页', icon: 'home' },
  { to: '/library', label: '追剧', icon: 'library' },
  { to: '/tasks', label: '任务', icon: 'tasks' },
  { to: '/settings', label: '设置', icon: 'settings' },
];

const MANAGE_NAV: ReadonlyArray<NavItem> = [
  { to: '/dev-tasks', label: '开发任务', icon: 'sparkle' },
  { to: '/watchdog', label: '自动值守', icon: 'shield' },
  { to: '/sources', label: '来源', icon: 'sources' },
  { to: '/inventory', label: '媒体库', icon: 'inventory' },
  { to: '/backup', label: '备份', icon: 'backup' },
];

function isActive(path: string, to: string): boolean {
  if (to === '/library') return path === '/library' || path.startsWith('/dramas/');
  if (to === '/') return path === '/';
  return path === to || path.startsWith(`${to}/`);
}

function Brand() {
  return (
    <Link to="/" className="brand" aria-label="回到首页">
      <span className="brand-mark" aria-hidden="true">
        <Icon name="play" size={18} />
      </span>
      <span className="brand-name">追剧</span>
    </Link>
  );
}

function NavLink({ item, path, compact = false }: { item: NavItem; path: string; compact?: boolean }) {
  const active = isActive(path, item.to);
  return (
    <Link
      to={item.to}
      className={compact ? 'tab' : 'nav-item'}
      data-active={active}
      aria-current={active ? 'page' : undefined}
    >
      <Icon name={item.icon} size={compact ? 23 : 19} />
      <span>{item.label}</span>
    </Link>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { path } = useRouter();
  const { admin, logout } = useSession();
  const [loggingOut, setLoggingOut] = useState(false);

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await logout();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-inner">
          <div className="sidebar-brand">
            <Brand />
          </div>
          <nav className="nav-group" aria-label="主导航">
            <p className="nav-label">主导航</p>
            {PRIMARY_NAV.map((item) => (
              <NavLink key={item.to} item={item} path={path} />
            ))}
          </nav>
          <nav className="nav-group" aria-label="管理">
            <p className="nav-label">管理</p>
            {MANAGE_NAV.map((item) => (
              <NavLink key={item.to} item={item} path={path} />
            ))}
          </nav>
          <div className="sidebar-footer">
            <div className="sidebar-account">
              <span className="avatar" aria-hidden="true">
                {admin.username.slice(0, 1).toUpperCase()}
              </span>
              <span className="sidebar-account-text">
                <span className="sidebar-account-name">{admin.username}</span>
                <span className="sidebar-account-sub">管理员</span>
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-icon-only"
                aria-label="退出登录"
                title="退出登录"
                onClick={() => void handleLogout()}
                disabled={loggingOut}
              >
                <Icon name={loggingOut ? 'clock' : 'logout'} size={18} />
              </button>
            </div>
            <p className="sidebar-note">NAS · Telegram</p>
          </div>
        </div>
      </aside>

      <main className="app-main" id="main">
        <div className="page">{children}</div>
      </main>

      <nav className="tabbar" aria-label="底部导航">
        {PRIMARY_NAV.map((item) => (
          <NavLink key={item.to} item={item} path={path} compact />
        ))}
      </nav>
    </div>
  );
}
