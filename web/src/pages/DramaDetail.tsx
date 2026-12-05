import { useEffect, useMemo, useState } from 'react';
import { api, dramaPosterSrc, toApiError } from '../api.ts';
import {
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
} from '../format.ts';
import { useAsyncData, useFlash } from '../hooks.ts';
import { dramaStatusMeta, verifyStateMeta } from '../labels.ts';
import { Link, useRouter } from '../router.tsx';
import type {
  CoverageHint,
  DramaDTO,
  DramaPatchPayload,
  EpisodeDTO,
  ScanHint,
  SizeBlockedResource,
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
  Select,
  Sheet,
  Spinner,
  TextArea,
  TextInput,
  Toggle,
} from '../components/Ui.tsx';
import { BotQueryPanel } from '../components/BotQueryPanel.tsx';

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

/** Rebuild the blocked-resource row from a 409 `size_floor` error payload. */
function sizeBlockedFromError(
  details: unknown,
  mediaType: 'tv' | 'variety' | 'movie',
): SizeBlockedResource | null {
  if (typeof details !== 'object' || details === null) return null;
  const record = details as Record<string, unknown>;
  if (record.reason !== 'size_floor') return null;
  const candidateId = typeof record.candidateId === 'number' ? record.candidateId : null;
  if (candidateId === null) return null;
  return {
    candidateId,
    mediaType,
    season: typeof record.season === 'number' ? record.season : null,
    episode: typeof record.episode === 'number' ? record.episode : null,
    airDate:
      typeof record.airDate === 'string'
        ? record.airDate
        : typeof record.air_date === 'string'
          ? record.air_date
          : null,
    part: typeof record.part === 'number' ? record.part : null,
    sizeBytes: typeof record.sizeBytes === 'number' ? record.sizeBytes : 0,
    minSizeBytes: typeof record.minSizeBytes === 'number' ? record.minSizeBytes : 0,
    quality: typeof record.quality === 'string' ? record.quality : null,
    fileName: typeof record.fileName === 'string' ? record.fileName : null,
    messageLink: typeof record.messageLink === 'string' ? record.messageLink : null,
  };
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

const MEDIA_TYPE_META: Record<string, { label: string; tone: 'blue' | 'green' | 'purple' }> = {
  tv: { label: '电视剧', tone: 'blue' },
  variety: { label: '综艺节目', tone: 'green' },
  movie: { label: '电影', tone: 'purple' },
};

function mediaTypeMeta(
  mediaType?: string | null,
): { label: string; tone: 'blue' | 'green' | 'purple' } | null {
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

/** Date-mode cell label: `YYYY-MM-DD`, plus ` 上` / ` 下` for a split part. */
function formatDateCellLabel(airDate: string, part?: number | null): string {
  const base = airDate.trim();
  if (part === 1) return `${base} 上`;
  if (part === 2) return `${base} 下`;
  return base;
}

function splitDateCellLabel(label: string): { date: string; part: number | null } | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:\s*(上|下))?$/.exec(label.trim());
  if (!match) return null;
  return {
    date: match[1],
    part: match[2] === '上' ? 1 : match[2] === '下' ? 2 : null,
  };
}

/** Compact grid text; the full label stays in the title/aria name. */
function dateCellDisplay(label: string): string {
  const parsed = splitDateCellLabel(label);
  if (!parsed) return label;
  const suffix = parsed.part === 1 ? '上' : parsed.part === 2 ? '下' : '';
  return `${parsed.date.slice(5)}${suffix}`;
}

/** Synthetic date-mode episode key: `YYYYMMDD * 10 + (part ?? 0)`. */
function episodeKeyFromDateLabel(label: string): number | null {
  const parsed = splitDateCellLabel(label);
  if (!parsed) return null;
  return Number(parsed.date.replace(/-/g, '')) * 10 + (parsed.part ?? 0);
}

/** Inverse of {@link episodeKeyFromDateLabel}; tolerates legacy 8-digit date keys. */
function dateLabelFromEpisodeKey(episode?: number | null): string | null {
  if (typeof episode !== 'number' || !Number.isInteger(episode) || episode <= 0) return null;
  if (episode >= 100000000) {
    const part = episode % 10;
    const base = Math.floor(episode / 10);
    if (base < 20000101 || base > 20991231 || part > 2) return null;
    const text = String(base);
    return formatDateCellLabel(
      `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`,
      part === 0 ? null : part,
    );
  }
  if (episode >= 20000101 && episode <= 20991231) {
    const text = String(episode);
    return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  }
  return null;
}

function resourceDateLabel(item: SizeBlockedResource): string | null {
  const value = item.airDate?.trim();
  if (value) return formatDateCellLabel(value, item.part);
  return dateLabelFromEpisodeKey(item.episode);
}

/** Air date wins over the episode number whenever the backend provides one. */
function sizeBlockedTitle(item: SizeBlockedResource): string {
  if (item.mediaType === 'movie') return '电影资源';
  return resourceDateLabel(item) ?? `第 ${item.episode ?? 0} 集`;
}

/** Prefer the backend's synthetic key; otherwise derive it from the date label. */
function sizeBlockedEpisodeKey(item: SizeBlockedResource): number | null {
  if (typeof item.episode === 'number' && item.episode > 0) return item.episode;
  const label = resourceDateLabel(item);
  return label ? episodeKeyFromDateLabel(label) : null;
}

export function DramaDetailPage({ dramaId }: { dramaId: number }) {
  const { navigate } = useRouter();
  const detail = useAsyncData(() => api.getDrama(dramaId), [dramaId]);
  const sources = useAsyncData(() => api.listSources(), []);
  // Library files are only rendered on the movie card; skip the request for TV.
  const wantsLibrary = detail.data?.mediaType === 'movie';
  const library = useAsyncData(
    () => (wantsLibrary ? api.getLibraryDrama(dramaId) : Promise.resolve(null)),
    [dramaId, wantsLibrary],
  );
  const { flash, showFlash, clearFlash } = useFlash();

  const drama = detail.data;
  const [ruleForm, setRuleForm] = useState<RuleFormState | null>(null);
  const [ruleSaving, setRuleSaving] = useState(false);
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
  const [sizeBlockedPrompt, setSizeBlockedPrompt] = useState<SizeBlockedResource[] | null>(null);
  const [sizeBlockedNotice, setSizeBlockedNotice] = useState<SizeBlockedResource[] | null>(null);
  const [sizeBlockedError, setSizeBlockedError] = useState<string | null>(null);
  const [sizeBlockedBusy, setSizeBlockedBusy] = useState<string | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [editForm, setEditForm] = useState<EditFormState | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [botOpen, setBotOpen] = useState(false);
  /** Off by default: deleting the record never touches archived bytes unless asked. */
  const [deleteFiles, setDeleteFiles] = useState(false);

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
  const fileRefs = useMemo(() => libraryFileRefs(library.data), [library.data]);

  // Date-named variety: the grid renders dates, and every count speaks in 期.
  const dateMode = drama?.coverage?.mode === 'date';
  const missingDates = drama?.coverage?.missingDates ?? [];
  const downloadableDates = drama?.coverage?.downloadableMissingDates ?? [];
  const observedDates = drama?.coverage?.observedDates ?? [];
  const downloadableDateSet = new Set(downloadableDates);
  const missingDateSet = new Set(missingDates);
  const observedDateSet = new Set(observedDates);
  const hasDateDownloadableInfo = Array.isArray(drama?.coverage?.downloadableMissingDates);
  const dateCells = useMemo(() => {
    const cells = new Map<string, { label: string; have: boolean; episodeNumber: number | null }>();
    const ensure = (value?: string | null) => {
      const label = value?.trim();
      if (!label) return null;
      let cell = cells.get(label);
      if (!cell) {
        cell = { label, have: false, episodeNumber: null };
        cells.set(label, cell);
      }
      return cell;
    };
    for (const episode of episodes) {
      const airDate = episode.airDate?.trim();
      if (!airDate) continue;
      const cell = ensure(formatDateCellLabel(airDate, episode.part));
      if (!cell) continue;
      if (episodeHasMedia(episode)) cell.have = true;
      const number = numberOfEpisode(episode);
      if (number > 0) cell.episodeNumber = number;
    }
    for (const label of drama?.coverage?.archivedDates ?? []) {
      const cell = ensure(label);
      if (cell) cell.have = true;
    }
    for (const label of drama?.coverage?.observedDates ?? []) ensure(label);
    for (const label of drama?.coverage?.missingDates ?? []) ensure(label);
    for (const label of drama?.coverage?.downloadableMissingDates ?? []) ensure(label);
    return Array.from(cells.values()).sort((left, right) => left.label.localeCompare(right.label));
  }, [episodes, drama]);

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
        showFlash('success', dateMode ? '缺期已重新计算' : '缺集已重新计算');
      }
      detail.reload();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setRecomputing(false);
    }
  };

  /** Manual scan: fetch new resources and (optionally) queue missing episodes now. */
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
        if (result.scan.ingested > 0) parts.push(`新增资源 ${result.scan.ingested}`);
        if (result.scan.tasksCreated > 0) {
          parts.push(`已创建手动任务 ${result.scan.tasksCreated} 个`);
        }
        if (result.scan.tasksRetried > 0) {
          parts.push(`重新排队 ${result.scan.tasksRetried} 个任务`);
        }
        if (result.scan.tasksCreated === 0 && result.scan.tasksRetried === 0) {
          parts.push(dateMode ? '没有可补的缺期' : '没有可补的缺集');
        }
        showFlash('success', parts.join('，'));
      }
      if (result.sizeBlocked && result.sizeBlocked.length > 0) {
        setSizeBlockedError(null);
        setSizeBlockedPrompt(result.sizeBlocked);
      } else {
        setSizeBlockedPrompt(null);
        setSizeBlockedNotice(null);
        setSizeBlockedError(null);
      }
      detail.reload();
    } catch (reason) {
      showFlash('error', toApiError(reason).message);
    } finally {
      setScanningNow(false);
    }
  };

  /** Queue one episode right away instead of waiting for the scheduler. */
  const handleQueueEpisode = async (season: number, episode: number, label?: string) => {
    const key = `${season}:${episode}`;
    if (queueingEpisode) return;
    setQueueingEpisode(key);
    const target = label ?? episodeLabel(season, episode);
    try {
      const result = await api.downloadEpisode(dramaId, season, episode);
      showFlash(
        'success',
        result.duplicate
          ? `${target} 已有任务（#${result.task.id}）`
          : `已创建手动任务 #${result.task.id}：${target}`,
      );
      detail.reload();
    } catch (reason) {
      const error = toApiError(reason);
      const blocked = sizeBlockedFromError(
        error.details,
        drama?.mediaType === 'variety' ? 'variety' : 'tv',
      );
      if (blocked) {
        setSizeBlockedError(null);
        setSizeBlockedPrompt([blocked]);
      } else {
        showFlash('error', error.message);
      }
    } finally {
      setQueueingEpisode(null);
    }
  };

  /** Close the size-floor sheet without queueing: keep the rows as a re-openable notice. */
  const closeSizeBlocked = () => {
    if (sizeBlockedBusy) return;
    const items = sizeBlockedPrompt;
    setSizeBlockedPrompt(null);
    setSizeBlockedError(null);
    if (items && items.length > 0) setSizeBlockedNotice(items);
  };

  const reopenSizeBlocked = () => {
    if (!sizeBlockedNotice || sizeBlockedNotice.length === 0) return;
    setSizeBlockedError(null);
    setSizeBlockedPrompt(sizeBlockedNotice);
  };

  /** Download size-floor resources sequentially; one failure must not stop the rest. */
  const handleDownloadSizeBlocked = async (items: SizeBlockedResource[], bulk = false) => {
    if (sizeBlockedBusy || items.length === 0) return;
    setSizeBlockedError(null);
    let remaining = sizeBlockedPrompt ?? items;
    let lastError: string | null = null;
    for (const item of items) {
      setSizeBlockedBusy(bulk ? 'all' : String(item.candidateId));
      try {
        if (item.mediaType === 'movie') {
          await api.downloadMovieResource(dramaId, {
            candidateId: item.candidateId,
            ignoreSizeFloor: true,
          });
          setSizeBlockedPrompt(null);
          setSizeBlockedNotice(null);
        } else {
          const episodeKey = sizeBlockedEpisodeKey(item);
          if (episodeKey === null) {
            lastError = '缺少期次标识，无法创建下载任务';
            continue;
          }
          await api.downloadEpisode(dramaId, item.season ?? 1, episodeKey, {
            candidateId: item.candidateId,
            ignoreSizeFloor: true,
            scan: false,
          });
          remaining = remaining.filter((entry) => entry.candidateId !== item.candidateId);
          setSizeBlockedPrompt(remaining.length > 0 ? remaining : null);
          setSizeBlockedNotice((prev) =>
            prev ? prev.filter((entry) => entry.candidateId !== item.candidateId) : prev,
          );
        }
        detail.reload();
        library.reload();
      } catch (reason) {
        lastError = toApiError(reason).message;
      }
    }
    setSizeBlockedBusy(null);
    if (lastError) {
      setSizeBlockedError(lastError);
    } else {
      setSizeBlockedPrompt(null);
      setSizeBlockedNotice(null);
      showFlash('success', items.length > 1 ? `已创建 ${items.length} 个下载任务` : '已创建下载任务');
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
      await api.deleteDrama(dramaId, { deleteFiles });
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
      const blocked = sizeBlockedFromError(error.details, 'movie');
      if (blocked) {
        setSizeBlockedError(null);
        setSizeBlockedPrompt([blocked]);
      } else {
        const notReady =
          error.status === 404 || error.status === 501 || error.code === 'not_implemented';
        setMovieDownloadHint({
          tone: 'error',
          text: notReady
            ? '电影资源下载接口尚未就绪（后端媒体类型任务完成后可用），请稍后重试或到任务页查看。'
            : error.message,
        });
      }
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
        ? '没有匹配到资源'
        : scanHint.code === 'no_missing_to_queue'
          ? dateMode
            ? '没有需要补的缺期'
            : '没有需要补的缺集'
          : '扫描提示'
    : '';
  const scanHintGuidance = scanHint
    ? scanHint.code === 'no_messages_scanned'
      ? '来源可能未授权、频道暂无内容或扫描游标已到末尾，建议到来源页执行诊断。'
      : scanHint.code === 'no_candidates_matched'
        ? '请检查剧名/别名、包含词/排除词与画质偏好，或检查来源消息后重新扫描。'
        : scanHint.code === 'no_missing_to_queue'
          ? dateMode
            ? '相关期数可能已入库或在订阅范围之外，可点击缺期格子手动下载。'
            : '相关单集可能已入库或在订阅范围之外，可核对起始集/总集数，或点击缺集格子手动下载。'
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

  return (
    <>
      <PageHeader
        title={drama?.title ?? `剧集 #${dramaId}`}
        backTo="/library"
        backLabel="追剧库"
        actions={
          <>
            <IconButton label="机器人搜片" icon="search" onClick={() => setBotOpen(true)} disabled={!drama} />
            <IconButton label="编辑剧集" icon="edit" onClick={openEdit} disabled={!drama} />
            <IconButton
              label="删除剧集"
              icon="trash"
              variant="destructive"
              onClick={() => {
                setDeleteError(null);
                setDeleteFiles(false);
                setDeleteOpen(true);
              }}
              disabled={!drama}
            />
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
                        ? `共 ${drama.totalEpisodes} ${dateMode ? '期' : '集'}`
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
                      <span className="detail-stat-value">
                        {dateMode ? missingDates.length : missing != null ? missing : '—'}
                      </span>
                      <span className="detail-stat-label">{dateMode ? '缺期' : '缺集'}</span>
                    </div>
                    <div className="detail-stat">
                      <span className="detail-stat-value">
                        {dateMode
                          ? observedDates.length
                          : total != null
                            ? total
                            : '—'}
                      </span>
                      <span className="detail-stat-label">{dateMode ? '已知期数' : '总集数'}</span>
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

            {!isMovie ? (
              <Card className="coverage-card">
              <div className="card-head">
                <div>
                  <h2 className="card-title">
                    {dateMode ? '期数与缺期' : '集数与缺集'}
                    <InfoTip
                      label={dateMode ? '缺期与扫描说明' : '缺集与扫描说明'}
                      tip={
                        dateMode
                          ? '「立即扫描补期」只补已观测到的期；点击缺期可创建任务。'
                          : '「立即扫描补集」只补已播出的集；点击已播范围内的缺集可创建任务，未播出格不会创建任务。'
                      }
                    />
                  </h2>
                  {dateMode ? (
                    <p className="card-sub">
                      已入库 {coverage?.have ?? '—'} 期{' · '}缺期 {missingDates.length} 期
                      {hasDateDownloadableInfo && missingDates.length > 0
                        ? `（可补 ${downloadableDates.length} 期）`
                        : ''}
                      {' · '}已知 {observedDates.length} 期
                    </p>
                  ) : completedByBoundary || boundary ? (
                    <p className="card-sub">
                      {completedByBoundary
                        ? '已完结'
                        : `已播到第 ${boundary?.episode ?? '—'} 集（${
                            boundary?.sourceDetail === 'manual'
                              ? '人工设置'
                              : boundary?.sourceDetail === 'cross'
                                ? '其它来源'
                                : '自动推断'
                          }）`}
                      {' · '}待更新 {upcoming ?? '—'} 集{' · '}缺集 {missing ?? '—'} 集
                      {hasDownloadableInfo && missing !== null && missing > 0
                        ? `（可补 ${downloadableMissingCount} 集）`
                        : ''}
                      {' · '}总集数 {total ?? '—'}
                    </p>
                  ) : null}
                  {catchupStatus ? <p className="card-sub">{catchupStatus}</p> : null}
                </div>
                <div className="card-head-actions coverage-actions">
                  <Button
                    variant="primary"
                    icon="search"
                    loading={scanningNow}
                    title={
                      dateMode ? '只补已观测到的期' : '只补已播出的集，未播出集不会创建任务'
                    }
                    onClick={() => void handleScanNow()}
                  >
                    {dateMode ? '立即扫描补期' : '立即扫描补集'}
                  </Button>
                  <Button variant="secondary" icon="refresh" loading={recomputing} onClick={() => void handleRecompute()}>
                    {dateMode ? '重算缺期' : '重算缺集'}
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

              {sizeBlockedNotice && sizeBlockedNotice.length > 0 ? (
                <Notice
                  tone="warning"
                  title={`${sizeBlockedNotice.length} ${dateMode ? '期' : '集'}仅有小体积资源`}
                  onDismiss={() => setSizeBlockedNotice(null)}
                >
                  <Button size="sm" variant="secondary" onClick={reopenSizeBlocked}>
                    查看
                  </Button>
                </Notice>
              ) : null}

              {coverageHint ? (
                <Notice
                  tone="warning"
                  title={dateMode ? '重算完成，但没有生成缺期' : '重算完成，但没有生成缺集'}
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
                <Notice tone="info" title="暂未观察到更新" onDismiss={() => setUpcomingInfo(null)}>
                  {upcomingInfo}
                </Notice>
              ) : null}

              {dateMode ? (
                dateCells.length > 0 ? (
                  <>
                    <div className="episode-grid">
                      {dateCells.map((cell) => {
                        const episodeNumber =
                          cell.episodeNumber ?? episodeKeyFromDateLabel(cell.label);
                        const cellKey = `1:${episodeNumber ?? cell.label}`;
                        const isDownloadable = !cell.have && downloadableDateSet.has(cell.label);
                        const isMissing = !cell.have && missingDateSet.has(cell.label);
                        const isObserved = !cell.have && observedDateSet.has(cell.label);
                        const isUnlocated = isMissing && hasDateDownloadableInfo && !isDownloadable;
                        const isCatchupPending = isUnlocated && catchupActive;
                        const state = cell.have
                          ? '已入库'
                          : isDownloadable
                            ? '可补'
                            : isCatchupPending
                              ? '待回补'
                              : isUnlocated
                                ? '未定位'
                                : isMissing
                                  ? '缺期'
                                  : isObserved
                                    ? '已观测未入库'
                                    : '未入库';
                        const queuing = queueingEpisode === cellKey;
                        return (
                          <button
                            type="button"
                            key={cell.label}
                            className={[
                              'episode-cell',
                              cell.have ? 'have' : '',
                              isMissing && !isUnlocated ? 'missing' : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            title={
                              cell.have
                                ? `${cell.label} · 已入库，不可重复下载`
                                : isCatchupPending
                                  ? `${cell.label} · 正在回补历史，稍后自动检查；点击立即尝试`
                                  : isUnlocated
                                    ? `${cell.label} · 来源暂未找到可下载资源，点击尝试刷新来源`
                                    : `${cell.label} · ${state}，点击立即创建下载任务`
                            }
                            aria-label={`${cell.label} · ${state}`}
                            disabled={cell.have || queuing || episodeNumber === null}
                            onClick={() => {
                              if (!cell.have && episodeNumber !== null) {
                                void handleQueueEpisode(1, episodeNumber, cell.label);
                              }
                            }}
                          >
                            {queuing ? <Spinner size="sm" /> : dateCellDisplay(cell.label)}
                          </button>
                        );
                      })}
                    </div>
                    <p className="muted episode-legend">
                      {hasDateDownloadableInfo
                        ? '蓝色为已入库；橙色为可补缺期（点击下载）；灰色为未定位或未入库（点击重试）。'
                        : '蓝色为已入库；橙色为缺期（点击下载）；灰色为未入库（点击手动创建任务）。'}
                    </p>
                  </>
                ) : (
                  <EmptyState
                    icon="film"
                    title="还没有期数记录"
                    description="重新扫描或「重算缺期」后会生成期数记录。"
                  />
                )
              ) : seasonGroups.length > 0 ? (
                <>
                  <div className="episode-seasons">
                    {seasonGroups.map((group) => (
                      <div className="episode-season" key={group.season}>
                        <p className="episode-season-title">第 {group.season} 季</p>
                        <div className="episode-grid">
                          {group.episodes.map((episode) => {
                            const number = numberOfEpisode(episode);
                            const have = episodeHasMedia(episode);
                            const airDate = episode.airDate?.trim()
                              ? formatDateCellLabel(episode.airDate, episode.part)
                              : null;
                            const label = airDate ?? `第 ${number} 集`;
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
                                    ? `${label} · 已入库，不可重复下载`
                                    : isUpcoming
                                      ? `${label} · 暂未观察到更新${
                                          boundary ? `（已播到第 ${boundary.episode} 集）` : ''
                                        }，点击查看说明`
                                      : isCatchupPending
                                        ? `${label} · 正在回补历史，稍后自动检查；点击立即尝试`
                                        : isUnlocated
                                          ? `${label} · 来源暂未找到可下载资源，点击尝试刷新来源`
                                          : `${label} · ${state}，点击立即创建下载任务`
                                }
                                disabled={have || queuing}
                                onClick={() => {
                                  if (isUpcoming) {
                                    setUpcomingInfo(
                                      airDate
                                        ? `暂未观察到更新（${airDate}），暂不创建任务。`
                                        : boundary
                                          ? `暂未观察到更新（已播到第 ${boundary.episode} 集），暂不创建任务。`
                                          : '暂未观察到更新，暂不创建任务。',
                                    );
                                    return;
                                  }
                                  if (!have) {
                                    void handleQueueEpisode(group.season, number, airDate ?? undefined);
                                  }
                                }}
                              >
                                {isUpcoming ? <LockGlyph /> : null}
                                {queuing ? (
                                  <Spinner size="sm" />
                                ) : airDate ? (
                                  dateCellDisplay(airDate)
                                ) : (
                                  number
                                )}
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
                        ? '蓝色为已入库；橙色为可补缺集（点击下载）；灰色为待回补、未定位或未入库（点击重试）；虚线锁为暂未观察到的更新，不会创建任务。'
                        : '蓝色为已入库；橙色为可补缺集（点击下载）；灰色为未定位或未入库（点击重试）；虚线锁为暂未观察到的更新，不会创建任务。'
                      : '蓝色为已入库；橙色为已播范围内的缺集（点击下载）；灰色为未入库（点击手动创建任务）；虚线锁为暂未观察到的更新，不会创建任务。'}
                  </p>
                </>
              ) : (
                <EmptyState
                  icon="film"
                  title="还没有集数记录"
                  description="重新扫描或「重算缺集」后会生成集数记录。"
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

                {sizeBlockedNotice && sizeBlockedNotice.length > 0 ? (
                  <Notice
                    tone="warning"
                    title="电影资源体积偏小"
                    onDismiss={() => setSizeBlockedNotice(null)}
                  >
                    <Button size="sm" variant="secondary" onClick={reopenSizeBlocked}>
                      查看
                    </Button>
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
                          tip="排除优先于包含：命中排除词的资源会被跳过。"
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
          </>
        ) : null}
      </AsyncSection>

      <Sheet
        open={sizeBlockedPrompt !== null}
        onClose={closeSizeBlocked}
        title="发现小体积资源"
        footer={
          <>
            <Button variant="plain" onClick={closeSizeBlocked} disabled={sizeBlockedBusy !== null}>
              跳过
            </Button>
            {!isMovie && ((sizeBlockedPrompt?.length ?? 0) > 1 || sizeBlockedBusy === 'all') ? (
              <Button
                variant="primary"
                loading={sizeBlockedBusy === 'all'}
                onClick={() => void handleDownloadSizeBlocked(sizeBlockedPrompt ?? [], true)}
              >
                全部下载
              </Button>
            ) : null}
          </>
        }
      >
        {sizeBlockedError ? <Notice tone="error">{sizeBlockedError}</Notice> : null}
        {(sizeBlockedPrompt ?? []).map((item) => (
          <Row
            key={`${item.mediaType}-${item.candidateId}`}
            leading={<RowIcon name="download" tone="blue" />}
            title={sizeBlockedTitle(item)}
            subtitle={
              <>
                {`${formatBytes(item.sizeBytes)} / 下限 ${formatBytes(item.minSizeBytes)}`}
                {item.quality ? ` · ${qualityLabel(item.quality)}` : ''}
                {item.messageLink ? (
                  <>
                    {' · '}
                    <a href={item.messageLink} target="_blank" rel="noreferrer noopener" className="inline-link">
                      查看原消息
                    </a>
                  </>
                ) : null}
              </>
            }
            trailing={
              <Button
                size="sm"
                variant="secondary"
                icon="download"
                loading={sizeBlockedBusy === String(item.candidateId)}
                disabled={sizeBlockedBusy !== null && sizeBlockedBusy !== String(item.candidateId)}
                onClick={() => void handleDownloadSizeBlocked([item])}
              >
                下载
              </Button>
            }
          />
        ))}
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
                <option value="variety">综艺节目</option>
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
          确定删除《{drama?.title ?? ''}》吗？下载记录会一并清理，磁盘上的媒体文件默认保留。
        </p>
        <Group>
          <div className="row row-static">
            <span className="row-main">
              <span className="row-title">同时删除磁盘上的媒体文件</span>
            </span>
            <Toggle
              checked={deleteFiles}
              onChange={setDeleteFiles}
              disabled={deleting}
              label="同时删除磁盘上的媒体文件"
            />
          </div>
        </Group>
        {deleteFiles ? (
          <Notice tone="warning">媒体文件将从磁盘永久删除，无法恢复。</Notice>
        ) : null}
      </Sheet>

      <BotQueryPanel
        open={botOpen}
        onClose={() => setBotOpen(false)}
        defaultQuery={drama?.title}
        dramaId={drama?.id}
        onImported={() => detail.reload()}
      />
    </>
  );
}
