import { api } from '../../api.ts';
import { formatRelative } from '../../format.ts';
import { useAsyncData } from '../../hooks.ts';
import type { Tone } from '../../labels.ts';
import { Button, Card, EmptyState, ListSkeleton, Notice, Pill } from '../../components/Ui.tsx';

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

export function SystemAlertsCard() {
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
