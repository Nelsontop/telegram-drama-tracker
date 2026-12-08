import { useCallback, useState } from 'react';
import { api, toApiError } from '../api.ts';
import { formatCount, formatDateTime, formatRelative } from '../format.ts';
import { useAsyncData, useFlash, type FlashApi } from '../hooks.ts';
import { watchdogSeverityMeta, watchdogStatusMeta } from '../labels.ts';
import { Link } from '../router.tsx';
import type {
  AppSettings,
  SettingsPatch,
  WatchdogIncidentDTO,
  WatchdogIncidentEventDTO,
  WatchdogSummaryDTO,
} from '../types.ts';
import {
  AsyncSection,
  Badge,
  Button,
  Card,
  CodeBlock,
  EmptyState,
  ErrorState,
  Field,
  FlashBar,
  Group,
  KeyValue,
  ListSkeleton,
  Notice,
  PageHeader,
  Pill,
  Row,
  Sheet,
  Spinner,
  StatTile,
  TextInput,
  Toggle,
} from '../components/Ui.tsx';
import '../styles/watchdog.css';

const INCIDENT_PAGE_SIZE = 50;
const MUTE_MINUTES = 60;

interface WatchdogForm {
  enabled: boolean;
  autoFixEnabled: boolean;
  intervalSeconds: string;
  settleMinutes: string;
  dailyJobLimit: string;
  probeUrl: string;
}

function formFromSettings(settings: AppSettings): WatchdogForm {
  return {
    enabled: settings.opsWatchdogEnabled === true,
    autoFixEnabled: settings.opsWatchdogAutoFixEnabled === true,
    intervalSeconds: String(settings.opsWatchdogIntervalSeconds ?? 120),
    settleMinutes: String(settings.opsWatchdogSettleMinutes ?? 30),
    dailyJobLimit: String(settings.opsWatchdogDailyJobLimit ?? 2),
    probeUrl: settings.opsWatchdogProbeUrl ?? '',
  };
}

/** `POST /scan` result is opaque to the type system; only these counters matter. */
function scanOutcome(result: unknown): { tone: 'success' | 'info'; text: string } {
  const record = typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : {};
  const skipped = typeof record.skipped === 'string' ? record.skipped : null;
  if (skipped === 'disabled') return { tone: 'info', text: '自动值守已关闭，扫描已跳过' };
  if (skipped === 'maintenance') return { tone: 'info', text: '维护窗口内，扫描已跳过' };
  const findings = typeof record.findings === 'number' ? record.findings : 0;
  const created = typeof record.created === 'number' ? record.created : 0;
  return { tone: 'success', text: `扫描完成：命中 ${findings} 条，新增 ${created} 条` };
}

function evidenceJson(evidence: unknown): string {
  try {
    return JSON.stringify(evidence ?? {}, null, 2);
  } catch {
    return '{}';
  }
}

function incidentSubtitle(incident: WatchdogIncidentDTO): string {
  return [incident.kind, `${incident.occurrences} 次`, `最近 ${formatRelative(incident.lastSeenAt)}`].join(
    ' · ',
  );
}

function isFixableStatus(status: WatchdogIncidentDTO['status']): boolean {
  return status === 'open' || status === 'escalated';
}

/* ------------------------------------------------------------------ */
/* detail sheet                                                       */
/* ------------------------------------------------------------------ */

function IncidentSheet({
  incidentId,
  onClose,
  onChanged,
  showFlash,
}: {
  incidentId: number;
  onClose: () => void;
  onChanged: () => void;
  showFlash: FlashApi['showFlash'];
}) {
  const detail = useAsyncData(() => api.getWatchdogIncident(incidentId), [incidentId]);
  const [busy, setBusy] = useState<'mute' | 'retry' | null>(null);
  const incident = detail.data?.incident ?? null;

  const handleMute = async () => {
    if (busy !== null) return;
    setBusy('mute');
    try {
      await api.muteWatchdogIncident(incidentId, MUTE_MINUTES);
      showFlash('success', `已静音 ${MUTE_MINUTES} 分钟`);
      detail.reload();
      onChanged();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setBusy(null);
    }
  };

  const handleRetry = async () => {
    if (busy !== null) return;
    setBusy('retry');
    try {
      const result = await api.retryWatchdogFix(incidentId);
      showFlash('success', `已创建修复任务 #${result.jobId}`);
      detail.reload();
      onChanged();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Sheet
      open
      onClose={onClose}
      title={`值守异常 #${incidentId}`}
      wide
      footer={
        <>
          <Button
            variant="secondary"
            icon="clock"
            loading={busy === 'mute'}
            disabled={busy !== null}
            title={`${MUTE_MINUTES} 分钟内不自动修复、不重复告警`}
            onClick={() => void handleMute()}
          >
            静音 {MUTE_MINUTES} 分钟
          </Button>
          <Button
            variant="primary"
            icon="refresh"
            loading={busy === 'retry'}
            disabled={busy !== null || !incident || !isFixableStatus(incident.status)}
            title="创建值守修复任务；需要开发任务空闲且不在冷却窗口"
            onClick={() => void handleRetry()}
          >
            重试修复
          </Button>
        </>
      }
    >
      <AsyncSection
        loading={detail.loading}
        error={detail.error}
        onRetry={detail.reload}
        skeleton={<ListSkeleton rows={5} />}
      >
        {incident ? (
          <>
            <div className="card">
              <div className="kv-grid">
                <KeyValue label="状态" value={<Pill meta={watchdogStatusMeta(incident.status)} />} />
                <KeyValue
                  label="级别"
                  value={
                    <Badge tone={watchdogSeverityMeta(incident.severity).tone}>
                      {incident.severity}
                    </Badge>
                  }
                />
                <KeyValue label="类型" value={incident.kind} mono />
                <KeyValue label="累计次数" value={formatCount(incident.occurrences)} />
                <KeyValue
                  label="关联任务"
                  value={incident.devJobId === null ? '—' : `#${incident.devJobId}`}
                  mono
                />
                <KeyValue label="首次发现" value={formatDateTime(incident.firstSeenAt)} />
                <KeyValue label="最近发现" value={formatDateTime(incident.lastSeenAt)} />
                <KeyValue
                  label="静音至"
                  value={incident.mutedUntil ? formatDateTime(incident.mutedUntil) : '—'}
                />
              </div>
            </div>

            {incident.detail ? <p className="muted wrap-anywhere">{incident.detail}</p> : null}

            <Group header="证据">
              <CodeBlock>{evidenceJson(incident.evidence)}</CodeBlock>
            </Group>

            <Group header="事件">
              {detail.data?.events.length ? (
                detail.data.events.map((event: WatchdogIncidentEventDTO) => (
                  <Row
                    key={event.id}
                    title={event.message}
                    subtitle={`${formatDateTime(event.createdAt)} · ${event.kind}`}
                  />
                ))
              ) : (
                <Row title="暂无事件" />
              )}
            </Group>
          </>
        ) : (
          <ErrorState error="值守异常不存在" />
        )}
      </AsyncSection>
    </Sheet>
  );
}

/* ------------------------------------------------------------------ */
/* settings card                                                      */
/* ------------------------------------------------------------------ */

function parseNumber(value: string): number {
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? Math.trunc(parsed) : Number.NaN;
}

function WatchdogSettingsCard({
  initial,
  onSaved,
  showFlash,
}: {
  initial: AppSettings;
  onSaved: () => void;
  showFlash: FlashApi['showFlash'];
}) {
  const [form, setForm] = useState<WatchdogForm>(() => formFromSettings(initial));
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const update = (patch: Partial<WatchdogForm>) => setForm((current) => ({ ...current, ...patch }));

  const handleSave = async () => {
    if (saving) return;
    const intervalSeconds = parseNumber(form.intervalSeconds);
    if (!Number.isInteger(intervalSeconds) || intervalSeconds < 60 || intervalSeconds > 3600) {
      setFormError('扫描间隔需为 60–3600 秒');
      return;
    }
    const settleMinutes = parseNumber(form.settleMinutes);
    if (!Number.isInteger(settleMinutes) || settleMinutes < 10 || settleMinutes > 240) {
      setFormError('观察窗口需为 10–240 分钟');
      return;
    }
    const dailyJobLimit = parseNumber(form.dailyJobLimit);
    if (!Number.isInteger(dailyJobLimit) || dailyJobLimit < 1) {
      setFormError('每日任务上限需为 ≥1 的整数');
      return;
    }
    const probeUrl = form.probeUrl.trim();
    if (probeUrl !== '' && !/^https?:\/\//i.test(probeUrl)) {
      setFormError('出网探测地址需以 http:// 或 https:// 开头');
      return;
    }
    const patch: SettingsPatch = {
      opsWatchdogEnabled: form.enabled,
      opsWatchdogAutoFixEnabled: form.autoFixEnabled,
      opsWatchdogIntervalSeconds: intervalSeconds,
      opsWatchdogSettleMinutes: settleMinutes,
      opsWatchdogDailyJobLimit: dailyJobLimit,
      opsWatchdogProbeUrl: probeUrl,
    };
    setFormError(null);
    setSaving(true);
    try {
      await api.updateSettings(patch);
      showFlash('success', '值守设置已保存');
      onSaved();
    } catch (reason) {
      setFormError(toApiError(reason).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <div className="card-head">
        <div>
          <h2 className="card-title">值守设置</h2>
        </div>
        <div className="card-head-actions">
          <Button variant="primary" icon="check" loading={saving} onClick={() => void handleSave()}>
            保存
          </Button>
        </div>
      </div>

      {formError ? (
        <Notice tone="error" onDismiss={() => setFormError(null)}>
          {formError}
        </Notice>
      ) : null}

      <div className="form-grid">
        <div className="row row-static">
          <span className="row-main">
            <span className="row-title">启用自动值守</span>
          </span>
          <Toggle
            checked={form.enabled}
            onChange={(enabled) => update({ enabled })}
            label="启用自动值守"
          />
        </div>

        <div className="row row-static">
          <span className="row-main">
            <span className="row-title">自动修复</span>
          </span>
          <Toggle
            checked={form.autoFixEnabled}
            onChange={(autoFixEnabled) => update({ autoFixEnabled })}
            label="自动修复"
          />
        </div>

        <div className="form-grid two">
          <Field label="扫描间隔（秒）" hint="60–3600">
            <TextInput
              inputMode="numeric"
              value={form.intervalSeconds}
              onChange={(event) => update({ intervalSeconds: event.target.value })}
            />
          </Field>
          <Field label="观察窗口（分钟）" hint="10–240">
            <TextInput
              inputMode="numeric"
              value={form.settleMinutes}
              onChange={(event) => update({ settleMinutes: event.target.value })}
            />
          </Field>
        </div>

        <div className="form-grid two">
          <Field label="每日任务上限" hint="≥1">
            <TextInput
              inputMode="numeric"
              value={form.dailyJobLimit}
              onChange={(event) => update({ dailyJobLimit: event.target.value })}
            />
          </Field>
          <Field label="出网探测地址" hint="留空关闭">
            <TextInput
              value={form.probeUrl}
              placeholder="https://example.com/health"
              onChange={(event) => update({ probeUrl: event.target.value })}
            />
          </Field>
        </div>
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/* page                                                               */
/* ------------------------------------------------------------------ */

function SummaryTiles({ summary }: { summary: WatchdogSummaryDTO }) {
  const counts = summary.counts;
  return (
    <div className="stat-grid stat-grid-five">
      <StatTile icon="alert" tone="orange" value={formatCount(counts.open)} label="待处理" />
      <StatTile
        icon="sparkle"
        tone="blue"
        value={formatCount(counts.fixQueued + counts.fixing)}
        label="修复中"
      />
      <StatTile icon="clock" tone="teal" value={formatCount(counts.observing)} label="观察中" />
      <StatTile icon="bell" tone="red" value={formatCount(counts.escalated)} label="需人工" />
      <StatTile
        icon="checkCircle"
        tone="green"
        value={formatCount(counts.resolvedToday)}
        label="今日已解决"
      />
    </div>
  );
}

function IncidentList({
  incidents,
  onOpen,
}: {
  incidents: { items: WatchdogIncidentDTO[]; total: number };
  onOpen: (id: number) => void;
}) {
  if (incidents.items.length === 0) {
    return <EmptyState icon="checkCircle" title="暂无异常" />;
  }
  return (
    <Group header={`异常 · ${incidents.total}`}>
      {incidents.items.map((incident) => (
        <Row
          key={incident.id}
          leading={
            <Badge tone={watchdogSeverityMeta(incident.severity).tone}>{incident.severity}</Badge>
          }
          title={incident.title}
          subtitle={incidentSubtitle(incident)}
          trailing={
            <>
              {incident.devJobId === null ? null : (
                <span className="muted mono">#{incident.devJobId}</span>
              )}
              <Pill meta={watchdogStatusMeta(incident.status)} />
            </>
          }
          onClick={() => onOpen(incident.id)}
        />
      ))}
    </Group>
  );
}

export function WatchdogPage() {
  const summary = useAsyncData(() => api.getWatchdogSummary(), []);
  const incidents = useAsyncData(
    () => api.listWatchdogIncidents({ limit: INCIDENT_PAGE_SIZE }),
    [],
  );
  const settings = useAsyncData(() => api.getSettings(), []);
  const { flash, showFlash, clearFlash } = useFlash();
  const [scanning, setScanning] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [detailId, setDetailId] = useState<number | null>(null);

  const refreshSummary = summary.reload;
  const refreshIncidents = incidents.reload;
  const refreshAll = useCallback(() => {
    refreshSummary();
    refreshIncidents();
  }, [refreshSummary, refreshIncidents]);

  const handleScan = async () => {
    if (scanning) return;
    setScanning(true);
    try {
      const result = await api.scanWatchdog();
      const outcome = scanOutcome(result.result);
      showFlash(outcome.tone, outcome.text);
      summary.setData(result.summary);
      refreshIncidents();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setScanning(false);
    }
  };

  const handleEnable = async () => {
    if (enabling) return;
    setEnabling(true);
    try {
      await api.updateSettings({ opsWatchdogEnabled: true });
      showFlash('success', '自动值守已启用');
      refreshAll();
      settings.reload();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setEnabling(false);
    }
  };

  const data = summary.data;
  const enabled = data?.enabled === true;
  const autoFixBlocked = data !== null && (!data.autoFixEnabled || !data.devEnabled);
  const scanFailed = data !== null && data.lastScanAt !== null && !data.lastScanOk;

  return (
    <>
      <PageHeader
        title="自动值守"
        subtitle={
          data === null
            ? undefined
            : data.lastScanAt === null
              ? '尚未扫描'
              : `最近扫描 ${formatRelative(data.lastScanAt)}`
        }
        actions={
          <>
            {data === null ? null : enabled ? (
              <Pill meta={{ label: '运行中', tone: 'green' }} />
            ) : (
              <Pill meta={{ label: '已关闭', tone: 'gray' }} />
            )}
            {enabled ? (
              <Button
                variant="primary"
                icon="refresh"
                loading={scanning}
                onClick={() => void handleScan()}
              >
                立即扫描
              </Button>
            ) : null}
          </>
        }
      />

      <FlashBar flash={flash} onDismiss={clearFlash} />

      <AsyncSection
        loading={summary.loading}
        error={summary.error}
        onRetry={refreshSummary}
        skeleton={
          <div className="stat-grid" aria-hidden="true">
            {Array.from({ length: 4 }, (_, index) => (
              <div className="stat" key={index}>
                <span className="skeleton skeleton-avatar" />
                <span className="skeleton skeleton-line" style={{ width: '44%', height: 26 }} />
                <span className="skeleton skeleton-line" style={{ width: '66%', height: 12 }} />
              </div>
            ))}
          </div>
        }
      >
        {data === null ? null : enabled ? (
          <SummaryTiles summary={data} />
        ) : (
          <EmptyState
            icon="shield"
            title="自动值守未启用"
            action={
              <Button variant="primary" loading={enabling} onClick={() => void handleEnable()}>
                启用
              </Button>
            }
          />
        )}
      </AsyncSection>

      {scanFailed && data ? (
        <Notice tone="error" title="最近一次扫描失败">
          {data.lastError ?? '未知错误'}
        </Notice>
      ) : null}

      {enabled && autoFixBlocked ? (
        <Notice tone="warning">
          自动修复不会执行 · <Link to="/settings#dev">开发设置</Link>
        </Notice>
      ) : null}

      {enabled || (incidents.data?.total ?? 0) > 0 ? (
        <AsyncSection
          loading={incidents.loading}
          error={incidents.error}
          onRetry={refreshIncidents}
          skeleton={<ListSkeleton rows={4} />}
        >
          {incidents.data ? (
            <IncidentList incidents={incidents.data} onOpen={(id) => setDetailId(id)} />
          ) : null}
        </AsyncSection>
      ) : null}

      <AsyncSection
        loading={settings.loading}
        error={settings.error}
        onRetry={settings.reload}
        skeleton={
          <Card>
            <div className="card-head">
              <div>
                <h2 className="card-title">值守设置</h2>
              </div>
            </div>
            <ListSkeleton rows={4} />
          </Card>
        }
      >
        {settings.data ? (
          <WatchdogSettingsCard initial={settings.data} onSaved={refreshAll} showFlash={showFlash} />
        ) : (
          <Spinner />
        )}
      </AsyncSection>

      {detailId === null ? null : (
        <IncidentSheet
          incidentId={detailId}
          onClose={() => setDetailId(null)}
          onChanged={refreshAll}
          showFlash={showFlash}
        />
      )}
    </>
  );
}
