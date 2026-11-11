import { useState } from 'react';
import { api, toApiError } from '../../api.ts';
import { formatRelative } from '../../format.ts';
import { useAsyncData } from '../../hooks.ts';
import { DEV_ACTIVE_STATUSES } from '../../devStatus.ts';
import { devJobStatusMeta } from '../../labels.ts';
import type { DevBriefDTO, DevJobDTO, DevJobDetailResponse } from '../../types.ts';
import {
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Field,
  InfoTip,
  ListSkeleton,
  Notice,
  Pill,
  Sheet,
  TextArea,
  TextInput,
  Toggle,
} from '../../components/Ui.tsx';
import { useSettingsForm } from './SettingsForm.tsx';

const DEV_BRIEF_FIELDS: ReadonlyArray<{ key: keyof DevBriefDTO; label: string }> = [
  { key: 'goal', label: '目标' },
  { key: 'current', label: '现状' },
  { key: 'expected', label: '期望' },
  { key: 'acceptance', label: '验收标准' },
  { key: 'outOfScope', label: '范围外' },
  { key: 'risk', label: '风险' },
];

export function DevAgentCard() {
  const { settings, dev, setDev, save, saving, refreshDev } = useSettingsForm();
  const jobs = useAsyncData(() => api.listDevJobs({ limit: 10 }), []);
  const [notice, setNotice] = useState<{ tone: 'success' | 'error' | 'info'; text: string } | null>(
    null,
  );
  const [cancelling, setCancelling] = useState<number | null>(null);
  const [cancelTarget, setCancelTarget] = useState<DevJobDTO | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [detail, setDetail] = useState<DevJobDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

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
    if (!dev || saving) return;
    setNotice(null);
    const message = await save('dev');
    setNotice(
      message
        ? { tone: 'error', text: message }
        : { tone: 'success', text: '开发设置已保存' },
    );
  };

  if (settings.loading && !dev) {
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
              refreshDev();
              jobs.reload();
            }}
          >
            刷新
          </Button>
          <Button variant="primary" icon="check" loading={saving} disabled={!dev} onClick={() => void handleSave()}>
            保存开发设置
          </Button>
        </div>
      </div>

      {notice ? (
        <Notice tone={notice.tone} onDismiss={() => setNotice(null)}>
          {notice.text}
        </Notice>
      ) : null}

      {dev ? (
        <div className="form-grid">
          <div className="row row-static">
            <span className="row-main">
              <span className="row-title">启用自动开发</span>
            </span>
            <Toggle
              checked={dev.enabled}
              onChange={(enabled) => setDev({ enabled })}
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
              value={dev.groupAllowlistText}
              rows={3}
              placeholder={'group_openid（每行一个）'}
              onChange={(event) => setDev({ groupAllowlistText: event.target.value })}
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
              value={dev.ownerAllowlistText}
              rows={3}
              placeholder={'member_openid（每行一个）'}
              onChange={(event) => setDev({ ownerAllowlistText: event.target.value })}
            />
          </Field>

          <div className="row row-static">
            <span className="row-main">
              <span className="row-title">
                自动上线
                <InfoTip
                  label="自动上线说明"
                  tone="warning"
                  tip="开启后，验收通过的改动会自动合并到 main、重启服务并 push；失败自动回滚。"
                />
              </span>
            </span>
            <Toggle
              checked={dev.autoMergeEnabled}
              onChange={(autoMergeEnabled) =>
                setDev({
                  autoMergeEnabled,
                  phaseCEnabled: autoMergeEnabled ? dev.phaseCEnabled : false,
                })
              }
              label="自动上线"
            />
          </div>

          <div className="row row-static">
            <span className="row-main">
              <span className="row-title">
                大改动与迁移也自动上线
                <InfoTip
                  label="大改动上线说明"
                  tone="warning"
                  tip="允许 L 级改动、数据库迁移和前端产物自动上线；QQ/开发/认证/设置、依赖等受保护路径仍只出分支。"
                />
              </span>
            </span>
            <Toggle
              checked={dev.phaseCEnabled}
              disabled={!dev.autoMergeEnabled}
              onChange={(phaseCEnabled) => setDev({ phaseCEnabled })}
              label="大改动与迁移也自动上线"
            />
          </div>

          <div className="form-grid two">
            <Field label="单任务最长（分钟）" hint="1–1440">
              <TextInput
                inputMode="numeric"
                value={dev.maxRuntimeMinutes}
                onChange={(event) => setDev({ maxRuntimeMinutes: event.target.value })}
              />
            </Field>
            <Field label="每日上限" hint="1–100">
              <TextInput
                inputMode="numeric"
                value={dev.dailyLimit}
                onChange={(event) => setDev({ dailyLimit: event.target.value })}
              />
            </Field>
          </div>

          <div className="form-grid two">
            <Field label="每群每小时" hint="1–100">
              <TextInput
                inputMode="numeric"
                value={dev.hourlyPerGroup}
                onChange={(event) => setDev({ hourlyPerGroup: event.target.value })}
              />
            </Field>
            <Field label="澄清超时（分钟）" hint="1–1440">
              <TextInput
                inputMode="numeric"
                value={dev.clarifyTimeoutMinutes}
                onChange={(event) => setDev({ clarifyTimeoutMinutes: event.target.value })}
              />
            </Field>
          </div>

          <div className="form-grid two">
            <Field label="最大澄清轮次" hint="1–10">
              <TextInput
                inputMode="numeric"
                value={dev.maxClarifyRounds}
                onChange={(event) => setDev({ maxClarifyRounds: event.target.value })}
              />
            </Field>
          </div>
        </div>
      ) : null}

      <div className="qq-section">
        <p className="qq-section-title">最近任务</p>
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
          <div className="qq-command-list">
            {recentJobs.map((job) => (
              <div className="qq-command" key={job.id}>
                <div className="qq-command-head">
                  <span className="qq-command-time">#{job.id}</span>
                  <span className="qq-command-badges">
                    <Pill meta={devJobStatusMeta(job.status)} dot={false} />
                    {job.risk ? (
                      <Pill
                        meta={{ label: job.risk, tone: job.risk === 'high' ? 'red' : 'gray' }}
                        dot={false}
                      />
                    ) : null}
                  </span>
                </div>
                <p className="qq-command-text">
                  {job.title || job.requestText || `任务 #${job.id}`}
                </p>
                <div className="qq-command-meta">
                  {job.branch ? <span className="mono">{job.branch}</span> : null}
                  <span>更新 {formatRelative(job.updatedAt || job.createdAt)}</span>
                </div>
                <div className="qq-test-actions">
                  <Button size="sm" variant="secondary" onClick={() => void openDetail(job.id)}>
                    查看
                  </Button>
                  {DEV_ACTIVE_STATUSES.includes(job.status) ? (
                    <Button
                      size="sm"
                      variant="destructive"
                      loading={cancelling === job.id}
                      disabled={cancelling !== null}
                      onClick={() => setCancelTarget(job)}
                    >
                      取消
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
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
              <Pill meta={devJobStatusMeta(detail.job.status)} dot={false} />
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
