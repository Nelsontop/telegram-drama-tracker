/**
 * Metadata enrichment contracts (task-24).
 *
 * Provider order: 百度百科 (Chromium, best-effort) → 豆瓣 suggest (JSON, reliable
 * fallback) → manual. See docs/implementation/metadata-feasibility.md §3–§5.
 */

export type MetadataProvider = 'baike' | 'douban' | 'manual';

export type PosterMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

export interface PosterAsset {
  /** Provider image URL (audit only; the browser never loads it directly). */
  sourceUrl: string;
  /** App-owned path relative to `<dataDir>`, e.g. `posters/<sha256>.jpg`. */
  localPath: string;
  mimeType: PosterMimeType;
  bytes: number;
  sha256: string;
}

export interface DramaMetadataSuggestion {
  provider: MetadataProvider;
  providerItemId: string | null;
  matchedTitle: string;
  /** 按词条/按季的口径（报告 §2.2：庆余年词条=单季 46，不是两季合计）。 */
  totalEpisodes: number | null;
  season: number | null;
  firstAirDate: string | null;
  /** task-35: tv/movie/variety classification (null when the provider cannot tell). */
  mediaType: 'tv' | 'variety' | 'movie' | null;
  /** task-32: extra metadata (nullable — providers may not expose a field). */
  synopsis: string | null;
  cast: string[];
  directors: string[];
  genres: string[];
  region: string | null;
  language: string | null;
  /** Provider wording kept as-is, e.g. 「45分钟」. */
  episodeRuntime: string | null;
  poster: PosterAsset | null;
  /** Provider image URL, kept even when the local download failed. */
  posterUrl: string | null;
  confidence: number;
  ambiguous: boolean;
  note: string | null;
  sourceUrl: string;
  fetchedAt: string;
  ttlSeconds: number;
}

/** One provider's parsed payload, before confidence/season disambiguation. */
export interface RawMetadataHit {
  provider: MetadataProvider;
  providerItemId: string | null;
  matchedTitle: string;
  totalEpisodes: number | null;
  season: number | null;
  firstAirDate: string | null;
  /** task-35: classification hint from the provider (optional). */
  mediaType?: 'tv' | 'variety' | 'movie' | null;
  /** task-32 extras: optional so providers that don't scrape them stay valid. */
  synopsis?: string | null;
  cast?: string[];
  directors?: string[];
  genres?: string[];
  region?: string | null;
  language?: string | null;
  episodeRuntime?: string | null;
  posterUrl: string | null;
  sourceUrl: string;
  ambiguous: boolean;
  note: string | null;
}

export interface MetadataFetchResponse {
  status: number;
  url: string;
  headers: Record<string, string>;
  body: Buffer;
}

/** Text/JSON/binary HTTP fetcher (douban + poster downloads). Injectable in tests. */
export type MetadataFetcher = (input: {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}) => Promise<MetadataFetchResponse>;

export interface BaikePageResult {
  status: number;
  finalUrl: string;
  html: string;
}

/** Real-Chromium page loader for 百度百科 (plain HTTP is always 403). */
export type BaikePageLoader = (
  url: string,
  options: { timeoutMs: number },
) => Promise<BaikePageResult>;

export type MetadataLogEvent = {
  provider?: MetadataProvider;
  event: string;
  durationMs?: number;
  confidence?: number;
  captcha?: boolean;
  message?: string;
};

export interface MetadataDeps {
  fetcher: MetadataFetcher;
  baikeLoader: BaikePageLoader;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** Auto-enrich on drama creation (evaluated lazily; disabled for test-mode apps). */
  autoEnrich: () => boolean;
  logger: (event: MetadataLogEvent) => void;
}

/** Cache TTLs (report §4): provider success 30d, negative/失败 1d. */
export const METADATA_SUCCESS_TTL_SECONDS = 30 * 24 * 60 * 60;
export const METADATA_FAILURE_TTL_SECONDS = 24 * 60 * 60;

/** Confidence thresholds (report §5). */
export const AUTO_APPLY_CONFIDENCE = 0.7;
export const STRONG_CONFIDENCE = 0.85;

/** Rate limits / budgets (report §4). */
export const BAIKE_MIN_INTERVAL_MS = 5_000;
export const BAIKE_MAX_ATTEMPTS = 2;
export const DOUBAN_MIN_INTERVAL_MS = 1_000;
export const TOTAL_BUDGET_MS = 20_000;
export const NAVIGATION_TIMEOUT_MS = 10_000;
export const POSTER_MAX_BYTES = 5 * 1024 * 1024;
export const POSTER_TIMEOUT_MS = 10_000;
/** Circuit breaker after a captcha/403 from 百度百科. */
export const BAIKE_BREAKER_MS = 24 * 60 * 60 * 1000;

export const METADATA_PROVIDER_ORDER: readonly MetadataProvider[] = ['baike', 'douban'];

export const DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const DOUBAN_REFERER = 'https://movie.douban.com/';
