import { useCallback, useEffect, useRef, useState } from 'react';
import { api, toApiError, type ApiError } from '../api.ts';
import { devJobTiming, devJobTotalMs, isDevJobTerminal } from '../devTiming.ts';
import { formatDateTime, formatDuration, formatRelative } from '../format.ts';
import { useDebouncedValue, useFlash, useNow } from '../hooks.ts';
import { devJobStatusMeta } from '../labels.ts';
import { useEnumSearchParam, useSearchParam } from '../router.tsx';
import type { DevJobDTO, DevJobDetailResponse, DevJobLogsResponse } from '../types.ts';
import {
  AsyncSection,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  FlashBar,
  InfoTip,
  ListSkeleton,
  Notice,
  PageHeader,
  Pill,
  SegmentedControl,
  Sheet,
  TextArea,
  TextInput,
  Toggle,
  Toolbar,
} from '../components/Ui.tsx';
import { Icon } from '../components/Icons.tsx';
import { LogTerminal } from '../components/LogTerminal.tsx';

type StatusFilter = 'all' | 'queued' | 'running' | 'paused' | 'succeeded' | 'failed';

const STATUS_FILTERS = ['all', 'queued', 'running', 'paused', 'succeeded', 'failed'] as const;
const PAGE_SIZE = 20;
const POLL_MS = 5000;
const LOG_POLL_MS = 3000;

/** Statuses a worker/finalizer still owns; deleting them is refused by the API. */
const DELETE_BLOCKED = new Set([
  'provisioning',
  'running',
  'testing',
  'merging',
  'restarting',
  'verifying',
  'pushing',
  'rolling_back',
  'push_failed',
  'rollback_failed',
  'deploy_interrupted',
]);

interface JobForm {
  title: string;
  requestText: string;
}

const EMPTY_FORM: JobForm = { title: '', requestText: '' };

export function DevTasksPage() {
  const [status, setStatus] = useEnumSearchParam<StatusFilter>('status', STATUS_FILTERS, 'all');
  const [query, setQuery] = useSearchParam('q');
  const debouncedQuery = useDebouncedValue(query, 300);
  const [page, setPage] = useState(0);
  const [jobs, setJobs] = useState<DevJobDTO[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<DevJobDTO | null>(null);
  const [form, setForm] = useState<JobForm>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [actionId, setActionId] = useState<number | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DevJobDTO | null>(null);
  const [logTarget, setLogTarget] = useState<DevJobDTO | null>(null);
  const { flash, showFlash } = useFlash();
  // Tick only while a visible job is live so finished rows stay static.
  const now = useNow(jobs.some((job) => !isDevJobTerminal(job.status)));

  useEffect(() => {
    setPage(0);
  }, [status, debouncedQuery]);

  const load = useCallback(
    async (silent: boolean) => {
      if (!silent) setLoading(true);
      try {
        const result = await api.listDevJobs({
          ...(status === 'all' ? {} : { status }),
          ...(debouncedQuery.trim() === '' ? {} : { q: debouncedQuery.trim() }),
          limit: PAGE_SIZE,
          offset: page * PAGE_SIZE,
        });
        setJobs(result.jobs);
        setTotal(result.total);
        setLastUpdated(new Date().toISOString());
        setError(null);
      } catch (reason) {
        setError(toApiError(reason));
      } finally {
        setLoading(false);
      }
    },
    [status, debouncedQuery, page],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  // Fixed polling keeps the status column consistent without relying on SSE.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void load(true);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const maxPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
  useEffect(() => {
    if (page > maxPage) setPage(maxPage);
  }, [page, maxPage]);

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (job: DevJobDTO) => {
    setEditing(job);
    setForm({ title: job.title, requestText: job.requestText });
    setFormError(null);
    setFormOpen(true);
  };

  const closeForm = () => {
    if (saving) return;
    setFormOpen(false);
    setEditing(null);
    setFormError(null);
  };

  const submitForm = async () => {
    if (saving) return;
    const title = form.title.trim();
    const requestText = form.requestText.trim();
    if (title === '' || requestText === '') {
      setFormError('标题和需求描述不能为空');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      if (editing) {
        await api.updateDevJob(editing.id, { title, requestText });
        showFlash('success', `开发任务 #${editing.id} 已更新`);
        await load(true);
      } else {
        const job = await api.createDevJob({ title, requestText });
        showFlash('success', `开发任务 #${job.id} 已创建`);
        setStatus('all');
        setPage(0);
        await load(true);
      }
      setFormOpen(false);
      setEditing(null);
    } catch (reason) {
      setFormError(toApiError(reason).message);
    } finally {
      setSaving(false);
    }
  };

  const runAction = async (job: DevJobDTO, action: 'pause' | 'retry' | 'delete') => {
    if (actionId !== null) return;
    setActionId(job.id);
    try {
      if (action === 'pause') {
        await api.pauseDevJob(job.id);
        showFlash('success', `开发任务 #${job.id} 已暂停`);
      } else if (action === 'retry') {
        await api.retryDevJob(job.id);
        showFlash('success', `开发任务 #${job.id} 已重新排队`);
      } else {
        await api.deleteDevJob(job.id);
        showFlash('success', `开发任务 #${job.id} 已删除`);
      }
      await load(true);
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setActionId(null);
      if (action === 'delete') setDeleteTarget(null);
    }
  };

  const filterOptions = [
    { value: 'all' as const, label: '全部' },
    { value: 'queued' as const, label: '待运行' },
    { value: 'running' as const, label: '运行中' },
    { value: 'paused' as const, label: '已暂停' },
    { value: 'succeeded' as const, label: '成功' },
    { value: 'failed' as const, label: '失败' },
  ];

  return (
    <>
      <PageHeader
        title={
          <>
            开发任务
            <InfoTip
              label="开发任务说明"
              tip="任务由后台执行器消费；暂停只对运行中任务开放，重试会把失败或已暂停的任务重新排队。"
            />
          </>
        }
        actions={
          <>
            <span className="live-badge live-polling">
              <span className="live-dot" aria-hidden="true" />
              5 秒刷新
            </span>
            <Button variant="plain" icon="refresh" onClick={() => void load(false)}>
              刷新
            </Button>
            <Button variant="primary" icon="plus" onClick={openCreate}>
              新建任务
            </Button>
          </>
        }
      />

      <FlashBar flash={flash} />

      <Toolbar>
        <SegmentedControl
          options={filterOptions}
          value={status}
          onChange={setStatus}
          ariaLabel="按状态筛选开发任务"
        />
        <div className="search-field">
          <Icon name="search" size={17} />
          <input
            className="search-input"
            type="search"
            value={query}
            placeholder="搜索标题或需求"
            aria-label="搜索开发任务"
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button
              type="button"
              className="search-clear"
              aria-label="清除搜索"
              onClick={() => setQuery('')}
            >
              <Icon name="close" size={14} />
            </button>
          ) : null}
        </div>
      </Toolbar>

      {loading ? (
        <Card>
          <ListSkeleton rows={4} />
        </Card>
      ) : error ? (
        <Card>
          <ErrorState error={error} onRetry={() => void load(false)} />
        </Card>
      ) : jobs.length === 0 ? (
        <Card>
          <EmptyState
            icon="sparkle"
            title={query || status !== 'all' ? '没有符合条件的开发任务' : '还没有开发任务'}
            action={
              query || status !== 'all' ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setStatus('all');
                    setQuery('');
                  }}
                >
                  清除筛选
                </Button>
              ) : (
                <Button variant="primary" icon="plus" onClick={openCreate}>
                  新建任务
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <Card padded={false}>
          <div className="task-groups">
            {jobs.map((job) => (
              <DevJobRow
                key={job.id}
                job={job}
                now={now}
                busy={actionId === job.id}
                onEdit={() => openEdit(job)}
                onPause={() => void runAction(job, 'pause')}
                onRetry={() => void runAction(job, 'retry')}
                onDelete={() => setDeleteTarget(job)}
                onLogs={() => setLogTarget(job)}
              />
            ))}
          </div>
        </Card>
      )}

      <div className="task-toolbar">
        <span className="muted">
          {lastUpdated ? `最近刷新 ${formatRelative(lastUpdated)}` : `共 ${total} 条`}
        </span>
        <div className="task-item-actions">
          <Button size="sm" variant="secondary" disabled={page <= 0} onClick={() => setPage(page - 1)}>
            上一页
          </Button>
          <span className="muted">
            第 {Math.min(page + 1, maxPage + 1)} / {maxPage + 1} 页 · 共 {total} 条
          </span>
          <Button
            size="sm"
            variant="secondary"
            disabled={page >= maxPage}
            onClick={() => setPage(page + 1)}
          >
            下一页
          </Button>
        </div>
      </div>

      <Sheet
        open={formOpen}
        onClose={closeForm}
        title={editing ? `编辑开发任务 #${editing.id}` : '新建开发任务'}
        footer={
          <>
            <Button variant="plain" onClick={closeForm} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" loading={saving} onClick={() => void submitForm()}>
              {editing ? '保存' : '创建'}
            </Button>
          </>
        }
      >
        <div className="form-grid">
          <Field label="标题">
            <TextInput
              value={form.title}
              maxLength={160}
              autoFocus
              onChange={(event) => setForm({ ...form, title: event.target.value })}
            />
          </Field>
          <Field label="需求描述">
            <TextArea
              value={form.requestText}
              rows={7}
              maxLength={8000}
              onChange={(event) => setForm({ ...form, requestText: event.target.value })}
            />
          </Field>
          {formError ? <p className="field-error">{formError}</p> : null}
        </div>
      </Sheet>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除开发任务"
        description="删除后任务记录、事件与日志入口都不可恢复；正在执行的任务需先结束。"
        confirmLabel="删除"
        loading={actionId !== null}
        onConfirm={() => {
          if (deleteTarget) void runAction(deleteTarget, 'delete');
        }}
        onCancel={() => setDeleteTarget(null)}
      />

      <DevLogSheet job={logTarget} onClose={() => setLogTarget(null)} />
    </>
  );
}

function DevJobRow({
  job,
  now,
  busy,
  onEdit,
  onPause,
  onRetry,
  onDelete,
  onLogs,
}: {
  job: DevJobDTO;
  now: number;
  busy: boolean;
  onEdit: () => void;
  onPause: () => void;
  onRetry: () => void;
  onDelete: () => void;
  onLogs: () => void;
}) {
  const meta = devJobStatusMeta(job.status);
  const canPause = job.status === 'running';
  const canRetry = job.status === 'failed' || job.status === 'paused';
  const canDelete = !DELETE_BLOCKED.has(job.status);
  const totalMs = devJobTotalMs(job, [], now);

  return (
    <article className="task-item">
      <div className="task-item-head">
        <span className="task-item-episode">#{job.id}</span>
        <Pill meta={meta} />
        <span className="muted">尝试 {job.attempt}</span>
        <span className="muted">耗时 {formatDuration(totalMs)}</span>
      </div>
      <div className="task-item-title">{job.title || job.requestText || `任务 #${job.id}`}</div>
      <p className="task-item-meta wrap-anywhere">
        {job.requestText ? <span>{job.requestText}</span> : null}
      </p>
      <div className="task-item-meta">
        {job.branch ? <span className="mono">{job.branch}</span> : null}
        {job.verifyLevel ? <span>验收 {job.verifyLevel}</span> : null}
        <span>更新于 {formatRelative(job.updatedAt || job.createdAt)}</span>
        {job.heartbeatAt ? <span>心跳 {formatRelative(job.heartbeatAt)}</span> : null}
      </div>
      {job.error ? (
        <p className="task-item-error">
          <Icon name="alert" size={14} />
          <span>{job.error}</span>
        </p>
      ) : null}
      <div className="task-item-actions">
        <Button size="sm" variant="plain" onClick={onEdit}>
          编辑
        </Button>
        <Button
          size="sm"
          variant="plain"
          loading={busy}
          disabled={!canPause}
          title={canPause ? undefined : '仅运行中的任务可以暂停'}
          onClick={onPause}
        >
          暂停
        </Button>
        <Button
          size="sm"
          variant="secondary"
          icon="refresh"
          loading={busy}
          disabled={!canRetry}
          title={canRetry ? undefined : '仅失败或已暂停的任务可以重试'}
          onClick={onRetry}
        >
          重试
        </Button>
        <Button size="sm" variant="plain" onClick={onLogs}>
          日志
        </Button>
        <Button
          size="sm"
          variant="plain"
          icon="trash"
          loading={busy}
          disabled={!canDelete}
          title={canDelete ? undefined : '任务仍在执行或等待人工处理，不能删除'}
          onClick={onDelete}
        >
          删除
        </Button>
      </div>
    </article>
  );
}

function DevLogSheet({ job, onClose }: { job: DevJobDTO | null; onClose: () => void }) {
  const jobId = job?.id ?? null;
  // Keep the last good payload mounted while a refresh is in flight or after a
  // failed poll, so the terminal keeps its scroll position instead of blanking.
  const [snapshot, setSnapshot] = useState<{ jobId: number; data: DevJobLogsResponse } | null>(null);
  const [detail, setDetail] = useState<DevJobDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const activeJobRef = useRef<number | null>(null);
  const requestSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const now = useNow(jobId !== null && job !== null && !isDevJobTerminal(job.status));

  const poll = useCallback(
    async (mode: 'initial' | 'manual' | 'auto') => {
      const id = jobId;
      if (id === null) return;
      const seq = ++requestSeqRef.current;
      if (mode === 'initial') setLoading(true);
      if (mode === 'manual') setRefreshing(true);
      try {
        const data = await api.getDevJobLogs(id);
        if (activeJobRef.current !== id || seq !== requestSeqRef.current) return;
        setSnapshot((prev) => {
          if (
            prev &&
            prev.jobId === id &&
            prev.data.updatedAt === data.updatedAt &&
            prev.data.text === data.text
          ) {
            return prev;
          }
          return { jobId: id, data };
        });
        setError(null);
      } catch (reason) {
        if (activeJobRef.current !== id || seq !== requestSeqRef.current) return;
        setError(toApiError(reason));
      } finally {
        if (activeJobRef.current === id && seq === requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [jobId],
  );

  /** Stage boundaries come from the existing detail payload, fetched once per open. */
  const loadDetail = useCallback(async () => {
    const id = jobId;
    if (id === null) return;
    const seq = ++detailSeqRef.current;
    try {
      const data = await api.getDevJob(id);
      if (activeJobRef.current !== id || seq !== detailSeqRef.current) return;
      setDetail(data);
    } catch {
      // Logs still render; missing stage data falls back to unknown.
    }
  }, [jobId]);

  useEffect(() => {
    activeJobRef.current = jobId;
    detailSeqRef.current += 1;
    if (jobId === null) {
      setSnapshot(null);
      setDetail(null);
      setError(null);
      setLoading(false);
      setRefreshing(false);
      setAutoRefresh(false);
      return;
    }
    setSnapshot(null);
    setDetail(null);
    setError(null);
    setAutoRefresh(job !== null && !isDevJobTerminal(job.status));
    void poll('initial');
    void loadDetail();
    return () => {
      if (activeJobRef.current === jobId) activeJobRef.current = null;
    };
  }, [jobId, job?.status, poll, loadDetail]);

  // Poll only while the sheet is open and the toggle is on; closing the sheet
  // flips `jobId` to null and this cleanup clears the interval.
  useEffect(() => {
    if (jobId === null || !autoRefresh) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void poll('auto');
    }, LOG_POLL_MS);
    return () => window.clearInterval(timer);
  }, [jobId, autoRefresh, poll]);

  const view = job && snapshot?.jobId === job.id ? snapshot.data : null;
  const timing = job
    ? devJobTiming(job, detail?.job.id === job.id ? detail.events : [], now)
    : null;

  return (
    <Sheet
      open={job !== null}
      onClose={onClose}
      title={`开发任务 #${job?.id ?? ''} 日志`}
      wide
      footer={
        <>
          <span className="log-auto-refresh">
            <span className="muted">自动刷新</span>
            <Toggle
              checked={autoRefresh}
              onChange={setAutoRefresh}
              label="自动刷新日志"
            />
          </span>
          <Button
            variant="secondary"
            icon="refresh"
            loading={refreshing}
            onClick={() => {
              void poll('manual');
              void loadDetail();
            }}
          >
            刷新日志
          </Button>
        </>
      }
    >
      {job ? (
        <div className="task-item-meta">
          <Pill meta={devJobStatusMeta(job.status)} />
          {view?.updatedAt ? <span>日志更新于 {formatDateTime(view.updatedAt)}</span> : null}
          {view?.truncated ? <span>仅显示末尾内容</span> : null}
        </div>
      ) : null}
      {timing ? (
        <div className="task-item-meta dev-stage-timings">
          <span>总耗时 {formatDuration(timing.totalMs)}</span>
          {timing.stages.map((stage) => (
            <span key={stage.key}>
              {stage.label} {formatDuration(stage.durationMs)}
            </span>
          ))}
        </div>
      ) : null}
      {view && error ? (
        <Notice tone="error">{`日志刷新失败：${error.message}`}</Notice>
      ) : null}
      <AsyncSection
        loading={loading && view === null}
        error={view === null ? error : null}
        onRetry={() => void poll('initial')}
      >
        {!view || view.empty ? (
          <EmptyState icon="tasks" title="暂无日志" />
        ) : (
          <LogTerminal text={view.text} />
        )}
      </AsyncSection>
    </Sheet>
  );
}
