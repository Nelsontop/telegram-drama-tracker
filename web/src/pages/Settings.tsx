import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api, toApiError } from '../api.ts';
import { formatBytes, formatInterval, formatRelative, formatUptime, qualityOptionLabel } from '../format.ts';
import { useAsyncData, useFlash } from '../hooks.ts';
import { useSession } from '../session.ts';
import type { Tone } from '../labels.ts';
import type {
  AppSettings,
  DevBriefDTO,
  DevJobDTO,
  DevJobDetailResponse,
  QqLlmTestResponse,
  QqReplyDTO,
  QqStatusResponse,
  SettingsPatch,
  StorageDiagnosis,
  StorageKind,
} from '../types.ts';
import { Icon } from '../components/Icons.tsx';
import {
  AsyncSection,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Field,
  FlashBar,
  Group,
  InfoTip,
  KeyValue,
  ListSkeleton,
  Notice,
  PageHeader,
  Pill,
  Row,
  RowIcon,
  Select,
  Sheet,
  TextArea,
  TextInput,
  Toggle,
} from '../components/Ui.tsx';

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
 * Horizontal tab groups for the settings page. Every panel stays mounted; only
 * `hidden` toggles, so unsaved form input survives tab switches. The active tab
 * is mirrored to the URL hash (`#settings-<id>`) so a reload keeps the section.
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

interface SettingsFormState {
  timezone: string;
  downloadsDir: string;
  mediaDir: string;
  schedulerIntervalSeconds: string;
  maxTaskAttempts: string;
  workerConcurrency: string;
  minDownloadSizeMb: string;
  autoArchive: boolean;
  allowLanAccess: boolean;
  networkProxyEnabled: boolean;
  proxyAddress: string;
  networkProxyProtocol: 'socks5' | 'http';
}

function formFrom(settings: AppSettings): SettingsFormState {
  const host = (settings.networkProxyHost ?? '').trim();
  const port = settings.networkProxyPort ?? null;
  return {
    timezone: settings.timezone ?? 'Asia/Shanghai',
    downloadsDir: settings.downloadsDir ?? '',
    mediaDir: settings.mediaDir ?? '',
    schedulerIntervalSeconds: String(settings.schedulerIntervalSeconds ?? 3600),
    maxTaskAttempts: String(settings.maxTaskAttempts ?? 3),
    workerConcurrency: String(settings.workerConcurrency ?? 1),
    minDownloadSizeMb: String(settings.minDownloadSizeMb ?? 500),
    autoArchive: Boolean(settings.autoArchive),
    allowLanAccess: Boolean(settings.allowLanAccess),
    networkProxyEnabled: Boolean(settings.networkProxyEnabled),
    proxyAddress: host && port ? `${host}:${port}` : '',
    networkProxyProtocol: settings.networkProxyProtocol === 'http' ? 'http' : 'socks5',
  };
}

/** Accepts "IP:port", "host:port" and tolerates a scheme prefix. */
function parseProxyAddress(text: string): { host: string; port: number } | null {
  const raw = text.trim().replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '');
  if (!raw) return null;
  const separator = raw.lastIndexOf(':');
  if (separator <= 0) return null;
  const host = raw.slice(0, separator).trim();
  const portText = raw.slice(separator + 1).trim();
  if (!host || !/^[A-Za-z0-9.\-:[\]]+$/.test(host) || host.includes('/')) return null;
  if (!/^\d{1,5}$/.test(portText)) return null;
  const port = Number.parseInt(portText, 10);
  if (port < 1 || port > 65535) return null;
  return { host, port };
}

function parseIntInRange(text: string, min: number, max: number): number | null {
  const value = Number.parseInt(text.trim(), 10);
  if (!Number.isFinite(value) || value < min || value > max) return null;
  return value;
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

/* ------------------------------------------------------------------ */
/* QQ bot card                                                        */
/* ------------------------------------------------------------------ */

const QQ_QUALITY_OPTIONS = ['2160p', '1080p', '720p', '480p'] as const;

const QQ_STATE_META: Record<string, { label: string; tone: Tone }> = {
  disabled: { label: '未启用', tone: 'gray' },
  connecting: { label: '连接中', tone: 'blue' },
  connected: { label: '已连接', tone: 'green' },
  error: { label: '异常', tone: 'red' },
};

function qqStateMeta(state?: string | null): { label: string; tone: Tone } {
  if (state && QQ_STATE_META[state]) return QQ_STATE_META[state];
  return { label: state ?? '未知', tone: 'gray' };
}

const QQ_COMMAND_STATES: Record<string, string> = {
  received: '已收到',
  parsing: '解析中',
  resolving: '匹配中',
  matching: '匹配中',
  binding: '绑定中',
  queued: '已建任务',
  running: '执行中',
  downloading: '下载中',
  completed: '已完成',
  done: '已完成',
  failed: '失败',
  ignored: '已忽略',
  rejected: '已拒绝',
  rate_limited: '已限流',
  unsupported: '不支持',
};

function qqCommandStateLabel(state?: string | null): string {
  if (!state) return '未知';
  return QQ_COMMAND_STATES[state] ?? state;
}

function qqCommandStateTone(state?: string | null): Tone {
  if (state === 'completed' || state === 'done') return 'green';
  if (state === 'failed' || state === 'rejected') return 'red';
  if (state === 'ignored' || state === 'rate_limited' || state === 'unsupported') return 'orange';
  if (
    state === 'received' ||
    state === 'parsing' ||
    state === 'resolving' ||
    state === 'matching' ||
    state === 'binding' ||
    state === 'queued' ||
    state === 'running' ||
    state === 'downloading'
  ) {
    return 'blue';
  }
  return 'gray';
}

/* Natural-language intent analysis (docs/implementation/qq-llm-intent.md §7). */

const QQ_LLM_DEFAULT_BASE_URL = 'https://api.deepseek.com/v1';
const QQ_LLM_DEFAULT_MODEL = 'deepseek-chat';
const QQ_LLM_DEFAULT_TIMEOUT_MS = 6000;

const QQ_INTENT_KINDS: Record<string, string> = {
  watch: '追剧',
  status: '查进度',
  choose: '选择候选',
  help: '帮助',
  unsupported: '暂不支持',
  reject: '拒绝',
  unknown: '无法识别',
};

function qqIntentKindLabel(kind?: string | null): string {
  if (!kind) return '—';
  return QQ_INTENT_KINDS[kind] ?? kind;
}

const QQ_INTENT_SOURCES: Record<string, { label: string; tone: Tone }> = {
  llm: { label: 'LLM', tone: 'purple' },
  rules: { label: '规则', tone: 'blue' },
  fallback: { label: '回退', tone: 'orange' },
};

function qqIntentSourceMeta(source?: string | null): { label: string; tone: Tone } | null {
  if (!source) return null;
  return QQ_INTENT_SOURCES[source] ?? { label: source, tone: 'gray' };
}

/** Audit reason is truncated in the log and never rendered in full. */
function qqIntentReason(intent?: Record<string, unknown> | null): string | null {
  const reason = intent?.reason;
  if (typeof reason !== 'string') return null;
  const text = reason.trim();
  if (!text) return null;
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

interface QqFormState {
  enabled: boolean;
  appId: string;
  appSecret: string;
  allowlistText: string;
  defaultSourceId: string;
  defaultQuality: string;
  notifyEnabled: boolean;
  rateLimitPerUserPerMinute: string;
  rateLimitPerGroupPerMinute: string;
  llmEnabled: boolean;
  llmBaseUrl: string;
  llmModel: string;
  llmTimeoutMs: string;
  llmApiKey: string;
  clearLlmApiKey: boolean;
}

function qqFormFrom(data: QqStatusResponse): QqFormState {
  const { status, config } = data;
  return {
    enabled: Boolean(status.enabled),
    // Only masked values come back from the API; both credential inputs start empty.
    appId: '',
    appSecret: '',
    allowlistText: config.allowlist.join('\n'),
    defaultSourceId: config.defaultSourceId != null ? String(config.defaultSourceId) : '',
    defaultQuality: config.defaultQuality || '2160p',
    notifyEnabled: Boolean(config.notifyEnabled),
    rateLimitPerUserPerMinute: String(config.rateLimitPerUserPerMinute ?? 5),
    rateLimitPerGroupPerMinute: String(config.rateLimitPerGroupPerMinute ?? 20),
    llmEnabled: Boolean(config.llmEnabled),
    llmBaseUrl: config.llmBaseUrl || QQ_LLM_DEFAULT_BASE_URL,
    llmModel: config.llmModel || QQ_LLM_DEFAULT_MODEL,
    llmTimeoutMs: String(config.llmTimeoutMs ?? QQ_LLM_DEFAULT_TIMEOUT_MS),
    llmApiKey: '',
    clearLlmApiKey: false,
  };
}

function splitAllowlist(text: string): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const value = raw.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    lines.push(value);
  }
  return lines;
}

/**
 * Bridge so the page-level "保存设置" button also persists the QQ form.
 * QqBotCard registers its save handler on every render, before any
 * loading/error return, so the bridge stays valid while QQ data is pending.
 */
let qqConfigSaver: (() => Promise<void>) | null = null;

function QqBotCard() {
  const qq = useAsyncData(() => api.getQqStatus(), []);
  const sources = useAsyncData(() => api.listSources(), []);
  const qqGroups = useAsyncData(() => api.getQqGroups(), []);
  const [form, setForm] = useState<QqFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'error' | 'info'; text: string } | null>(
    null,
  );
  const [testGroupOpenId, setTestGroupOpenId] = useState('');
  const [testText, setTestText] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [llmTestText, setLlmTestText] = useState('我想追《庆余年》');
  const [llmTesting, setLlmTesting] = useState(false);
  const [llmTestResult, setLlmTestResult] = useState<QqLlmTestResponse | null>(null);
  const [llmTestError, setLlmTestError] = useState<string | null>(null);
  const [logOpen, setLogOpen] = useState(false);

  useEffect(() => {
    if (!qq.data) {
      setForm(null);
      return;
    }
    setForm(qqFormFrom(qq.data));
  }, [qq.data]);

  const discoveredGroups = useMemo(
    () => qqGroups.data ?? qq.data?.groups ?? [],
    [qqGroups.data, qq.data],
  );

  useEffect(() => {
    if (testGroupOpenId) return;
    const first = discoveredGroups[0];
    if (first) setTestGroupOpenId(first.groupOpenId);
  }, [discoveredGroups, testGroupOpenId]);

  const allowlistLines = useMemo(
    () => (form ? splitAllowlist(form.allowlistText) : []),
    [form],
  );

  const addGroupToAllowlist = (groupOpenId: string) => {
    if (!form) return;
    const lines = splitAllowlist(form.allowlistText);
    if (lines.includes(groupOpenId)) {
      setNotice({ tone: 'info', text: '该群已在白名单中' });
      return;
    }
    setForm({ ...form, allowlistText: [...lines, groupOpenId].join('\n') });
    setNotice({ tone: 'info', text: '已加入编辑中的白名单，点右上角「保存设置」后生效' });
  };

  const handleSave = async () => {
    if (!form || saving) return;
    const userLimit = parseIntInRange(form.rateLimitPerUserPerMinute, 1, 1000);
    if (userLimit === null) {
      setNotice({ tone: 'error', text: '单用户限流需为 1–1000 的整数' });
      return;
    }
    const groupLimit = parseIntInRange(form.rateLimitPerGroupPerMinute, 1, 1000);
    if (groupLimit === null) {
      setNotice({ tone: 'error', text: '单群限流需为 1–1000 的整数' });
      return;
    }
    const llmTimeoutMs = parseIntInRange(form.llmTimeoutMs, 1000, 15000);
    if (llmTimeoutMs === null) {
      setNotice({ tone: 'error', text: 'LLM 超时需为 1000–15000 毫秒的整数' });
      return;
    }
    const llmBaseUrl = form.llmBaseUrl.trim().replace(/\/+$/, '');
    if (!llmBaseUrl) {
      setNotice({ tone: 'error', text: '请填写 LLM 接口地址，例如 https://api.deepseek.com/v1' });
      return;
    }
    if (!/^https?:\/\/[^\s]+$/i.test(llmBaseUrl)) {
      setNotice({ tone: 'error', text: 'LLM 接口地址需为 http/https URL' });
      return;
    }
    const llmModel = form.llmModel.trim();
    if (!llmModel) {
      setNotice({ tone: 'error', text: '请填写 LLM 模型名称，例如 deepseek-chat' });
      return;
    }
    if (form.clearLlmApiKey && form.llmApiKey.trim()) {
      setNotice({ tone: 'error', text: '填写新 API Key 与「清除已保存的 API Key」不能同时提交' });
      return;
    }
    const sourceId = form.defaultSourceId ? Number.parseInt(form.defaultSourceId, 10) : null;
    const payload = {
      enabled: form.enabled,
      allowlist: splitAllowlist(form.allowlistText),
      defaultSourceId: Number.isFinite(sourceId) ? sourceId : null,
      defaultQuality: form.defaultQuality,
      notifyEnabled: form.notifyEnabled,
      rateLimitPerUserPerMinute: userLimit,
      rateLimitPerGroupPerMinute: groupLimit,
      llmEnabled: form.llmEnabled,
      llmBaseUrl,
      llmModel,
      llmTimeoutMs,
      ...(form.appId.trim() ? { appId: form.appId.trim() } : {}),
      ...(form.appSecret.trim() ? { appSecret: form.appSecret.trim() } : {}),
      // An empty key means "keep the stored cipher"; clearing is an explicit flag.
      ...(form.llmApiKey.trim() ? { llmApiKey: form.llmApiKey.trim() } : {}),
      ...(form.clearLlmApiKey ? { clearLlmApiKey: true } : {}),
    };
    setSaving(true);
    setNotice(null);
    try {
      await api.updateQqConfig(payload);
      setForm((previous) =>
        previous
          ? { ...previous, appId: '', appSecret: '', llmApiKey: '', clearLlmApiKey: false }
          : previous,
      );
      setNotice({ tone: 'success', text: 'QQ 机器人配置已保存' });
      qq.reload();
      qqGroups.reload();
    } catch (reason) {
      setNotice({ tone: 'error', text: toApiError(reason).message });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (testing) return;
    const groupOpenId = testGroupOpenId.trim();
    if (!groupOpenId) {
      setTestResult({ ok: false, text: '请先填写或选择 group_openid' });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const result = await api.sendQqTest({
        groupOpenId,
        ...(testText.trim() ? { text: testText.trim() } : {}),
      });
      setTestResult(
        result.ok
          ? {
              ok: true,
              text: `测试消息已发送${result.messageId ? `，messageId：${result.messageId}` : ''}`,
            }
          : { ok: false, text: `发送失败：${result.error ?? '服务端未返回原因'}` },
      );
    } catch (reason) {
      setTestResult({ ok: false, text: `发送失败：${toApiError(reason).message}` });
    } finally {
      setTesting(false);
    }
  };




  const handleLlmTest = async () => {
    if (llmTesting) return;
    const text = llmTestText.trim();
    if (!text) {
      setLlmTestError('请先输入一句自然语言指令');
      return;
    }
    setLlmTesting(true);
    setLlmTestResult(null);
    setLlmTestError(null);
    try {
      const result = await api.testQqLlmIntent({ text });
      setLlmTestResult(result);
    } catch (reason) {
      setLlmTestError(toApiError(reason).message);
    } finally {
      setLlmTesting(false);
    }
  };

  qqConfigSaver = handleSave;

  if (qq.loading) {
    return (
      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">QQ 群机器人</h2>
          </div>
        </div>
        <ListSkeleton rows={3} />
      </Card>
    );
  }

  if (qq.error || !qq.data || !form) {
    return (
      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">QQ 群机器人</h2>
          </div>
          <Pill meta={{ label: '不可用', tone: 'gray' }} />
        </div>
        {qq.error ? (
          <Notice tone="warning" title="QQ 机器人接口尚未就绪">
            {qq.error.message}
          </Notice>
        ) : (
          <Notice tone="warning" title="QQ 机器人状态为空">
            服务端未返回可用的 QQ 机器人状态。
          </Notice>
        )}
        <div className="card-foot">
          <span className="muted mono">GET /api/qq/status</span>
          <Button variant="secondary" icon="refresh" onClick={qq.reload}>
            重新检查
          </Button>
        </div>
      </Card>
    );
  }

  const status = qq.data.status;
  const config = qq.data.config;
  const modules = qq.data.modules;
  const stateMeta = qqStateMeta(status.state);
  const sourceList = sources.data ?? [];
  const selectedSourceKnown =
    !form.defaultSourceId ||
    sourceList.some((source) => String(source.id) === form.defaultSourceId);
  const llmKeyWarning =
    form.llmEnabled && !config.llmApiKeyConfigured && !form.llmApiKey.trim();
  const llmIntent = llmTestResult?.intent;
  const llmSourceMeta = qqIntentSourceMeta(llmIntent?.source);
  const llmTarget = llmIntent?.dramaTitle
    ? llmIntent.dramaTitle
    : typeof llmIntent?.choiceIndex === 'number'
      ? `第 ${llmIntent.choiceIndex} 个`
      : '—';
  return (
    <Card>
      <div className="card-head">
        <div>
          <h2 className="card-title">QQ 群机器人</h2>
        </div>
        <Pill meta={stateMeta} />
      </div>

      {notice ? (
        <Notice tone={notice.tone} onDismiss={() => setNotice(null)}>
          {notice.text}
        </Notice>
      ) : null}

      {status.lastError ? (
        <Notice tone="warning" title="最近连接错误">
          {status.lastError}
        </Notice>
      ) : null}

      <div className="qq-status-line">
        <span>provider：{status.provider || '—'}</span>
        <span className="mono">
          AppID：{status.appIdMasked || config.appIdMasked || '未配置'}
        </span>
        <span>{status.lastEventAt ? `最近事件 ${formatRelative(status.lastEventAt)}` : '暂无事件'}</span>
        {status.connectedAt ? <span>连接于 {formatRelative(status.connectedAt)}</span> : null}
        {modules ? (
          <span>
            模块：指令处理 {modules.workflow ? '✓' : '—'} · 进度通知{' '}
            {modules.progress ? '✓' : '—'}
          </span>
        ) : null}
        {!status.enabled ? <span className="qq-status-warn">机器人当前未启用</span> : null}
      </div>

      <div className="form-grid">
        <div className="row row-static">
          <span className="row-main">
            <span className="row-title">启用 QQ 群机器人</span>
          </span>
          <Toggle
            checked={form.enabled}
            onChange={(enabled) => setForm({ ...form, enabled })}
            label="启用 QQ 群机器人"
          />
        </div>

        <div className="form-grid two">
          <Field label="AppID">
            <TextInput
              value={form.appId}
              autoComplete="off"
              placeholder={config.appIdMasked ? `已保存 ${config.appIdMasked}，留空不改` : '请输入 AppID'}
              onChange={(event) => setForm({ ...form, appId: event.target.value })}
            />
          </Field>
          <Field label="AppSecret">
            <TextInput
              type="password"
              value={form.appSecret}
              autoComplete="new-password"
              placeholder="已保存，留空表示不修改"
              onChange={(event) => setForm({ ...form, appSecret: event.target.value })}
            />
          </Field>
        </div>

        <div className="form-grid two">
          <Field label="默认来源频道">
            <Select
              value={form.defaultSourceId}
              onChange={(event) => setForm({ ...form, defaultSourceId: event.target.value })}
            >
              <option value="">不指定（自动匹配）</option>
              {!selectedSourceKnown ? (
                <option value={form.defaultSourceId}>{`来源 #${form.defaultSourceId}（不在当前列表）`}</option>
              ) : null}
              {sourceList.map((source) => (
                <option key={source.id} value={source.id}>
                  {source.title}
                  {source.username ? ` · @${source.username.replace(/^@/, '')}` : ''}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="默认画质"
            hint={
              <InfoTip label="画质回退说明" tip="4K 无候选时回退到实际可用最高画质。" />
            }
          >
            <Select
              value={form.defaultQuality}
              onChange={(event) => setForm({ ...form, defaultQuality: event.target.value })}
            >
              {QQ_QUALITY_OPTIONS.map((quality) => (
                <option key={quality} value={quality}>
                  {qualityOptionLabel(quality)}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Field
          label="群白名单"
          hint={
            <InfoTip
              label="群白名单格式"
              tip="每行一个 group_openid，例如 1A2B3C4D；留空表示任意群可用。"
            />
          }
        >
          <TextArea
            value={form.allowlistText}
            rows={4}
            placeholder={'group_openid（每行一个）'}
            onChange={(event) => setForm({ ...form, allowlistText: event.target.value })}
          />
        </Field>

        <div className="qq-group-block">
          <p className="field-label">已发现的群（{discoveredGroups.length}）</p>
          {qqGroups.error ? (
            <p className="muted">群列表加载失败：{qqGroups.error.message}</p>
          ) : null}
          {discoveredGroups.length > 0 ? (
            <div className="channel-list">
              {discoveredGroups.map((group) => {
                const inAllowlist = allowlistLines.includes(group.groupOpenId);
                const allowed = Boolean(group.allowed) || inAllowlist;
                return (
                  <div className="channel-row" key={group.groupOpenId}>
                    <div className="channel-main">
                      <span className="channel-title">{group.title || '未命名群'}</span>
                      <span className="channel-sub mono">{group.groupOpenId}</span>
                      <span className="channel-sub">
                        {group.lastSeenAt ? `最近活跃 ${formatRelative(group.lastSeenAt)}` : '暂无活跃记录'}
                      </span>
                    </div>
                    {allowed ? (
                      <Pill meta={{ label: '已加入白名单', tone: 'green' }} dot={false} />
                    ) : (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => addGroupToAllowlist(group.groupOpenId)}
                      >
                        加入白名单
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="muted">
              把机器人拉进群并 @ 一次后会显示 group_openid。
            </p>
          )}
        </div>

        <div className="row row-static">
          <span className="row-main">
            <span className="row-title">
              入库/失败通知
              <InfoTip
                label="群通知与主动消息配额"
                tip="下载完成或失败时在群内发送通知。主动消息受平台配额限制，无权限或超限时平台返回 40034105。"
              />
            </span>
          </span>
          <Toggle
            checked={form.notifyEnabled}
            onChange={(notifyEnabled) => setForm({ ...form, notifyEnabled })}
            label="入库/失败通知"
          />
        </div>

        <div className="form-grid two">
          <Field label="单用户限流（条/分钟）">
            <TextInput
              inputMode="numeric"
              value={form.rateLimitPerUserPerMinute}
              onChange={(event) =>
                setForm({ ...form, rateLimitPerUserPerMinute: event.target.value })
              }
            />
          </Field>
          <Field label="单群限流（条/分钟）">
            <TextInput
              inputMode="numeric"
              value={form.rateLimitPerGroupPerMinute}
              onChange={(event) =>
                setForm({ ...form, rateLimitPerGroupPerMinute: event.target.value })
              }
            />
          </Field>
        </div>

        <div className="qq-section">
          <p className="qq-section-title">
            自然语言指令（LLM）
            <InfoTip
              label="自然语言指令说明"
              tip="群里 @机器人 的文本先由 LLM 判定意图，只放行追剧相关操作；关闭或调用失败时回退到关键词规则。"
            />
          </p>
          {llmKeyWarning ? (
            <Notice tone="warning" title="尚未配置 API Key">
              启用前请先填写并保存 API Key。
            </Notice>
          ) : null}
          <div className="row row-static">
            <span className="row-main">
              <span className="row-title">启用自然语言指令分析</span>
            </span>
            <Toggle
              checked={form.llmEnabled}
              onChange={(llmEnabled) => setForm({ ...form, llmEnabled })}
              label="启用自然语言指令分析"
            />
          </div>
          <div className="form-grid two">
            <Field label="接口地址">
              <TextInput
                value={form.llmBaseUrl}
                inputMode="url"
                autoComplete="off"
                placeholder="https://api.deepseek.com/v1"
                onChange={(event) => setForm({ ...form, llmBaseUrl: event.target.value })}
              />
            </Field>
            <Field label="模型">
              <TextInput
                value={form.llmModel}
                autoComplete="off"
                placeholder="deepseek-chat"
                onChange={(event) => setForm({ ...form, llmModel: event.target.value })}
              />
            </Field>
          </div>
          <div className="form-grid two">
            <Field label="API Key">
              <TextInput
                type="password"
                value={form.llmApiKey}
                autoComplete="new-password"
                disabled={form.clearLlmApiKey}
                placeholder={
                  config.llmApiKeyMasked
                    ? `已保存 ${config.llmApiKeyMasked}，留空不改`
                    : config.llmApiKeyConfigured
                      ? '已保存，留空不改'
                      : 'sk-…'
                }
                onChange={(event) =>
                  setForm({
                    ...form,
                    llmApiKey: event.target.value,
                    clearLlmApiKey: event.target.value ? false : form.clearLlmApiKey,
                  })
                }
              />
            </Field>
            <Field
              label="超时（毫秒）"
              hint={
                <InfoTip
                  label="超时说明"
                  tip="范围 1000–15000；超时后回退规则解析。"
                />
              }
            >
              <TextInput
                inputMode="numeric"
                value={form.llmTimeoutMs}
                onChange={(event) => setForm({ ...form, llmTimeoutMs: event.target.value })}
              />
            </Field>
          </div>
          <label className="qq-check">
            <input
              type="checkbox"
              checked={form.clearLlmApiKey}
              onChange={(event) =>
                setForm({
                  ...form,
                  clearLlmApiKey: event.target.checked,
                  ...(event.target.checked ? { llmApiKey: '' } : {}),
                })
              }
            />
            <span>清除已保存的 API Key（保存后生效）</span>
          </label>

          <div className="qq-section">
            <p className="qq-section-title">
              测试解析
              <InfoTip
                label="测试解析说明"
                tip="只做意图分析，不会建剧、不会下载，也不会写入指令记录。"
              />
            </p>
            <div className="form-grid two">
              <Field label="测试文本">
                <TextInput
                  value={llmTestText}
                  autoComplete="off"
                  placeholder="我想追《庆余年》"
                  onChange={(event) => setLlmTestText(event.target.value)}
                />
              </Field>
            </div>
            <div className="qq-test-actions">
              <Button
                variant="secondary"
                icon="sparkle"
                loading={llmTesting}
                disabled={!llmTestText.trim() || llmTesting}
                onClick={() => void handleLlmTest()}
              >
                测试解析
              </Button>
              {!config.llmApiKeyConfigured ? (
                <span className="muted">尚未配置 API Key，测试会返回 409。</span>
              ) : null}
            </div>
            {llmTestError ? (
              <Notice tone="error" title="测试解析失败">
                {llmTestError}
              </Notice>
            ) : null}
            {llmTestResult ? (
              llmTestResult.ok ? (
                <p className="qq-llm-result">
                  意图 {qqIntentKindLabel(llmIntent?.kind)} · {llmTarget} · 来源{' '}
                  {llmSourceMeta ? llmSourceMeta.label : '—'} · 耗时{' '}
                  {typeof llmIntent?.latencyMs === 'number' ? `${llmIntent.latencyMs} ms` : '—'}
                </p>
              ) : (
                <p className="qq-llm-result qq-llm-result-error">
                  解析失败（来源 {llmSourceMeta ? llmSourceMeta.label : '—'}）：
                  {llmIntent?.error ?? '未知原因'}
                </p>
              )
            ) : null}
          </div>
        </div>

        <div className="qq-section">
          <p className="qq-section-title">发送测试消息</p>
          <div className="form-grid two">
            <Field label="群 group_openid">
              <TextInput
                value={testGroupOpenId}
                list="qq-known-groups"
                autoComplete="off"
                placeholder="group_openid"
                onChange={(event) => setTestGroupOpenId(event.target.value)}
              />
              <datalist id="qq-known-groups">
                {discoveredGroups.map((group) => (
                  <option key={group.groupOpenId} value={group.groupOpenId}>
                    {group.title || group.groupOpenId}
                  </option>
                ))}
              </datalist>
            </Field>
            <Field label="消息内容">
              <TextInput
                value={testText}
                placeholder="追剧机器人测试消息"
                onChange={(event) => setTestText(event.target.value)}
              />
            </Field>
          </div>
          <div className="qq-test-actions">
            <Button
              variant="secondary"
              icon="sources"
              loading={testing}
              disabled={!testGroupOpenId.trim() || testing}
              onClick={() => void handleTest()}
            >
              发送测试消息
            </Button>
            {status.state !== 'connected' ? (
              <span className="muted">连接状态不是「已连接」，测试消息可能失败。</span>
            ) : null}
          </div>
          {testResult ? (
            <Notice tone={testResult.ok ? 'success' : 'error'}>{testResult.text}</Notice>
          ) : null}
        </div>

        <div className="qq-log">
          <button
            type="button"
            className="qq-log-toggle"
            aria-expanded={logOpen}
            onClick={() => setLogOpen((open) => !open)}
          >
            <span className="qq-section-title">最近指令日志</span>
            <Icon name={logOpen ? 'chevronUp' : 'chevronDown'} size={16} />
          </button>
          {logOpen ? <QqCommandLog /> : null}
        </div>
      </div>

      <div className="card-foot">
        <span className="muted">
          AppSecret 仅在提交时传输一次。
        </span>
        <div className="card-head-actions">
          <Button
            variant="secondary"
            icon="refresh"
            onClick={() => {
              qq.reload();
              qqGroups.reload();
            }}
          >
            刷新状态
          </Button>
        </div>
      </div>
    </Card>
  );
}

function QqCommandLog() {
  const messages = useAsyncData(() => api.getQqMessages(50), []);
  const [expanded, setExpanded] = useState<string | null>(null);

  const replyMap = useMemo(() => {
    const map = new Map<string, QqReplyDTO[]>();
    for (const reply of messages.data?.replies ?? []) {
      if (reply.commandId == null) continue;
      const key = String(reply.commandId);
      const list = map.get(key) ?? [];
      list.push(reply);
      map.set(key, list);
    }
    return map;
  }, [messages.data]);

  if (messages.loading) {
    return <ListSkeleton rows={3} />;
  }

  if (messages.error) {
    return (
      <div className="qq-log-error">
        <Notice tone="warning" title="指令日志暂不可用">
          {messages.error.message}
        </Notice>
        <Button size="sm" variant="secondary" icon="refresh" onClick={messages.reload}>
          重试
        </Button>
      </div>
    );
  }

  const commands = (messages.data?.commands ?? []).slice(0, 10);
  if (commands.length === 0) {
    return (
      <EmptyState
        icon="sources"
        title="还没有 QQ 指令"
        description="群里 @机器人 发指令后会显示记录。"
      />
    );
  }

  return (
    <div className="qq-command-list">
      {commands.map((command, index) => {
        const numericKey = command.id ?? command.commandId;
        const key = numericKey !== undefined ? String(numericKey) : `cmd-${index}`;
        const replies =
          command.replies && command.replies.length > 0
            ? command.replies
            : (replyMap.get(key) ?? []);
        const open = expanded === key;
        const intent = command.intent ?? null;
        const intentSource =
          command.intentSource ??
          (intent && typeof intent.source === 'string' ? intent.source : null);
        const intentSourceMeta = qqIntentSourceMeta(intentSource);
        const intentKind =
          intent && typeof intent.kind === 'string' ? qqIntentKindLabel(intent.kind) : null;
        const intentReason = qqIntentReason(intent);
        return (
          <div className="qq-command" key={key}>
            <div className="qq-command-head">
              <span className="qq-command-time">{formatRelative(command.createdAt)}</span>
              <span className="qq-command-badges">
                {intentSourceMeta ? (
                  <Pill
                    meta={{ label: intentSourceMeta.label, tone: intentSourceMeta.tone }}
                    dot={false}
                  />
                ) : null}
                <Pill
                  meta={{
                    label: qqCommandStateLabel(command.state),
                    tone: qqCommandStateTone(command.state),
                  }}
                  dot={false}
                />
              </span>
            </div>
            <p className="qq-command-text">{command.rawText || '（无指令文本）'}</p>
            <div className="qq-command-meta">
              <span>群 {command.groupName || command.groupOpenId || '未知'}</span>
              <span>成员 {command.memberName || command.memberOpenId || '未知'}</span>
              {intentKind ? <span>意图 {intentKind}</span> : null}
              {command.result ? (
                <span className="qq-command-result">结果：{command.result}</span>
              ) : null}
            </div>
            {intentReason ? <p className="qq-intent-reason">理由：{intentReason}</p> : null}
            {replies.length > 0 ? (
              <>
                <button
                  type="button"
                  className="qq-replies-toggle"
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? null : key)}
                >
                  <Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} />
                  回复（{replies.length}）
                </button>
                {open ? (
                  <div className="qq-replies">
                    {replies.map((reply, replyIndex) => (
                      <div className="qq-reply" key={reply.id ?? `${key}-${replyIndex}`}>
                        <div className="qq-reply-meta">
                          <span>
                            {reply.kind === 'active'
                              ? '主动消息'
                              : reply.kind === 'passive'
                                ? '被动回复'
                                : (reply.kind ?? '回复')}
                          </span>
                          {typeof reply.msgSeq === 'number' ? <span>seq {reply.msgSeq}</span> : null}
                          <span>{formatRelative(reply.sentAt)}</span>
                        </div>
                        <p className="qq-reply-text">{reply.text || reply.error || '（无内容）'}</p>
                      </div>
                    ))}
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

const ALERT_STATE_META: Record<string, { label: string; tone: Tone }> = {
  pending: { label: '待发送', tone: 'orange' },
  sent: { label: '已发送', tone: 'green' },
  skipped: { label: '已跳过', tone: 'gray' },
};

function alertStateMeta(state?: string | null): { label: string; tone: Tone } {
  return ALERT_STATE_META[state ?? ''] ?? { label: state ?? '未知', tone: 'gray' };
}

function alertReason(reason?: string | null): string | null {
  if (!reason) return null;
  if (reason === 'no_recent_group') return '最近 7 天没有群与机器人交互';
  return reason;
}

function SystemAlertsCard() {
  const alerts = useAsyncData(() => api.getSystemAlerts(), []);
  if (alerts.loading) {
    return (
      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">系统告警</h2>
          </div>
        </div>
        <ListSkeleton rows={3} />
      </Card>
    );
  }
  if (alerts.error || !alerts.data) {
    return (
      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">系统告警</h2>
          </div>
        </div>
        <Notice tone="warning" title="告警列表暂不可用">
          {alerts.error?.message ?? '服务端未返回告警数据'}
        </Notice>
        <div className="card-foot">
          <Button variant="secondary" icon="refresh" onClick={alerts.reload}>
            重新检查
          </Button>
        </div>
      </Card>
    );
  }

  const { counts, recent, lastSentAt } = alerts.data;
  return (
    <Card>
      <div className="card-head">
        <div>
          <h2 className="card-title">系统告警</h2>
        </div>
        <Button variant="secondary" icon="refresh" onClick={alerts.reload}>
          刷新
        </Button>
      </div>
      <div className="qq-status-line">
        <span>待发送 {counts.pending}</span>
        <span>已发送 {counts.sent}</span>
        <span>已跳过 {counts.skipped}</span>
        <span>{lastSentAt ? `上次成功 ${formatRelative(lastSentAt)}` : '暂无成功记录'}</span>
      </div>
      {recent.length === 0 ? (
        <EmptyState icon="bell" title="还没有系统告警" />
      ) : (
        <div className="qq-command-list">
          {recent.map((alert) => {
            const reason = alertReason(alert.lastError);
            return (
              <div className="qq-command" key={alert.id}>
                <div className="qq-command-head">
                  <span className="qq-command-time">{formatRelative(alert.createdAt)}</span>
                  <span className="qq-command-badges">
                    <Pill
                      meta={{
                        label: alert.level,
                        tone: alert.level === 'P0' ? 'red' : 'blue',
                      }}
                      dot={false}
                    />
                    <Pill meta={alertStateMeta(alert.state)} dot={false} />
                  </span>
                </div>
                <p className="qq-command-text">{alert.title}</p>
                <div className="qq-command-meta">
                  <span>{alert.eventType}</span>
                  {alert.attempts > 0 ? <span>尝试 {alert.attempts}</span> : null}
                  {reason ? <span>原因：{reason}</span> : null}
                </div>
                {alert.content ? <p className="qq-intent-reason">{alert.content}</p> : null}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/* Dev agent card (QQ owner auto-development)                          */
/* ------------------------------------------------------------------ */

const DEV_JOB_STATUS_META: Record<string, { label: string; tone: Tone }> = {
  received: { label: '已收到', tone: 'blue' },
  clarifying: { label: '澄清中', tone: 'orange' },
  queued: { label: '排队中', tone: 'blue' },
  provisioning: { label: '准备中', tone: 'blue' },
  running: { label: '执行中', tone: 'blue' },
  testing: { label: '验收中', tone: 'blue' },
  merging: { label: '合并中', tone: 'orange' },
  restarting: { label: '重启中', tone: 'orange' },
  verifying: { label: '校验中', tone: 'orange' },
  pushing: { label: '推送中', tone: 'orange' },
  succeeded: { label: '已上线', tone: 'green' },
  branch_ready: { label: '分支就绪', tone: 'green' },
  push_failed: { label: '推送失败', tone: 'red' },
  deploy_failed: { label: '部署失败', tone: 'red' },
  blocked: { label: '已阻塞', tone: 'orange' },
  superseded: { label: '已过期', tone: 'gray' },
  cancelled: { label: '已取消', tone: 'gray' },
  timed_out: { label: '已超时', tone: 'orange' },
  failed: { label: '失败', tone: 'red' },
  paused: { label: '已暂停', tone: 'orange' },
  rolling_back: { label: '回滚中', tone: 'orange' },
  rolled_back: { label: '已回滚', tone: 'orange' },
  rollback_failed: { label: '回滚失败', tone: 'red' },
  interrupted: { label: '已中断', tone: 'orange' },
  deploy_interrupted: { label: '部署中断', tone: 'red' },
};

/** Mirrors DEV_ACTIVE_STATUSES in server/src/services/dev/types.ts. */
const DEV_ACTIVE_STATUSES = new Set<string>([
  'received',
  'clarifying',
  'queued',
  'provisioning',
  'running',
  'testing',
  'merging',
  'restarting',
  'verifying',
  'pushing',
  'rolling_back',
  'interrupted',
  'deploy_interrupted',
]);

function devStatusMeta(status?: string | null): { label: string; tone: Tone } {
  return DEV_JOB_STATUS_META[status ?? ''] ?? { label: status ?? '未知', tone: 'gray' };
}

/**
 * The intake model writes a free-form risk sentence ("低：只改前端…"). The list
 * only needs the severity level; the full text stays in the task brief.
 */
function devRiskMeta(risk?: string | null): { label: string; tone: Tone } | null {
  const text = risk?.trim();
  if (!text) return null;
  if (text.startsWith('高') || /^high\b/i.test(text)) return { label: '高风险', tone: 'red' };
  if (text.startsWith('中') || /^(medium|mid)\b/i.test(text)) {
    return { label: '中风险', tone: 'orange' };
  }
  if (text.startsWith('低') || /^low\b/i.test(text)) return { label: '低风险', tone: 'green' };
  return { label: '风险', tone: 'gray' };
}

const DEV_BRIEF_FIELDS: ReadonlyArray<{ key: keyof DevBriefDTO; label: string }> = [
  { key: 'goal', label: '目标' },
  { key: 'current', label: '现状' },
  { key: 'expected', label: '期望' },
  { key: 'acceptance', label: '验收标准' },
  { key: 'outOfScope', label: '范围外' },
  { key: 'risk', label: '风险' },
];

interface DevFormState {
  enabled: boolean;
  groupAllowlistText: string;
  ownerAllowlistText: string;
  autoMergeEnabled: boolean;
  phaseCEnabled: boolean;
  maxRuntimeMinutes: string;
  dailyLimit: string;
  hourlyPerGroup: string;
  clarifyTimeoutMinutes: string;
  maxClarifyRounds: string;
}

function devFormFrom(settings: AppSettings): DevFormState {
  return {
    enabled: Boolean(settings.qqDevEnabled),
    groupAllowlistText: Array.isArray(settings.qqDevGroupAllowlist)
      ? settings.qqDevGroupAllowlist.join('\n')
      : '',
    ownerAllowlistText: Array.isArray(settings.qqDevOwnerOpenIds)
      ? settings.qqDevOwnerOpenIds.join('\n')
      : '',
    autoMergeEnabled: Boolean(settings.qqDevAutoMergeEnabled),
    phaseCEnabled: Boolean(settings.qqDevPhaseCEnabled),
    maxRuntimeMinutes: String(settings.qqDevMaxRuntimeMinutes ?? 60),
    dailyLimit: String(settings.qqDevDailyLimit ?? 3),
    hourlyPerGroup: String(settings.qqDevHourlyPerGroup ?? 1),
    clarifyTimeoutMinutes: String(settings.qqDevClarifyTimeoutMinutes ?? 30),
    maxClarifyRounds: String(settings.qqDevMaxClarifyRounds ?? 2),
  };
}

function DevAgentCard() {
  const settings = useAsyncData(() => api.getSettings(), []);
  const jobs = useAsyncData(() => api.listDevJobs({ limit: 10 }), []);
  const [form, setForm] = useState<DevFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'error' | 'info'; text: string } | null>(
    null,
  );
  const [cancelling, setCancelling] = useState<number | null>(null);
  const [cancelTarget, setCancelTarget] = useState<DevJobDTO | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [detail, setDetail] = useState<DevJobDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  useEffect(() => {
    setForm(settings.data ? devFormFrom(settings.data) : null);
  }, [settings.data]);

  const openDetail = async (id: number) => {
    setDetailId(id);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      setDetail(await api.getDevJob(id));
    } catch (reason) {
      setDetailError(toApiError(reason).message);
    } finally {
      setDetailLoading(false);
    }
  };

  const closeDetail = () => {
    setDetailId(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
  };

  const handleCancel = async (job: DevJobDTO) => {
    if (cancelling !== null) return;
    setCancelling(job.id);
    setNotice(null);
    try {
      await api.cancelDevJob(job.id);
      setNotice({ tone: 'success', text: `已取消开发任务 #${job.id}` });
      jobs.reload();
      if (detailId === job.id) void openDetail(job.id);
    } catch (reason) {
      setNotice({ tone: 'error', text: toApiError(reason).message });
    } finally {
      setCancelling(null);
      setCancelTarget(null);
    }
  };

  const handleSave = async () => {
    if (!form || saving) return;
    const maxRuntimeMinutes = parseIntInRange(form.maxRuntimeMinutes, 1, 1440);
    if (maxRuntimeMinutes === null) {
      setNotice({ tone: 'error', text: '单任务最长运行时间需为 1–1440 分钟' });
      return;
    }
    const dailyLimit = parseIntInRange(form.dailyLimit, 1, 100);
    if (dailyLimit === null) {
      setNotice({ tone: 'error', text: '每日上限需为 1–100' });
      return;
    }
    const hourlyPerGroup = parseIntInRange(form.hourlyPerGroup, 1, 100);
    if (hourlyPerGroup === null) {
      setNotice({ tone: 'error', text: '每群每小时上限需为 1–100' });
      return;
    }
    const clarifyTimeoutMinutes = parseIntInRange(form.clarifyTimeoutMinutes, 1, 1440);
    if (clarifyTimeoutMinutes === null) {
      setNotice({ tone: 'error', text: '澄清超时需为 1–1440 分钟' });
      return;
    }
    const maxClarifyRounds = parseIntInRange(form.maxClarifyRounds, 1, 10);
    if (maxClarifyRounds === null) {
      setNotice({ tone: 'error', text: '最大澄清轮次需为 1–10' });
      return;
    }
    const patch: SettingsPatch = {
      qqDevEnabled: form.enabled,
      qqDevGroupAllowlist: splitAllowlist(form.groupAllowlistText),
      qqDevOwnerOpenIds: splitAllowlist(form.ownerAllowlistText),
      qqDevAutoMergeEnabled: form.autoMergeEnabled,
      // Phase C is meaningless without auto merge; never persist it standalone.
      qqDevPhaseCEnabled: form.autoMergeEnabled && form.phaseCEnabled,
      qqDevMaxRuntimeMinutes: maxRuntimeMinutes,
      qqDevDailyLimit: dailyLimit,
      qqDevHourlyPerGroup: hourlyPerGroup,
      qqDevClarifyTimeoutMinutes: clarifyTimeoutMinutes,
      qqDevMaxClarifyRounds: maxClarifyRounds,
    };
    setSaving(true);
    setNotice(null);
    try {
      await api.updateSettings(patch);
      setNotice({ tone: 'success', text: '开发设置已保存' });
      settings.reload();
    } catch (reason) {
      setNotice({ tone: 'error', text: toApiError(reason).message });
    } finally {
      setSaving(false);
    }
  };

  if (settings.loading && !form) {
    return (
      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">自动开发</h2>
          </div>
        </div>
        <ListSkeleton rows={4} />
      </Card>
    );
  }

  if (settings.error) {
    return (
      <Card>
        <div className="card-head">
          <div>
            <h2 className="card-title">自动开发</h2>
          </div>
          <Pill meta={{ label: '不可用', tone: 'gray' }} />
        </div>
        <Notice tone="warning" title="开发设置暂不可用">
          {settings.error.message}
        </Notice>
        <div className="card-foot">
          <span className="muted mono">GET /api/settings</span>
          <Button variant="secondary" icon="refresh" onClick={settings.reload}>
            重新检查
          </Button>
        </div>
      </Card>
    );
  }

  const recentJobs = jobs.data?.jobs ?? [];

  return (
    <Card>
      <div className="card-head">
        <div>
          <h2 className="card-title">自动开发</h2>
        </div>
        <div className="card-head-actions">
          <Button
            variant="secondary"
            icon="refresh"
            onClick={() => {
              settings.reload();
              jobs.reload();
            }}
          >
            刷新
          </Button>
          <Button variant="primary" icon="check" loading={saving} disabled={!form} onClick={() => void handleSave()}>
            保存开发设置
          </Button>
        </div>
      </div>

      {notice ? (
        <Notice tone={notice.tone} onDismiss={() => setNotice(null)}>
          {notice.text}
        </Notice>
      ) : null}

      {form ? (
        <div className="form-grid">
          <div className="row row-static">
            <span className="row-main">
              <span className="row-title">启用自动开发</span>
            </span>
            <Toggle
              checked={form.enabled}
              onChange={(enabled) => setForm({ ...form, enabled })}
              label="启用自动开发"
            />
          </div>

          <Field
            label="允许群 group_openid"
            hint={
              <InfoTip
                label="允许群说明"
                tip="每行一个 group_openid；留空表示拒绝所有群。开发功能与群白名单相互独立。"
              />
            }
          >
            <TextArea
              value={form.groupAllowlistText}
              rows={3}
              placeholder={'group_openid（每行一个）'}
              onChange={(event) => setForm({ ...form, groupAllowlistText: event.target.value })}
            />
          </Field>

          <Field
            label="允许群主 member_openid"
            hint={
              <InfoTip
                label="允许群主说明"
                tip="每行一个 member_openid；留空表示拒绝所有群主。只有群主（owner）可发起开发。"
              />
            }
          >
            <TextArea
              value={form.ownerAllowlistText}
              rows={3}
              placeholder={'member_openid（每行一个）'}
              onChange={(event) => setForm({ ...form, ownerAllowlistText: event.target.value })}
            />
          </Field>

          <div className="row row-static">
            <span className="row-main">
              <span className="row-title">
                自动合并
                <InfoTip
                  label="自动合并后果"
                  tone="warning"
                  tip="开启后通过的改动会 ff 合并到 main、重启服务并 push main；失败时自动回滚。"
                />
              </span>
            </span>
            <Toggle
              checked={form.autoMergeEnabled}
              onChange={(autoMergeEnabled) =>
                setForm({
                  ...form,
                  autoMergeEnabled,
                  phaseCEnabled: autoMergeEnabled ? form.phaseCEnabled : false,
                })
              }
              label="自动合并"
            />
          </div>

          <div className="row row-static">
            <span className="row-main">
              <span className="row-title">
                Phase C
                <InfoTip
                  label="Phase C 后果"
                  tone="warning"
                  tip="允许 M/L、additive 迁移与前端构建产物自动上线；受保护路径仍只出分支。"
                />
              </span>
            </span>
            <Toggle
              checked={form.phaseCEnabled}
              disabled={!form.autoMergeEnabled}
              onChange={(phaseCEnabled) => setForm({ ...form, phaseCEnabled })}
              label="Phase C"
            />
          </div>

          <div className="form-grid two">
            <Field label="单任务最长（分钟）" hint="1–1440">
              <TextInput
                inputMode="numeric"
                value={form.maxRuntimeMinutes}
                onChange={(event) => setForm({ ...form, maxRuntimeMinutes: event.target.value })}
              />
            </Field>
            <Field label="每日上限" hint="1–100">
              <TextInput
                inputMode="numeric"
                value={form.dailyLimit}
                onChange={(event) => setForm({ ...form, dailyLimit: event.target.value })}
              />
            </Field>
          </div>

          <div className="form-grid two">
            <Field label="每群每小时" hint="1–100">
              <TextInput
                inputMode="numeric"
                value={form.hourlyPerGroup}
                onChange={(event) => setForm({ ...form, hourlyPerGroup: event.target.value })}
              />
            </Field>
            <Field label="澄清超时（分钟）" hint="1–1440">
              <TextInput
                inputMode="numeric"
                value={form.clarifyTimeoutMinutes}
                onChange={(event) =>
                  setForm({ ...form, clarifyTimeoutMinutes: event.target.value })
                }
              />
            </Field>
          </div>

          <div className="form-grid two">
            <Field label="最大澄清轮次" hint="1–10">
              <TextInput
                inputMode="numeric"
                value={form.maxClarifyRounds}
                onChange={(event) => setForm({ ...form, maxClarifyRounds: event.target.value })}
              />
            </Field>
          </div>
        </div>
      ) : null}

      <div className="dev-jobs">
        <p className="dev-jobs-title">最近任务</p>
        {jobs.loading ? (
          <ListSkeleton rows={2} />
        ) : jobs.error ? (
          <div className="qq-log-error">
            <Notice tone="warning" title="开发任务暂不可用">
              {jobs.error.message}
            </Notice>
            <Button size="sm" variant="secondary" icon="refresh" onClick={jobs.reload}>
              重试
            </Button>
          </div>
        ) : recentJobs.length === 0 ? (
          <EmptyState icon="sparkle" title="还没有开发任务" />
        ) : (
          <div className="dev-jobs-list" role="list">
            {recentJobs.map((job) => {
              const risk = devRiskMeta(job.risk);
              const active = DEV_ACTIVE_STATUSES.has(job.status);
              return (
                <div className="dev-job" key={job.id} role="listitem">
                  <button
                    type="button"
                    className="dev-job-open"
                    aria-label={`查看开发任务 #${job.id}`}
                    onClick={() => void openDetail(job.id)}
                  >
                    <span className="dev-job-head">
                      <span className="dev-job-id">#{job.id}</span>
                      <span className="dev-job-badges">
                        <Pill meta={devStatusMeta(job.status)} dot={false} />
                        {risk ? <Pill meta={risk} dot={false} /> : null}
                      </span>
                    </span>
                    <span className="dev-job-title">
                      {job.title || job.requestText || `任务 #${job.id}`}
                    </span>
                    <span className="dev-job-meta">
                      {job.branch ? (
                        <span className="mono dev-job-branch">{job.branch}</span>
                      ) : null}
                      <span>更新 {formatRelative(job.updatedAt || job.createdAt)}</span>
                    </span>
                  </button>
                  <div className="dev-job-side">
                    {active ? (
                      <Button
                        size="sm"
                        variant="destructive"
                        className="dev-job-cancel"
                        loading={cancelling === job.id}
                        disabled={cancelling !== null}
                        aria-label={`取消开发任务 #${job.id}`}
                        onClick={() => setCancelTarget(job)}
                      >
                        取消
                      </Button>
                    ) : null}
                    <span className="dev-job-chevron" aria-hidden="true">
                      <Icon name="chevronRight" size={17} />
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Sheet
        open={detailId !== null}
        onClose={closeDetail}
        title={`开发任务 #${detailId ?? ''}`}
        wide
      >
        {detailLoading ? (
          <ListSkeleton rows={4} />
        ) : detailError ? (
          <Notice tone="error" title="任务详情加载失败">
            {detailError}
          </Notice>
        ) : detail ? (
          <div className="form-grid">
            <div className="qq-status-line">
              <Pill meta={devStatusMeta(detail.job.status)} dot={false} />
              <span className="mono">{detail.job.branch || '未创建分支'}</span>
              <span>更新 {formatRelative(detail.job.updatedAt || detail.job.createdAt)}</span>
              {detail.job.verifyLevel ? <span>验收 {detail.job.verifyLevel}</span> : null}
            </div>

            {detail.job.error ? (
              <Notice tone="warning" title="错误">
                {detail.job.error}
              </Notice>
            ) : null}

            {detail.job.brief ? (
              <div className="form-grid">
                {DEV_BRIEF_FIELDS.map(({ key, label }) =>
                  detail.job.brief && detail.job.brief[key] ? (
                    <div key={key}>
                      <p className="field-label">{label}</p>
                      <p className="qq-command-text">{detail.job.brief[key]}</p>
                    </div>
                  ) : null,
                )}
              </div>
            ) : (
              <p className="muted">尚未生成 brief</p>
            )}

            <div>
              <p className="qq-section-title">澄清问题（{detail.questions.length}）</p>
              {detail.questions.length === 0 ? (
                <p className="muted">无</p>
              ) : (
                detail.questions.map((question) => (
                  <div className="qq-reply" key={question.sortOrder}>
                    <p className="qq-reply-text">{question.question}</p>
                    <div className="qq-reply-meta">
                      <span>{question.answer ? `答：${question.answer}` : '待回答'}</span>
                      {question.answeredAt ? (
                        <span>{formatRelative(question.answeredAt)}</span>
                      ) : null}
                    </div>
                  </div>
                ))
              )}
            </div>

            <div>
              <p className="qq-section-title">事件</p>
              {detail.events.length === 0 ? (
                <p className="muted">无</p>
              ) : (
                detail.events.slice(-20).map((event) => (
                  <div className="qq-reply" key={event.id}>
                    <div className="qq-reply-meta">
                      <span>{event.kind}</span>
                      <span>{formatRelative(event.createdAt)}</span>
                    </div>
                    <p className="qq-reply-text">{event.message || '—'}</p>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}
      </Sheet>

      <ConfirmDialog
        open={cancelTarget !== null}
        title={`取消开发任务 #${cancelTarget?.id ?? ''}`}
        description="取消后任务无法恢复，正在执行的工作会被终止。"
        confirmLabel="确认取消"
        cancelLabel="暂不取消"
        loading={cancelling !== null}
        onConfirm={() => {
          if (cancelTarget) void handleCancel(cancelTarget);
        }}
        onCancel={() => setCancelTarget(null)}
      />
    </Card>
  );
}

export function SettingsPage() {
  const { admin, logout } = useSession();
  const settings = useAsyncData(() => api.getSettings(), []);
  const diagnostics = useAsyncData(() => api.getDiagnostics(), []);
  const ready = useAsyncData(() => api.healthReady(), []);
  const health = useAsyncData(() => api.health(), []);
  const [form, setForm] = useState<SettingsFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [checking, setChecking] = useState<StorageKind | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkResults, setCheckResults] = useState<Partial<Record<StorageKind, StorageDiagnosis>>>({});
  const [loggingOut, setLoggingOut] = useState(false);
  const { flash, showFlash } = useFlash();
  const [tab, setTab] = useState<SettingsTabId>(() => settingsTabFromHash());
  const tabListRef = useRef<HTMLElement | null>(null);

  // Keep the tab in sync with browser back/forward + manual hash edits.
  useEffect(() => {
    const onHashChange = () => setTab(settingsTabFromHash());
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

  useEffect(() => {
    if (!settings.data) return;
    setForm(formFrom(settings.data));
  }, [settings.data]);

  const handleSave = async () => {
    if (!form || saving) return;
    const patch: SettingsPatch = {
      timezone: form.timezone.trim() || undefined,
      autoArchive: form.autoArchive,
      allowLanAccess: form.allowLanAccess,
    };
    if (form.downloadsDir.trim()) patch.downloadsDir = form.downloadsDir.trim();
    if (form.mediaDir.trim()) patch.mediaDir = form.mediaDir.trim();
    const interval = parseIntInRange(form.schedulerIntervalSeconds, 60, 86400);
    if (interval === null) {
      setSaveError('调度间隔需要在 60–86400 秒之间');
      return;
    }
    const attempts = parseIntInRange(form.maxTaskAttempts, 1, 10);
    if (attempts === null) {
      setSaveError('最大尝试次数需要在 1–10 之间');
      return;
    }
    const concurrency = parseIntInRange(form.workerConcurrency, 1, 4);
    if (concurrency === null) {
      setSaveError('并发数需要在 1–4 之间');
      return;
    }
    const minSize = parseIntInRange(form.minDownloadSizeMb, 0, 1048576);
    if (minSize === null) {
      setSaveError('最小文件体积需要在 0–1048576 MB 之间（0 = 不限制）');
      return;
    }
    patch.schedulerIntervalSeconds = interval;
    patch.maxTaskAttempts = attempts;
    patch.workerConcurrency = concurrency;
    patch.minDownloadSizeMb = minSize;

    // Network proxy (IP + port) for the server-side headless browser.
    patch.networkProxyEnabled = form.networkProxyEnabled;
    patch.networkProxyProtocol = form.networkProxyProtocol;
    if (form.proxyAddress.trim()) {
      const parsed = parseProxyAddress(form.proxyAddress);
      if (!parsed) {
        setSaveError('代理地址格式应为 IP:端口，例如 127.0.0.1:3067');
        return;
      }
      patch.networkProxyHost = parsed.host;
      patch.networkProxyPort = parsed.port;
    } else {
      if (form.networkProxyEnabled) {
        setSaveError('启用网络代理时必须填写代理地址（IP:端口）');
        return;
      }
      patch.networkProxyHost = '';
      patch.networkProxyPort = null;
    }

    setSaving(true);
    setSaveError(null);
    try {
      await api.updateSettings(patch);
      showFlash('success', '设置已保存');
      settings.reload();
      diagnostics.reload();
      await qqConfigSaver?.();
    } catch (reason) {
      setSaveError(toApiError(reason).message);
    } finally {
      setSaving(false);
    }
  };

  const handleStorageCheck = async (kind: StorageKind) => {
    if (!form || checking) return;
    setChecking(kind);
    setCheckError(null);
    try {
      const path = (kind === 'downloads' ? form.downloadsDir : form.mediaDir).trim();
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

  const storageDiagnoses = {
    downloads: checkResults.downloads ?? settings.data?.storage?.downloads ?? null,
    media: checkResults.media ?? settings.data?.storage?.media ?? null,
  };

  const diag = diagnostics.data;
  const adapterMode =
    typeof diag?.adapter === 'string' ? diag.adapter : (diag?.adapter?.mode ?? '—');
  const sqliteVersion =
    typeof diag?.sqlite === 'string' ? diag.sqlite : (diag?.sqlite?.schemaVersion ?? '—');
  const schedulerValue = form ? parseIntInRange(form.schedulerIntervalSeconds, 60, 86400) : null;
  const readyStatus = ready.data?.status;
  const readyLabel =
    readyStatus === 'ready' ? '就绪' : readyStatus === 'degraded' ? '降级' : (readyStatus ?? '—');
  const readyTone = readyStatus === 'ready' ? 'green' : readyStatus === 'degraded' ? 'orange' : 'gray';

  return (
    <>
      <PageHeader
        title="设置"
        className="settings-sticky-header"
        actions={
          tab === 'dev' ? undefined : (
            <Button variant="primary" icon="check" loading={saving} disabled={!form} onClick={() => void handleSave()}>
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
        {form ? (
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
                    value={form.timezone}
                    list="settings-timezones"
                    onChange={(event) => setForm({ ...form, timezone: event.target.value })}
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
                    checked={form.allowLanAccess}
                    onChange={(checked) => setForm({ ...form, allowLanAccess: checked })}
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
                    checked={form.networkProxyEnabled}
                    onChange={(checked) => setForm({ ...form, networkProxyEnabled: checked })}
                    label="启用网络代理"
                  />
                </div>
                <div className="form-grid two">
                  <Field label="代理地址" hint="IP:端口，例如 127.0.0.1:3067">
                    <TextInput
                      value={form.proxyAddress}
                      disabled={!form.networkProxyEnabled}
                      onChange={(event) => setForm({ ...form, proxyAddress: event.target.value })}
                      placeholder="127.0.0.1:3067"
                    />
                  </Field>
                  <Field label="代理协议" hint="Telegram 建议 socks5；部分 HTTP 代理会握手失败">
                    <Select
                      value={form.networkProxyProtocol}
                      disabled={!form.networkProxyEnabled}
                      onChange={(event) =>
                        setForm({
                          ...form,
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
      </div>

      <div
        role="tabpanel"
        id="settings-panel-downloads"
        aria-labelledby="settings-tab-downloads"
        className="settings-panel"
        hidden={tab !== 'downloads'}
      >
      <AsyncSection loading={settings.loading} error={settings.error} onRetry={settings.reload}>
        {form ? (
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
                      onChange={(event) => setForm({ ...form, schedulerIntervalSeconds: event.target.value })}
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
                      value={form.schedulerIntervalSeconds}
                      onChange={(event) => setForm({ ...form, schedulerIntervalSeconds: event.target.value })}
                    />
                  </Field>
                </div>
                <div className="form-grid two">
                  <Field label="最大尝试次数" hint="范围 1–10">
                    <TextInput
                      inputMode="numeric"
                      value={form.maxTaskAttempts}
                      onChange={(event) => setForm({ ...form, maxTaskAttempts: event.target.value })}
                    />
                  </Field>
                  <Field label="下载并发数" hint="范围 1–4，默认 1">
                    <TextInput
                      inputMode="numeric"
                      value={form.workerConcurrency}
                      onChange={(event) => setForm({ ...form, workerConcurrency: event.target.value })}
                    />
                  </Field>
                </div>
                <div className="form-grid two">
                  <Field label="最小文件体积（MB）" hint="小于该值的资源一律跳过，0 = 不限制">
                    <TextInput
                      inputMode="numeric"
                      value={form.minDownloadSizeMb}
                      onChange={(event) => setForm({ ...form, minDownloadSizeMb: event.target.value })}
                    />
                  </Field>
                </div>
                <div className="row row-static">
                  <span className="row-main">
                    <span className="row-title">自动归档</span>
                    <span className="row-sub">下载校验完成后自动发布到媒体目录</span>
                  </span>
                  <Toggle
                    checked={form.autoArchive}
                    onChange={(checked) => setForm({ ...form, autoArchive: checked })}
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
                      value={form.downloadsDir}
                      autoComplete="off"
                      onChange={(event) => setForm({ ...form, downloadsDir: event.target.value })}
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
                      value={form.mediaDir}
                      autoComplete="off"
                      onChange={(event) => setForm({ ...form, mediaDir: event.target.value })}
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
      </div>

      <div
        role="tabpanel"
        id="settings-panel-alerts"
        aria-labelledby="settings-tab-alerts"
        className="settings-panel"
        hidden={tab !== 'alerts'}
      >
        <SystemAlertsCard />
      </div>

      <div
        role="tabpanel"
        id="settings-panel-qq"
        aria-labelledby="settings-tab-qq"
        className="settings-panel"
        hidden={tab !== 'qq'}
      >
        <QqBotCard />
      </div>

      <div
        role="tabpanel"
        id="settings-panel-dev"
        aria-labelledby="settings-tab-dev"
        className="settings-panel"
        hidden={tab !== 'dev'}
      >
        <DevAgentCard />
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
                <DiagnosisBox title="下载存储" diagnosis={diag.storage?.downloads ?? storageDiagnoses.downloads} />
                <DiagnosisBox title="媒体存储" diagnosis={diag.storage?.media ?? storageDiagnoses.media} />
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
      </div>
    </>
  );
}
