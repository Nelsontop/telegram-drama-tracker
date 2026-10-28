import { useState } from 'react';
import { api, toApiError } from '../api.ts';
import { describeUnknown, formatBytes, formatDateTime, formatRelative } from '../format.ts';
import { backupStateMeta } from '../labels.ts';
import { useAsyncData, useFlash } from '../hooks.ts';
import type { BackupDTO } from '../types.ts';
import {
  AsyncSection,
  Button,
  CodeBlock,
  EmptyState,
  FlashBar,
  Group,
  InfoTip,
  ListSkeleton,
  Notice,
  PageHeader,
  Pill,
  Sheet,
  Spinner,
} from '../components/Ui.tsx';

function verifySummary(result: Record<string, unknown>): { text: string; ok: boolean | null } {
  if (typeof result.ok === 'boolean') {
    return { text: result.ok ? '校验通过' : '校验失败', ok: result.ok };
  }
  if (typeof result.verified === 'boolean') {
    return { text: result.verified ? '校验通过' : '校验失败', ok: result.verified };
  }
  if (typeof result.message === 'string') return { text: result.message, ok: null };
  return { text: describeUnknown(result) || '校验完成', ok: null };
}

export function BackupPage() {
  const backups = useAsyncData(() => api.listBackups(), []);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [verifyingId, setVerifyingId] = useState<number | null>(null);
  const [verifyResults, setVerifyResults] = useState<Record<number, { text: string; ok: boolean | null }>>({});
  const [detailId, setDetailId] = useState<number | null>(null);
  const { flash, showFlash } = useFlash();

  const handleCreate = async () => {
    if (creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const backup = await api.createBackup();
      showFlash('success', `备份已创建${backup.id != null ? `（#${backup.id}）` : ''}`);
      backups.reload();
    } catch (reason) {
      setCreateError(toApiError(reason).message);
    } finally {
      setCreating(false);
    }
  };

  const handleVerify = async (backup: BackupDTO) => {
    if (verifyingId !== null) return;
    setVerifyingId(backup.id);
    try {
      const result = await api.verifyBackup(backup.id);
      setVerifyResults((previous) => ({ ...previous, [backup.id]: verifySummary(result) }));
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setVerifyingId(null);
    }
  };

  return (
    <>
      <PageHeader
        title={
          <>
            备份
            <InfoTip
              label="恢复说明"
              tip="恢复需停止应用后运行 node scripts/restore-backup.mjs；API 不会直接覆盖现有数据。恢复后可能需要重新扫码授权 Telegram。"
            />
          </>
        }
        actions={
          <Button variant="primary" icon="backup" loading={creating} onClick={() => void handleCreate()}>
            创建备份
          </Button>
        }
      />

      <FlashBar flash={flash} />

      {createError ? (
        <Notice tone="error" title="备份失败">
          {createError}
        </Notice>
      ) : null}

      <Group header="备份列表">        <AsyncSection loading={backups.loading} error={backups.error} onRetry={backups.reload}>
          {backups.data && backups.data.length > 0 ? (
            backups.data.map((backup) => {
              const state = backupStateMeta(backup.state);
              const verify = verifyResults[backup.id];
              return (
                <div className="backup-item" key={backup.id}>
                  <div className="backup-main">
                    <div className="backup-title-row">
                      <span className="backup-title">备份 #{backup.id}</span>
                      <Pill meta={state} />
                      {verify ? (
                        <Pill
                          meta={{
                            label: verify.text,
                            tone: verify.ok === false ? 'red' : verify.ok === true ? 'green' : 'gray',
                          }}
                          dot={false}
                        />
                      ) : null}
                    </div>
                    <p className="backup-sub">
                      {formatDateTime(backup.createdAt)}
                      {backup.completedAt ? ` · 完成于 ${formatRelative(backup.completedAt)}` : ''}
                      {typeof backup.sizeBytes === 'number' ? ` · ${formatBytes(backup.sizeBytes)}` : ''}
                    </p>
                    {backup.path ? <p className="mono wrap-anywhere backup-path">{backup.path}</p> : null}
                  </div>
                  <div className="backup-actions">
                    <Button size="sm" variant="secondary" loading={verifyingId === backup.id} onClick={() => void handleVerify(backup)}>
                      校验
                    </Button>
                    <Button size="sm" variant="plain" onClick={() => setDetailId(backup.id)}>
                      详情
                    </Button>
                  </div>
                </div>
              );
            })
          ) : (
            <EmptyState
              icon="backup"
              title="还没有备份"
              action={
                <Button variant="secondary" icon="backup" loading={creating} onClick={() => void handleCreate()}>
                  创建备份
                </Button>
              }
            />
          )}
        </AsyncSection>
      </Group>

      <BackupDetailSheet backupId={detailId} onClose={() => setDetailId(null)} />
    </>
  );
}

function BackupDetailSheet({ backupId, onClose }: { backupId: number | null; onClose: () => void }) {
  const detail = useAsyncData(
    () => (backupId == null ? Promise.resolve(null) : api.getBackup(backupId)),
    [backupId],
  );

  const record: Record<string, unknown> = detail.data ?? {};
  const steps = record.steps;
  const backup = record.backup as BackupDTO | undefined;
  const restore = record.restore as
    | { steps?: unknown; commands?: unknown; browserReauthHint?: unknown }
    | undefined;
  const restoreSteps = Array.isArray(restore?.steps)
    ? restore.steps
    : Array.isArray(steps)
      ? steps
      : null;
  const commands = Array.isArray(restore?.commands) ? restore.commands : [];
  const reauthHint = typeof restore?.browserReauthHint === 'string' ? restore.browserReauthHint : null;

  return (
    <Sheet open={backupId !== null} onClose={onClose} title={`备份详情 #${backupId ?? ''}`} wide>
      {detail.loading ? (
        <ListSkeleton rows={4} />
      ) : detail.error ? (
        <Notice tone="error">{detail.error.message}</Notice>
      ) : (
        <>
          {backup ? (
            <div className="kv-grid">
              <div className="kv">
                <span className="kv-label">状态</span>
                <span className="kv-value">
                  <Pill meta={backupStateMeta(backup.state)} />
                </span>
              </div>
              <div className="kv">
                <span className="kv-label">创建时间</span>
                <span className="kv-value">{formatDateTime(backup.createdAt)}</span>
              </div>
              <div className="kv">
                <span className="kv-label">大小</span>
                <span className="kv-value">{formatBytes(backup.sizeBytes)}</span>
              </div>
              <div className="kv kv-wide">
                <span className="kv-label">路径</span>
                <span className="kv-value mono wrap-anywhere">{backup.path ?? '—'}</span>
              </div>
            </div>
          ) : null}

          <div>
            <p className="kv-label">恢复步骤</p>
            {restoreSteps && restoreSteps.length > 0 ? (
              <ol className="plain-list">
                {restoreSteps.map((step, index) => (
                  <li key={index}>{describeUnknown(step)}</li>
                ))}
              </ol>
            ) : typeof steps === 'string' ? (
              <p className="muted wrap-anywhere">{steps}</p>
            ) : (
              <p className="muted">服务端未返回步骤说明。</p>
            )}
          </div>

          {commands.length > 0 ? (
            <div>
              <p className="kv-label">恢复命令</p>
              <CodeBlock>{commands.map((command) => describeUnknown(command)).join('\n')}</CodeBlock>
            </div>
          ) : null}

          {reauthHint ? <Notice tone="warning">{reauthHint}</Notice> : null}

          {record.manifest != null ? (
            <div>
              <p className="kv-label">manifest.json</p>
              <pre className="code-block-pre mono">{JSON.stringify(record.manifest, null, 2)}</pre>
            </div>
          ) : null}
        </>
      )}
      {detail.loading ? <Spinner size="sm" /> : null}
    </Sheet>
  );
}
