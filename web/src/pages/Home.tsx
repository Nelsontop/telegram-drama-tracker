import { Fragment, useEffect, useMemo, useState } from 'react';
import type { AppEventDTO } from '../types.ts';
import { api, openEventStream } from '../api.ts';
import {
  formatCount,
  formatDateTime,
  formatRelative,
  shortenEventIds,
  truncate,
} from '../format.ts';
import { eventCategoryLabel, severityMeta, telegramStateMeta } from '../labels.ts';
import { useAsyncData } from '../hooks.ts';
import { Link } from '../router.tsx';
import {
  AsyncSection,
  Button,
  EmptyState,
  Group,
  PageHeader,
  Pill,
  Row,
  RowIcon,
  SegmentedControl,
  StatTile,
} from '../components/Ui.tsx';

/** Alerts closer together than this are folded into one row. */
const ALERT_GROUP_WINDOW_MS = 10 * 60 * 1000;
const EVENT_TITLE_MAX = 60;

type AttentionFilter = 'all' | 'tasks' | 'missing' | 'sources';
const ATTENTION_FILTERS: ReadonlyArray<{ value: AttentionFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'tasks', label: '任务' },
  { value: 'missing', label: '缺集' },
  { value: 'sources', label: '来源' },
];

interface HomeEventGroup {
  key: string;
  events: AppEventDTO[];
}

function isAlertEvent(event: AppEventDTO): boolean {
  return (
    Boolean(event.category?.startsWith('alert.')) &&
    (event.severity === 'error' || event.severity === 'warning')
  );
}

/**
 * Folds consecutive alert errors/warnings that arrive within 10 minutes into a
 * single row. Order is preserved and a non-alert event always breaks a run, so
 * nothing is reordered or merged across unrelated activity.
 */
function groupHomeEvents(events: AppEventDTO[]): HomeEventGroup[] {
  const groups: HomeEventGroup[] = [];

  events.forEach((event, index) => {
    if (isAlertEvent(event)) {
      const previousGroup = groups[groups.length - 1];
      const previousEvent = previousGroup?.events[previousGroup.events.length - 1];
      if (previousGroup && previousEvent && isAlertEvent(previousEvent)) {
        const previousTime = Date.parse(previousEvent.createdAt ?? '');
        const currentTime = Date.parse(event.createdAt ?? '');
        if (
          Number.isFinite(previousTime) &&
          Number.isFinite(currentTime) &&
          Math.abs(previousTime - currentTime) <= ALERT_GROUP_WINDOW_MS
        ) {
          previousGroup.events.push(event);
          return;
        }
      }
    }
    groups.push({ key: `${event.id ?? 'event'}-${index}`, events: [event] });
  });

  return groups;
}

/** Detail link is only offered for ref types that have a real route. */
function eventRefLink(event: AppEventDTO): { to: string; label: string } | null {
  const refId = event.refId?.trim();
  if (!refId) return null;
  if (event.refType === 'source' || event.refType === 'sources') {
    return { to: '/sources', label: '查看来源' };
  }
  if (event.refType === 'drama') {
    return { to: `/dramas/${encodeURIComponent(refId)}`, label: '查看剧集' };
  }
  return null;
}

export function HomePage() {
  const summary = useAsyncData(() => api.getHomeSummary(), []);
  const events = useAsyncData(() => api.getRecentEvents(8), []);
  const data = summary.data;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [attentionFilter, setAttentionFilter] = useState<AttentionFilter>('all');

  const groups = useMemo(() => groupHomeEvents(events.data ?? []), [events.data]);

  useEffect(() => {
    let debounce: number | null = null;
    let reconnect: number | null = null;
    let close: (() => void) | null = null;
    let disposed = false;

    const connect = () => {
      close = openEventStream({
        onEvent: () => {
          if (debounce !== null) window.clearTimeout(debounce);
          debounce = window.setTimeout(() => {
            debounce = null;
            if (disposed) return;
            summary.reload();
            events.reload();
          }, 500);
        },
        onError: () => {
          close?.();
          close = null;
          if (disposed || reconnect !== null) return;
          reconnect = window.setTimeout(() => {
            reconnect = null;
            if (!disposed) connect();
          }, 30_000);
        },
      });
    };

    connect();

    return () => {
      disposed = true;
      if (debounce !== null) window.clearTimeout(debounce);
      if (reconnect !== null) window.clearTimeout(reconnect);
      close?.();
    };
  }, [summary.reload, events.reload]);

  const toggleGroup = (key: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const telegram = telegramStateMeta(data?.telegram?.state);
  const mediaOk = data?.storage?.mediaOk;
  const sourceCount = data?.sources?.count;
  const healthySources = data?.sources?.healthy;
  const uncheckedSources = sourceCount !== undefined && healthySources !== undefined
    ? Math.max(0, sourceCount - healthySources)
    : 0;
  const showTasks =
    (attentionFilter === 'all' || attentionFilter === 'tasks') && (data?.needsAttention ?? 0) > 0;
  const showMissing =
    (attentionFilter === 'all' || attentionFilter === 'missing') && (data?.missingTotal ?? 0) > 0;
  const showSources =
    (attentionFilter === 'all' || attentionFilter === 'sources') && uncheckedSources > 0;
  const mediaPill =
    mediaOk === true
      ? { label: '正常', tone: 'green' as const }
      : mediaOk === false
        ? { label: '异常', tone: 'red' as const }
        : { label: '未知', tone: 'gray' as const };

  return (
    <>
      <PageHeader
        title="追剧总览"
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
          <StatTile to="/library" icon="library" tone="blue" value={formatCount(data?.tracking)} label="追踪剧集" />
          <StatTile
            to="/inventory"
            icon="checkCircle"
            tone="green"
            value={formatCount(data?.completedToday)}
            label="今日入库"
          />
          <StatTile
            to="/library?missing=1"
            icon="film"
            tone="purple"
            value={formatCount(data?.missingTotal)}
            label="已播缺集"
          />
          <StatTile to="/tasks?state=active" icon="download" tone="teal" value={formatCount(data?.downloading)} label="进行中" />
        </div>
      </AsyncSection>

      <AsyncSection loading={summary.loading} error={summary.error} onRetry={summary.reload}>
        <Group
          header="待处理"
          className="home-attention"
          headerAction={
            <SegmentedControl
              ariaLabel="待处理分类"
              options={ATTENTION_FILTERS}
              value={attentionFilter}
              onChange={setAttentionFilter}
            />
          }
        >
          {showTasks ? (
            <Row
              href="/tasks"
              leading={<RowIcon name="alert" tone="orange" />}
              title="下载任务待处理"
              subtitle="查看失败、等待或需要人工处理的任务"
              trailing={`${formatCount(data?.needsAttention)} 项`}
            />
          ) : null}
          {showMissing ? (
            <Row
              href="/library?missing=1"
              leading={<RowIcon name="film" tone="purple" />}
              title="已播缺集"
              trailing={`${formatCount(data?.missingTotal)} 集`}
            />
          ) : null}
          {showSources ? (
            <Row
              href="/sources"
              leading={<RowIcon name="sources" tone="orange" />}
              title="来源频道待检查"
              trailing={`${formatCount(uncheckedSources)} 个`}
            />
          ) : null}
          {!showTasks && !showMissing && !showSources ? (
            <EmptyState icon="checkCircle" title="当前分类暂无待处理事项" />
          ) : null}
        </Group>
      </AsyncSection>

      <AsyncSection loading={summary.loading} error={summary.error} onRetry={summary.reload}>
        <Group header="连接与存储">
          <Row
            href="/sources"
            leading={<RowIcon name="sources" tone="blue" />}
            title="Telegram 连接"
            subtitle={data?.telegram?.state ? undefined : '尚未获取状态'}
            trailing={<Pill meta={telegram} />}
          />
          <Row
            href="/sources"
            leading={<RowIcon name="wifi" tone="green" />}
            title="来源频道"
            trailing={`${formatCount(data?.sources?.healthy)} / ${formatCount(data?.sources?.count)}`}
          />
          <Row
            href="/settings#settings-downloads"
            leading={<RowIcon name="database" tone="purple" />}
            title="媒体存储"
            subtitle={mediaOk === false ? (data?.storage?.reason ?? '媒体目录不可用') : undefined}
            trailing={<Pill meta={mediaPill} dot={false} />}
          />
          <Row href="/watchdog" leading={<RowIcon name="shield" tone="blue" />} title="自动值守" />
          <Row
            href="/settings#settings-system"
            leading={<RowIcon name="settings" tone="gray" />}
            title="系统诊断"
          />
        </Group>
      </AsyncSection>

      <Group header="最近事件" className="home-events">
        <AsyncSection loading={events.loading} error={events.error} onRetry={events.reload}>
          {groups.length > 0 ? (
            groups.map((group) => {
              const first = group.events[0]!;
              const count = group.events.length;
              const isGrouped = count > 1;
              const isOpen = expanded.has(group.key);
              const tone = severityMeta(first.severity).tone;
              const title = truncate(
                shortenEventIds(first.message ?? '（无消息内容）'),
                EVENT_TITLE_MAX,
              );
              const refLink = eventRefLink(first);

              return (
                <Fragment key={group.key}>
                  <Row
                    className="event-row"
                    leading={
                      <RowIcon
                        name={first.severity === 'error' || first.severity === 'warning' ? 'alert' : 'info'}
                        tone={tone}
                      />
                    }
                    title={title}
                    subtitle={
                      isGrouped ? (
                        `告警 · ${count} 条`
                      ) : (
                        <>
                          {eventCategoryLabel(first.category)} · {severityMeta(first.severity).label}
                        </>
                      )
                    }
                    trailing={
                      <>
                        {isGrouped ? (
                          <Pill meta={{ label: `×${count}`, tone }} dot={false} />
                        ) : null}
                        <span className="row-time">{formatRelative(first.createdAt)}</span>
                      </>
                    }
                    onClick={() => toggleGroup(group.key)}
                    ariaExpanded={isOpen}
                  />
                  {isOpen ? (
                    <div className="event-panel">
                      {isGrouped ? (
                        <ul className="event-detail-list">
                          {group.events.map((event, index) => (
                            <li className="event-detail-item" key={`${event.id ?? 'event'}-${index}`}>
                              <p className="event-detail-message">
                                {shortenEventIds(event.message ?? '（无消息内容）')}
                              </p>
                              <span className="event-detail-time">{formatDateTime(event.createdAt)}</span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <>
                          <p className="event-detail-message">
                            {shortenEventIds(first.message ?? '（无消息内容）')}
                          </p>
                          <div className="event-detail-meta">
                            <span>{formatDateTime(first.createdAt)}</span>
                            <span>{eventCategoryLabel(first.category)}</span>
                            {refLink ? (
                              <Link className="event-detail-link" to={refLink.to}>
                                {refLink.label}
                              </Link>
                            ) : null}
                          </div>
                        </>
                      )}
                    </div>
                  ) : null}
                </Fragment>
              );
            })
          ) : (
            <EmptyState icon="sparkle" title="暂无事件" description="执行下载或授权操作后会出现记录。" />
          )}
        </AsyncSection>
      </Group>

      <Group header="管理" className="mobile-only">
        <Row href="/sources" leading={<RowIcon name="sources" tone="blue" />} title="来源管理" />
        <Row href="/inventory" leading={<RowIcon name="inventory" tone="green" />} title="媒体库" />
        <Row href="/backup" leading={<RowIcon name="backup" tone="orange" />} title="备份与恢复" />
      </Group>
    </>
  );
}
