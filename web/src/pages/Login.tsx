import { useState, type FormEvent } from 'react';
import { api, toApiError } from '../api.ts';
import type { AdminDTO } from '../types.ts';
import { Button, Field, InfoTip, Notice, TextInput } from '../components/Ui.tsx';
import { Icon } from '../components/Icons.tsx';

export interface LoginPageProps {
  adminUsername?: string | null;
  onAuthenticated: (admin: AdminDTO) => void;
}

export function LoginPage({ adminUsername, onAuthenticated }: LoginPageProps) {
  const [username, setUsername] = useState(adminUsername ?? '');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    if (!username.trim() || !password) {
      setError('请输入用户名和密码');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const admin = await api.login(username.trim(), password);
      onAuthenticated(admin);
    } catch (reason) {
      setError(toApiError(reason).message);
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-brand">
          <span className="brand-mark brand-mark-lg" aria-hidden="true">
            <Icon name="play" size={22} />
          </span>
          <div>
            <h1 className="auth-title">登录追剧</h1>
          </div>
        </div>
        <p className="auth-lead">使用初始化时创建的管理员账号登录。</p>

        {error ? (
          <Notice tone="error" title="登录失败">
            {error}
          </Notice>
        ) : null}

        <form className="auth-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
          <Field label="用户名">
            <TextInput
              value={username}
              autoComplete="username"
              autoCapitalize="none"
              autoFocus
              onChange={(event) => setUsername(event.target.value)}
            />
          </Field>
          <Field
            label="密码"
            hint={
              <InfoTip
                label="登录帮助"
                tip="连续登录失败会触发限流；忘记密码需在 NAS 上重置管理员凭据。"
              />
            }
          >
            <TextInput
              type="password"
              value={password}
              autoComplete="current-password"
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
          <Button type="submit" variant="primary" size="lg" fullWidth loading={submitting}>
            登录
          </Button>
        </form>
      </div>
    </div>
  );
}
