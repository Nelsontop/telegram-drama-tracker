/**
 * Global search panel (Ctrl-K). It lives in its own module so the app shell —
 * which every authenticated screen paints — does not pull the API client and
 * the wire decoders into the entry chunk. The panel is only fetched when the
 * search sheet opens.
 */
import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { useRouter } from '../router.tsx';
import type { DramaDTO, TaskDTO } from '../types.ts';
import { Group, Row, RowIcon, Spinner, TextInput } from './Ui.tsx';

const SEARCH_LIMIT = 6;
const RECENT_TASK_LIMIT = 60;

function taskTitle(task: TaskDTO): string | null {
  return task.dramaTitle ?? task.drama?.title ?? null;
}

export function GlobalSearch({ close }: { close: () => void }) {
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
