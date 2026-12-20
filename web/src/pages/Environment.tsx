import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { toApiError, type ApiError } from '../api.ts';
import { Icon, type IconName } from '../components/Icons.tsx';
import { Button, Card, ErrorState, Notice, PageHeader, Pill, RowIcon, Spinner } from '../components/Ui.tsx';
import { Link } from '../router.tsx';
import { basename, formatDateTime } from '../format.ts';
import { telegramStateMeta, type StatusMeta } from '../labels.ts';
import {
  getEnvironmentStatus,
  startEnvironmentInstall,
  type EnvironmentIssue,
  type EnvironmentJob,
  type EnvironmentSeverity,
  type EnvironmentStatus,
  type EnvironmentTool,
} from '../environment-api.ts';
import '../styles/environment.css';

type Flash = { tone: 'info' | 'success' | 'warning' | 'error'; text: string };

const TOOL_LABELS: Record<EnvironmentTool, string> = {
  chromium: 'Chromium',
  ffmpeg: 'ffmpeg',
};

const SEVERITY_ORDER: Record<EnvironmentSeverity, number> = {
  blocking: 0,
  recommended: 1,
  optional: 2,
};

const SEVERITY_META: Record<EnvironmentSeverity, StatusMeta> = {
  blocking: { label: '阻断', tone: 'red' },
  recommended: { label: '建议处理', tone: 'orange' },
  optional: { label: '可选', tone: 'gray' },
};

const JOB_STATE_META: Record<EnvironmentJob['state'], StatusMeta> = {
  running: { label: '安装中', tone: 'blue' },
  succeeded: { label: '已完成', tone: 'green' },
  failed: { label: '失败', tone: 'red' },
};

const ADAPTER_SOURCE_LABELS: Record<EnvironmentStatus['adapter']['source'], string> = {
  auto: '自动',
  env: '环境变量',
  override: '配置覆盖',
};

function toolLabel(tool: EnvironmentTool): string {
  return TOOL_LABELS[tool] ?? tool;
}

function severityMeta(severity: EnvironmentSeverity): StatusMeta {
  return SEVERITY_META[severity] ?? { label: String(severity), tone: 'gray' };
}

function jobStateMeta(state: EnvironmentJob['state']): StatusMeta {
  return JOB_STATE_META[state] ?? { label: String(state), tone: 'gray' };
}

/* ------------------------------------------------------------------ */
/* cards                                                              */
/* ------------------------------------------------------------------ */

function Panel({
  icon,
  title,
  action,
  children,
}: {
  icon: IconName;
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="env-card">
      <div className="env-card-head">
        <div className="env-card-heading">
          <RowIcon name={icon} />
          <h2 className="card-title">{title}</h2>
        </div>
        {action ? <div className="env-card-action">{action}</div> : null}
      </div>
      {children}
    </Card>
  );
}

function SummaryCard({ status }: { status: EnvironmentStatus }) {
  const { node, platform, adapter } = status;
  const count = status.issues.length;
  return (
    <Card className="env-summary">
      <div className="env-summary-head">
        <span className={`env-summary-badge ${status.ready ? 'is-ok' : 'is-warn'}`} aria-hidden="true">
          <Icon name={status.ready ? 'checkCircle' : 'alert'} size={24} />
        </span>
        <div className="env-summary-text">
          <h2 className="env-summary-title">{status.ready ? '环境已就绪' : `还需处理 ${count} 项`}</h2>
          <p className="env-summary-meta">检测于 {formatDateTime(status.checkedAt)}</p>
        </div>
      </div>
      <dl className="env-facts">
        <div className="env-fact">
          <dt>Node.js</dt>
          <dd className={node.ok ? 'mono' : 'mono is-bad'}>{node.version}</dd>
        </div>
        <div className="env-fact">
          <dt>平台</dt>
          <dd>
            {platform.os} · {platform.arch}
          </dd>
        </div>
        <div className="env-fact">
          <dt>适配器</dt>
          <dd>
            {adapter.mode} · {ADAPTER_SOURCE_LABELS[adapter.source] ?? adapter.source}
          </dd>
        </div>
        <div className="env-fact">
          <dt>服务重启</dt>
          <dd className={adapter.restartRequired ? 'is-warn' : undefined}>
            {adapter.restartRequired ? '需重启' : '无需重启'}
          </dd>
        </div>
      </dl>
    </Card>
  );
}

function NodeCard({ node }: { node: EnvironmentStatus['node'] }) {
  return (
    <Panel
      icon="server"
      title="Node.js"
      action={<Pill meta={node.ok ? { label: '可用', tone: 'green' } : { label: '版本不符', tone: 'red' }} />}
    >
      <dl className="env-kv">
        <dt>当前版本</dt>
        <dd className="mono">{node.version}</dd>
        <dt>要求版本</dt>
        <dd className="mono">{node.required}</dd>
      </dl>
    </Panel>
  );
}

function ChromiumCard({
  chromium,
  required,
  starting,
  running,
  busy,
  onInstall,
}: {
  chromium: EnvironmentStatus['chromium'];
  required: boolean;
  starting: boolean;
  running: boolean;
  busy: boolean;
  onInstall: () => void;
}) {
  const meta: StatusMeta = chromium.usable
    ? { label: '可用', tone: 'green' }
    : chromium.found
      ? { label: '不可用', tone: 'red' }
      : { label: '未找到', tone: required ? 'orange' : 'gray' };
  const installable = !chromium.usable && chromium.installable;
  return (
    <Panel icon="globe" title="Chromium" action={<Pill meta={meta} />}>
      {!chromium.usable && chromium.reason ? <p className="env-reason">{chromium.reason}</p> : null}
      {chromium.executable && (chromium.usable || chromium.found) ? (
        <p className="env-path" title={chromium.executable}>
          已找到可执行文件
        </p>
      ) : null}
      {installable ? (
        <div className="env-install">
          <Button
            variant={required ? 'primary' : 'secondary'}
            icon="download"
            loading={starting || running}
            disabled={busy}
            onClick={onInstall}
          >
            安装 Chromium
          </Button>
          {chromium.installHint ? <code className="env-hint">{chromium.installHint}</code> : null}
        </div>
      ) : !chromium.usable && chromium.installHint ? (
        <code className="env-hint">{chromium.installHint}</code>
      ) : null}
    </Panel>
  );
}

function ToolLine({ name, probe }: { name: string; probe: EnvironmentStatus['ffprobe'] }) {
  return (
    <div className="env-tool">
      <div className="env-tool-head">
        <span className="env-tool-name" title={probe.executable ?? undefined}>
          <span className="mono">{name}</span>
          {probe.found ? <span className="env-tool-version mono">{probe.version ?? '已找到'}</span> : null}
        </span>
        <Pill meta={probe.found ? { label: '可用', tone: 'green' } : { label: '未找到', tone: 'orange' }} />
      </div>
      {!probe.found && probe.reason ? <p className="env-reason">{probe.reason}</p> : null}
    </div>
  );
}

function MediaToolsCard({
  ffmpeg,
  ffprobe,
  starting,
  running,
  busy,
  onInstall,
}: {
  ffmpeg: EnvironmentStatus['ffmpeg'];
  ffprobe: EnvironmentStatus['ffprobe'];
  starting: boolean;
  running: boolean;
  busy: boolean;
  onInstall: () => void;
}) {
  const missing = !ffmpeg.found || !ffprobe.found;
  const installable = missing && ffmpeg.installable;
  return (
    <Panel
      icon="play"
      title="媒体工具"
      action={
        <Pill meta={missing ? { label: '待安装', tone: 'orange' } : { label: '可用', tone: 'green' }} />
      }
    >
      <div className="env-tools">
        <ToolLine name="ffmpeg" probe={ffmpeg} />
        <ToolLine name="ffprobe" probe={ffprobe} />
      </div>
      {installable ? (
        <div className="env-install">
          <Button icon="download" loading={starting || running} disabled={busy} onClick={onInstall}>
            安装 ffmpeg
          </Button>
          {ffmpeg.installHint ? <code className="env-hint">{ffmpeg.installHint}</code> : null}
        </div>
      ) : missing && ffmpeg.installHint ? (
        <code className="env-hint">{ffmpeg.installHint}</code>
      ) : null}
    </Panel>
  );
}

function StorageItem({
  label,
  diagnosis,
}: {
  label: string;
  diagnosis: EnvironmentStatus['storage']['downloads'];
}) {
  return (
    <div className="env-storage-item">
      <div className="env-storage-head">
        <span className="env-storage-label">{label}</span>
        <Pill meta={diagnosis.ok ? { label: '通过', tone: 'green' } : { label: '未通过', tone: 'red' }} />
      </div>
      <p className="env-path mono" title={diagnosis.path || undefined}>
        {diagnosis.path ? basename(diagnosis.path) : '未配置'}
      </p>
      {!diagnosis.ok && diagnosis.reason ? <p className="env-reason is-error">{diagnosis.reason}</p> : null}
    </div>
  );
}

function StorageCard({ storage }: { storage: EnvironmentStatus['storage'] }) {
  return (
    <Panel
      icon="folder"
      title="存储目录"
      action={
        <Link className="env-link" to="/settings">
          去设置
        </Link>
      }
    >
      <div className="env-storage">
        <StorageItem label="下载目录" diagnosis={storage.downloads} />
        <StorageItem label="媒体目录" diagnosis={storage.media} />
      </div>
    </Panel>
  );
}

function TelegramCard({ telegram }: { telegram: EnvironmentStatus['telegram'] }) {
  return (
    <Panel
      icon="link"
      title="Telegram 连接"
      action={
        <Link className="env-link" to="/sources">
          去来源
        </Link>
      }
    >
      <div className="env-status-line">
        <Pill meta={telegramStateMeta(telegram.state)} />
        {telegram.lastError ? <p className="env-reason">{telegram.lastError}</p> : null}
      </div>
    </Panel>
  );
}

function IssueAction({
  issue,
  checking,
  startingTool,
  chromiumRunning,
  ffmpegRunning,
  onRecheck,
  onInstall,
}: {
  issue: EnvironmentIssue;
  checking: boolean;
  startingTool: EnvironmentTool | null;
  chromiumRunning: boolean;
  ffmpegRunning: boolean;
  onRecheck: () => void;
  onInstall: (tool: EnvironmentTool) => void;
}) {
  const action = issue.action;
  if (action === null || action === undefined) return null;
  if (action === 'settings' || action === 'sources' || action === 'library') {
    const target =
      action === 'settings'
        ? { to: '/settings', label: '去设置' }
        : action === 'sources'
          ? { to: '/sources', label: '去来源' }
          : { to: '/library', label: '去追剧库' };
    return (
      <Link
        className="btn btn-secondary env-issue-action"
        to={target.to}
        aria-label={`${target.label}：${issue.title}`}
      >
        {target.label}
      </Link>
    );
  }
  if (action === 'recheck') {
    return (
      <Button
        className="env-issue-action"
        icon="refresh"
        loading={checking}
        disabled={startingTool !== null}
        aria-label={`重新检测：${issue.title}`}
        onClick={onRecheck}
      >
        重新检测
      </Button>
    );
  }
  const tool: EnvironmentTool | null =
    action === 'install-chromium' ? 'chromium' : action === 'install-ffmpeg' ? 'ffmpeg' : null;
  if (tool === null) return null;
  const running = tool === 'chromium' ? chromiumRunning : ffmpegRunning;
  return (
    <Button
      className="env-issue-action"
      icon="download"
      loading={startingTool === tool || running}
      disabled={startingTool !== null}
      aria-label={`安装 ${toolLabel(tool)}：${issue.title}`}
      onClick={() => onInstall(tool)}
    >
      安装 {toolLabel(tool)}
    </Button>
  );
}

function IssuesCard({
  issues,
  checking,
  startingTool,
  chromiumRunning,
  ffmpegRunning,
  onRecheck,
  onInstall,
}: {
  issues: EnvironmentIssue[];
  checking: boolean;
  startingTool: EnvironmentTool | null;
  chromiumRunning: boolean;
  ffmpegRunning: boolean;
  onRecheck: () => void;
  onInstall: (tool: EnvironmentTool) => void;
}) {
  const sorted = [...issues].sort(
    (a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9),
  );
  return (
    <Card className="env-issues">
      <div className="env-card-head">
        <div className="env-card-heading">
          <RowIcon name="alert" tone="orange" />
          <h2 className="card-title">待处理问题</h2>
        </div>
      </div>
      <ul className="env-issue-list">
        {sorted.map((issue) => (
          <li className="env-issue" key={issue.id}>
            <div className="env-issue-main">
              <div className="env-issue-head">
                <Pill meta={severityMeta(issue.severity)} />
                <span className="env-issue-title">{issue.title}</span>
              </div>
              {issue.detail ? <p className="env-issue-detail">{issue.detail}</p> : null}
            </div>
            <IssueAction
              issue={issue}
              checking={checking}
              startingTool={startingTool}
              chromiumRunning={chromiumRunning}
              ffmpegRunning={ffmpegRunning}
              onRecheck={onRecheck}
              onInstall={onInstall}
            />
          </li>
        ))}
      </ul>
    </Card>
  );
}

function JobsCard({ jobs }: { jobs: EnvironmentJob[] }) {
  return (
    <Card className="env-jobs">
      <div className="env-card-head">
        <div className="env-card-heading">
          <RowIcon name="download" />
          <h2 className="card-title">安装任务</h2>
        </div>
      </div>
      <ul className="env-job-list">
        {jobs.map((job) => {
          const message =
            job.message ??
            (job.state === 'failed'
              ? `${toolLabel(job.tool)} 安装失败`
              : job.state === 'succeeded'
                ? `${toolLabel(job.tool)} 安装完成`
                : null);
          const showOutput = job.output.length > 0 && job.state !== 'succeeded';
          return (
            <li className="env-job" key={job.id}>
              <div className="env-job-head">
                <span className="env-job-name">{toolLabel(job.tool)}</span>
                <Pill meta={jobStateMeta(job.state)} />
              </div>
              {message ? (
                <p
                  className={`env-job-message${
                    job.state === 'failed' ? ' is-error' : job.state === 'succeeded' ? ' is-ok' : ''
                  }`}
                >
                  {message}
                </p>
              ) : null}
              {showOutput ? <pre className="env-job-output">{job.output}</pre> : null}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

interface GuideStep {
  key: string;
  title: string;
  description: string;
  done: boolean;
  to?: string;
  href?: string;
  linkLabel: string;
}

function GuideCard({ status }: { status: EnvironmentStatus }) {
  const steps: GuideStep[] = [
    {
      key: 'runtime',
      title: '运行环境',
      description: '检查并安装运行依赖',
      done: status.ready,
      href: '#env-dependencies',
      linkLabel: '查看依赖',
    },
    {
      key: 'telegram',
      title: 'Telegram 连接',
      description: '在来源页扫码登录',
      done: status.guide.connected,
      to: '/sources',
      linkLabel: '去连接',
    },
    {
      key: 'sources',
      title: '添加频道来源',
      description: '添加频道或机器人来源',
      done: status.guide.sources > 0,
      to: '/sources',
      linkLabel: '添加来源',
    },
    {
      key: 'dramas',
      title: '添加剧集与订阅',
      description: '在追剧库添加剧集并开启订阅',
      done: status.guide.dramas > 0,
      to: '/library',
      linkLabel: '去追剧库',
    },
  ];
  return (
    <Card className="env-guide">
      <div className="env-card-head">
        <div className="env-card-heading">
          <RowIcon name="check" tone="green" />
          <h2 className="card-title">配置引导</h2>
        </div>
      </div>
      <ol className="env-steps">
        {steps.map((step, index) => (
          <li className="env-step" key={step.key} data-done={step.done}>
            <span
              className="env-step-marker"
              role="img"
              aria-label={step.done ? `已完成：${step.title}` : `未完成：第 ${index + 1} 步`}
            >
              {step.done ? <Icon name="check" size={14} /> : index + 1}
            </span>
            <div className="env-step-body">
              <span className="env-step-title">{step.title}</span>
              <span className="env-step-desc">{step.description}</span>
            </div>
            {step.to ? (
              <Link className="env-step-link" to={step.to} aria-label={`${step.linkLabel}：${step.title}`}>
                {step.linkLabel}
              </Link>
            ) : (
              <a className="env-step-link" href={step.href} aria-label={`${step.linkLabel}：${step.title}`}>
                {step.linkLabel}
              </a>
            )}
          </li>
        ))}
      </ol>
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/* page                                                               */
/* ------------------------------------------------------------------ */

export function EnvironmentPage() {
  const [status, setStatus] = useState<EnvironmentStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);
  const [checking, setChecking] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [startingTool, setStartingTool] = useState<EnvironmentTool | null>(null);
  const [flash, setFlash] = useState<Flash | null>(null);

  const aliveRef = useRef(true);
  const statusRef = useRef<EnvironmentStatus | null>(null);
  const seqRef = useRef(0);
  const appliedSeqRef = useRef(0);

  const nextSeq = useCallback(() => {
    seqRef.current += 1;
    return seqRef.current;
  }, []);

  const applyStatus = useCallback((next: EnvironmentStatus, seq: number) => {
    // A slower reply must never overwrite a newer snapshot (manual recheck can
    // overlap a poll tick).
    if (seq < appliedSeqRef.current) return;
    appliedSeqRef.current = seq;
    const prev = statusRef.current;
    statusRef.current = next;
    setStatus(next);
    if (!prev) return;
    const finished = next.jobs.filter(
      (job) =>
        job.state !== 'running' && prev.jobs.some((old) => old.id === job.id && old.state === 'running'),
    );
    const done = finished[0];
    if (!done) return;
    const label = toolLabel(done.tool);
    if (done.state === 'succeeded') {
      setFlash({ tone: 'success', text: done.message ?? `${label} 已可用` });
    } else if (done.state === 'failed') {
      setFlash({ tone: 'error', text: done.message ?? `${label} 安装失败` });
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const loadInitial = useCallback(() => {
    setLoading(true);
    setError(null);
    const seq = nextSeq();
    getEnvironmentStatus()
      .then((next) => {
        if (!aliveRef.current) return;
        applyStatus(next, seq);
      })
      .catch((reason: unknown) => {
        if (!aliveRef.current) return;
        setError(toApiError(reason));
      })
      .finally(() => {
        if (aliveRef.current) setLoading(false);
      });
  }, [applyStatus, nextSeq]);

  useEffect(() => {
    loadInitial();
  }, [loadInitial]);

  const hasRunning = status?.jobs.some((job) => job.state === 'running') ?? false;

  useEffect(() => {
    if (!hasRunning) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = () => {
      const seq = nextSeq();
      getEnvironmentStatus()
        .then((next) => {
          if (!cancelled) applyStatus(next, seq);
        })
        .catch(() => {
          /* Keep the last good snapshot and retry on the next tick. */
        })
        .finally(() => {
          if (!cancelled) timer = window.setTimeout(tick, 1500);
        });
    };
    timer = window.setTimeout(tick, 1500);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [hasRunning, nextSeq, applyStatus]);

  const handleRecheck = useCallback(async () => {
    if (checking) return;
    setChecking(true);
    setRefreshError(null);
    const seq = nextSeq();
    try {
      const next = await getEnvironmentStatus(true);
      if (!aliveRef.current) return;
      applyStatus(next, seq);
    } catch (reason) {
      if (!aliveRef.current) return;
      if (statusRef.current === null) setError(toApiError(reason));
      else setRefreshError(toApiError(reason).message);
    } finally {
      if (aliveRef.current) setChecking(false);
    }
  }, [applyStatus, checking, nextSeq]);

  const handleInstall = useCallback(
    async (tool: EnvironmentTool) => {
      if (startingTool !== null) return;
      setStartingTool(tool);
      setRefreshError(null);
      const label = toolLabel(tool);
      try {
        const { job } = await startEnvironmentInstall(tool);
        if (!aliveRef.current) return;
        setFlash({ tone: 'info', text: `已开始安装 ${label}` });
        const current = statusRef.current;
        if (current) {
          const next: EnvironmentStatus = {
            ...current,
            jobs: [job, ...current.jobs.filter((item) => item.id !== job.id)].slice(0, 5),
          };
          applyStatus(next, nextSeq());
        }
      } catch (reason) {
        if (aliveRef.current) setFlash({ tone: 'error', text: toApiError(reason).message });
      } finally {
        if (aliveRef.current) setStartingTool(null);
      }
    },
    [applyStatus, nextSeq, startingTool],
  );

  const chromiumRunning =
    status?.jobs.some((job) => job.tool === 'chromium' && job.state === 'running') ?? false;
  const ffmpegRunning = status?.jobs.some((job) => job.tool === 'ffmpeg' && job.state === 'running') ?? false;

  return (
    <>
      <PageHeader
        title="环境向导"
        actions={
          <Button
            variant="secondary"
            icon="refresh"
            loading={checking}
            disabled={loading || status === null || startingTool !== null}
            onClick={() => void handleRecheck()}
          >
            重新检测
          </Button>
        }
      />

      {flash ? (
        <Notice tone={flash.tone} onDismiss={() => setFlash(null)}>
          {flash.text}
        </Notice>
      ) : null}
      {refreshError ? (
        <Notice tone="error" onDismiss={() => setRefreshError(null)}>
          {refreshError}
        </Notice>
      ) : null}

      {status === null ? (
        loading ? (
          <div className="state" role="status">
            <Spinner size="lg" />
          </div>
        ) : (
          <ErrorState error={error ?? '环境检测失败'} onRetry={loadInitial} />
        )
      ) : (
        <>
          {status.adapter.restartRequired ? (
            <Notice tone="info">已检测到可用的 Chromium。重启服务后会自动启用真实 Telegram 模式</Notice>
          ) : null}

          <SummaryCard status={status} />

          <div className="env-grid" id="env-dependencies">
            <NodeCard node={status.node} />
            <ChromiumCard
              chromium={status.chromium}
              required={status.adapter.chromiumRequired}
              starting={startingTool === 'chromium'}
              running={chromiumRunning}
              busy={startingTool !== null}
              onInstall={() => void handleInstall('chromium')}
            />
            <MediaToolsCard
              ffmpeg={status.ffmpeg}
              ffprobe={status.ffprobe}
              starting={startingTool === 'ffmpeg'}
              running={ffmpegRunning}
              busy={startingTool !== null}
              onInstall={() => void handleInstall('ffmpeg')}
            />
            <StorageCard storage={status.storage} />
            <TelegramCard telegram={status.telegram} />
            {status.proxy ? (
              <Panel icon="globe" title="代理">
                <p className="env-path mono">{status.proxy}</p>
              </Panel>
            ) : null}
          </div>

          {status.issues.length > 0 ? (
            <IssuesCard
              issues={status.issues}
              checking={checking}
              startingTool={startingTool}
              chromiumRunning={chromiumRunning}
              ffmpegRunning={ffmpegRunning}
              onRecheck={() => void handleRecheck()}
              onInstall={(tool) => void handleInstall(tool)}
            />
          ) : null}

          {status.jobs.length > 0 ? <JobsCard jobs={status.jobs} /> : null}

          <GuideCard status={status} />
        </>
      )}
    </>
  );
}
