import { useState, type FormEvent } from 'react';
import { api, toApiError } from '../api.ts';
import type { AdminDTO, SetupStatus } from '../types.ts';
import { Button, Field, InfoTip, Notice, TextInput, Toggle } from '../components/Ui.tsx';
import { Icon } from '../components/Icons.tsx';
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

export interface SetupPageProps {
  status: SetupStatus;
  onDone: (result: { admin: AdminDTO | null; username: string }) => void;
  onRefreshStatus: () => void;
}

/** First-run wizard (contract §2). Two steps: administrator, then storage. */
export function SetupPage({ status, onDone, onRefreshStatus }: SetupPageProps) {
  const [step, setStep] = useState(0);
  const [username, setUsername] = useState(status.adminUsername ?? '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [downloadsDir, setDownloadsDir] = useState('');
  const [mediaDir, setMediaDir] = useState('');
  const [establishMedia, setEstablishMedia] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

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
    if (step === 0) {
      const message = validateAccount();
      if (message) {
        setError(message);
        return;
      }
      setStep(1);
      return;
    }
    if (submitting) return;
    const accountError = validateAccount();
    if (accountError) {
      setStep(0);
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
        <p className="auth-lead">创建管理员账号并确认存储目录。初始化只能执行一次。</p>

        <div className="wizard-progress" aria-label={`第 ${step + 1} 步，共 2 步`}>
          <span className="wizard-step" data-active={step === 0} data-done={step > 0}>
            1 · 管理员
          </span>
          <span className="wizard-bar" data-done={step > 0} />
          <span className="wizard-step" data-active={step === 1}>
            2 · 存储
          </span>
        </div>

        {error ? (
          <Notice tone="error" title="初始化未完成">
            {error}
          </Notice>
        ) : null}

        <form className="auth-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
          {step === 0 ? (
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
              <Button type="submit" variant="primary" size="lg" fullWidth>
                继续
              </Button>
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
                <Button variant="plain" onClick={() => setStep(0)} disabled={submitting}>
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
