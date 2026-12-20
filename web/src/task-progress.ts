/**
 * 任务进度文案的唯一 owner（DOM-free）。
 *
 * 服务端 `speedBytesPerSec` 只对 downloading 状态给出平滑速率，列表本身已经随 SSE/轮询
 * 实时刷新，这里只做纯派生：不持有计时器，也不发起任何请求。
 */

import { formatBytes } from './format.ts';
import type { TaskDTO } from './types.ts';

type TaskProgressInput = Pick<TaskDTO, 'state' | 'progressBytes' | 'totalBytes' | 'speedBytesPerSec'>;

/** Download speed suffix (" · 5.6 MB/s"); empty string when the server reports none. */
export function formatTaskSpeed(speed?: number | null): string {
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = speed;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return ` · ${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}/s`;
}

/** 「剩余约 X 分钟」（分钟向上取整）；只有 downloading 且速率、总量、剩余量都有效时才有值。 */
export function taskProgressEta(task: TaskProgressInput): string | null {
  if (task.state !== 'downloading') return null;
  const { totalBytes, progressBytes, speedBytesPerSec } = task;
  if (typeof totalBytes !== 'number' || !Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  if (typeof progressBytes !== 'number' || !Number.isFinite(progressBytes)) return null;
  if (typeof speedBytesPerSec !== 'number' || !Number.isFinite(speedBytesPerSec) || speedBytesPerSec <= 0) {
    return null;
  }
  const remaining = totalBytes - progressBytes;
  if (!(remaining > 0)) return null;
  const minutes = Math.ceil(remaining / speedBytesPerSec / 60);
  return `剩余约 ${minutes} 分钟`;
}

/** 进度行文案：`已传 / 总量` + 速率后缀，有 ETA 时再追加 ` · 剩余约 X 分钟`。 */
export function taskProgressText(task: TaskProgressInput): string | null {
  if (typeof task.totalBytes !== 'number' || task.totalBytes <= 0) return null;
  if (typeof task.progressBytes !== 'number') return null;
  const transferred = `${formatBytes(task.progressBytes)} / ${formatBytes(task.totalBytes)}`;
  const speed = formatTaskSpeed(task.speedBytesPerSec);
  const eta = taskProgressEta(task);
  return `${transferred}${speed}${eta ? ` · ${eta}` : ''}`;
}
