/** Display formatting helpers. Missing data renders as a dash, never as invented data. */

const dateTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function formatDateTime(value?: string | null): string {
  if (!value) return '—';
  const time = Date.parse(value);
  if (Number.isNaN(time)) return value;
  return dateTimeFormatter.format(new Date(time));
}

export function formatDate(value?: string | null): string {
  if (!value) return '—';
  const time = Date.parse(value);
  if (Number.isNaN(time)) return value;
  return dateFormatter.format(new Date(time));
}

export function formatRelative(value?: string | null): string {
  if (!value) return '—';
  const time = Date.parse(value);
  if (Number.isNaN(time)) return value;
  const delta = Date.now() - time;
  if (delta < 0) {
    const ahead = Math.round(-delta / 1000);
    if (ahead < 60) return `${ahead} 秒后`;
    if (ahead < 3600) return `${Math.round(ahead / 60)} 分钟后`;
    if (ahead < 86400) return `${Math.round(ahead / 3600)} 小时后`;
    return formatDateTime(value);
  }
  const seconds = Math.round(delta / 1000);
  if (seconds < 45) return '刚刚';
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} 分钟前`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`;
  if (seconds < 86400 * 7) return `${Math.round(seconds / 86400)} 天前`;
  return formatDateTime(value);
}

/** Compact elapsed-time label (`3m12s`, `1h05m`, `2d3h`); null is unknown. */
export function formatDuration(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '未知';
  const secondsTotal = ms > 0 ? Math.max(1, Math.round(ms / 1000)) : 0;
  if (secondsTotal < 60) return `${secondsTotal}s`;
  const minutes = Math.floor(secondsTotal / 60);
  const seconds = secondsTotal % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes === 0 ? `${hours}h` : `${hours}h${restMinutes}m`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours === 0 ? `${days}d` : `${days}d${restHours}h`;
}

export function formatBytes(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let amount = value / 1024;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  const digits = amount >= 100 ? 0 : amount >= 10 ? 1 : 2;
  return `${amount.toFixed(digits)} ${units[unit] ?? 'TB'}`;
}

export function formatCount(value?: number | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—';
}

export function percent(part?: number | null, total?: number | null): number | null {
  if (typeof part !== 'number' || typeof total !== 'number' || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((part / total) * 100)));
}

export function basename(filePath?: string | null): string {
  if (!filePath) return '—';
  const segments = filePath.split(/[\\/]/).filter(Boolean);
  return segments.length > 0 ? (segments[segments.length - 1] ?? filePath) : filePath;
}

export function initialOf(title?: string | null): string {
  if (!title) return '剧';
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 1).toUpperCase() : '剧';
}

export function shortHash(hash?: string | null): string {
  if (!hash) return '—';
  return hash.length > 12 ? `${hash.slice(0, 12)}…` : hash;
}

export function truncate(text?: string | null, max = 160): string {
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Shortens long hex identifiers (Telegram group ids, hashes) to six characters
 * plus an ellipsis, keeping the surrounding sentence readable.
 */
export function shortenEventIds(text: string): string {
  if (!text) return '';
  return text.replace(/[0-9a-fA-F]{16,}/g, (match) => `${match.slice(0, 6)}…`);
}

export function formatUptime(seconds?: number | null): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return '—';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  return `${minutes} 分钟`;
}

export function formatInterval(seconds?: number | null): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '—';
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`;
  if (seconds < 86400) {
    const hours = seconds / 3600;
    return Number.isInteger(hours) ? `${hours} 小时` : `${hours.toFixed(1)} 小时`;
  }
  const days = seconds / 86400;
  return Number.isInteger(days) ? `${days} 天` : `${days.toFixed(1)} 天`;
}

/** Renders an arbitrary API payload item (conflict/warning/step) as readable text. */
export function describeUnknown(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value.map((item) => describeUnknown(item)).filter(Boolean).join('、');
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['message', 'title', 'path', 'name', 'reason', 'code', 'kind', 'legacyKey', 'decision']) {
      const candidate = record[key];
      if (typeof candidate === 'string' && candidate) return candidate;
    }
    try {
      const text = JSON.stringify(value);
      return truncate(text, 220);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

export function episodeLabel(season?: number | null, episode?: number | null): string {
  if (typeof season !== 'number' || typeof episode !== 'number') return '集数未知';
  return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

/**
 * User-facing label for a quality value. The 4K alias is display-only: the API
 * value stays `2160p` (see `qualityOptionLabel` for dropdown labels).
 */
export function qualityLabel(quality?: string | null): string {
  if (!quality) return '—';
  return quality === '2160p' ? '4K' : quality;
}

/** Dropdown label that makes the 2160p↔4K mapping explicit; value stays `2160p`. */
export function qualityOptionLabel(quality: string): string {
  return quality === '2160p' ? '4K（2160p）' : quality;
}
