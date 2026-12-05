import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import { Link, useRouter } from '../router.tsx';
import { useSession } from '../session.ts';
import type { DramaDTO, TaskDTO } from '../types.ts';
import { Icon, type IconName } from './Icons.tsx';
import { Group, PageHeader, Row, RowIcon, Sheet, Spinner, TextInput } from './Ui.tsx';

interface NavItem {
  to: string;
  label: string;
  icon: IconName;
}

const TRACK_NAV: readonly NavItem[] = [
  { to: '/', label: '总览', icon: 'home' },
  { to: '/library', label: '追剧库', icon: 'library' },
  { to: '/tasks', label: '下载任务', icon: 'tasks' },
];

const RESOURCE_NAV: readonly NavItem[] = [
  { to: '/sources', label: '订阅来源', icon: 'sources' },
  { to: '/inventory', label: '媒体库', icon: 'inventory' },
];

const MANAGE_NAV: readonly NavItem[] = [
  { to: '/watchdog', label: '自动值守', icon: 'shield' },
  { to: '/settings', label: '系统设置', icon: 'settings' },
  { to: '/backup', label: '备份与恢复', icon: 'backup' },
  { to: '/dev-tasks', label: '开发任务', icon: 'sparkle' },
];

const NAV_GROUPS = [
  { label: '追踪', items: TRACK_NAV },
  { label: '资源', items: RESOURCE_NAV },
  { label: '管理', items: MANAGE_NAV },
] as const;

const MOBILE_NAV: readonly NavItem[] = [
  { to: '/', label: '总览', icon: 'home' },
  { to: '/library', label: '追剧', icon: 'library' },
  { to: '/tasks', label: '任务', icon: 'tasks' },
  { to: '/more', label: '更多', icon: 'more' },
];

const SEARCH_LIMIT = 6;
const RECENT_TASK_LIMIT = 60;

function isActive(path: string, to: string): boolean {
  if (to === '/library') return path === '/library' || path.startsWith('/dramas/');
  if (to === '/') return path === '/';
  return path === to || path.startsWith(`${to}/`);
}

function Brand() {
  return (
    <Link to="/" className="brand" aria-label="回到首页">
      <span className="brand-mark" aria-hidden="true">
        <Icon name="film" size={20} />
      </span>
      <span className="brand-name">追剧</span>
    </Link>
  );
}

function NavLink({ item, path, compact = false }: { item: NavItem; path: string; compact?: boolean }) {
  const active = isActive(path, item.to) ||
    (item.to === '/more' && [...RESOURCE_NAV, ...MANAGE_NAV].some(({ to }) => isActive(path, to)));
  return (
    <Link
      to={item.to}
      className={compact ? 'tab' : 'nav-item'}
      data-active={active}
      aria-current={isActive(path, item.to) ? 'page' : active ? 'location' : undefined}
    >
      <Icon name={item.icon} size={compact ? 21 : 18} />
      <span>{item.label}</span>
    </Link>
  );
}

export function MorePage() {
  return (
    <>
      <PageHeader title="更多" />
      {NAV_GROUPS.slice(1).map((group) => (
        <Group key={group.label} header={group.label}>
          {group.items.map((item) => (
            <Row key={item.to} href={item.to} title={item.label} leading={<RowIcon name={item.icon} />} />
          ))}
        </Group>
      ))}
    </>
  );
}

function taskTitle(task: TaskDTO): string | null {
  return task.dramaTitle ?? task.drama?.title ?? null;
}

function SearchResults({ close }: { close: () => void }) {
  const { navigate } = useRouter();
  const [query, setQuery] = useState('');
  const [dramas, setDramas] = useState<DramaDTO[]>([]);
  const [tasks, setTasks] = useState<TaskDTO[]>([]);
  const [pending, setPending] = useState(false);
  const [dramaFailed, setDramaFailed] = useState(false);
  const [tasksFailed, setTasksFailed] = useState(false);
  const keyword = query.trim();

  useEffect(() => {
    let current = true;
    void api.listTasks({ limit: RECENT_TASK_LIMIT }).then(
      (items) => { if (current) setTasks(items); },
      () => { if (current) setTasksFailed(true); },
    );
    return () => { current = false; };
  }, []);

  useEffect(() => {
    if (!keyword) return;
    let current = true;
    setPending(true);
    setDramaFailed(false);
    const timeout = window.setTimeout(() => {
      void api.listDramas({ q: keyword }).then(
        (items) => { if (current) setDramas(items.slice(0, SEARCH_LIMIT)); },
        () => { if (current) { setDramas([]); setDramaFailed(true); } },
      ).finally(() => { if (current) setPending(false); });
    }, 250);
    return () => {
      current = false;
      window.clearTimeout(timeout);
    };
  }, [keyword]);

  const openResult = (to: string) => {
    close();
    navigate(to);
  };
  const taskMatches = keyword ? tasks.filter((task) => {
    const groupTitle = taskTitle(task);
    return groupTitle && (
      groupTitle.toLocaleLowerCase().includes(keyword.toLocaleLowerCase()) ||
      String(task.id) === keyword.replace(/^#/, '')
    );
  }).slice(0, SEARCH_LIMIT) : [];

  return (
    <div className="shell-search-results">
      <TextInput
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        aria-label="剧名、别名或近期任务编号"
        placeholder="剧名、别名或近期任务编号"
        autoFocus
      />
      {keyword ? (
        <>
          {pending ? <Spinner size="sm" /> : null}
          {dramaFailed || tasksFailed ? <p className="muted" role="status">部分搜索结果暂不可用。</p> : null}
          {!pending && dramas.length ? (
            <Group header="剧集">
              {dramas.map((drama) => (
                <Row
                  key={drama.id}
                  title={drama.title}
                  leading={<RowIcon name="film" />}
                  onClick={() => openResult(`/dramas/${drama.id}`)}
                />
              ))}
            </Group>
          ) : null}
          {taskMatches.length ? (
            <Group header="近期下载任务">
              {taskMatches.map((task) => (
                <Row
                  key={task.id}
                  title={taskTitle(task)}
                  subtitle={`任务 #${task.id}`}
                  leading={<RowIcon name="tasks" />}
                  onClick={() => openResult(`/tasks?q=${encodeURIComponent(taskTitle(task) ?? '')}`)}
                />
              ))}
            </Group>
          ) : null}
          {!pending && !dramas.length && !taskMatches.length && !dramaFailed && !tasksFailed ? (
            <p className="muted" role="status">没有匹配结果。</p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { path } = useRouter();
  const { admin, logout } = useSession();
  const [loggingOut, setLoggingOut] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const activeItem = NAV_GROUPS.flatMap((group) => group.items).find((item) => isActive(path, item.to));
  const title = activeItem?.label ?? (path === '/more' ? '更多' : '页面');

  useEffect(() => {
    function searchShortcut(event: KeyboardEvent) {
      if ((!event.ctrlKey && !event.metaKey) || event.key.toLowerCase() !== 'k') return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      setSearchOpen(true);
    }
    document.addEventListener('keydown', searchShortcut);
    return () => document.removeEventListener('keydown', searchShortcut);
  }, []);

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
          <div className="sidebar-brand"><Brand /></div>
          {NAV_GROUPS.map((group) => (
            <nav key={group.label} className="nav-group" aria-label={group.label}>
              <p className="nav-label" aria-hidden="true">{group.label}</p>
              {group.items.map((item) => <NavLink key={item.to} item={item} path={path} />)}
            </nav>
          ))}
          <div className="sidebar-footer">
            <div className="sidebar-account">
              <span className="avatar" aria-hidden="true">{admin.username.slice(0, 1).toUpperCase()}</span>
              <Link to="/settings" className="sidebar-account-text">
                <span className="sidebar-account-name">{admin.username}</span>
              </Link>
              <button
                type="button"
                className="btn btn-ghost btn-icon-only"
                aria-label="退出登录"
                title="退出登录"
                onClick={() => void handleLogout()}
                disabled={loggingOut}
              >
                <Icon name={loggingOut ? 'clock' : 'logout'} size={17} />
              </button>
            </div>
          </div>
        </div>
      </aside>

      <div className="app-workspace">
        <header className="app-topbar">
          <div className="topbar-brand"><Brand /></div>
          <div className="topbar-location">
            <Link to="/">追剧</Link>
            <Icon name="chevronRight" size={14} aria-hidden="true" />
            <strong>{title}</strong>
          </div>
          <button type="button" className="topbar-search" aria-label="全局搜索" onClick={() => setSearchOpen(true)}>
            <Icon name="search" size={17} />
            <span>搜索剧集或任务</span>
            <kbd aria-hidden="true">Ctrl K</kbd>
          </button>
        </header>
        <main className="app-main" id="main">
          <div className="page" data-page={path}>{children}</div>
        </main>
      </div>

      <nav className="tabbar" aria-label="底部导航">
        {MOBILE_NAV.map((item) => <NavLink key={item.to} item={item} path={path} compact />)}
      </nav>
      <Sheet open={searchOpen} title="全局搜索" onClose={() => setSearchOpen(false)}>
        {searchOpen ? <SearchResults close={() => setSearchOpen(false)} /> : null}
      </Sheet>
    </div>
  );
}
