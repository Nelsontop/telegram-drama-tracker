import { useEffect, useMemo, useState } from 'react';
import { api, dramaPosterSrc, isNotFound, toApiError } from '../api.ts';
import {
  candidateEpisode,
  candidateQuality,
  candidateSeason,
  coverageTotal,
  episodeHasMedia,
  flattenEpisodes,
  libraryFileRefs,
  missingCount,
  missingEpisodeKeys,
  numberOfEpisode,
  seasonOfEpisode,
  subscriptionOf,
  airedBoundary,
  upcomingCount,
  upcomingEpisodeKeys,
} from '../dto.ts';
import {
  basename,
  episodeLabel,
  formatBytes,
  formatDate,
  formatInterval,
  formatRelative,
  initialOf,
  qualityLabel,
  qualityOptionLabel,
  truncate,
} from '../format.ts';
import { useAsyncData, useFlash } from '../hooks.ts';
import { dramaStatusMeta, reviewStateMeta, verdictMeta, verifyStateMeta } from '../labels.ts';
import { Link, useRouter } from '../router.tsx';
import type {
  CandidateDTO,
  CoverageHint,
  DramaDTO,
  DramaPatchPayload,
  EpisodeDTO,
  ScanHint,
  SubscriptionDTO,
} from '../types.ts';
import {
  AsyncSection,
  Button,
  Card,
  EmptyState,
  Field,
  FlashBar,
  Group,
  IconButton,
  InfoTip,
  Notice,
  PageHeader,
  Pill,
  Row,
  RowIcon,
  SegmentedControl,
  Select,
  Sheet,
  Spinner,
  TextArea,
  TextInput,
  Toggle,
} from '../components/Ui.tsx';

const POSTER_GRADIENTS = [
  'linear-gradient(150deg, #0a84ff, #5e5ce6)',
  'linear-gradient(150deg, #30b0c7, #0a84ff)',
  'linear-gradient(150deg, #af52de, #5e5ce6)',
  'linear-gradient(150deg, #ff9f0a, #ff375f)',
  'linear-gradient(150deg, #34c759, #30b0c7)',
  'linear-gradient(150deg, #5e5ce6, #af52de)',
];

const QUALITY_OPTIONS = ['2160p', '1080p', '720p', '480p'];

interface RuleFormState {
  sourceId: string;
  include: string;
  exclude: string;
  qualityPref: string;
  startEpisode: string;
  scheduleIntervalSeconds: string;
  timezone: string;
  enabled: boolean;
}

interface EditFormState {
  title: string;
  year: string;
  totalEpisodes: string;
  airedEpisodes: string;
  aliases: string;
  status: string;
  mediaType: string;
  posterUrl: string;
  notes: string;
}

type CandidateFilter = 'needs_review' | 'matched' | 'excluded';

type CandidateAction = { mode: 'confirm' | 'download' | 'reject'; candidate: CandidateDTO };

/** Server-side filter for a tab: the excluded tab queries by verdict, others by review state. */
function candidateQuery(filter: CandidateFilter): { reviewState?: string; verdict?: string } {
  if (filter === 'excluded') return { verdict: 'excluded' };
  return { reviewState: filter === 'needs_review' ? 'needs_review' : 'confirmed' };
}

function matchesCandidateFilter(candidate: CandidateDTO, filter: CandidateFilter): boolean {
  if (filter === 'excluded') return candidate.verdict === 'excluded';
  // Old backends may ignore reviewState; excluded/rejected candidates never show in either tab.
  if (candidate.verdict === 'excluded' || candidate.reviewState === 'rejected') return false;
  if (filter === 'needs_review') return candidate.verdict === 'needs_review';
  return candidate.reviewState === 'confirmed' || candidate.verdict === 'matched';
}

function splitList(text: string): string[] {
  return text
    .split(/[,，\n]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function intOrNull(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const value = Number.parseInt(trimmed, 10);
  return Number.isFinite(value) ? value : null;
}

function ruleFormFrom(subscription: SubscriptionDTO | null): RuleFormState {
  return {
    sourceId: subscription?.sourceId != null ? String(subscription.sourceId) : '',
    include: (subscription?.include ?? []).join(', '),
    exclude: (subscription?.exclude ?? []).join(', '),
    qualityPref: subscription?.qualityPref ?? '',
    startEpisode: subscription?.startEpisode != null ? String(subscription.startEpisode) : '',
    scheduleIntervalSeconds: String(subscription?.scheduleIntervalSeconds ?? 3600),
    timezone: subscription?.timezone ?? 'Asia/Shanghai',
    enabled: Boolean(subscription?.enabled),
  };
}

function editFormFrom(drama: DramaDTO): EditFormState {
  return {
    title: drama.title,
    year: drama.year != null ? String(drama.year) : '',
    totalEpisodes: drama.totalEpisodes != null ? String(drama.totalEpisodes) : '',
    airedEpisodes: drama.airedEpisodes != null ? String(drama.airedEpisodes) : '',
    aliases: (drama.aliases ?? []).join(', '),
    status: drama.status ?? 'watching',
    mediaType: drama.mediaType ?? 'unknown',
    posterUrl: drama.posterUrl ?? '',
    notes: drama.notes ?? '',
  };
}

const MEDIA_TYPE_META: Record<string, { label: string; tone: 'blue' | 'purple' }> = {
  tv: { label: '电视剧', tone: 'blue' },
  movie: { label: '电影', tone: 'purple' },
};

function mediaTypeMeta(mediaType?: string | null): { label: string; tone: 'blue' | 'purple' } | null {
  if (!mediaType) return null;
  return MEDIA_TYPE_META[mediaType] ?? null;
}

/** Tiny inline lock glyph so upcoming cells read as "not aired yet". */
function LockGlyph() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

const METADATA_PROVIDER_LABELS: Record<string, string> = {
  baike: '百度百科',
  douban: '豆瓣',
  manual: '手动填写',
};

function metadataProviderLabel(provider?: string | null): string {
  if (!provider) return '待补齐';
  return METADATA_PROVIDER_LABELS[provider] ?? provider;
}

function formatConfidence(value?: number | null): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value.toFixed(2);
}

export function DramaDetailPage({ dramaId }: { dramaId: number }) {
  const { navigate } = useRouter();
  const detail = useAsyncData(() => api.getDrama(dramaId), [dramaId]);
  const sources = useAsyncData(() => api.listSources(), []);
  const library = useAsyncData(() => api.getLibraryDrama(dramaId), [dramaId]);
  const { flash, showFlash, clearFlash } = useFlash();

  const drama = detail.data;
  const [ruleForm, setRuleForm] = useState<RuleFormState | null>(null);
  const [ruleSaving, setRuleSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [recomputing, setRecomputing] = useState(false);
  const [scanningNow, setScanningNow] = useState(false);
  const [coverageHint, setCoverageHint] = useState<CoverageHint | null>(null);
  const [scanHint, setScanHint] = useState<ScanHint | null>(null);
  const [upcomingInfo, setUpcomingInfo] = useState<string | null>(null);
  const [posterFailed, setPosterFailed] = useState(false);
  const [refreshingMetadata, setRefreshingMetadata] = useState(false);
  const [metadataNoMatch, setMetadataNoMatch] = useState(false);
  const [synopsisExpanded, setSynopsisExpanded] = useState(false);
  const [downloadingMovie, setDownloadingMovie] = useState(false);
  const [movieDownloadHint, setMovieDownloadHint] = useState<{
    tone: 'error' | 'info';
    text: string;
  } | null>(null);
  const [queueingEpisode, setQueueingEpisode] = useState<string | null>(null);
  const [candidateFilter, setCandidateFilter] = useState<CandidateFilter>('needs_review');
  const [candidatePageSize, setCandidatePageSize] = useState(50);
  const [candidateAction, setCandidateAction] = useState<CandidateAction | null>(null);
  const [actionSeason, setActionSeason] = useState('1');
  const [actionEpisode, setActionEpisode] = useState('');
  const [actionQuality, setActionQuality] = useState('');
  const [actionReason, setActionReason] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSubmitting, setActionSubmitting] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editForm, setEditForm] = useState<EditFormState | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Candidates are fetched per-filter: the default is needs_review only, so a huge
  // rejected list never lands in the first paint.
  const candidateList = useAsyncData(
    () => {
      const query = candidateQuery(candidateFilter);
      return api.listCandidates(dramaId, query.reviewState, query.verdict);
    },
    [dramaId, candidateFilter],
  );

  useEffect(() => {
    if (!drama) return;
    setRuleForm(ruleFormFrom(subscriptionOf(drama)));
  }, [drama]);

  // A refreshed poster is a new URL; give the image another chance.
  useEffect(() => {
    setPosterFailed(false);
  }, [drama?.posterUrl]);

  const episodes = useMemo(() => flattenEpisodes(drama), [drama]);
  const seasonGroups = useMemo(() => {
    const map = new Map<number, Map<number, EpisodeDTO>>();
    const ensure = (season: number, episode: number): Map<number, EpisodeDTO> => {
      let list = map.get(season);
      if (!list) {
        list = new Map<number, EpisodeDTO>();
        map.set(season, list);
      }
      if (!list.has(episode)) list.set(episode, { season, episode });
      return list;
    };
    for (const episode of episodes) {
      const season = seasonOfEpisode(episode);
      ensure(season, numberOfEpisode(episode)).set(numberOfEpisode(episode), episode);
    }
    // Coverage lists episodes that do not exist yet; render them as "缺集" cells
    // so the grid shows the real gap instead of hiding it.
    for (const item of drama?.coverage?.missing ?? []) {
      if (typeof item === 'number') {
        ensure(1, item);
        continue;
      }
      const season = item.season ?? 1;
      const episode = item.episode ?? item.episodeNumber ?? 0;
      if (episode > 0) ensure(season, episode);
    }
    // Upcoming (not-aired) episodes must also be visible, but render as locked cells.
    for (const item of drama?.coverage?.upcoming ?? []) {
      if (typeof item === 'number') {
        ensure(1, item);
        continue;
      }
      const season = item.season ?? 1;
      const episode = item.episode ?? item.episodeNumber ?? 0;
      if (episode > 0) ensure(season, episode);
    }
    return Array.from(map.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([season, list]) => ({
        season,
        episodes: Array.from(list.values()).sort((a, b) => numberOfEpisode(a) - numberOfEpisode(b)),
      }));
  }, [episodes, drama]);
  const missingKeys = useMemo(() => missingEpisodeKeys(drama?.coverage), [drama]);
  const upcomingKeys = useMemo(() => upcomingEpisodeKeys(drama?.coverage), [drama]);
  const allCandidates = useMemo(() => drama?.candidates ?? [], [drama]);
  const candidateCounts = useMemo(() => {
    const source = allCandidates.length > 0 ? allCandidates : (candidateList.data ?? []);
    return {
      needs_review: source.filter((item) => matchesCandidateFilter(item, 'needs_review')).length,
      matched: source.filter((item) => matchesCandidateFilter(item, 'matched')).length,
      excluded: source.filter((item) => matchesCandidateFilter(item, 'excluded')).length,
    };
  }, [allCandidates, candidateList.data]);
  const candidates = useMemo(() => {
    const loaded = candidateList.data ?? [];
    // The excluded tab is served by the verdict query; fall back to the drama payload
    // so backends that ignore `verdict` still show something.
    const source =
      candidateFilter === 'excluded'
        ? loaded.length > 0
          ? loaded
          : allCandidates
        : loaded.length > 0 || candidateList.error
          ? allCandidates
          : loaded;
    return source.filter((item) => matchesCandidateFilter(item, candidateFilter));
  }, [allCandidates, candidateFilter, candidateList.data, candidateList.error]);
  const visibleCandidates = candidates.slice(0, candidatePageSize);
  const fileRefs = useMemo(() => libraryFileRefs(library.data), [library.data]);

  const handleSaveRule = async (patch?: Partial<RuleFormState>) => {
    if (!ruleForm || ruleSaving) return;
    const form = patch ? { ...ruleForm, ...patch } : ruleForm;
    const sourceId = intOrNull(form.sourceId);
    if (sourceId === null || sourceId <= 0) {
      showFlash('error', '请选择订阅来源');
      return;
    }
    setRuleSaving(true);
    try {
      await api.saveSubscription(dramaId, {
        sourceId,
        include: splitList(form.include),
        exclude: splitList(form.exclude),
        qualityPref: form.qualityPref || null,
        startEpisode: intOrNull(form.startEpisode),
        scheduleIntervalSeconds: intOrNull(form.scheduleIntervalSeconds) ?? 3600,
        timezone: form.timezone.trim() || 'Asia/Shanghai',
        enabled: form.enabled,
      });
      showFlash('success', '订阅规则已保存');
      detail.reload();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setRuleSaving(false);
    }
  };

  const handlePreview = async () => {
    if (previewing) return;
    setPreviewing(true);
    try {
      const result = await api.previewDrama(dramaId);
      const scanned = result.scanned;
      const parts: string[] = [];
      if (typeof scanned?.messages === 'number') parts.push(`${scanned.messages} 条消息`);
      if (typeof scanned?.pages === 'number') parts.push(`${scanned.pages} 页`);
      const created = result.candidates?.length;
      showFlash(
        'success',
        `预览完成：扫描 ${parts.length > 0 ? parts.join(' / ') : '来源'}${
          typeof created === 'number' ? `，${created} 个候选` : ''
        }。预览不会创建下载任务。`,
      );
      detail.reload();
      candidateList.reload();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setPreviewing(false);
    }
  };

  const handleRecompute = async () => {
    if (recomputing) return;
    setRecomputing(true);
    setCoverageHint(null);
    try {
      const result = await api.recomputeCoverage(dramaId);
      const hint = result.hint;
      if (hint && (hint.code === 'total_episodes_unknown' || hint.code === 'no_episode_records')) {
        // Non-ok hints replace the success copy entirely (contract: hint always present now).
        clearFlash();
        setCoverageHint(hint);
      } else {
        showFlash('success', '缺集已重新计算');
      }
      detail.reload();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setRecomputing(false);
    }
  };

  /** Manual scan: fetch new candidates and (optionally) queue missing episodes now. */
  const handleScanNow = async () => {
    if (scanningNow) return;
    setScanningNow(true);
    setScanHint(null);
    try {
      const result = await api.scanDrama(dramaId, true);
      if (result.hint) {
        clearFlash();
        setScanHint(result.hint);
      } else if (result.scan.scanned === 0) {
        // Older backends send no hint; make the "nothing happened" case explicit.
        clearFlash();
        setScanHint({
          code: 'no_messages_scanned',
          message:
            '本次未读到消息，可能来源尚未授权、频道暂无可扫描内容，或扫描游标已到末尾。可前往来源页执行诊断后重试。',
        });
      } else {
        const parts = [`扫描 ${result.scan.scanned} 条消息`];
        if (result.scan.ingested > 0) parts.push(`新增候选 ${result.scan.ingested}`);
        parts.push(
          result.scan.tasksCreated > 0
            ? `已创建手动任务 ${result.scan.tasksCreated} 个`
            : '没有可补的缺集',
        );
        showFlash('success', parts.join('，'));
      }
      detail.reload();
      candidateList.reload();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setScanningNow(false);
    }
  };

  /** Queue one episode right away instead of waiting for the scheduler. */
  const handleQueueEpisode = async (season: number, episode: number) => {
    const key = `${season}:${episode}`;
    if (queueingEpisode) return;
    setQueueingEpisode(key);
    try {
      const result = await api.downloadEpisode(dramaId, season, episode);
      showFlash(
        'success',
        result.duplicate
          ? `${episodeLabel(season, episode)} 已有任务（#${result.task.id}）`
          : `已创建手动任务 #${result.task.id}：${episodeLabel(season, episode)}`,
      );
      detail.reload();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setQueueingEpisode(null);
    }
  };

  const openCandidateAction = (mode: CandidateAction['mode'], candidate: CandidateDTO) => {
    setCandidateAction({ mode, candidate });
    setActionSeason(String(candidateSeason(candidate) ?? 1));
    setActionEpisode(candidateEpisode(candidate) != null ? String(candidateEpisode(candidate)) : '');
    setActionQuality(candidateQuality(candidate) ?? '');
    setActionReason('');
    setActionError(null);
  };

  const closeCandidateAction = () => {
    if (actionSubmitting) return;
    setCandidateAction(null);
  };

  const submitCandidateAction = async () => {
    if (!candidateAction || actionSubmitting) return;
    const { mode, candidate } = candidateAction;
    setActionSubmitting(true);
    setActionError(null);
    try {
      if (mode === 'reject') {
        await api.rejectCandidate(candidate.id, actionReason.trim() || undefined);
        showFlash('success', '候选已排除');
      } else if (mode === 'confirm') {
        const episode = intOrNull(actionEpisode);
        if (episode === null || episode < 1) {
          setActionError('请填写有效的集数');
          setActionSubmitting(false);
          return;
        }
        await api.confirmCandidate(candidate.id, {
          season: intOrNull(actionSeason) ?? 1,
          episode,
        });
        showFlash('success', `已确认 ${episodeLabel(intOrNull(actionSeason) ?? 1, episode)}`);
      } else {
        const result = await api.downloadCandidate(candidate.id, {
          season: intOrNull(actionSeason) ?? undefined,
          episode: intOrNull(actionEpisode) ?? undefined,
          quality: actionQuality || null,
        });
        showFlash(
          'success',
          result.task
            ? result.duplicate
              ? `相同下载任务已存在（#${result.task.id}）`
              : `已创建下载任务 #${result.task.id}`
            : '下载任务已提交',
        );
      }
      setCandidateAction(null);
      detail.reload();
      candidateList.reload();
    } catch (reason) {
      setActionError(toApiError(reason).message);
    } finally {
      setActionSubmitting(false);
    }
  };

  const openEdit = () => {
    if (!drama) return;
    setEditForm(editFormFrom(drama));
    setEditError(null);
    setEditOpen(true);
  };

  /** Open the existing edit sheet and focus the total-episodes field (coverage hint CTA). */
  const openEditForTotalEpisodes = () => {
    openEdit();
    window.setTimeout(() => {
      const input = document.getElementById('drama-total-episodes');
      if (input instanceof HTMLInputElement) {
        input.focus();
        input.select();
        input.scrollIntoView({ block: 'center' });
      }
    }, 150);
  };

  /** Scroll to the subscription rules and focus the include-keywords field (scan hint CTA). */
  const focusRuleInclude = () => {
    const input = document.getElementById('drama-rule-include');
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
      input.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  };

  const handleEdit = async () => {
    if (!editForm || editSubmitting) return;
    if (!editForm.title.trim()) {
      setEditError('剧名不能为空');
      return;
    }
    const payload: DramaPatchPayload = {
      title: editForm.title.trim(),
      status: editForm.status,
    };
    const year = intOrNull(editForm.year);
    if (year !== null) payload.year = year;
    const total = intOrNull(editForm.totalEpisodes);
    if (total !== null) payload.totalEpisodes = total;
    const airedRaw = editForm.airedEpisodes.trim();
    let aired: number | null = null;
    if (airedRaw) {
      if (!/^\d{1,4}$/.test(airedRaw)) {
        setEditError('已播集数需为 0–9999 的整数（留空=自动推断）');
        return;
      }
      aired = Number.parseInt(airedRaw, 10);
    }
    payload.airedEpisodes = aired;
    payload.aliases = splitList(editForm.aliases);
    payload.mediaType = editForm.mediaType;
    payload.posterUrl = editForm.posterUrl.trim() || null;
    payload.notes = editForm.notes.trim() || null;
    setEditSubmitting(true);
    setEditError(null);
    try {
      await api.updateDrama(dramaId, payload);
      setEditOpen(false);
      showFlash('success', '剧集资料已更新');
      detail.reload();
    } catch (reason) {
      setEditError(toApiError(reason).message);
    } finally {
      setEditSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.deleteDrama(dramaId);
      navigate('/library', { replace: true });
    } catch (reason) {
      setDeleteError(toApiError(reason).message);
      setDeleting(false);
    }
  };

  /** Silent metadata refresh: the backend auto-applies; no prompts, only hard failures. */
  const handleRefreshMetadata = async () => {
    if (refreshingMetadata) return;
    setRefreshingMetadata(true);
    try {
      // User-initiated refresh must bypass the metadata cache (30-day TTL can be stale).
      const result = await api.refreshDramaMetadata(dramaId, true);
      const hasApplied = Boolean(result.applied && Object.keys(result.applied).length > 0);
      const hasSuggestion = Boolean(result.suggestion || (result.suggestions ?? []).length > 0);
      setMetadataNoMatch(result.status === 'no_match' && !hasApplied && !hasSuggestion);
      if (hasApplied || hasSuggestion || result.status === 'no_match') {
        detail.reload();
      }
    } catch (reason) {
      const error = toApiError(reason);
      // Only genuine transport/server failures surface (network status 0 or 5xx).
      if (error.status === 0 || error.status >= 500) {
        showFlash('error', error.message);
      }
    } finally {
      setRefreshingMetadata(false);
    }
  };

  /** Queue the single-resource movie download; surface a readable error if the API is not ready. */
  const handleDownloadMovie = async () => {
    if (downloadingMovie) return;
    setDownloadingMovie(true);
    setMovieDownloadHint(null);
    try {
      const result = await api.downloadMovieResource(dramaId);
      showFlash(
        'success',
        result.duplicate
          ? '电影资源已有下载任务'
          : result.task?.id
            ? `已创建电影下载任务 #${result.task.id}`
            : '已开始下载电影资源',
      );
      detail.reload();
      library.reload();
    } catch (reason) {
      const error = toApiError(reason);
      const notReady =
        error.status === 404 || error.status === 501 || error.code === 'not_implemented';
      setMovieDownloadHint({
        tone: 'error',
        text: notReady
          ? '电影资源下载接口尚未就绪（后端媒体类型任务完成后可用），请稍后重试或到任务页查看。'
          : error.message,
      });
    } finally {
      setDownloadingMovie(false);
    }
  };

  const subscription = subscriptionOf(drama);
  const coverage = drama?.coverage ?? null;
  const total = coverageTotal(drama);
  const missing = missingCount(coverage);
  const upcoming = upcomingCount(coverage);
  // First-creation catch-up: while pages remain, missing episodes without a
  // candidate are "待回补" rather than "未定位" (the sweep may still find them).
  const initialCatchupRemaining = subscription?.initialCatchupRemaining ?? 0;
  const catchupActive = initialCatchupRemaining > 0;
  const catchupStatus = catchupActive
    ? `正在回补历史（剩余 ${initialCatchupRemaining} 页）`
    : subscription?.backfillDone === false &&
        (subscription?.backfillPages ?? 0) > 0
      ? '更早历史会按小时继续回补'
      : null;
  // New backends split missing into 可补 (has a candidate) vs 未定位; old backends
  // omit the counts, so every missing cell keeps the orange "缺集" look.
  const downloadableMissingCount = coverage?.downloadableMissingCount;
  const hasDownloadableInfo = typeof downloadableMissingCount === 'number';
  const downloadableMissingKeys = new Set<string>();
  if (coverage) {
    for (const item of coverage.downloadableMissing ?? []) {
      const season = item.season ?? 1;
      const episode = item.episode ?? item.episodeNumber ?? 0;
      if (episode > 0) downloadableMissingKeys.add(`${season}:${episode}`);
    }
  }
  const boundary = airedBoundary(drama);
  const posterSrc = dramaPosterSrc(drama ?? { id: dramaId });
  const hasMetadataSupport = Boolean(
    drama &&
      ('metadataProvider' in drama ||
        'metadataFetchedAt' in drama ||
        'metadataNote' in drama),
  );
  const metadataConfidence = formatConfidence(drama?.metadataConfidence);
  const synopsis = drama?.synopsis?.trim() ?? '';
  const mediaType = drama?.mediaType ?? 'unknown';
  const isMovie = mediaType === 'movie';
  const mediaTypePill = mediaTypeMeta(mediaType);
  const movieFile = fileRefs[0]?.file ?? null;
  const infoChips: string[] = [];
  if (drama?.firstAirDate) infoChips.push(formatDate(drama.firstAirDate));
  const genres = (drama?.genres ?? []).filter((item) => item.trim() !== '');
  if (genres.length > 0) infoChips.push(`类型：${genres.slice(0, 3).join('、')}`);
  const cast = (drama?.cast ?? []).filter((item) => item.trim() !== '');
  if (cast.length > 0) {
    infoChips.push(`主演：${cast.slice(0, 3).join('、')}${cast.length > 3 ? ' 等' : ''}`);
  }
  const directors = (drama?.directors ?? []).filter((item) => item.trim() !== '');
  if (directors.length > 0) {
    infoChips.push(`导演：${directors.slice(0, 2).join('、')}${directors.length > 2 ? ' 等' : ''}`);
  }
  const regionLanguage = [drama?.region, drama?.language]
    .filter((item): item is string => Boolean(item && item.trim()))
    .join(' / ');
  if (regionLanguage) infoChips.push(regionLanguage);
  if (drama?.episodeRuntime) infoChips.push(`单集 ${drama.episodeRuntime}`);
  const completedByBoundary =
    total !== null && total > 0 && boundary !== null && boundary.episode === total;
  const hasAiredInfo = boundary !== null || upcoming !== null;
  const statusMeta =
    drama?.status === 'completed'
      ? { label: '已完结', tone: 'blue' as const }
      : dramaStatusMeta(drama?.status);
  const completedAuto =
    drama?.status === 'completed' && Boolean(drama.coverage?.completedAutoDetected);
  const ruleEnabled = ruleForm?.enabled ?? false;
  const scanHintTitle = scanHint
    ? scanHint.code === 'no_messages_scanned'
      ? '本次未读到消息'
      : scanHint.code === 'no_candidates_matched'
        ? '没有匹配到候选'
        : scanHint.code === 'no_missing_to_queue'
          ? '没有需要补的缺集'
          : '扫描提示'
    : '';
  const scanHintGuidance = scanHint
    ? scanHint.code === 'no_messages_scanned'
      ? '来源可能未授权、频道暂无内容或扫描游标已到末尾，建议到来源页执行诊断。'
      : scanHint.code === 'no_candidates_matched'
        ? '请检查剧名/别名、包含词/排除词与画质偏好，或点击「预览候选」查看来源消息。'
        : scanHint.code === 'no_missing_to_queue'
          ? '相关单集可能已入库或在订阅范围之外，可核对起始集/总集数，或点击缺集格子手动下载。'
          : null
    : null;
  const scanHintAction: 'sources' | 'rules' | 'total' | null = scanHint
    ? scanHint.code === 'no_messages_scanned'
      ? 'sources'
      : scanHint.code === 'no_candidates_matched'
        ? 'rules'
        : scanHint.code === 'no_missing_to_queue'
          ? 'total'
          : null
    : null;

  const candidateFilterOptions = [
    { value: 'needs_review' as const, label: `待核对 ${candidateCounts.needs_review}` },
    { value: 'matched' as const, label: `已匹配 ${candidateCounts.matched}` },
    { value: 'excluded' as const, label: `被拦 ${candidateCounts.excluded}` },
  ];

  return (
    <>
      <PageHeader
        title={drama?.title ?? `剧集 #${dramaId}`}
        backTo="/library"
        backLabel="追剧库"
        actions={
          <>
            <Button variant="secondary" icon="refresh" loading={previewing} onClick={() => void handlePreview()}>
              预览候选
            </Button>
            <IconButton label="编辑剧集" icon="edit" onClick={openEdit} disabled={!drama} />
            <IconButton label="删除剧集" icon="trash" variant="destructive" onClick={() => setDeleteOpen(true)} disabled={!drama} />
          </>
        }
      />

      <FlashBar flash={flash} />

      <AsyncSection loading={detail.loading} error={detail.error} onRetry={detail.reload}>
        {drama ? (
          <>
            <Card className="detail-hero">
              <div className="detail-poster">
                {posterSrc && !posterFailed ? (
                  <img
                    src={posterSrc}
                    alt={`${drama.title} 海报`}
                    loading="lazy"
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
              </div>
              <div className="detail-info">
                <div className="detail-title-row">
                  <h2 className="detail-title">{drama.title}</h2>
                  {mediaTypePill ? <Pill meta={mediaTypePill} dot={false} /> : null}
                  {drama.status ? <Pill meta={statusMeta} /> : null}
                  {completedAuto ? <span className="pill pill-gray">自动判定</span> : null}
                </div>
                <p className="detail-sub">
                  {[
                    drama.year,
                    isMovie
                      ? '电影'
                      : drama.totalEpisodes != null
                        ? `共 ${drama.totalEpisodes} 集`
                        : null,
                  ]
                    .filter(Boolean)
                    .join(' · ') || '资料未完善'}
                </p>
                {infoChips.length > 0 ? (
                  <div className="meta-chips" aria-label="剧集资料">
                    {infoChips.map((chip) => (
                      <span className="meta-chip" key={chip}>
                        {chip}
                      </span>
                    ))}
                  </div>
                ) : null}
                {hasMetadataSupport ? (
                  <div className="metadata-line">
                    <span>
                      {metadataNoMatch
                        ? '资料：未找到外部数据'
                        : `资料：${metadataProviderLabel(drama.metadataProvider)}`}
                    </span>
                    {!metadataNoMatch && metadataConfidence ? (
                      <span>置信度 {metadataConfidence}</span>
                    ) : null}
                    {!metadataNoMatch && drama.metadataFetchedAt ? (
                      <span>抓取于 {formatRelative(drama.metadataFetchedAt)}</span>
                    ) : null}
                    <Button
                      size="sm"
                      variant="plain"
                      icon="refresh"
                      loading={refreshingMetadata}
                      onClick={() => void handleRefreshMetadata()}
                    >
                      重新抓取
                    </Button>
                  </div>
                ) : null}
                {drama.aliases && drama.aliases.length > 0 ? (
                  <p className="detail-aliases">别名：{drama.aliases.join(' / ')}</p>
                ) : null}
                {drama.notes ? <p className="detail-notes">{drama.notes}</p> : null}
                {!isMovie ? (
                  <div className="detail-stats">
                    <div className="detail-stat">
                      <span className="detail-stat-value">{coverage?.have != null ? coverage.have : '—'}</span>
                      <span className="detail-stat-label">已入库</span>
                    </div>
                    <div className="detail-stat">
                      <span className="detail-stat-value">{missing != null ? missing : '—'}</span>
                      <span className="detail-stat-label">缺集</span>
                    </div>
                    <div className="detail-stat">
                      <span className="detail-stat-value">{total != null ? total : '—'}</span>
                      <span className="detail-stat-label">总集数</span>
                    </div>
                  </div>
                ) : (
                  <div className="detail-stats">
                    <div className="detail-stat">
                      <span className="detail-stat-value">{movieFile ? 1 : 0}</span>
                      <span className="detail-stat-label">已入库资源</span>
                    </div>
                  </div>
                )}
              </div>
            </Card>

            {synopsis ? (
              <Card className="synopsis-card">
                <div className="card-head">
                  <h2 className="card-title">剧情简介</h2>
                </div>
                <p className={['synopsis-text', synopsisExpanded ? '' : 'clamped'].filter(Boolean).join(' ')}>
                  {synopsis}
                </p>
                <button
                  type="button"
                  className="synopsis-toggle"
                  aria-expanded={synopsisExpanded}
                  onClick={() => setSynopsisExpanded((open) => !open)}
                >
                  {synopsisExpanded ? '收起' : '展开'}
                </button>
              </Card>
            ) : null}

            <Card>
              <div className="card-head">
                <div>
                  <h2 className="card-title">订阅规则</h2>
                </div>
                <div className="card-head-actions">
                  {subscription ? (
                    <Pill
                      meta={ruleEnabled ? { label: '自动追更已开启', tone: 'green' } : { label: '自动追更已关闭', tone: 'gray' }}
                    />
                  ) : null}
                  {ruleForm ? (
                    <Toggle
                      checked={ruleForm.enabled}
                      onChange={(checked) => {
                        setRuleForm({ ...ruleForm, enabled: checked });
                        void handleSaveRule({ enabled: checked });
                      }}
                      disabled={ruleSaving}
                      label="启用自动追更"
                    />
                  ) : null}
                </div>
              </div>

              {ruleForm ? (
                <div className="form-grid rule-grid">
                  <Field label="订阅来源" hint={sources.data && sources.data.length === 0 ? '还没有来源，请先到来源页添加频道' : undefined}>
                    <Select
                      value={ruleForm.sourceId}
                      onChange={(event) => setRuleForm({ ...ruleForm, sourceId: event.target.value })}
                    >
                      <option value="">选择来源</option>
                      {(sources.data ?? []).map((source) => (
                        <option key={source.id} value={source.id}>
                          {source.title}
                          {source.username ? ` · @${source.username.replace(/^@/, '')}` : ''}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <div className="form-grid two">
                    <Field label="包含词">
                      <TextInput
                        id="drama-rule-include"
                        value={ruleForm.include}
                        onChange={(event) => setRuleForm({ ...ruleForm, include: event.target.value })}
                        placeholder="例如 4K, 完结"
                      />
                    </Field>
                    <Field
                      label="排除词"
                      hint={
                        <InfoTip
                          label="排除词说明"
                          tip="排除优先于包含：命中排除词的候选会被跳过。"
                        />
                      }
                    >
                      <TextInput
                        value={ruleForm.exclude}
                        onChange={(event) => setRuleForm({ ...ruleForm, exclude: event.target.value })}
                        placeholder="例如 预告, 花絮"
                      />
                    </Field>
                  </div>
                  <div className="form-grid three">
                    <Field label="画质偏好">
                      <Select
                        value={ruleForm.qualityPref}
                        onChange={(event) => setRuleForm({ ...ruleForm, qualityPref: event.target.value })}
                      >
                        <option value="">不限制</option>
                        {QUALITY_OPTIONS.map((quality) => (
                          <option key={quality} value={quality}>
                            {qualityOptionLabel(quality)}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label="起始集">
                      <TextInput
                        inputMode="numeric"
                        value={ruleForm.startEpisode}
                        onChange={(event) => setRuleForm({ ...ruleForm, startEpisode: event.target.value })}
                        placeholder="可选"
                      />
                    </Field>
                    <Field label="调度间隔（秒）" hint={`当前：${formatInterval(intOrNull(ruleForm.scheduleIntervalSeconds))}`}>
                      <TextInput
                        inputMode="numeric"
                        value={ruleForm.scheduleIntervalSeconds}
                        onChange={(event) => setRuleForm({ ...ruleForm, scheduleIntervalSeconds: event.target.value })}
                      />
                    </Field>
                  </div>
                  <Field label="时区">
                    <TextInput
                      value={ruleForm.timezone}
                      onChange={(event) => setRuleForm({ ...ruleForm, timezone: event.target.value })}
                      placeholder="Asia/Shanghai"
                    />
                  </Field>
                  <div className="card-foot">
                    <Button variant="primary" loading={ruleSaving} onClick={() => void handleSaveRule()}>
                      保存规则
                    </Button>
                  </div>
                </div>
              ) : (
                <p className="muted">正在加载订阅规则…</p>
              )}
            </Card>

            {!isMovie ? (
              <Group header="候选资源">
              <div className="candidates-toolbar">
                <SegmentedControl
                  options={candidateFilterOptions}
                  value={candidateFilter}
                  onChange={(value) => {
                    setCandidateFilter(value);
                    setCandidatePageSize(50);
                  }}
                />
              </div>
              {visibleCandidates.length > 0 ? (
                visibleCandidates.map((candidate) => {
                  const verdict = verdictMeta(candidate.verdict);
                  const review = reviewStateMeta(candidate.reviewState);
                  const season = candidateSeason(candidate);
                  const episode = candidateEpisode(candidate);
                  const quality = candidateQuality(candidate);
                  return (
                    <article className="candidate" key={candidate.id}>
                      <div className="candidate-head">
                        <div className="candidate-pills">
                          <Pill meta={verdict} />
                          {candidate.reviewState && candidate.reviewState !== 'auto' ? <Pill meta={review} dot={false} /> : null}
                          {quality ? <span className="pill pill-gray">{qualityLabel(quality)}</span> : null}
                          {episode != null ? (
                            <span className="pill pill-blue">{episodeLabel(season ?? 1, episode)}</span>
                          ) : null}
                        </div>
                        <span className="row-time">{formatDate(candidate.updatedAt ?? candidate.firstSeenAt)}</span>
                      </div>
                      <p className="candidate-text">{truncate(candidate.rawText ?? candidate.attachmentName ?? '（无消息文本）', 260)}</p>
                      {candidate.reason ? <p className="candidate-reason">{candidate.reason}</p> : null}
                      <div className="candidate-meta">
                        {candidate.attachmentName ? <span>{candidate.attachmentName}</span> : null}
                        {typeof candidate.sizeBytes === 'number' ? <span>{formatBytes(candidate.sizeBytes)}</span> : null}
                        {candidate.messageLink ? (
                          <a href={candidate.messageLink} target="_blank" rel="noreferrer noopener" className="inline-link">
                            查看原消息
                          </a>
                        ) : null}
                      </div>
                      <div className="candidate-actions">
                        {candidate.verdict === 'excluded' ? null : (
                          <>
                            {candidate.reviewState !== 'rejected' && candidate.reviewState !== 'confirmed' ? (
                              <Button
                                size="sm"
                                variant={candidate.verdict === 'needs_review' ? 'secondary' : 'primary'}
                                icon="check"
                                onClick={() => openCandidateAction('confirm', candidate)}
                              >
                                确认集数
                              </Button>
                            ) : null}
                            {candidate.reviewState !== 'rejected' ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                icon="download"
                                onClick={() => openCandidateAction('download', candidate)}
                              >
                                下载
                              </Button>
                            ) : null}
                            {candidate.reviewState !== 'rejected' && candidate.reviewState !== 'confirmed' ? (
                              <Button
                                size="sm"
                                variant="plain"
                                icon="close"
                                onClick={() => openCandidateAction('reject', candidate)}
                              >
                                排除
                              </Button>
                            ) : null}
                          </>
                        )}
                      </div>
                    </article>
                  );
                })
              ) : (
                <EmptyState
                  icon="film"
                  title={
                    candidateFilter === 'needs_review'
                      ? '没有待核对的候选'
                      : candidateFilter === 'matched'
                        ? '没有已匹配的候选'
                        : '没有被拦下的候选'
                  }
                  description={
                    candidateFilter === 'needs_review'
                      ? candidateCounts.matched > 0
                        ? '可切换到「已匹配」查看已确认的候选。'
                        : '保存订阅规则后点击「预览候选」执行一次扫描，预览不会创建下载任务。'
                      : candidateFilter === 'matched'
                        ? candidateCounts.needs_review > 0
                          ? '可切换到「待核对」处理新候选。'
                          : '还没有已匹配的候选，先到「待核对」确认资源。'
                        : undefined
                  }
                  action={
                    candidateFilter === 'needs_review' && candidateCounts.matched > 0 ? (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setCandidateFilter('matched');
                          setCandidatePageSize(50);
                        }}
                      >
                        查看已匹配候选
                      </Button>
                    ) : candidateFilter === 'matched' && candidateCounts.needs_review > 0 ? (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setCandidateFilter('needs_review');
                          setCandidatePageSize(50);
                        }}
                      >
                        查看待核对候选
                      </Button>
                    ) : candidateCounts.needs_review + candidateCounts.matched === 0 ? (
                      <Button variant="primary" loading={previewing} onClick={() => void handlePreview()}>
                        预览候选
                      </Button>
                    ) : undefined
                  }
                />
              )}
              {candidates.length > visibleCandidates.length ? (
                <div className="candidates-more">
                  <Button
                    variant="secondary"
                    onClick={() => setCandidatePageSize((size) => size + 50)}
                  >
                    加载更多（剩余 {candidates.length - visibleCandidates.length} 条）
                  </Button>
                </div>
              ) : null}
            </Group>
            ) : null}

            {!isMovie ? (
            <Card>
              <div className="card-head">
                <div>
                  <h2 className="card-title">
                    集数与缺集
                    <InfoTip
                      label="缺集与扫描说明"
                      tip="「立即扫描补集」只补已播出的集；点击已播范围内的缺集可创建任务，未播出格不会创建任务。"
                    />
                  </h2>
                  {completedByBoundary || boundary ? (
                    <p className="card-sub">
                      {completedByBoundary
                        ? '已完结'
                        : `已播到第 ${boundary?.episode ?? '—'} 集（${
                            boundary?.source === 'manual' ? '人工设置' : '自动推断'
                          }）`}
                      {' · '}未播出 {upcoming ?? '—'} 集{' · '}缺集 {missing ?? '—'} 集
                      {hasDownloadableInfo && missing !== null && missing > 0
                        ? `（可补 ${downloadableMissingCount} 集）`
                        : ''}
                      {' · '}总集数 {total ?? '—'}
                    </p>
                  ) : null}
                  {catchupStatus ? <p className="card-sub">{catchupStatus}</p> : null}
                </div>
                <div className="card-head-actions">
                  <Button
                    variant="secondary"
                    icon="search"
                    loading={scanningNow}
                    title="只补已播出的集，未播出集不会创建任务"
                    onClick={() => void handleScanNow()}
                  >
                    立即扫描补集
                  </Button>
                  <Button variant="secondary" icon="refresh" loading={recomputing} onClick={() => void handleRecompute()}>
                    重算缺集
                  </Button>
                </div>
              </div>

              {scanHint ? (
                <Notice
                  tone={scanHint.code === 'ok' ? 'info' : 'warning'}
                  title={scanHintTitle}
                  onDismiss={() => setScanHint(null)}
                >
                  <p>{scanHint.message}</p>
                  {scanHint.suggestion || scanHintGuidance ? (
                    <p className="muted" style={{ marginTop: 4 }}>
                      {scanHint.suggestion ?? scanHintGuidance}
                    </p>
                  ) : null}
                  {scanHintAction === 'sources' ? (
                    <div style={{ marginTop: 8 }}>
                      <Link className="btn btn-secondary btn-sm" to="/sources">
                        去来源页诊断
                      </Link>
                    </div>
                  ) : scanHintAction === 'rules' ? (
                    <div style={{ marginTop: 8 }}>
                      <Button size="sm" variant="secondary" icon="edit" onClick={focusRuleInclude}>
                        调整订阅规则
                      </Button>
                    </div>
                  ) : scanHintAction === 'total' ? (
                    <div style={{ marginTop: 8 }}>
                      <Button size="sm" variant="secondary" icon="edit" onClick={openEditForTotalEpisodes}>
                        去设置总集数
                      </Button>
                    </div>
                  ) : null}
                </Notice>
              ) : null}

              {coverageHint ? (
                <Notice
                  tone="warning"
                  title="重算完成，但没有生成缺集"
                  onDismiss={() => setCoverageHint(null)}
                >
                  <p>{coverageHint.message}</p>
                  {coverageHint.suggestion ? (
                    <p className="muted" style={{ marginTop: 4 }}>
                      {coverageHint.suggestion}
                    </p>
                  ) : null}
                  <div style={{ marginTop: 8 }}>
                    <Button size="sm" variant="secondary" icon="edit" onClick={openEditForTotalEpisodes}>
                      去设置总集数
                    </Button>
                  </div>
                </Notice>
              ) : null}

              {upcomingInfo ? (
                <Notice tone="info" title="尚未播出" onDismiss={() => setUpcomingInfo(null)}>
                  {upcomingInfo}
                </Notice>
              ) : null}

              {seasonGroups.length > 0 ? (
                <>
                  <div className="episode-seasons">
                    {seasonGroups.map((group) => (
                      <div className="episode-season" key={group.season}>
                        <p className="episode-season-title">第 {group.season} 季</p>
                        <div className="episode-grid">
                          {group.episodes.map((episode) => {
                            const number = numberOfEpisode(episode);
                            const have = episodeHasMedia(episode);
                            const cellKey = `${group.season}:${number}`;
                            const isUpcoming = upcomingKeys.has(cellKey);
                            const isMissing = !isUpcoming && missingKeys.has(cellKey);
                            const isUnlocated =
                              isMissing &&
                              hasDownloadableInfo &&
                              !downloadableMissingKeys.has(cellKey);
                            const isCatchupPending = isUnlocated && catchupActive;
                            const state = have
                              ? '已入库'
                              : isUpcoming
                                ? '未播出'
                                : isCatchupPending
                                  ? '待回补'
                                  : isUnlocated
                                    ? '未定位'
                                    : isMissing
                                      ? '缺集'
                                      : '未入库';
                            const queuing = queueingEpisode === cellKey;
                            return (
                              <button
                                type="button"
                                key={episode.id ?? `${group.season}-${number}`}
                                className={[
                                  'episode-cell',
                                  have ? 'have' : '',
                                  isUpcoming ? 'upcoming' : '',
                                  isMissing && !isUnlocated ? 'missing' : '',
                                ]
                                  .filter(Boolean)
                                  .join(' ')}
                                title={
                                  have
                                    ? `第 ${number} 集 · 已入库，不可重复下载`
                                    : isUpcoming
                                      ? `第 ${number} 集 · 尚未播出${
                                          boundary ? `（已播到第 ${boundary.episode} 集）` : ''
                                        }，点击查看说明`
                                      : isCatchupPending
                                        ? `第 ${number} 集 · 正在回补历史，稍后自动检查；点击立即尝试`
                                        : isUnlocated
                                          ? `第 ${number} 集 · 来源暂未找到可下载资源，点击尝试刷新来源`
                                          : `第 ${number} 集 · ${state}，点击立即创建下载任务`
                                }
                                disabled={have || queuing}
                                onClick={() => {
                                  if (isUpcoming) {
                                    setUpcomingInfo(
                                      boundary
                                        ? `尚未播出（已播到第 ${boundary.episode} 集），暂不创建任务。`
                                        : '尚未播出，暂不创建任务。',
                                    );
                                    return;
                                  }
                                  if (!have) void handleQueueEpisode(group.season, number);
                                }}
                              >
                                {isUpcoming ? <LockGlyph /> : null}
                                {queuing ? <Spinner size="sm" /> : number}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                  <p className="muted episode-legend">
                    {hasDownloadableInfo
                      ? catchupActive
                        ? '蓝色为已入库；橙色为可补缺集（点击下载）；灰色为待回补、未定位或未入库（点击重试）；虚线锁为未播出，不会创建任务。'
                        : '蓝色为已入库；橙色为可补缺集（点击下载）；灰色为未定位或未入库（点击重试）；虚线锁为未播出，不会创建任务。'
                      : '蓝色为已入库；橙色为已播范围内的缺集（点击下载）；灰色为未入库（点击手动创建任务）；虚线锁为未播出，不会创建任务。'}
                  </p>
                </>
              ) : (
                <EmptyState
                  icon="film"
                  title="还没有集数记录"
                  description="确认候选或「重算缺集」后会生成集数记录。"
                />
              )}
            </Card>
            ) : null}

            {isMovie ? (
              <Card>
                <div className="card-head">
                  <div>
                    <h2 className="card-title">
                      电影资源
                      <InfoTip
                        label="电影资源说明"
                        tip="电影为单资源下载，不生成集数缺集，也不使用已播/未播边界；扫描会使用订阅来源与包含/排除词。"
                      />
                    </h2>
                    {movieFile ? (
                      <p className="card-sub">
                        {`已入库${movieFile.quality ? ` · ${qualityLabel(movieFile.quality)}` : ''}`}
                      </p>
                    ) : null}
                  </div>
                  <div className="card-head-actions">
                    <Button
                      variant="secondary"
                      icon="search"
                      loading={scanningNow}
                      onClick={() => void handleScanNow()}
                    >
                      扫描电影资源
                    </Button>
                    <Button
                      variant="primary"
                      icon="download"
                      loading={downloadingMovie}
                      disabled={Boolean(movieFile)}
                      onClick={() => void handleDownloadMovie()}
                    >
                      {movieFile ? '已入库' : '下载电影资源'}
                    </Button>
                  </div>
                </div>

                {scanHint ? (
                  <Notice
                    tone={scanHint.code === 'ok' ? 'info' : 'warning'}
                    title={scanHintTitle}
                    onDismiss={() => setScanHint(null)}
                  >
                    <p>{scanHint.message}</p>
                    {scanHint.suggestion || scanHintGuidance ? (
                      <p className="muted" style={{ marginTop: 4 }}>
                        {scanHint.suggestion ?? scanHintGuidance}
                      </p>
                    ) : null}
                  </Notice>
                ) : null}

                {movieDownloadHint ? (
                  <Notice tone={movieDownloadHint.tone}>{movieDownloadHint.text}</Notice>
                ) : null}

                {movieFile ? (
                  <Row
                    leading={<RowIcon name="film" tone="green" />}
                    title={basename(movieFile.path) || '电影文件'}
                    subtitle={<span className="mono wrap-anywhere">{movieFile.path}</span>}
                    trailing={
                      <span className="trailing-stack">
                        <span>{formatBytes(movieFile.sizeBytes)}</span>
                        <Pill meta={verifyStateMeta(movieFile.verifyState)} dot={false} />
                      </span>
                    }
                  />
                ) : (
                  <EmptyState
                    icon="film"
                    title="还没有电影文件"
                    description="点击「扫描电影资源」查找资源。"
                  />
                )}
              </Card>
            ) : null}

            <Group header={isMovie ? '电影文件' : '入库文件'}>
              {library.error && isNotFound(library.error) ? (
                <EmptyState
                  icon="folder"
                  title={isMovie ? '还没有电影文件' : '还没有入库文件'}
                  description="归档完成后会显示在这里。"
                />
              ) : (
                <AsyncSection loading={library.loading} error={library.error} onRetry={library.reload}>
                  {fileRefs.length > 0 ? (
                    fileRefs.map((ref, index) => (
                      <Row
                        key={`${ref.file.path}-${index}`}
                        leading={<RowIcon name="film" tone="green" />}
                        title={
                          isMovie
                            ? basename(ref.file.path) || '电影文件'
                            : `${episodeLabel(ref.season, ref.episode)}${ref.file.quality ? ` · ${qualityLabel(ref.file.quality)}` : ''}`
                        }
                        subtitle={<span className="mono wrap-anywhere">{ref.file.path}</span>}
                        trailing={
                          <span className="trailing-stack">
                            <span>{formatBytes(ref.file.sizeBytes)}</span>
                            <Pill meta={verifyStateMeta(ref.file.verifyState)} dot={false} />
                          </span>
                        }
                      />
                    ))
                  ) : (
                    <EmptyState
                      icon="folder"
                      title={isMovie ? '还没有电影文件' : '还没有入库文件'}
                      description="归档完成后会显示在这里。"
                      action={
                        <Link className="btn btn-secondary" to="/tasks">
                          前往任务
                        </Link>
                      }
                    />
                  )}
                </AsyncSection>
              )}
            </Group>
          </>
        ) : null}
      </AsyncSection>

      <Sheet
        open={candidateAction !== null}
        onClose={closeCandidateAction}
        title={
          candidateAction?.mode === 'confirm'
            ? '确认候选集数'
            : candidateAction?.mode === 'download'
              ? '创建下载任务'
              : '排除候选'
        }
        footer={
          <>
            <Button variant="plain" onClick={closeCandidateAction} disabled={actionSubmitting}>
              取消
            </Button>
            <Button
              variant={candidateAction?.mode === 'reject' ? 'destructive' : 'primary'}
              loading={actionSubmitting}
              onClick={() => void submitCandidateAction()}
            >
              {candidateAction?.mode === 'confirm' ? '确认' : candidateAction?.mode === 'download' ? '开始下载' : '排除'}
            </Button>
          </>
        }
      >
        {actionError ? <Notice tone="error">{actionError}</Notice> : null}
        {candidateAction?.mode === 'reject' ? (
          <Field label="排除原因">
            <TextArea value={actionReason} onChange={(event) => setActionReason(event.target.value)} placeholder="例如：版本不符 / 已有更优资源" />
          </Field>
        ) : (
          <div className="form-grid two">
            <Field label="季">
              <TextInput inputMode="numeric" value={actionSeason} onChange={(event) => setActionSeason(event.target.value)} />
            </Field>
            <Field label="集" hint={candidateAction?.mode === 'confirm' ? '必填' : undefined}>
              <TextInput inputMode="numeric" value={actionEpisode} onChange={(event) => setActionEpisode(event.target.value)} />
            </Field>
            {candidateAction?.mode === 'download' ? (
              <Field label="画质">
                <Select value={actionQuality} onChange={(event) => setActionQuality(event.target.value)}>
                  <option value="">跟随候选</option>
                  {QUALITY_OPTIONS.map((quality) => (
                    <option key={quality} value={quality}>
                      {qualityOptionLabel(quality)}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
          </div>
        )}
        {candidateAction?.candidate.rawText ? (
          <p className="muted clamp-2">{truncate(candidateAction.candidate.rawText, 200)}</p>
        ) : null}
      </Sheet>

      <Sheet
        open={editOpen}
        onClose={() => {
          if (!editSubmitting) setEditOpen(false);
        }}
        title="编辑剧集"
        footer={
          <>
            <Button variant="plain" onClick={() => setEditOpen(false)} disabled={editSubmitting}>
              取消
            </Button>
            <Button variant="primary" loading={editSubmitting} onClick={() => void handleEdit()}>
              保存
            </Button>
          </>
        }
      >
        {editError ? <Notice tone="error">{editError}</Notice> : null}
        {editForm ? (
          <div className="form-grid">
            <Field label="剧名">
              <TextInput value={editForm.title} onChange={(event) => setEditForm({ ...editForm, title: event.target.value })} />
            </Field>
            <div className="form-grid two">
              <Field label="年份">
                <TextInput inputMode="numeric" value={editForm.year} onChange={(event) => setEditForm({ ...editForm, year: event.target.value })} />
              </Field>
              <Field label="总集数">
                <TextInput
                  id="drama-total-episodes"
                  inputMode="numeric"
                  value={editForm.totalEpisodes}
                  onChange={(event) => setEditForm({ ...editForm, totalEpisodes: event.target.value })}
                />
              </Field>
            </div>
            <Field
              label="已播集数（可选）"
              hint="留空=自动推断"
            >
              <TextInput
                id="drama-aired-episodes"
                inputMode="numeric"
                value={editForm.airedEpisodes}
                placeholder="留空自动推断"
                onChange={(event) => setEditForm({ ...editForm, airedEpisodes: event.target.value })}
              />
            </Field>
            <Field label="状态">
              <Select value={editForm.status} onChange={(event) => setEditForm({ ...editForm, status: event.target.value })}>
                <option value="watching">追更中</option>
                <option value="completed">已完结</option>
                <option value="paused">已暂停</option>
                <option value="dropped">已弃剧</option>
              </Select>
            </Field>
            <Field label="类型">
              <Select
                value={editForm.mediaType}
                onChange={(event) => setEditForm({ ...editForm, mediaType: event.target.value })}
              >
                <option value="unknown">自动识别</option>
                <option value="tv">电视剧</option>
                <option value="movie">电影</option>
              </Select>
            </Field>
            <Field label="别名">
              <TextInput value={editForm.aliases} onChange={(event) => setEditForm({ ...editForm, aliases: event.target.value })} />
            </Field>
            <Field label="海报地址">
              <TextInput value={editForm.posterUrl} onChange={(event) => setEditForm({ ...editForm, posterUrl: event.target.value })} />
            </Field>
            <Field label="备注">
              <TextArea value={editForm.notes} onChange={(event) => setEditForm({ ...editForm, notes: event.target.value })} />
            </Field>
          </div>
        ) : null}
      </Sheet>

      <Sheet
        open={deleteOpen}
        onClose={() => {
          if (!deleting) setDeleteOpen(false);
        }}
        title="删除剧集"
        footer={
          <>
            <Button variant="plain" onClick={() => setDeleteOpen(false)} disabled={deleting}>
              取消
            </Button>
            <Button variant="destructive" loading={deleting} onClick={() => void handleDelete()}>
              确认删除
            </Button>
          </>
        }
      >
        {deleteError ? <Notice tone="error">{deleteError}</Notice> : null}
        <p>
          确定删除《{drama?.title ?? ''}》吗？存在入库文件或任务时，服务端会返回 409 并保留数据。
        </p>
      </Sheet>
    </>
  );
}
