import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, toApiError, type ApiError } from '../api.ts';
import type { AdminDTO, SetupStatus } from '../types.ts';
import { Button, Field, InfoTip, Notice, Pill, Spinner, TextInput, Toggle } from '../components/Ui.tsx';
import { Icon } from '../components/Icons.tsx';
import type { StatusMeta } from '../labels.ts';
import {
  getSetupEnvironmentStatus,
  startSetupEnvironmentInstall,
  type EnvironmentJob,
  type EnvironmentStatus,
  type EnvironmentTool,
} from '../environment-api.ts';
import '../styles/environment.css';
import '../styles/setup.css';

const TIMEZONE_PRESETS = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Hong_Kong',
  'Europe/London',
  'America/Los_Angeles',
  'America/New_York',
  'UTC',
];

type SetupStep = 'environment' | 'account' | 'storage';
type SetupNotice = { tone: 'success' | 'error'; text: string };

const STEPS: ReadonlyArray<{ id: SetupStep; label: string }> = [
  { id: 'environment', label: '环境' },
  { id: 'account', label: '管理员' },
  { id: 'storage', label: '存储' },
];

const TOOL_LABELS: Record<EnvironmentTool, string> = {
  chromium: 'Chromium',
  ffmpeg: 'ffmpeg',
};

const JOB_STATE_META: Record<EnvironmentJob['state'], StatusMeta> = {
  running: { label: '安装中', tone: 'blue' },
  succeeded: { label: '已完成', tone: 'green' },
  failed: { label: '失败', tone: 'red' },
};

function toolLabel(tool: EnvironmentTool): string {
  return TOOL_LABELS[tool] ?? tool;
}

function jobStateMeta(state: EnvironmentJob['state']): StatusMeta {
  return JOB_STATE_META[state] ?? { label: String(state), tone: 'gray' };
}

function chromiumStateMeta(chromium: EnvironmentStatus['chromium']): StatusMeta {
  if (chromium.usable) return { label: '可用', tone: 'green' };
  if (chromium.found) return { label: '不可用', tone: 'red' };
  return { label: '未找到', tone: 'orange' };
}

function SetupToolRow({ name, found, version }: { name: string; found: boolean; version: string | null }) {
  return (
    <div className="env-tool">
      <div className="env-tool-head">
        <span className="env-tool-name">
          <span className="mono">{name}</span>
          {found ? <span className="env-tool-version mono">{version ?? '已找到'}</span> : null}
        </span>
        <Pill meta={found ? { label: '可用', tone: 'green' } : { label: '未找到', tone: 'orange' }} />
      </div>
    </div>
  );
}

/**
 * First-run environment step: detect + install runtime dependencies through the
 * public setup endpoints, poll running jobs silently, and never block "继续".
 */
function SetupEnvironmentStep() {
  const [status, setStatus] = useState<EnvironmentStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);
  const [startingTool, setStartingTool] = useState<EnvironmentTool | null>(null);
  const [notice, setNotice] = useState<SetupNotice | null>(null);

  const aliveRef = useRef(true);
  const statusRef = useRef<EnvironmentStatus | null>(null);
  const seqRef = useRef(0);
  const appliedSeqRef = useRef(0);

  const nextSeq = useCallback(() => {
    seqRef.current += 1;
    return seqRef.current;
  }, []);

  const applyStatus = useCallback((next: EnvironmentStatus, seq: number) => {
    // A slower reply must never overwrite a newer snapshot.
    if (seq < appliedSeqRef.current) return;
    appliedSeqRef.current = seq;
    const prev = statusRef.current;
    statusRef.current = next;
    setStatus(next);
    if (!prev) return;
    const finished = next.jobs.find(
      (job) =>
        job.state !== 'running' && prev.jobs.some((old) => old.id === job.id && old.state === 'running'),
    );
    if (!finished) return;
    const label = toolLabel(finished.tool);
    if (finished.state === 'succeeded') {
      setNotice({ tone: 'success', text: finished.message ?? `${label} 已可用` });
    } else if (finished.state === 'failed') {
      setNotice({ tone: 'error', text: finished.message ?? `${label} 安装失败` });
    }
  }, []);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    const seq = nextSeq();
    getSetupEnvironmentStatus()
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
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const hasRunning = status?.jobs.some((job) => job.state === 'running') ?? false;

  useEffect(() => {
    if (!hasRunning) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = () => {
      const seq = nextSeq();
      getSetupEnvironmentStatus()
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

  const install = useCallback(
    async (tool: EnvironmentTool) => {
      if (startingTool !== null) return;
      setStartingTool(tool);
      setNotice(null);
      try {
        const { job } = await startSetupEnvironmentInstall(tool);
        if (!aliveRef.current) return;
        const current = statusRef.current;
        if (current) {
          const next: EnvironmentStatus = {
            ...current,
            jobs: [job, ...current.jobs.filter((item) => item.id !== job.id)].slice(0, 5),
          };
          applyStatus(next, nextSeq());
        }
      } catch (reason) {
        if (aliveRef.current) setNotice({ tone: 'error', text: toApiError(reason).message });
      } finally {
        if (aliveRef.current) setStartingTool(null);
      }
    },
    [applyStatus, nextSeq, startingTool],
  );

  const chromiumRunning =
    status?.jobs.some((job) => job.tool === 'chromium' && job.state === 'running') ?? false;
  const ffmpegRunning = status?.jobs.some((job) => job.tool === 'ffmpeg' && job.state === 'running') ?? false;
  const mediaMissing = status !== null && (!status.ffmpeg.found || !status.ffprobe.found);

  return (
    <div className="setup-env">
      {notice ? (
        <Notice tone={notice.tone} onDismiss={() => setNotice(null)}>
          {notice.text}
        </Notice>
      ) : null}

      {status === null ? (
        loading ? (
          <div className="setup-env-state" role="status">
            <Spinner />
          </div>
        ) : (
          <div className="setup-env-error">
            <Notice tone="error" title="环境检测失败">
              {error?.message ?? '请稍后重试'}
            </Notice>
            <Button variant="secondary" icon="refresh" onClick={() => load()}>
              重试
            </Button>
          </div>
        )
      ) : (
        <>
          <div className="setup-env-item">
            <div className="env-tool-head">
              <span className="env-tool-name">
                <span className="mono">Node.js</span>
                <span className="env-tool-version mono">{status.node.version}</span>
              </span>
              <Pill
                meta={
                  status.node.ok ? { label: '可用', tone: 'green' } : { label: '版本不符', tone: 'orange' }
                }
              />
            </div>
            {status.node.ok ? null : <Notice tone="warning">需要 Node.js {status.node.required}</Notice>}
          </div>

          <div className="setup-env-item">
            <div className="env-tool-head">
              <span className="env-tool-name">
                <span className="mono">Chromium</span>
              </span>
              <Pill meta={chromiumStateMeta(status.chromium)} />
            </div>
            {!status.chromium.usable && status.chromium.installable ? (
              <div className="env-install">
                <Button
                  variant="secondary"
                  icon="download"
                  loading={startingTool === 'chromium' || chromiumRunning}
                  disabled={startingTool !== null}
                  onClick={() => void install('chromium')}
                >
                  安装 Chromium
                </Button>
              </div>
            ) : null}
          </div>

          <div className="setup-env-item">
            <div className="env-tools">
              <SetupToolRow name="ffmpeg" found={status.ffmpeg.found} version={status.ffmpeg.version} />
              <SetupToolRow name="ffprobe" found={status.ffprobe.found} version={status.ffprobe.version} />
            </div>
            {mediaMissing && status.ffmpeg.installable ? (
              <div className="env-install">
                <Button
                  variant="secondary"
                  icon="download"
                  loading={startingTool === 'ffmpeg' || ffmpegRunning}
                  disabled={startingTool !== null}
                  onClick={() => void install('ffmpeg')}
                >
                  安装 ffmpeg
                </Button>
              </div>
            ) : null}
          </div>

          {status.jobs.length > 0 ? (
            <div className="setup-env-jobs">
              <ul className="env-job-list">
                {status.jobs.slice(0, 2).map((job) => {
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
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

export interface SetupPageProps {
  status: SetupStatus;
  onDone: (result: { admin: AdminDTO | null; username: string }) => void;
  onRefreshStatus: () => void;
}

/** First-run wizard (artifacts/onboarding/contract.md §2). Three steps: environment, account, storage. */
export function SetupPage({ status, onDone, onRefreshStatus }: SetupPageProps) {
  const [step, setStep] = useState<SetupStep>('environment');
  const [username, setUsername] = useState(status.adminUsername ?? '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [downloadsDir, setDownloadsDir] = useState('');
  const [mediaDir, setMediaDir] = useState('');
  const [establishMedia, setEstablishMedia] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const stepIndex = STEPS.findIndex((item) => item.id === step);

  const validateAccount = (): string | null => {
    const name = username.trim();
    if (name.length < 3 || name.length > 32) return '用户名需要 3–32 个字符';
    if (password.length < 8) return '密码至少需要 8 个字符';
    if (password !== confirm) return '两次输入的密码不一致';
    return null;
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (step === 'environment') {
      // Environment is best-effort: a missing dependency never blocks setup.
      setStep('account');
      return;
    }
    if (step === 'account') {
      const message = validateAccount();
      if (message) {
        setError(message);
        return;
      }
      setStep('storage');
      return;
    }
    if (submitting) return;
    const accountError = validateAccount();
    if (accountError) {
      setStep('account');
      setError(accountError);
      return;
    }
    setSubmitting(true);
    try {
      await api.setup({
        username: username.trim(),
        password,
        ...(timezone.trim() ? { timezone: timezone.trim() } : {}),
        ...(downloadsDir.trim() ? { downloadsDir: downloadsDir.trim() } : {}),
        ...(mediaDir.trim() ? { mediaDir: mediaDir.trim() } : {}),
        establishMedia,
      });
      try {
        const admin = await api.login(username.trim(), password);
        onDone({ admin, username: username.trim() });
      } catch {
        // Setup succeeded but the session could not be established: ask for login.
        onDone({ admin: null, username: username.trim() });
      }
    } catch (reason) {
      setError(toApiError(reason).message);
      setSubmitting(false);
    }
  };

  const goBack = (target: SetupStep) => {
    setError(null);
    setStep(target);
  };

  return (
    <div className="auth-page">
      <div className="auth-card wide">
        <div className="auth-brand">
          <span className="brand-mark brand-mark-lg" aria-hidden="true">
            <Icon name="play" size={22} />
          </span>
          <div>
            <h1 className="auth-title">初始化追剧服务</h1>
          </div>
        </div>
        <p className="auth-lead">先确认运行环境，再创建管理员账号并设置存储目录。</p>

        <div className="wizard-progress" aria-label={`第 ${stepIndex + 1} 步，共 3 步`}>
          {STEPS.map((item, index) => (
            <Fragment key={item.id}>
              {index > 0 ? <span className="wizard-bar" data-done={stepIndex >= index} /> : null}
              <span className="wizard-step" data-active={step === item.id} data-done={index < stepIndex}>
                {index + 1} · {item.label}
              </span>
            </Fragment>
          ))}
        </div>

        {error ? (
          <Notice tone="error" title="初始化未完成">
            {error}
          </Notice>
        ) : null}

        <form className="auth-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
          {step === 'environment' ? (
            <>
              <SetupEnvironmentStep />
              <Button type="submit" variant="primary" size="lg" fullWidth>
                继续
              </Button>
              <p className="setup-env-note">可稍后在环境向导继续处理</p>
            </>
          ) : step === 'account' ? (
            <>
              <Field label="管理员用户名" hint="3–32 个字符">
                <TextInput
                  value={username}
                  autoComplete="username"
                  autoFocus
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder="例如 admin"
                />
              </Field>
              <Field label="密码" hint="至少 8 个字符">
                <TextInput
                  type="password"
                  value={password}
                  autoComplete="new-password"
                  onChange={(event) => setPassword(event.target.value)}
                />
              </Field>
              <Field label="确认密码">
                <TextInput
                  type="password"
                  value={confirm}
                  autoComplete="new-password"
                  onChange={(event) => setConfirm(event.target.value)}
                />
              </Field>
              <div className="auth-actions">
                <Button variant="plain" onClick={() => goBack('environment')}>
                  上一步
                </Button>
                <Button type="submit" variant="primary" size="lg" className="grow">
                  继续
                </Button>
              </div>
            </>
          ) : (
            <>
              <Field label="时区" hint="默认 Asia/Shanghai">
                <TextInput
                  value={timezone}
                  list="timezone-presets"
                  onChange={(event) => setTimezone(event.target.value)}
                  placeholder="Asia/Shanghai"
                />
                <datalist id="timezone-presets">
                  {TIMEZONE_PRESETS.map((zone) => (
                    <option key={zone} value={zone} />
                  ))}
                </datalist>
              </Field>
              <Field label="下载暂存目录" hint="留空使用服务端默认目录">
                <TextInput
                  value={downloadsDir}
                  autoComplete="off"
                  onChange={(event) => setDownloadsDir(event.target.value)}
                  placeholder="留空使用默认"
                />
              </Field>
              <Field
                label="媒体库目录"
                hint={
                  <InfoTip
                    label="媒体目录说明"
                    tone="warning"
                    tip="应用不会自动创建缺失的媒体目录；请确认 NAS 挂载已就绪，否则任务会等待存储。"
                  />
                }
              >
                <TextInput
                  value={mediaDir}
                  autoComplete="off"
                  onChange={(event) => setMediaDir(event.target.value)}
                  placeholder="留空使用默认"
                />
              </Field>
              <div className="row row-static">
                <span className="row-main">
                  <span className="row-title">
                    建立媒体目录标识
                    <InfoTip
                      label="媒体目录标识说明"
                      tip="在媒体目录写入标识文件，用于检测挂载是否被替换。"
                    />
                  </span>
                </span>
                <Toggle checked={establishMedia} onChange={setEstablishMedia} label="建立媒体目录标识" />
              </div>
              <div className="auth-actions">
                <Button variant="plain" onClick={() => goBack('account')} disabled={submitting}>
                  上一步
                </Button>
                <Button type="submit" variant="primary" size="lg" loading={submitting} className="grow">
                  完成初始化
                </Button>
              </div>
            </>
          )}
        </form>

        <div className="auth-footer">
          <button type="button" className="link-button" onClick={onRefreshStatus}>
            已初始化过？重新检查服务状态
          </button>
        </div>
      </div>
    </div>
  );
}
