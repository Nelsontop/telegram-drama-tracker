import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { schemaVersion } from '../db/index.ts';
import { getRuntime } from '../runtime.ts';
import { getBuildCommit } from '../services/build-info.ts';
import { getSettings } from '../services/settings.ts';
import { telegramRecoveryHealth } from '../services/telegram-recovery.ts';
import { getWatchdogHealth } from '../services/watchdog/tick.ts';
import { getWorkerHeartbeat } from '../workers/registry.ts';

export function register(app: FastifyInstance): void {
  /** Liveness. Cheap: no filesystem probe beyond a stat. */
  app.get('/api/health', async () => {
    const runtime = getRuntime();
    return {
      status: 'ok',
      version: process.env.npm_package_version ?? '0.1.0',
      schemaVersion: schemaVersion(),
      uptimeSeconds: Math.round(process.uptime()),
      adapter: { mode: runtime.adapter.mode },
      startedAt: runtime.startedAt,
      build: {
        commit: getBuildCommit(),
        startedAt: runtime.startedAt,
      },
      worker: getWorkerHeartbeat(),
      // 值守是内存态 + 只读计数；`getWatchdogHealth` 内部吞掉 DB 异常，
      // 检测关闭或库不可用时只是返回保守值，不能让健康检查本身失败。
      watchdog: getWatchdogHealth(),
      // 运行期 Telegram 会话自愈的内存态（armed/退避/失败链）：纯内存，不读库、
      // 不碰适配器，因此健康检查不因适配器离线而失败——离线正是它要报告的事实。
      telegramRecovery: telegramRecoveryHealth(),
    };
  });

  /** Readiness: database reachable, static bundle present, media mount visible. */
  app.get('/api/health/ready', async () => {
    const runtime = getRuntime();
    const staticDir = runtime.config.staticDir;
    // Readiness must reflect the effective media directory from settings, not
    // the immutable startup default (robustness review risk 15).
    const mediaDir = getSettings().mediaDir;
    let mediaVisible = false;
    try {
      mediaVisible = (await stat(mediaDir)).isDirectory();
    } catch {
      mediaVisible = false;
    }
    const version = schemaVersion();
    const ready = Boolean(version) && existsSync(path.join(staticDir, 'index.html'));
    return {
      status: ready ? 'ready' : 'degraded',
      schemaVersion: version,
      checks: {
        database: Boolean(version),
        frontendBuilt: existsSync(path.join(staticDir, 'index.html')),
        mediaVisible,
      },
    };
  });
}
