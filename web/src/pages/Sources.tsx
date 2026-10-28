import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, toApiError } from '../api.ts';
import { formatRelative } from '../format.ts';
import { sourceHealthMeta, telegramStateMeta } from '../labels.ts';
import { useAsyncData, useFlash } from '../hooks.ts';
import type {
  ChannelInfoDTO,
  SourceDTO,
  SourceScanResult,
  TelegramDiagnostics,
  TelegramQr,
  TelegramStatusResponse,
} from '../types.ts';
import {
  AsyncSection,
  Button,
  Card,
  EmptyState,
  Field,
  FlashBar,
  Group,
  IconButton,
  InfoTip,
  ListSkeleton,
  Notice,
  PageHeader,
  Pill,
  RowIcon,
  Sheet,
  Spinner,
  TextInput,
} from '../components/Ui.tsx';

function channelLabel(item: ChannelInfoDTO): string {
  return item.title ?? item.username ?? item.channelKey ?? '未知频道';
}

function channelAddValue(item: ChannelInfoDTO): string | null {
  if (item.username) return `@${item.username.replace(/^@/, '')}`;
  return item.channelKey ?? null;
}

export function SourcesPage() {
  const [telegram, setTelegram] = useState<TelegramStatusResponse | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [qr, setQr] = useState<TelegramQr | null>(null);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<TelegramDiagnostics | null>(null);
  const [diagError, setDiagError] = useState<string | null>(null);
  const [diagOpen, setDiagOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [channelInput, setChannelInput] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SourceDTO | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [scanningId, setScanningId] = useState<number | null>(null);
  const [scanResults, setScanResults] = useState<Record<number, SourceScanResult>>({});
  const { flash, showFlash } = useFlash();

  const sources = useAsyncData(() => api.listSources(), []);
  const telegramState = String(telegram?.status.state ?? '');

  const loadStatus = useCallback(async () => {
    try {
      const response = await api.getTelegramStatus();
      setTelegram(response);
      setStatusError(null);
    } catch (reason) {
      setStatusError(toApiError(reason).message);
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // Poll the authorization state machine while a transition is in flight (§3).
  useEffect(() => {
    if (telegramState !== 'starting' && telegramState !== 'qr_pending' && telegramState !== 'password_pending') {
      return;
    }
    const timer = window.setInterval(() => {
      void loadStatus();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [telegramState, loadStatus]);

  // Pull the QR while waiting for the phone to scan it; 404 means "not ready yet".
  useEffect(() => {
    if (telegramState !== 'qr_pending' && telegramState !== 'password_pending') {
      setQr(null);
      return;
    }
    let cancelled = false;
    const loadQr = async () => {
      try {
        const info = await api.getTelegramQr();
        if (!cancelled) setQr(info);
      } catch (reason) {
        const error = toApiError(reason);
        if (!cancelled && error.status === 404) setQr(null);
      }
    };
    void loadQr();
    const timer = window.setInterval(() => {
      void loadQr();
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [telegramState]);

  useEffect(() => {
    if (!qr) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [qr]);

  const qrRemaining = useMemo(() => {
    if (!qr?.expiresAt) return null;
    const expires = Date.parse(qr.expiresAt);
    if (Number.isNaN(expires)) return null;
    const seconds = Math.round((expires - now) / 1000);
    return seconds > 0 ? seconds : 0;
  }, [qr, now]);

  const handleConnect = async () => {
    if (busy) return;
    setBusy('connect');
    setAuthError(null);
    try {
      await api.connectTelegram();
      await loadStatus();
    } catch (reason) {
      setAuthError(toApiError(reason).message);
    } finally {
      setBusy(null);
    }
  };

  const handlePassword = async () => {
    if (busy) return;
    if (!password) {
      setAuthError('请输入两步验证密码');
      return;
    }
    setBusy('password');
    setAuthError(null);
    try {
      await api.submitTelegramPassword(password);
      setPassword('');
      await loadStatus();
      showFlash('success', '两步验证通过，Telegram 已连接');
    } catch (reason) {
      setAuthError(toApiError(reason).message);
      await loadStatus();
    } finally {
      setBusy(null);
    }
  };

  const handleDisconnect = async () => {
    if (busy) return;
    setBusy('disconnect');
    try {
      await api.disconnectTelegram();
      setDisconnectOpen(false);
      await loadStatus();
      sources.reload();
      showFlash('success', '已注销 Telegram 会话，已有媒体保留');
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setBusy(null);
    }
  };

  const handleDiagnostics = async () => {
    setDiagOpen(true);
    setDiagError(null);
    setBusy('diagnostics');
    try {
      const result = await api.telegramDiagnostics();
      setDiagnostics(result);
    } catch (reason) {
      setDiagError(toApiError(reason).message);
    } finally {
      setBusy(null);
    }
  };

  const submitAddSource = async (raw: string, source: 'sheet' | 'diagnostics') => {
    const channel = raw.trim();
    if (!channel) {
      if (source === 'sheet') setAddError('请输入频道 @用户名、频道 key 或 t.me 链接');
      return;
    }
    setAdding(true);
    if (source === 'sheet') setAddError(null);
    try {
      const result = await api.addSource(channel);
      setAddOpen(false);
      setChannelInput('');
      showFlash('success', result.duplicate ? '该来源已存在，无需重复添加' : '来源已添加');
      sources.reload();
    } catch (reason) {
      const message = toApiError(reason).message;
      if (source === 'sheet') setAddError(message);
      else showFlash('error', message);
    } finally {
      setAdding(false);
    }
  };

  const handleScan = async (source: SourceDTO) => {
    if (scanningId !== null) return;
    setScanningId(source.id);
    try {
      const result = await api.scanSource(source.id);
      setScanResults((previous) => ({ ...previous, [source.id]: result }));
      showFlash(
        'success',
        `扫描完成：${typeof result.messages === 'number' ? result.messages : '—'} 条消息${
          typeof result.scanned === 'number' ? ` / ${result.scanned} 页` : ''
        }`,
      );
      sources.reload();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setScanningId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.deleteSource(deleteTarget.id);
      setDeleteTarget(null);
      showFlash('success', '来源已删除');
      sources.reload();
    } catch (reason) {
      setDeleteError(toApiError(reason).message);
    } finally {
      setDeleting(false);
    }
  };

  const existingKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const source of sources.data ?? []) {
      if (source.channelKey) keys.add(source.channelKey.replace(/^@/, '').toLowerCase());
      if (source.username) keys.add(source.username.replace(/^@/, '').toLowerCase());
    }
    return keys;
  }, [sources.data]);

  const stateMeta = telegramStateMeta(telegram?.status.state);
  const sourceCount = sources.data?.length;
  const healthyCount = telegram?.sources?.healthy ?? sources.data?.filter((source) => source.health === 'healthy').length;

  return (
    <>
      <PageHeader
        title="来源"
        actions={
          <>
            <Button variant="secondary" icon="server" loading={busy === 'diagnostics'} onClick={() => void handleDiagnostics()}>
              诊断
            </Button>
            <Button
              variant="primary"
              icon="plus"
              onClick={() => {
                setAddError(null);
                setChannelInput('');
                setAddOpen(true);
              }}
            >
              添加来源
            </Button>
          </>
        }
      />

      <FlashBar flash={flash} />

      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">
              Telegram 授权
              <InfoTip
                label="授权材料存储说明"
                tip="授权材料只保存在服务端专用浏览器会话中，不会下发到前端。"
              />
            </h2>
          </div>
          <div className="card-head-actions">
            <Pill meta={stateMeta} />
            <IconButton label="刷新授权状态" icon="refresh" onClick={() => void loadStatus()} />
          </div>
        </div>

        {statusLoading ? (
          <ListSkeleton rows={2} />
        ) : (
          <>
            {statusError && !telegram ? (
              <Notice tone="error" title="无法获取授权状态">
                {statusError}
              </Notice>
            ) : null}
            {authError ? (
              <Notice tone="error" title="授权操作失败">
                {authError}
              </Notice>
            ) : null}

            {telegram?.status.mode === 'mock' ? (
              <Notice tone="warning" title="当前是模拟适配器（mock），二维码无法用于真实登录">
                以 <code>TELEGRAM_ADAPTER=playwright</code> 重启服务后可真实扫码。
              </Notice>
            ) : null}

            {telegramState === 'ready' ? (
              <div className="auth-state-ready">
                <div className="auth-state-summary">
                  <RowIcon name="checkCircle" tone="green" />
                  <div>
                    <p className="auth-state-title">已连接 Telegram</p>
                    <p className="muted">
                      {telegram?.status.accountLabel ?? '账号信息未知'}
                      {telegram?.status.lastStateAt ? ` · ${formatRelative(telegram.status.lastStateAt)}更新` : ''}
                    </p>
                    {telegram?.profile?.persisted ? (
                      <p className="muted">浏览器会话已持久化{telegram.profile.dirLabel ? `（${telegram.profile.dirLabel}）` : ''}</p>
                    ) : null}
                  </div>
                </div>
                <Button variant="destructive" icon="logout" onClick={() => setDisconnectOpen(true)}>
                  注销授权
                </Button>
              </div>
            ) : telegramState === 'qr_pending' || telegramState === 'starting' ? (
              <div className="qr-layout">
                <div className="qr-card">
                  {qr ? (
                    <img className="qr-image" src={qr.dataUrl} alt="Telegram 登录二维码" />
                  ) : (
                    <div className="qr-placeholder">
                      <Spinner size="lg" />
                      <span className="muted">正在生成二维码…</span>
                    </div>
                  )}
                  {qrRemaining !== null ? (
                    <p className="muted">{qrRemaining > 0 ? `二维码剩余 ${qrRemaining} 秒` : '二维码已过期，请刷新'}</p>
                  ) : null}
                </div>
                <div className="qr-guide">
                  <h3 className="qr-guide-title">在手机上完成登录</h3>
                  <ol className="qr-steps">
                    <li>打开 Telegram，进入「设置 → 设备 → 扫描二维码」。</li>
                    <li>扫描左侧二维码并确认登录。</li>
                    <li>如果账号开启了两步验证，下一步会要求输入密码。</li>
                  </ol>
                  <p className="muted">页面会自动刷新授权状态与二维码。</p>
                  <div className="auth-actions">
                    <Button variant="secondary" icon="refresh" loading={busy === 'connect'} onClick={() => void handleConnect()}>
                      重新生成二维码
                    </Button>
                    <IconButton label="刷新状态" icon="refresh" onClick={() => void loadStatus()} />
                  </div>
                </div>
              </div>
            ) : telegramState === 'password_pending' ? (
              <form
                className="password-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handlePassword();
                }}
              >
                <Notice tone="info" title="需要两步验证">
                  扫码已确认，请输入两步验证密码。
                </Notice>
                <Field label="两步验证密码">
                  <TextInput
                    type="password"
                    value={password}
                    autoComplete="current-password"
                    autoFocus
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </Field>
                <Button type="submit" variant="primary" loading={busy === 'password'}>
                  提交密码
                </Button>
              </form>
            ) : (
              <div className="auth-state-idle">
                <div className="auth-state-summary">
                  <RowIcon name="sources" tone="gray" />
                  <div>
                    <p className="auth-state-title">{telegram ? stateMeta.label : '尚未获取授权状态'}</p>
                    <p className="muted">
                      {telegram?.status.lastError ?? '连接后按提示扫码完成授权。'}
                    </p>
                  </div>
                </div>
                <Button variant="primary" icon="sources" loading={busy === 'connect'} onClick={() => void handleConnect()}>
                  连接 Telegram
                </Button>
              </div>
            )}
          </>
        )}
      </Card>

      <Group
        header={
          <span>
            来源频道{typeof sourceCount === 'number' ? `（${sourceCount}）` : ''}
            <InfoTip
              label="来源扫描与删除说明"
              tip="扫描只读取来源消息并推进游标，不产生下载；删除被订阅引用的来源会返回 409。"
            />
          </span>
        }
      >
        <AsyncSection loading={sources.loading} error={sources.error} onRetry={sources.reload}>
          {sources.data && sources.data.length > 0 ? (
            sources.data.map((source) => {
              const health = sourceHealthMeta(source.health);
              const scan = scanResults[source.id];
              return (
                <div className="source-item" key={source.id}>
                  <div className="source-head">
                    <div className="source-main">
                      <div className="source-title-row">
                        <span className="source-title">{source.title}</span>
                        <Pill meta={health} />
                        {scan?.health ? <Pill meta={sourceHealthMeta(scan.health)} dot={false} /> : null}
                      </div>
                      <p className="source-sub">
                        {source.username ? `@${source.username.replace(/^@/, '')}` : source.channelKey}
                        {source.lastScanAt ? ` · 上次扫描 ${formatRelative(source.lastScanAt)}` : ' · 尚未扫描'}
                      </p>
                      {source.lastError ? <p className="source-error">{source.lastError}</p> : null}
                      {scan ? (
                        <p className="source-scan-result">
                          扫描结果：{typeof scan.messages === 'number' ? `${scan.messages} 条消息` : '消息数未知'}
                          {typeof scan.scanned === 'number' ? ` / ${scan.scanned} 页` : ''}
                          {scan.cursor ? <span className="mono"> · 游标 {String(scan.cursor)}</span> : null}
                        </p>
                      ) : null}
                    </div>
                    <div className="source-actions">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="refresh"
                        loading={scanningId === source.id}
                        onClick={() => void handleScan(source)}
                      >
                        扫描
                      </Button>
                      <IconButton
                        label="删除来源"
                        icon="trash"
                        variant="destructive"
                        onClick={() => {
                          setDeleteError(null);
                          setDeleteTarget(source);
                        }}
                      />
                    </div>
                  </div>
                </div>
              );
            })
          ) : (
            <EmptyState
              icon="sources"
              title="还没有来源"
              description="先完成 Telegram 授权，再添加频道。"
              action={
                <Button variant="primary" icon="plus" onClick={() => setAddOpen(true)}>
                  添加来源
                </Button>
              }
            />
          )}
        </AsyncSection>
      </Group>

      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">频道健康</h2>
            <p className="card-sub">
              来源 {typeof sourceCount === 'number' ? sourceCount : '—'} 个 · 健康 {typeof healthyCount === 'number' ? healthyCount : '—'} 个
            </p>
          </div>
        </div>
      </Card>

      <Sheet
        open={addOpen}
        onClose={() => {
          if (!adding) setAddOpen(false);
        }}
        title="添加来源"
        footer={
          <>
            <Button variant="plain" onClick={() => setAddOpen(false)} disabled={adding}>
              取消
            </Button>
            <Button variant="primary" loading={adding} onClick={() => void submitAddSource(channelInput, 'sheet')}>
              添加
            </Button>
          </>
        }
      >
        {addError ? <Notice tone="error">{addError}</Notice> : null}
        <Field
          label="频道"
          hint={
            <InfoTip
              label="添加来源说明"
              tip="支持 @用户名、频道 key 或 https://t.me/… 链接；添加前会校验可访问性。"
            />
          }
        >
          <TextInput
            value={channelInput}
            autoFocus
            autoComplete="off"
            onChange={(event) => setChannelInput(event.target.value)}
            placeholder="@channel_name"
          />
        </Field>
      </Sheet>

      <Sheet
        open={disconnectOpen}
        onClose={() => {
          if (busy !== 'disconnect') setDisconnectOpen(false);
        }}
        title="注销 Telegram 授权"
        footer={
          <>
            <Button variant="plain" onClick={() => setDisconnectOpen(false)} disabled={busy === 'disconnect'}>
              取消
            </Button>
            <Button variant="destructive" loading={busy === 'disconnect'} onClick={() => void handleDisconnect()}>
              确认注销
            </Button>
          </>
        }
      >
        <p>
          注销后服务端会清除 Telegram 会话，来源状态变为「需重新授权」，已有媒体文件与任务记录会保留。再次使用需要重新扫码登录。
        </p>
      </Sheet>

      <Sheet
        open={deleteTarget !== null}
        onClose={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        title="删除来源"
        footer={
          <>
            <Button variant="plain" onClick={() => setDeleteTarget(null)} disabled={deleting}>
              取消
            </Button>
            <Button variant="destructive" loading={deleting} onClick={() => void handleDelete()}>
              确认删除
            </Button>
          </>
        }
      >
        {deleteError ? <Notice tone="error">{deleteError}</Notice> : null}
        <p>
          确定删除来源「{deleteTarget?.title ?? ''}」吗？已有媒体文件会保留；如果该来源仍被订阅引用，服务端会返回 409。
        </p>
      </Sheet>

      <Sheet
        open={diagOpen}
        onClose={() => setDiagOpen(false)}
        title="Telegram 诊断"
        wide
        footer={
          <Button
            variant="secondary"
            icon="refresh"
            loading={busy === 'diagnostics'}
            onClick={() => void handleDiagnostics()}
          >
            重新诊断
          </Button>
        }
      >
        {diagError ? <Notice tone="error">{diagError}</Notice> : null}
        {diagnostics ? (
          <>
            <div className="kv-grid">
              <div className="kv">
                <span className="kv-label">浏览器会话</span>
                <span className="kv-value">
                  {diagnostics.adapter?.ok ? <Pill meta={{ label: '可用', tone: 'green' }} /> : <Pill meta={{ label: '异常', tone: 'red' }} />}
                </span>
              </div>
              <div className="kv kv-wide">
                <span className="kv-label">原因</span>
                <span className="kv-value">{diagnostics.adapter?.reason ?? (diagnostics.adapter?.ok ? '探测通过' : '未返回原因')}</span>
              </div>
            </div>

            <div>
              <p className="kv-label">可访问频道（{diagnostics.channels?.accessible?.length ?? 0}）</p>
              {diagnostics.channels?.accessible && diagnostics.channels.accessible.length > 0 ? (
                <div className="channel-list">
                  {diagnostics.channels.accessible.map((channel, index) => {
                    const addValue = channelAddValue(channel);
                    const normalized = addValue?.replace(/^@/, '').replace(/^https?:\/\/t\.me\//, '').toLowerCase();
                    const already = normalized ? existingKeys.has(normalized) : false;
                    return (
                      <div className="channel-row" key={`${channel.channelKey ?? index}`}>
                        <div className="channel-main">
                          <span className="channel-title">{channelLabel(channel)}</span>
                          <span className="channel-sub mono">
                            {channel.channelKey ?? channel.username ?? '—'}
                          </span>
                        </div>
                        {addValue ? (
                          <Button
                            size="sm"
                            variant={already ? 'plain' : 'secondary'}
                            disabled={already || adding}
                            onClick={() => void submitAddSource(addValue, 'diagnostics')}
                          >
                            {already ? '已添加' : '添加'}
                          </Button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="muted">没有返回可访问频道。</p>
              )}
            </div>

            <div>
              <p className="kv-label">不可访问频道（{diagnostics.channels?.inaccessible?.length ?? 0}）</p>
              {diagnostics.channels?.inaccessible && diagnostics.channels.inaccessible.length > 0 ? (
                <div className="channel-list">
                  {diagnostics.channels.inaccessible.map((channel, index) => (
                    <div className="channel-row" key={`${channel.channelKey ?? index}`}>
                      <div className="channel-main">
                        <span className="channel-title">{channelLabel(channel)}</span>
                        <span className="channel-sub">{channel.reason ?? '无访问权限'}</span>
                      </div>
                      <Pill meta={{ label: '不可访问', tone: 'red' }} dot={false} />
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted">没有不可访问频道。</p>
              )}
            </div>

            {diagnostics.probe != null ? (
              <div>
                <p className="kv-label">探测详情</p>
                <pre className="code-block-pre mono">
                  {typeof diagnostics.probe === 'string'
                    ? diagnostics.probe
                    : JSON.stringify(diagnostics.probe, null, 2)}
                </pre>
              </div>
            ) : null}
          </>
        ) : busy === 'diagnostics' ? (
          <ListSkeleton rows={3} />
        ) : (
          <EmptyState icon="server" title="还没有诊断结果" description="点击「重新诊断」运行一次检查。" />
        )}
      </Sheet>
    </>
  );
}
