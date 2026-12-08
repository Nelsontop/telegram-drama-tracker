/**
 * 机器人搜片面板（@Youxiu_bot）：查片名 → 选一条结果 → 建剧/建集 → 加入下载队列。
 *
 * Selection tokens stay in component state and are never rendered: the result
 * table only exposes the row index, title and year/region columns.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api, toApiError, type ApiError } from '../api.ts';
import { botResultTitle } from '../dto.ts';
import { formatBytes } from '../format.ts';
import { Link, useRouter } from '../router.tsx';
import type {
  BotImportResult,
  BotResource,
  BotResultEntry,
  BotSearchPage,
  BotStatusDTO,
} from '../types.ts';
import { Icon } from './Icons.tsx';
import { Button, EmptyState, Field, KeyValue, ListSkeleton, Notice, Sheet, TextInput } from './Ui.tsx';
import '../styles/bot-query.css';

export interface BotQueryPanelProps {
  open: boolean;
  onClose: () => void;
  /** Prefilled query; the entry button passes the drama title it belongs to. */
  defaultQuery?: string;
  /** When set, the import adds an episode to this drama instead of creating one. */
  dramaId?: number;
  onImported?: (result: BotImportResult) => void;
}

type Phase = 'idle' | 'searching' | 'done';
type ImportMode = 'download' | 'import-only';

interface ImportOutcome extends BotImportResult {
  taskId: number | null;
  taskDuplicate: boolean;
  mode: ImportMode;
}

/** Codes with fixed UI copy; every other failure shows the server message as-is. */
const BOT_ERROR_COPY: Record<string, string> = {
  bot_disabled: '机器人查询已关闭',
  not_connected: 'Telegram 会话未连接',
  bot_subscription_required: '机器人要求先订阅指定频道，请在 Telegram 中订阅后重试',
  bot_resource_unavailable: '这条资源已失效，换一条结果再试',
  bot_no_result: '没有找到匹配的条目',
  adapter_busy: '浏览器会话正被占用，请稍后重试',
};

function botErrorText(error: ApiError): string {
  return BOT_ERROR_COPY[error.code] ?? error.message;
}

export function BotQueryPanel({ open, onClose, defaultQuery, dramaId, onImported }: BotQueryPanelProps) {
  const { navigate } = useRouter();
  const radioGroup = useId();

  const [status, setStatus] = useState<BotStatusDTO | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<ApiError | null>(null);

  const [query, setQuery] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [result, setResult] = useState<BotSearchPage | null>(null);
  const [searchError, setSearchError] = useState<ApiError | null>(null);

  const [selected, setSelected] = useState<BotResultEntry | null>(null);
  const [resource, setResource] = useState<BotResource | null>(null);
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState<ApiError | null>(null);

  const [importing, setImporting] = useState<ImportMode | null>(null);
  const [importError, setImportError] = useState<ApiError | null>(null);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);

  // Guards against two requests for the same click (row onClick + radio onChange)
  // and against a stale resolve reply landing on a newer selection.
  const selectedTokenRef = useRef<string | null>(null);
  const resolveSeq = useRef(0);
  const statusSeq = useRef(0);

  // The prefill is read when the panel opens. Keying the reset effect on the
  // value would wipe the panel whenever the parent page reloads its data (the
  // drama title briefly disappears after an import), including the success note.
  const defaultQueryRef = useRef(defaultQuery);
  defaultQueryRef.current = defaultQuery;

  const loadStatus = useCallback(async () => {
    const seq = ++statusSeq.current;
    setStatusLoading(true);
    setStatusError(null);
    try {
      const next = await api.getBotStatus();
      if (seq === statusSeq.current) setStatus(next);
    } catch (reason) {
      if (seq === statusSeq.current) setStatusError(toApiError(reason));
    } finally {
      if (seq === statusSeq.current) setStatusLoading(false);
    }
  }, []);

  // Reset the whole flow every time the panel opens; a half-filled previous
  // search must not leak into the next entry point.
  useEffect(() => {
    if (!open) return;
    setQuery(defaultQueryRef.current ?? '');
    setPhase('idle');
    setResult(null);
    setSearchError(null);
    setSelected(null);
    setResource(null);
    setResolving(false);
    setResolveError(null);
    setImporting(null);
    setImportError(null);
    setOutcome(null);
    selectedTokenRef.current = null;
    resolveSeq.current += 1;
    setStatus(null);
    void loadStatus();
    return () => {
      statusSeq.current += 1;
      resolveSeq.current += 1;
    };
  }, [open, loadStatus]);

  const blocked = status !== null && (!status.enabled || !status.sessionReady);
  const busy = phase === 'searching' || importing !== null;

  const runSearch = async (nextPage: number) => {
    const text = query.trim();
    if (!text || busy) return;
    setPhase('searching');
    setResult(null);
    setSearchError(null);
    setSelected(null);
    setResource(null);
    setResolveError(null);
    setImportError(null);
    setOutcome(null);
    selectedTokenRef.current = null;
    resolveSeq.current += 1;
    try {
      const page1 = await api.searchBot(text, nextPage);
      setResult(page1);
    } catch (reason) {
      setSearchError(toApiError(reason));
    } finally {
      setPhase('done');
    }
  };

  const selectResult = (entry: BotResultEntry) => {
    // One click fires both the radio change and the row click; a settled
    // selection must not re-resolve, but a failed one may be retried.
    if (selectedTokenRef.current === entry.token && resolveError === null) return;
    selectedTokenRef.current = entry.token;
    const seq = ++resolveSeq.current;
    setSelected(entry);
    setResource(null);
    setResolveError(null);
    setImportError(null);
    setOutcome(null);
    setResolving(true);
    void api
      .resolveBot(entry.token)
      .then((next) => {
        if (seq !== resolveSeq.current) return;
        setResource(next);
      })
      .catch((reason: unknown) => {
        if (seq !== resolveSeq.current) return;
        setResolveError(toApiError(reason));
      })
      .finally(() => {
        if (seq === resolveSeq.current) setResolving(false);
      });
  };

  const runImport = async (mode: ImportMode) => {
    if (!selected || !resource || importing !== null) return;
    setImporting(mode);
    setImportError(null);
    setOutcome(null);
    try {
      const payload: { token: string; dramaId?: number | null; episode?: number | null } = {
        token: selected.token,
      };
      if (dramaId !== undefined) payload.dramaId = dramaId;
      if (selected.episode !== null) payload.episode = selected.episode;
      const imported = await api.importBot(payload);
      let taskId: number | null = null;
      let taskDuplicate = false;
      if (mode === 'download') {
        const queued = await api.downloadCandidate(imported.candidateId);
        taskId = queued.task?.id ?? null;
        taskDuplicate = queued.duplicate;
      }
      setOutcome({ ...imported, taskId, taskDuplicate, mode });
      onImported?.(imported);
    } catch (reason) {
      setImportError(toApiError(reason));
    } finally {
      setImporting(null);
    }
  };

  const errorNotice = (error: ApiError) => (
    <Notice tone="error">
      <div className="bot-error">
        <span>{botErrorText(error)}</span>
        {error.code === 'not_connected' ? (
          <Button size="sm" variant="secondary" icon="wifi" onClick={() => navigate('/sources')}>
            去连接
          </Button>
        ) : null}
      </div>
    </Notice>
  );

  const totalPages = result?.totalPages ?? 1;
  const currentPage = result?.page ?? 1;
  const hasResults = (result?.results.length ?? 0) > 0;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      wide
      title="机器人搜片"
      footer={
        <>
          {resource ? <span className="bot-foot-hint">下载单集最大约 1.4 GiB</span> : null}
          <Button variant="plain" onClick={onClose}>
            关闭
          </Button>
          <Button
            variant="secondary"
            loading={importing === 'import-only'}
            disabled={!resource || importing !== null}
            onClick={() => void runImport('import-only')}
          >
            {dramaId !== undefined ? '仅加入本剧' : '仅建剧'}
          </Button>
          <Button
            variant="primary"
            loading={importing === 'download'}
            disabled={!resource || importing !== null}
            onClick={() => void runImport('download')}
          >
            {dramaId !== undefined ? '加入本剧并下载' : '建剧并下载'}
          </Button>
        </>
      }
    >
      {statusError ? (
        <Notice tone="error">
          <div className="bot-error">
            <span>{statusError.message}</span>
            <Button size="sm" variant="secondary" icon="refresh" loading={statusLoading} onClick={() => void loadStatus()}>
              重试
            </Button>
          </div>
        </Notice>
      ) : null}

      {status && !status.enabled ? <Notice tone="warning">机器人查询已关闭</Notice> : null}

      {status && status.enabled && !status.sessionReady ? (
        <Notice tone="warning">
          <div className="bot-error">
            <span>Telegram 会话未连接</span>
            <Button size="sm" variant="secondary" icon="wifi" onClick={() => navigate('/sources')}>
              去连接
            </Button>
          </div>
        </Notice>
      ) : null}

      <form
        className="bot-search"
        onSubmit={(event) => {
          event.preventDefault();
          void runSearch(1);
        }}
      >
        <Field label="片名">
          <TextInput
            value={query}
            autoFocus
            onChange={(event) => setQuery(event.target.value)}
            placeholder="输入片名"
            enterKeyHint="search"
            maxLength={64}
          />
        </Field>
        <Button
          type="submit"
          variant="primary"
          icon="search"
          loading={phase === 'searching'}
          disabled={!query.trim() || blocked || statusLoading || importing !== null}
        >
          查询
        </Button>
      </form>

      {/* 422 bot_no_result 是「查到了，但没有条目」而不是失败：用空状态表达。 */}
      {searchError && searchError.code !== 'bot_no_result' ? errorNotice(searchError) : null}

      {phase === 'searching' ? <ListSkeleton rows={6} /> : null}

      {searchError?.code === 'bot_no_result' ? <EmptyState icon="search" title="没有匹配结果" /> : null}

      {phase === 'done' && result && !hasResults && !searchError ? (
        <EmptyState icon="search" title="没有匹配结果" />
      ) : null}

      {hasResults && result ? (
        <>
          <div className="bot-table-scroll">
            <table className="bot-table" aria-label="机器人查询结果">
              <thead>
                <tr>
                  <th scope="col" className="bot-col-index">
                    序号
                  </th>
                  <th scope="col">片名</th>
                  <th scope="col" className="bot-col-episode">
                    集数
                  </th>
                  <th scope="col" className="bot-col-year">
                    年份
                  </th>
                  <th scope="col" className="bot-col-region">
                    地区
                  </th>
                </tr>
              </thead>
              <tbody>
                {result.results.map((entry) => {
                  const active = selected?.token === entry.token;
                  return (
                    <tr
                      key={entry.index}
                      data-selected={active || undefined}
                      onClick={() => selectResult(entry)}
                    >
                      <td className="bot-cell-index">
                        <input
                          type="radio"
                          name={radioGroup}
                          checked={active}
                          onChange={() => selectResult(entry)}
                          aria-label={`选择第 ${entry.index} 条：${entry.title}`}
                        />
                        <span aria-hidden="true">{entry.index}</span>
                      </td>
                      <td>
                        <span className="bot-title" title={entry.title}>
                          {botResultTitle(entry)}
                        </span>
                      </td>
                      <td className="bot-cell-num">{entry.episode ?? '—'}</td>
                      <td className="bot-cell-num">{entry.year ?? '—'}</td>
                      <td className="bot-cell-region">{entry.region ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="bot-pager">
            <span className="bot-pager-text">
              第 {currentPage}/{totalPages} 页 · {result.totalCount} 条
            </span>
            <div className="bot-pager-actions">
              <Button
                size="sm"
                variant="plain"
                icon="chevronLeft"
                disabled={phase === 'searching' || currentPage <= 1 || importing !== null}
                onClick={() => void runSearch(currentPage - 1)}
              >
                上一页
              </Button>
              <Button
                size="sm"
                variant="plain"
                icon="chevronRight"
                disabled={phase === 'searching' || currentPage >= totalPages || importing !== null}
                onClick={() => void runSearch(currentPage + 1)}
              >
                下一页
              </Button>
            </div>
          </div>
        </>
      ) : null}

      {resolving ? <ListSkeleton rows={2} /> : null}

      {resolveError ? errorNotice(resolveError) : null}

      {resource && !resolving ? (
        <div className="bot-resource">
          <p className="bot-file">
            <Icon name="film" size={18} />
            <span className="bot-file-name" title={resource.fileName}>
              {resource.fileName}
            </span>
          </p>
          <div className="kv-grid">
            <KeyValue label="大小" value={formatBytes(resource.sizeBytes)} />
            <KeyValue label="类型" value={resource.mimeType ?? '—'} mono />
          </div>
        </div>
      ) : null}

      {importError ? errorNotice(importError) : null}

      {outcome ? (
        <Notice
          tone="success"
          title={
            outcome.mode === 'download'
              ? dramaId !== undefined
                ? '已加入下载队列'
                : '已建剧并加入下载队列'
              : dramaId !== undefined
                ? '已加入本剧'
                : '已建剧'
          }
        >
          <div className="bot-outcome">
            <span>
              {outcome.taskId !== null ? `任务 #${outcome.taskId}` : `候选 #${outcome.candidateId}`}
              {outcome.duplicate ? ' · 已有相同资源' : ''}
              {outcome.taskDuplicate ? ' · 下载任务已存在' : ''}
            </span>
            <div className="bot-outcome-links">
              <Link to={`/dramas/${outcome.dramaId}`}>打开剧集</Link>
              {outcome.mode === 'download' ? <Link to="/tasks?state=active">查看任务</Link> : null}
            </div>
          </div>
        </Notice>
      ) : null}
    </Sheet>
  );
}
