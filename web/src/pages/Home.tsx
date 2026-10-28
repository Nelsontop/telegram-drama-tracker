import { api } from '../api.ts';
import { formatCount, formatRelative, truncate } from '../format.ts';
import { severityMeta, telegramStateMeta } from '../labels.ts';
import { useAsyncData } from '../hooks.ts';
import { AsyncSection, Button, EmptyState, Group, PageHeader, Pill, Row, RowIcon, StatTile } from '../components/Ui.tsx';

export function HomePage() {
  const summary = useAsyncData(() => api.getHomeSummary(), []);
  const events = useAsyncData(() => api.getRecentEvents(8), []);
  const data = summary.data;

  const telegram = telegramStateMeta(data?.telegram?.state);
  const mediaOk = data?.storage?.mediaOk;
  const mediaPill =
    mediaOk === true
      ? { label: '正常', tone: 'green' as const }
      : mediaOk === false
        ? { label: '异常', tone: 'red' as const }
        : { label: '未知', tone: 'gray' as const };

  return (
    <>
      <PageHeader
        title="首页"
        actions={
          <Button
            variant="plain"
            icon="refresh"
            onClick={() => {
              summary.reload();
              events.reload();
            }}
          >
            刷新
          </Button>
        }
      />

      <AsyncSection
        loading={summary.loading}
        error={summary.error}
        onRetry={summary.reload}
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
        <div className="stat-grid">
          <StatTile to="/library" icon="library" tone="blue" value={formatCount(data?.tracking)} label="正在追" />
          <StatTile
            to="/inventory"
            icon="checkCircle"
            tone="green"
            value={formatCount(data?.completedToday)}
            label="今日入库"
          />
          <StatTile to="/tasks" icon="download" tone="teal" value={formatCount(data?.downloading)} label="下载中" />
          <StatTile
            to="/tasks"
            icon="alert"
            tone="orange"
            value={formatCount(data?.needsAttention)}
            label="需要处理"
          />
        </div>
      </AsyncSection>

      <AsyncSection loading={summary.loading} error={summary.error} onRetry={summary.reload}>
        <Group header="连接与存储">
          <Row
            href="/sources"
            leading={<RowIcon name="sources" tone="blue" />}
            title="Telegram 连接"
            subtitle={data?.telegram?.state ? `状态：${telegram.label}` : '尚未获取状态'}
            trailing={<Pill meta={telegram} />}
          />
          <Row
            href="/sources"
            leading={<RowIcon name="wifi" tone="green" />}
            title="来源频道"
            trailing={`${formatCount(data?.sources?.healthy)} / ${formatCount(data?.sources?.count)}`}
          />
          <Row
            href="/settings"
            leading={<RowIcon name="database" tone="purple" />}
            title="媒体存储"
            subtitle={mediaOk === false ? (data?.storage?.reason ?? '媒体目录不可用') : undefined}
            trailing={<Pill meta={mediaPill} dot={false} />}
          />
          <Row
            href="/library"
            leading={<RowIcon name="film" tone="orange" />}
            title="缺失单集"
            trailing={`${formatCount(data?.missingTotal)} 集`}
          />
        </Group>
      </AsyncSection>

      <Group header="最近事件">
        <AsyncSection loading={events.loading} error={events.error} onRetry={events.reload}>
          {events.data && events.data.length > 0 ? (
            events.data.map((event, index) => (
              <Row
                key={event.id ?? index}
                leading={
                  <RowIcon
                    name={event.severity === 'error' || event.severity === 'warning' ? 'alert' : 'info'}
                    tone={severityMeta(event.severity).tone}
                  />
                }
                title={truncate(event.message ?? '（无消息内容）', 80)}
                subtitle={
                  <>
                    {event.category ?? '系统'} · {severityMeta(event.severity).label}
                  </>
                }
                trailing={<span className="row-time">{formatRelative(event.createdAt)}</span>}
              />
            ))
          ) : (
            <EmptyState icon="sparkle" title="暂无事件" description="执行下载或授权操作后会出现记录。" />
          )}
        </AsyncSection>
      </Group>

      <Group header="管理" className="mobile-only">
        <Row href="/sources" leading={<RowIcon name="sources" tone="blue" />} title="来源管理" />
        <Row href="/inventory" leading={<RowIcon name="inventory" tone="green" />} title="媒体库存" />
        <Row href="/import" leading={<RowIcon name="import" tone="purple" />} title="导入旧项目" />
        <Row href="/backup" leading={<RowIcon name="backup" tone="orange" />} title="备份与恢复" />
      </Group>
    </>
  );
}
