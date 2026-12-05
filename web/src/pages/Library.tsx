import { useEffect, useId, useMemo, useState } from 'react';
import { api, dramaPosterSrc, toApiError } from '../api.ts';
import { dramaStatusMeta } from '../labels.ts';
import { formatRelative, initialOf, percent } from '../format.ts';
import { useAsyncData, useDebouncedValue, useFlash } from '../hooks.ts';
import { Link, useEnumSearchParam, useSearchParam } from '../router.tsx';
import type { DramaCreatePayload, DramaDTO } from '../types.ts';
import {
  AsyncSection,
  Button,
  EmptyState,
  Field,
  FlashBar,
  Group,
  Notice,
  PageHeader,
  Pill,
  SegmentedControl,
  Select,
  Sheet,
  TextArea,
  TextInput,
  Toolbar,
} from '../components/Ui.tsx';
import { Icon } from '../components/Icons.tsx';
import { BotQueryPanel } from '../components/BotQueryPanel.tsx';

type StatusFilter = 'all' | 'watching' | 'completed' | 'paused';
type MediaTypeFilter = 'all' | 'tv' | 'variety' | 'movie';
type SortKey = 'updated' | 'progress' | 'title';

const STATUS_OPTIONS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'watching', label: '追更中' },
  { value: 'completed', label: '已完结' },
  { value: 'paused', label: '已暂停' },
];

const STATUS_KEYS = ['all', 'watching', 'completed', 'paused'] as const;

/** `unknown` is deliberately absent: it only shows under 全部, never guessed. */
const MEDIA_TYPE_OPTIONS: ReadonlyArray<{ value: MediaTypeFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'tv', label: '电视剧' },
  { value: 'variety', label: '综艺节目' },
  { value: 'movie', label: '电影' },
];

const MEDIA_TYPE_KEYS = ['all', 'tv', 'variety', 'movie'] as const;

const SORT_KEYS = ['updated', 'progress', 'title'] as const;

const SORT_OPTIONS: ReadonlyArray<{ value: SortKey; label: string }> = [
  { value: 'updated', label: '最近更新' },
  { value: 'progress', label: '进度' },
  { value: 'title', label: '标题' },
];

/**
 * Fixed section order under 全部: 电视剧 → 综艺节目 → 电影 → 未分类 (only when non-empty).
 * `未分类` collects everything that is none of the three known types; nothing is guessed.
 */
const LIBRARY_SECTIONS: ReadonlyArray<{
  key: string;
  title: string;
  match: (drama: DramaDTO) => boolean;
}> = [
  { key: 'tv', title: '电视剧', match: (drama) => drama.mediaType === 'tv' },
  { key: 'variety', title: '综艺节目', match: (drama) => drama.mediaType === 'variety' },
  { key: 'movie', title: '电影', match: (drama) => drama.mediaType === 'movie' },
  {
    key: 'unknown',
    title: '未分类',
    match: (drama) =>
      drama.mediaType !== 'tv' && drama.mediaType !== 'variety' && drama.mediaType !== 'movie',
  },
];

const POSTER_GRADIENTS = [
  'linear-gradient(150deg, #0a84ff, #5e5ce6)',
  'linear-gradient(150deg, #30b0c7, #0a84ff)',
  'linear-gradient(150deg, #af52de, #5e5ce6)',
  'linear-gradient(150deg, #ff9f0a, #ff375f)',
  'linear-gradient(150deg, #34c759, #30b0c7)',
  'linear-gradient(150deg, #5e5ce6, #af52de)',
];

interface CreateFormState {
  title: string;
  year: string;
  totalEpisodes: string;
  aliases: string;
  status: string;
  mediaType: string;
  posterUrl: string;
  notes: string;
}

const EMPTY_FORM: CreateFormState = {
  title: '',
  year: '',
  totalEpisodes: '',
  aliases: '',
  status: 'watching',
  mediaType: 'unknown',
  posterUrl: '',
  notes: '',
};

function mediaTypeMeta(
  mediaType?: string | null,
): { label: string; tone: 'blue' | 'green' | 'purple' } | null {
  if (mediaType === 'tv') return { label: '电视剧', tone: 'blue' };
  if (mediaType === 'variety') return { label: '综艺节目', tone: 'green' };
  if (mediaType === 'movie') return { label: '电影', tone: 'purple' };
  return null;
}

function splitAliases(text: string): string[] {
  return text
    .split(/[,，\n]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function optionalInt(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const value = Number.parseInt(trimmed, 10);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function updatedTimestamp(drama: DramaDTO): number {
  const parsed = Date.parse(drama.updatedAt ?? '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function ingestedRatio(drama: DramaDTO): number {
  const progress = drama.progress;
  if (!progress) return 0;
  return progress.have / (progress.total || 1);
}

function compareDramas(left: DramaDTO, right: DramaDTO, sort: SortKey): number {
  if (sort === 'progress') {
    const delta = ingestedRatio(right) - ingestedRatio(left);
    return delta !== 0 ? delta : updatedTimestamp(right) - updatedTimestamp(left);
  }
  if (sort === 'title') return left.title.localeCompare(right.title, 'zh-CN');
  return updatedTimestamp(right) - updatedTimestamp(left);
}

export function LibraryPage() {
  const [mediaType, setMediaType] = useEnumSearchParam<MediaTypeFilter>(
    'type',
    MEDIA_TYPE_KEYS,
    'all',
  );
  const [status, setStatus] = useEnumSearchParam<StatusFilter>('status', STATUS_KEYS, 'all');
  const [query, setQuery] = useSearchParam('q');
  const [missingParam, setMissingParam] = useSearchParam('missing');
  const [sort, setSort] = useEnumSearchParam<SortKey>('sort', SORT_KEYS, 'updated');
  const missingOnly = missingParam === '1';
  const debouncedQuery = useDebouncedValue(query, 300);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [botOpen, setBotOpen] = useState(false);
  const [form, setForm] = useState<CreateFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const { flash, showFlash } = useFlash();

  // The list endpoint returns the whole library; every filter below is applied
  // client-side so type/status/search/missing compose without extra requests.
  const dramas = useAsyncData(() => api.listDramas(), []);

  const visibleDramas = useMemo(() => {
    const needle = debouncedQuery.trim().toLowerCase();
    const items = (dramas.data ?? []).filter((drama) => {
      // `unknown` (or a missing field) matches no type tab on purpose: only 全部
      // lists it, we never guess tv/movie.
      if (mediaType !== 'all' && drama.mediaType !== mediaType) return false;
      if (status !== 'all' && drama.status !== status) return false;
      if (missingOnly && (drama.progress?.missing ?? 0) <= 0) return false;
      if (needle) {
        const haystack = [drama.title ?? '', ...(drama.aliases ?? [])];
        if (!haystack.some((text) => text.toLowerCase().includes(needle))) return false;
      }
      return true;
    });
    return items.sort((left, right) => compareDramas(left, right, sort));
  }, [dramas.data, mediaType, status, missingOnly, debouncedQuery, sort]);

  // Under 全部 the filtered list splits into fixed-order sections; a type filter
  // renders one grid only, because the active tab already names the type.
  const sections = useMemo(() => {
    if (mediaType !== 'all') return null;
    return LIBRARY_SECTIONS.map((section) => ({
      ...section,
      items: visibleDramas.filter(section.match),
    })).filter((section) => section.items.length > 0);
  }, [mediaType, visibleDramas]);
  const sectionId = useId();

  const renderGrid = (items: DramaDTO[]) => (
    <div className="drama-grid">
      {items.map((drama) => (
        <DramaCard key={drama.id} drama={drama} />
      ))}
    </div>
  );

  const clearFilters = () => {
    setMediaType('all');
    setStatus('all');
    setQuery('');
    setMissingParam('');
  };

  const openSheet = () => {
    setForm(EMPTY_FORM);
    setFormError(null);
    setSheetOpen(true);
  };

  const handleCreate = async () => {
    if (submitting) return;
    if (!form.title.trim()) {
      setFormError('请输入剧名');
      return;
    }
    const payload: DramaCreatePayload = {
      title: form.title.trim(),
      status: form.status,
    };
    if (
      form.mediaType === 'tv' ||
      form.mediaType === 'variety' ||
      form.mediaType === 'movie'
    ) {
      payload.mediaType = form.mediaType;
    }
    const year = optionalInt(form.year);
    if (year !== undefined) payload.year = year;
    const totalEpisodes = optionalInt(form.totalEpisodes);
    if (totalEpisodes !== undefined) payload.totalEpisodes = totalEpisodes;
    const aliases = splitAliases(form.aliases);
    if (aliases.length > 0) payload.aliases = aliases;
    if (form.posterUrl.trim()) payload.posterUrl = form.posterUrl.trim();
    if (form.notes.trim()) payload.notes = form.notes.trim();

    setSubmitting(true);
    setFormError(null);
    try {
      const created = await api.createDrama(payload);
      setSheetOpen(false);
      setForm(EMPTY_FORM);
      showFlash('success', `已添加《${created.title ?? payload.title}》`);
      dramas.reload();
    } catch (reason) {
      setFormError(toApiError(reason).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <PageHeader
        title="追剧库"
        actions={
          <Button variant="primary" icon="plus" onClick={openSheet}>
            添加剧集
          </Button>
        }
      />

      <FlashBar flash={flash} />

      <Toolbar>
        <div className="search-field">
          <Icon name="search" size={17} />
          <input
            className="search-input"
            type="search"
            value={query}
            placeholder="搜索剧名或别名"
            aria-label="搜索剧名或别名"
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button type="button" className="search-clear" aria-label="清除搜索" onClick={() => setQuery('')}>
              <Icon name="close" size={14} />
            </button>
          ) : null}
        </div>
        <div className="library-filters">
          <SegmentedControl
            ariaLabel="剧集类型"
            options={MEDIA_TYPE_OPTIONS}
            value={mediaType}
            onChange={setMediaType}
          />
          <SegmentedControl
            ariaLabel="追剧状态"
            options={STATUS_OPTIONS}
            value={status}
            onChange={setStatus}
          />
        </div>
        <div className="library-actions">
          <Button
            size="sm"
            variant={missingOnly ? 'secondary' : 'plain'}
            aria-pressed={missingOnly}
            onClick={() => setMissingParam(missingOnly ? '' : '1')}
          >
            缺集
          </Button>
          <Select
            className="library-sort"
            aria-label="排序"
            value={sort}
            onChange={(event) => setSort(event.target.value as SortKey)}
          >
            {SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </div>
      </Toolbar>

      <AsyncSection loading={dramas.loading} error={dramas.error} onRetry={dramas.reload}>
        {visibleDramas.length > 0 ? (
          sections ? (
            <div className="library-sections">
              {sections.map((section) => (
                <section
                  key={section.key}
                  className="library-section"
                  aria-labelledby={`${sectionId}-${section.key}`}
                >
                  <h2 className="library-section-title" id={`${sectionId}-${section.key}`}>
                    {section.title} <span className="library-section-count">{section.items.length}</span>
                  </h2>
                  {renderGrid(section.items)}
                </section>
              ))}
            </div>
          ) : (
            renderGrid(visibleDramas)
          )
        ) : (
          <Group>
            <EmptyState
              icon="library"
              title={
                mediaType !== 'all'
                  ? mediaType === 'movie'
                    ? '还没有电影'
                    : mediaType === 'variety'
                      ? '还没有综艺节目'
                      : '还没有电视剧'
                  : missingOnly
                    ? '没有缺集'
                    : query
                      ? '没有匹配的剧集'
                      : '追剧库还是空的'
              }
              description={
                mediaType !== 'all' || missingOnly || query
                  ? undefined
                  : '先添加一部剧，再配置来源订阅。'
              }
              action={
                mediaType !== 'all' ? (
                  <Button variant="secondary" onClick={clearFilters}>
                    清除筛选
                  </Button>
                ) : missingOnly ? (
                  <Button variant="secondary" onClick={() => setMissingParam('')}>
                    显示全部
                  </Button>
                ) : query ? (
                  <Button variant="secondary" onClick={() => setQuery('')}>
                    清除搜索
                  </Button>
                ) : (
                  <Button variant="secondary" icon="plus" onClick={openSheet}>
                    添加剧集
                  </Button>
                )
              }
            />
          </Group>
        )}
      </AsyncSection>

      <Sheet
        open={sheetOpen}
        onClose={() => {
          if (!submitting) setSheetOpen(false);
        }}
        title="添加剧集"
        footer={
          <>
            <Button variant="plain" onClick={() => setSheetOpen(false)} disabled={submitting}>
              取消
            </Button>
            <Button variant="primary" loading={submitting} onClick={() => void handleCreate()}>
              保存
            </Button>
          </>
        }
      >
        {formError ? <Notice tone="error">{formError}</Notice> : null}
        <Button
          variant="secondary"
          icon="search"
          fullWidth
          onClick={() => {
            setSheetOpen(false);
            setBotOpen(true);
          }}
        >
          机器人搜片
        </Button>
        <div className="form-grid">
          <Field label="剧名">
            <TextInput
              value={form.title}
              autoFocus
              onChange={(event) => setForm({ ...form, title: event.target.value })}
              placeholder="例如 漫长的季节"
            />
          </Field>
          <div className="form-grid two">
            <Field label="年份">
              <TextInput
                inputMode="numeric"
                value={form.year}
                onChange={(event) => setForm({ ...form, year: event.target.value })}
                placeholder="可选"
              />
            </Field>
            <Field label="总集数">
              <TextInput
                inputMode="numeric"
                value={form.totalEpisodes}
                onChange={(event) => setForm({ ...form, totalEpisodes: event.target.value })}
                placeholder="未知可留空"
              />
            </Field>
          </div>
          <Field label="状态">
            <Select value={form.status} onChange={(event) => setForm({ ...form, status: event.target.value })}>
              <option value="watching">追更中</option>
              <option value="completed">已完结</option>
              <option value="paused">已暂停</option>
              <option value="dropped">已弃剧</option>
            </Select>
          </Field>
          <Field label="类型">
            <Select
              value={form.mediaType}
              onChange={(event) => setForm({ ...form, mediaType: event.target.value })}
            >
              <option value="unknown">自动识别</option>
              <option value="tv">电视剧</option>
              <option value="variety">综艺节目</option>
              <option value="movie">电影</option>
            </Select>
          </Field>
          <Field label="别名">
            <TextInput
              value={form.aliases}
              onChange={(event) => setForm({ ...form, aliases: event.target.value })}
              placeholder="例如 The Long Season, 漫长季节"
            />
          </Field>
          <Field label="海报地址">
            <TextInput
              value={form.posterUrl}
              inputMode="url"
              onChange={(event) => setForm({ ...form, posterUrl: event.target.value })}
              placeholder="https://…"
            />
          </Field>
          <Field label="备注">
            <TextArea
              value={form.notes}
              onChange={(event) => setForm({ ...form, notes: event.target.value })}
              placeholder="可选"
            />
          </Field>
        </div>
      </Sheet>

      <BotQueryPanel
        open={botOpen}
        onClose={() => setBotOpen(false)}
        defaultQuery={form.title}
        onImported={() => dramas.reload()}
      />
    </>
  );
}

function DramaCard({ drama }: { drama: DramaDTO }) {
  const statusMeta = dramaStatusMeta(drama.status);
  const typeMeta = mediaTypeMeta(drama.mediaType);
  const [posterFailed, setPosterFailed] = useState(false);
  const [widePoster, setWidePoster] = useState(false);
  const posterSrc = dramaPosterSrc(drama);
  useEffect(() => {
    setPosterFailed(false);
    setWidePoster(false);
  }, [drama.posterUrl]);
  const meta: string[] = [];
  if (typeof drama.year === 'number') meta.push(String(drama.year));
  return (
    <Link className="drama-card" to={`/dramas/${drama.id}`}>
      <span className={widePoster ? 'poster is-wide' : 'poster'}>
        {posterSrc && !posterFailed ? (
          <img
            src={posterSrc}
            alt={`${drama.title} 海报`}
            loading="lazy"
            onLoad={(event) => {
              // Landscape stills (e.g. 536×354 movie posters) would lose faces
              // under `cover`; letterbox them inside the 2:3 frame instead.
              const image = event.currentTarget;
              if (image.naturalHeight > 0 && image.naturalWidth / image.naturalHeight > 1.2) {
                setWidePoster(true);
              }
            }}
            onError={() => setPosterFailed(true)}
          />
        ) : (
          <span
            className="poster-fallback"
            style={{ background: POSTER_GRADIENTS[drama.id % POSTER_GRADIENTS.length] }}
          >
            {initialOf(drama.title)}
          </span>
        )}
      </span>
      <span className="drama-info">
        <span className="drama-title">{drama.title}</span>
        <span className="drama-meta">
          {meta.length > 0 ? <span>{meta.join(' · ')}</span> : null}
          {typeMeta ? <Pill meta={typeMeta} dot={false} /> : null}
        </span>
        <span className="drama-synopsis">{drama.synopsis?.trim() || '暂无简介'}</span>
        <DramaProgress drama={drama} />
      </span>
      {drama.status ? <span className="drama-status"><Pill meta={statusMeta} dot={false} /></span> : null}
    </Link>
  );
}

function DramaProgress({ drama }: { drama: DramaDTO }) {
  const progress = drama.progress;
  if (!progress) return null;
  const { have, total, latestArchivedAt, missing } = progress;
  // Date-named variety counts in 期; everything else keeps the 集 wording.
  const dateMode = drama.varietyFormat === 'date';
  const unit = dateMode ? '期' : '集';

  // A movie is a single file: no episode ratio, no missing badge, and an empty
  // archive is not worth a line of copy.
  if (drama.mediaType === 'movie') {
    if (have <= 0) return null;
    return (
      <>
        <span className="drama-progress">
          <span className="drama-progress-label">已入库</span>
        </span>
        {latestArchivedAt ? (
          <span className="drama-archived">最近入库 {formatRelative(latestArchivedAt)}</span>
        ) : null}
      </>
    );
  }

  const counted = total !== null && total > 1;
  const ratio = counted ? percent(have, total) : null;
  let label: string;
  if (counted) label = dateMode ? `已入库 ${have}/${total} 期` : `已入库 ${have}/${total}`;
  else if (total !== null) label = have > 0 ? '已入库' : '未入库';
  else label = have > 0 ? `已入库 ${have} ${unit}` : '未入库';
  return (
    <>
      <span className="drama-progress">
        <span className="drama-progress-label">{label}</span>
        {missing > 0 ? (
          <span className="pill pill-orange drama-missing">{`缺 ${missing} ${unit}`}</span>
        ) : null}
        {ratio !== null ? (
          <span className="progress" aria-hidden="true">
            <span className="progress-fill" style={{ width: `${ratio}%` }} />
          </span>
        ) : null}
      </span>
      {have > 0 && latestArchivedAt ? (
        <span className="drama-archived">最近入库 {formatRelative(latestArchivedAt)}</span>
      ) : null}
    </>
  );
}
