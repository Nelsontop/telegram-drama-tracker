import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api, toApiError } from '../../api.ts';
import { formatBytes, formatInterval, formatUptime } from '../../format.ts';
import { useAsyncData, useFlash } from '../../hooks.ts';
import { useSession } from '../../session.ts';
import type { StorageDiagnosis, StorageKind, WebhookEventCategory } from '../../types.ts';
import {
  AsyncSection,
  Button,
  Card,
  Field,
  FlashBar,
  Group,
  InfoTip,
  KeyValue,
  Notice,
  PageHeader,
  Pill,
  Row,
  RowIcon,
  Select,
  TextInput,
  Toggle,
} from '../../components/Ui.tsx';
import {
  SettingsFormProvider,
  parseIntInRange,
  useSettingsForm,
} from './SettingsForm.tsx';
import { QqBotCard } from './QqBotCard.tsx';
import { DevAgentCard } from './DevAgentCard.tsx';
import { SystemAlertsCard } from './SystemAlertsCard.tsx';
import '../../styles/settings.css';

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

const INTERVAL_PRESETS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 900, label: '15 分钟' },
  { value: 1800, label: '30 分钟' },
  { value: 3600, label: '1 小时' },
  { value: 21600, label: '6 小时' },
  { value: 43200, label: '12 小时' },
  { value: 86400, label: '24 小时' },
];

/**
 * Horizontal tab groups for the settings page. A panel mounts on first
 * activation and then stays mounted; only `hidden` toggles, so unsaved form
 * input survives tab switches. The active tab is mirrored to the URL hash
 * (`#settings-<id>`) so a reload keeps the section.
 */
const SETTINGS_TABS = [
  { id: 'account', label: '基础设置' },
  { id: 'downloads', label: '下载与存储' },
  { id: 'alerts', label: '告警' },
  { id: 'qq', label: 'QQ 机器人' },
  { id: 'dev', label: '自动开发' },
  { id: 'system', label: '系统与诊断' },
] as const;

type SettingsTabId = (typeof SETTINGS_TABS)[number]['id'];

const DEFAULT_SETTINGS_TAB: SettingsTabId = 'account';

function settingsTabFromHash(): SettingsTabId {
  if (typeof window === 'undefined') return DEFAULT_SETTINGS_TAB;
  const raw = window.location.hash.replace(/^#/, '').trim();
  if (!raw) return DEFAULT_SETTINGS_TAB;
  const candidate = raw.startsWith('settings-') ? raw.slice('settings-'.length) : raw;
  return SETTINGS_TABS.some((tab) => tab.id === candidate)
    ? (candidate as SettingsTabId)
    : DEFAULT_SETTINGS_TAB;
}

function flag(value?: boolean): string {
  return value === true ? '可用' : value === false ? '不可用' : '—';
}

function DiagnosisBox({ title, diagnosis }: { title: string; diagnosis?: StorageDiagnosis | null }) {
  if (!diagnosis) {
    return <p className="muted">{title}：尚未检查</p>;
  }
  const ok = diagnosis.ok === true;
  return (
    <div className="diagnosis">
      <div className="diagnosis-head">
        <span className="diagnosis-title">{title}</span>
        <Pill meta={{ label: ok ? '可用' : '异常', tone: ok ? 'green' : 'red' }} />
      </div>
      <p className="mono wrap-anywhere diagnosis-path">{diagnosis.path ?? '—'}</p>
      <div className="diagnosis-flags">
        <span>写入 {flag(diagnosis.writable)}</span>
        <span>读取 {flag(diagnosis.readable)}</span>
        <span>目录标识 {diagnosis.identityMatches === false ? '不匹配' : diagnosis.identityMatches ? '匹配' : '—'}</span>
        <span>剩余空间 {formatBytes(diagnosis.freeBytes)}</span>
      </div>
      {diagnosis.reason ? <p className="diagnosis-reason">{diagnosis.reason}</p> : null}
    </div>
  );
}

interface StorageDiagnoses {
  downloads: StorageDiagnosis | null;
  media: StorageDiagnosis | null;
}

/** Mounted on first visit to the system tab; `reloadSignal` re-reads after a save. */
function SystemPanel({
  storage,
  reloadSignal,
}: {
  storage: StorageDiagnoses;
  reloadSignal: number;
}) {
  const diagnostics = useAsyncData(() => api.getDiagnostics(), [reloadSignal]);
  const ready = useAsyncData(() => api.healthReady(), [reloadSignal]);
  const health = useAsyncData(() => api.health(), [reloadSignal]);

  const diag = diagnostics.data;
  const adapterMode =
    typeof diag?.adapter === 'string' ? diag.adapter : (diag?.adapter?.mode ?? '—');
  const sqliteVersion =
    typeof diag?.sqlite === 'string' ? diag.sqlite : (diag?.sqlite?.schemaVersion ?? '—');
  const readyStatus = ready.data?.status;
  const readyLabel =
    readyStatus === 'ready' ? '就绪' : readyStatus === 'degraded' ? '降级' : (readyStatus ?? '—');
  const readyTone = readyStatus === 'ready' ? 'green' : readyStatus === 'degraded' ? 'orange' : 'gray';

  return (
    <Card>
      <div className="card-head">
        <div>
          <h2 className="card-title">诊断</h2>
        </div>
        <Button
          variant="secondary"
          icon="refresh"
          onClick={() => {
            diagnostics.reload();
            ready.reload();
            health.reload();
          }}
        >
          刷新诊断
        </Button>
      </div>
      <AsyncSection loading={diagnostics.loading} error={diagnostics.error} onRetry={diagnostics.reload}>
        {diag ? (
          <>
            <div className="stat-grid stat-grid-four">
              <div className="mini-stat">
                <span className="mini-stat-value">{diag.counts?.dramas ?? '—'}</span>
                <span className="mini-stat-label">剧集</span>
              </div>
              <div className="mini-stat">
                <span className="mini-stat-value">{diag.counts?.sources ?? '—'}</span>
                <span className="mini-stat-label">来源</span>
              </div>
              <div className="mini-stat">
                <span className="mini-stat-value">{diag.counts?.tasks ?? '—'}</span>
                <span className="mini-stat-label">任务</span>
              </div>
              <div className="mini-stat">
                <span className="mini-stat-value">{diag.counts?.mediaFiles ?? '—'}</span>
                <span className="mini-stat-label">媒体文件</span>
              </div>
            </div>
            <div className="kv-grid">
              <KeyValue label="Node" value={diag.versions?.node ?? diag.node ?? '—'} mono />
              <KeyValue label="平台" value={`${diag.platform ?? '—'} / ${diag.arch ?? '—'}`} />
              <KeyValue label="SQLite schema" value={sqliteVersion} mono />
              <KeyValue label="SQLite" value={diag.versions?.sqlite ?? '—'} mono />
              <KeyValue label="Playwright" value={diag.versions?.playwright ?? '—'} mono />
              <KeyValue label="适配器" value={adapterMode} />
            </div>
            <div className="diagnosis-grid">
              <DiagnosisBox title="下载存储" diagnosis={diag.storage?.downloads ?? storage.downloads} />
              <DiagnosisBox title="媒体存储" diagnosis={diag.storage?.media ?? storage.media} />
            </div>
          </>
        ) : null}
      </AsyncSection>

      <div className="diagnosis-grid">
        <div className="diagnosis">
          <div className="diagnosis-head">
            <span className="diagnosis-title">就绪检查</span>
            <AsyncSection loading={ready.loading} error={ready.error} onRetry={ready.reload}>
              <Pill
                meta={{
                  label: readyLabel,
                  tone: readyTone,
                }}
              />
            </AsyncSection>
          </div>
          <div className="diagnosis-flags">
            <span>数据库 {flag(ready.data?.checks?.database)}</span>
            <span>前端构建 {flag(ready.data?.checks?.frontendBuilt)}</span>
            <span>媒体可见 {flag(ready.data?.checks?.mediaVisible)}</span>
          </div>
        </div>
        <div className="diagnosis">
          <div className="diagnosis-head">
            <span className="diagnosis-title">服务</span>
          </div>
          <div className="diagnosis-flags">
            <span>版本 {health.data?.version ?? '—'}</span>
            <span>schema {health.data?.schemaVersion ?? '—'}</span>
            <span>运行 {formatUptime(health.data?.uptimeSeconds)}</span>
          </div>
          {health.error ? <p className="diagnosis-reason">{health.error.message}</p> : null}
        </div>
      </div>
    </Card>
  );
}

const WEBHOOK_EVENT_OPTIONS: ReadonlyArray<{ value: WebhookEventCategory; label: string }> = [
  { value: 'alert', label: '告警' },
  { value: 'incident', label: '故障' },
  { value: 'daily', label: '日报' },
];

/**
 * 通用通知渠道（切片 8）。
 *
 * 只写字段：密钥永远不回显（服务端只回 `webhookSecretSet`），密码框留空 =
 * 保持已有密钥；要撤销签名得点「清除」。保存走页面统一的主保存按钮
 * （`patchFor('base')`），不在这里再开一条写路径。
 */
function WebhookNotifyCard() {
  const { settings, base, setBase } = useSettingsForm();
  const { flash, showFlash } = useFlash();
  const [clearing, setClearing] = useState(false);
  const secretSet = settings.data?.webhookSecretSet === true;

  const toggleEvent = (event: WebhookEventCategory, on: boolean) => {
    if (!base) return;
    setBase({
      webhookEvents: on
        ? [...base.webhookEvents, event]
        : base.webhookEvents.filter((value) => value !== event),
    });
  };

  const clearSecret = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      await api.updateSettings({ clearWebhookSecret: true });
      settings.reload();
      showFlash('success', '已清除签名密钥');
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setClearing(false);
    }
  };

  return (
    <Card>
      <div className="card-head">
        <div>
          <h2 className="card-title">通知</h2>
        </div>
      </div>
      {base ? (
        <div className="form-grid">
          <div className="row row-static">
            <span className="row-main">
              <span className="row-title">推送到 Webhook</span>
            </span>
            <Toggle
              checked={base.webhookEnabled}
              onChange={(checked) => setBase({ webhookEnabled: checked })}
              label="推送到 Webhook"
            />
          </div>

          <Field label="地址">
            <TextInput
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://example.com/hook"
              value={base.webhookUrl}
              onChange={(event) => setBase({ webhookUrl: event.target.value })}
            />
          </Field>

          <Field label="签名密钥">
            <div className="field-inline">
              <TextInput
                type="password"
                autoComplete="new-password"
                value={base.webhookSecret}
                placeholder={secretSet ? '留空保持不变' : '留空表示不签名'}
                onChange={(event) => setBase({ webhookSecret: event.target.value })}
              />
              <Pill
                dot={false}
                meta={{
                  label: secretSet ? '已设置' : '未设置',
                  tone: secretSet ? 'green' : 'gray',
                }}
              />
              {secretSet ? (
                <Button variant="plain" loading={clearing} onClick={() => void clearSecret()}>
                  清除
                </Button>
              ) : null}
            </div>
          </Field>

          <div className="form-grid three">
            {WEBHOOK_EVENT_OPTIONS.map((option) => (
              <div className="row row-static" key={option.value}>
                <span className="row-main">
                  <span className="row-title">{option.label}</span>
                </span>
                <Toggle
                  checked={base.webhookEvents.includes(option.value)}
                  onChange={(checked) => toggleEvent(option.value, checked)}
                  label={`推送${option.label}`}
                />
              </div>
            ))}
          </div>
        </div>
      ) : null}
      <FlashBar flash={flash} />
    </Card>
  );
}

function SettingsPageContent() {
  const { admin, logout } = useSession();
  const { settings, base, setBase, save, error: saveError, setError } = useSettingsForm();
  const [checking, setChecking] = useState<StorageKind | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkResults, setCheckResults] = useState<Partial<Record<StorageKind, StorageDiagnosis>>>({});
  const [loggingOut, setLoggingOut] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [saveEpoch, setSaveEpoch] = useState(0);
  const { flash, showFlash } = useFlash();
  const [tab, setTab] = useState<SettingsTabId>(() => settingsTabFromHash());
  const [visited, setVisited] = useState<ReadonlySet<SettingsTabId>>(
    () => new Set<SettingsTabId>([settingsTabFromHash()]),
  );
  const tabListRef = useRef<HTMLElement | null>(null);

  const revealTab = (next: SettingsTabId) => {
    setVisited((previous) => (previous.has(next) ? previous : new Set(previous).add(next)));
  };

  // Keep the tab in sync with browser back/forward + manual hash edits.
  useEffect(() => {
    const onHashChange = () => {
      const next = settingsTabFromHash();
      setTab(next);
      setVisited((previous) => (previous.has(next) ? previous : new Set(previous).add(next)));
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // On narrow screens the tab bar scrolls horizontally; keep the active tab in
  // view after mount and on every switch (desktop layout is unaffected).
  useEffect(() => {
    const active = tabListRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab]);

  const selectTab = (next: SettingsTabId) => {
    setTab(next);
    revealTab(next);
    const hash = `#settings-${next}`;
    if (window.location.hash !== hash) {
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${window.location.search}${hash}`,
      );
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const offset = event.key === 'ArrowRight' ? 1 : -1;
    const next = SETTINGS_TABS[(index + offset + SETTINGS_TABS.length) % SETTINGS_TABS.length];
    selectTab(next.id);
    document.getElementById(`settings-tab-${next.id}`)?.focus();
  };

  const handleSave = async () => {
    if (!base || flushing) return;
    setFlushing(true);
    try {
      // The pre-refactor page had every panel mounted, so one page save wrote
      // base settings, dev settings and QQ config together.
      const baseMessage = await save('base');
      if (baseMessage) {
        setError(baseMessage);
        return;
      }
      setError(null);
      showFlash('success', '设置已保存');
      setSaveEpoch((value) => value + 1);
      const devMessage = await save('dev');
      if (devMessage) setError(devMessage);
      await save('qq');
    } finally {
      setFlushing(false);
    }
  };

  const handleStorageCheck = async (kind: StorageKind) => {
    if (!base || checking) return;
    setChecking(kind);
    setCheckError(null);
    try {
      const path = (kind === 'downloads' ? base.downloadsDir : base.mediaDir).trim();
      const result = await api.checkStorage(kind, path || undefined);
      setCheckResults((previous) => ({ ...previous, [kind]: result }));
      showFlash('success', `${kind === 'downloads' ? '下载' : '媒体'}目录检查完成`);
    } catch (reason) {
      setCheckError(toApiError(reason).message);
    } finally {
      setChecking(null);
    }
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await logout();
    } finally {
      setLoggingOut(false);
    }
  };

  const storageDiagnoses: StorageDiagnoses = {
    downloads: checkResults.downloads ?? settings.data?.storage?.downloads ?? null,
    media: checkResults.media ?? settings.data?.storage?.media ?? null,
  };

  const schedulerValue = base ? parseIntInRange(base.schedulerIntervalSeconds, 60, 86400) : null;

  return (
    <>
      <PageHeader
        title="设置"
        className="settings-sticky-header"
        actions={
          tab === 'dev' ? undefined : (
            <Button variant="primary" icon="check" loading={flushing} disabled={!base} onClick={() => void handleSave()}>
              保存设置
            </Button>
          )
        }
      />

      <FlashBar flash={flash} />

      {saveError ? (
        <Notice tone="error" title="保存失败">
          {saveError}
        </Notice>
      ) : null}

      <nav className="segmented settings-tabs" role="tablist" aria-label="设置分类" ref={tabListRef}>
        {SETTINGS_TABS.map((item, index) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`settings-tab-${item.id}`}
            data-active={tab === item.id}
            aria-selected={tab === item.id}
            aria-controls={`settings-panel-${item.id}`}
            tabIndex={tab === item.id ? 0 : -1}
            onKeyDown={(event) => handleTabKeyDown(event, index)}
            onClick={() => selectTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      <div
        role="tabpanel"
        id="settings-panel-account"
        aria-labelledby="settings-tab-account"
        className="settings-panel"
        hidden={tab !== 'account'}
      >
      {visited.has('account') ? (
      <>
      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">账号</h2>
          </div>
        </div>
        <Row
          leading={
            <span className="avatar" aria-hidden="true">
              {admin.username.slice(0, 1).toUpperCase()}
            </span>
          }
          title={admin.username}
          subtitle={admin.createdAt ? `创建于 ${new Date(admin.createdAt).toLocaleDateString('zh-CN')}` : '管理员'}
          trailing={
            <Button variant="destructive" size="sm" icon="logout" loading={loggingOut} onClick={() => void handleLogout()}>
              退出登录
            </Button>
          }
        />
      </Card>

      <AsyncSection loading={settings.loading} error={settings.error} onRetry={settings.reload}>
        {base ? (
          <>
            <Card>
              <div className="card-head">
                <div>
                  <h2 className="card-title">常规</h2>
                </div>
              </div>
              <div className="form-grid">
                <Field
                  label="时区"
                  hint={
                    <InfoTip
                      label="时区说明"
                      tip="时区只影响调度展示与计算，接口时间统一为 UTC。"
                    />
                  }
                >
                  <TextInput
                    value={base.timezone}
                    list="settings-timezones"
                    onChange={(event) => setBase({ timezone: event.target.value })}
                  />
                  <datalist id="settings-timezones">
                    {TIMEZONE_PRESETS.map((zone) => (
                      <option key={zone} value={zone} />
                    ))}
                  </datalist>
                </Field>
                <div className="row row-static">
                  <span className="row-main">
                    <span className="row-title">允许局域网访问</span>
                    <span className="row-sub">关闭后仅本机可访问管理界面</span>
                  </span>
                  <Toggle
                    checked={base.allowLanAccess}
                    onChange={(checked) => setBase({ allowLanAccess: checked })}
                    label="允许局域网访问"
                  />
                </div>
              </div>
            </Card>

            <Card>
              <div className="card-head">
                <div>
                  <h2 className="card-title">
                    网络代理
                    <InfoTip
                      label="网络代理说明"
                      tip="服务端无头 Chromium 访问 Telegram 时使用；也可用环境变量 TELEGRAM_PROXY_SERVER 提供。保存后需重新连接 Telegram。"
                    />
                  </h2>
                </div>
              </div>
              <div className="form-grid">
                <div className="row row-static">
                  <span className="row-main">
                    <span className="row-title">启用网络代理</span>
                    <span className="row-sub">直连 web.telegram.org 不通时开启；仅作用于浏览器适配器</span>
                  </span>
                  <Toggle
                    checked={base.networkProxyEnabled}
                    onChange={(checked) => setBase({ networkProxyEnabled: checked })}
                    label="启用网络代理"
                  />
                </div>
                <div className="form-grid two">
                  <Field label="代理地址" hint="IP:端口，例如 127.0.0.1:3067">
                    <TextInput
                      value={base.proxyAddress}
                      disabled={!base.networkProxyEnabled}
                      onChange={(event) => setBase({ proxyAddress: event.target.value })}
                      placeholder="127.0.0.1:3067"
                    />
                  </Field>
                  <Field label="代理协议" hint="Telegram 建议 socks5；部分 HTTP 代理会握手失败">
                    <Select
                      value={base.networkProxyProtocol}
                      disabled={!base.networkProxyEnabled}
                      onChange={(event) =>
                        setBase({
                          networkProxyProtocol: event.target.value === 'http' ? 'http' : 'socks5',
                        })
                      }
                    >
                      <option value="socks5">socks5</option>
                      <option value="http">http</option>
                    </Select>
                  </Field>
                </div>
              </div>
            </Card>
          </>
        ) : null}
      </AsyncSection>
      </>
      ) : null}
      </div>

      <div
        role="tabpanel"
        id="settings-panel-downloads"
        aria-labelledby="settings-tab-downloads"
        className="settings-panel"
        hidden={tab !== 'downloads'}
      >
      {visited.has('downloads') ? (
      <AsyncSection loading={settings.loading} error={settings.error} onRetry={settings.reload}>
        {base ? (
          <>
            <Card>
              <div className="card-head">
                <div>
                  <h2 className="card-title">调度与任务</h2>
                </div>
              </div>
              <div className="form-grid">
                <div className="form-grid two">
                  <Field label="调度间隔" hint={schedulerValue !== null ? `当前：${formatInterval(schedulerValue)}` : '范围 60–86400 秒'}>
                    <Select
                      value={String(schedulerValue ?? '')}
                      onChange={(event) => setBase({ schedulerIntervalSeconds: event.target.value })}
                    >
                      {schedulerValue === null ? <option value="">自定义</option> : null}
                      {INTERVAL_PRESETS.map((preset) => (
                        <option key={preset.value} value={preset.value}>
                          {preset.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="调度间隔（秒）">
                    <TextInput
                      inputMode="numeric"
                      value={base.schedulerIntervalSeconds}
                      onChange={(event) => setBase({ schedulerIntervalSeconds: event.target.value })}
                    />
                  </Field>
                </div>
                <div className="form-grid two">
                  <Field label="最大尝试次数" hint="范围 1–10">
                    <TextInput
                      inputMode="numeric"
                      value={base.maxTaskAttempts}
                      onChange={(event) => setBase({ maxTaskAttempts: event.target.value })}
                    />
                  </Field>
                  <Field label="最小文件体积（MB）" hint="小于该值的资源一律跳过，0 = 不限制">
                    <TextInput
                      inputMode="numeric"
                      value={base.minDownloadSizeMb}
                      onChange={(event) => setBase({ minDownloadSizeMb: event.target.value })}
                    />
                  </Field>
                </div>
                <div className="row row-static">
                  <span className="row-main">
                    <span className="row-title">自动归档</span>
                    <span className="row-sub">下载校验完成后自动发布到媒体目录</span>
                  </span>
                  <Toggle
                    checked={base.autoArchive}
                    onChange={(checked) => setBase({ autoArchive: checked })}
                    label="自动归档"
                  />
                </div>
              </div>
            </Card>

            <Card>
              <div className="card-head">
                <div>
                  <h2 className="card-title">
                    存储目录
                    <InfoTip
                      label="存储目录说明"
                      tone="warning"
                      tip="媒体目录不会被自动创建；不可写时任务会进入等待存储。"
                    />
                  </h2>
                </div>
              </div>
              <div className="form-grid">
                <Field label="下载暂存目录">
                  <div className="field-inline">
                    <TextInput
                      value={base.downloadsDir}
                      autoComplete="off"
                      onChange={(event) => setBase({ downloadsDir: event.target.value })}
                    />
                    <Button
                      variant="secondary"
                      loading={checking === 'downloads'}
                      disabled={checking !== null}
                      onClick={() => void handleStorageCheck('downloads')}
                    >
                      检查
                    </Button>
                  </div>
                </Field>
                <DiagnosisBox title="下载目录" diagnosis={storageDiagnoses.downloads} />
                <Field label="媒体库目录">
                  <div className="field-inline">
                    <TextInput
                      value={base.mediaDir}
                      autoComplete="off"
                      onChange={(event) => setBase({ mediaDir: event.target.value })}
                    />
                    <Button
                      variant="secondary"
                      loading={checking === 'media'}
                      disabled={checking !== null}
                      onClick={() => void handleStorageCheck('media')}
                    >
                      检查
                    </Button>
                  </div>
                </Field>
                <DiagnosisBox title="媒体目录" diagnosis={storageDiagnoses.media} />
                {checkError ? <Notice tone="error">{checkError}</Notice> : null}
              </div>
            </Card>
          </>
        ) : null}
      </AsyncSection>
      ) : null}
      </div>

      <div
        role="tabpanel"
        id="settings-panel-alerts"
        aria-labelledby="settings-tab-alerts"
        className="settings-panel"
        hidden={tab !== 'alerts'}
      >
        {visited.has('alerts') ? (
          <>
            <WebhookNotifyCard />
            <SystemAlertsCard />
          </>
        ) : null}
      </div>

      <div
        role="tabpanel"
        id="settings-panel-qq"
        aria-labelledby="settings-tab-qq"
        className="settings-panel"
        hidden={tab !== 'qq'}
      >
        {visited.has('qq') ? <QqBotCard /> : null}
      </div>

      <div
        role="tabpanel"
        id="settings-panel-dev"
        aria-labelledby="settings-tab-dev"
        className="settings-panel"
        hidden={tab !== 'dev'}
      >
        {visited.has('dev') ? <DevAgentCard /> : null}
      </div>

      <Group header="管理" className="mobile-only">
        <Row href="/sources" leading={<RowIcon name="sources" tone="blue" />} title="来源管理" subtitle="Telegram 授权与频道" />
        <Row href="/inventory" leading={<RowIcon name="inventory" tone="green" />} title="媒体库" />
        <Row href="/backup" leading={<RowIcon name="backup" tone="orange" />} title="备份与恢复" subtitle="一致性快照" />
      </Group>

      <div
        role="tabpanel"
        id="settings-panel-system"
        aria-labelledby="settings-tab-system"
        className="settings-panel"
        hidden={tab !== 'system'}
      >
      {visited.has('system') ? (
        <SystemPanel storage={storageDiagnoses} reloadSignal={saveEpoch} />
      ) : null}
      </div>
    </>
  );
}

export function SettingsPage() {
  return (
    <SettingsFormProvider>
      <SettingsPageContent />
    </SettingsFormProvider>
  );
}
