import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { recordEvent } from './events.ts';
import { startWorkerLoop, stopWorkerLoop } from './workers/registry.ts';
import { restoreTelegramSessionOnStartup } from './services/telegram-restore.ts';
import { armTelegramRecovery } from './services/telegram-recovery.ts';
import { startQqRuntime, stopQqRuntime } from './services/qq/runtime.ts';
import { installProcessGuards } from './services/incident.ts';
import {
  installAlertEventBridge,
  notifyLockConflict,
  notifyStartupFailure,
  startAlertScheduler,
  stopAlertScheduler,
} from './services/alerts.ts';
import { acquireInstanceLock, releaseInstanceLock } from './services/process-lock.ts';

/** Set once graceful shutdown begins; process guards stop alerting afterwards. */
let shuttingDown = false;
/** Instance lock owner; module-level so the crash guard can release it. */
let ownerId: string | null = null;

async function main(): Promise<void> {
  const config = loadConfig();
  const { app } = await buildApp({ config });

  // Installed right after the database is open so a fatal crash can persist its
  // event and P0 alert before exiting. Normal signal handling stays below.
  installProcessGuards({
    isShuttingDown: () => shuttingDown,
    onFatal: (code) => {
      try {
        if (ownerId) releaseInstanceLock(ownerId);
      } catch {
        /* database may already be closed during shutdown */
      }
      process.exit(code);
    },
  });

  // Package 2: database-backed single-instance lock. Acquire it before any
  // worker starts, so a second process on another port or in another container
  // sharing the same data directory cannot download/archive/reply twice.
  const lock = acquireInstanceLock();
  if (!lock.acquired) {
    recordEvent({
      severity: 'error',
      category: 'instance.lock_conflict',
      message: '实例锁被占用，本进程停止启动（未运行 worker）',
      data: {
        pid: process.pid,
        holderPid: lock.current?.pid ?? null,
        holderHost: lock.current?.hostname ?? null,
        holderStartedAt: lock.current?.startedAt ?? null,
      },
    });
    app.log.error(
      {
        holderPid: lock.current?.pid,
        holderHost: lock.current?.hostname,
        heartbeatAt: lock.current?.heartbeatAt,
      },
      'instance lock is held by another process; refusing to start workers',
    );
    await notifyLockConflict(lock.current);
    await app.close();
    process.exit(1);
  }
  ownerId = lock.ownerId as string;
  const lockOwnerId = ownerId;
  // Best-effort release on every process exit. Windows SIGTERM/SIGKILL may not
  // run the graceful shutdown handler, so the PID-death check in
  // acquireInstanceLock is the primary takeover path; this handler covers
  // normal exits where the database is still open.
  process.on('exit', () => {
    try {
      if (ownerId) releaseInstanceLock(ownerId);
    } catch {
      /* database may already be closed during shutdown */
    }
  });
  installAlertEventBridge();
  startAlertScheduler({ ownerId: lockOwnerId });
  if (lock.tookOver) {
    app.log.warn('instance lock heartbeat was stale; this process took over');
  }

  // Restore the persisted Telegram browser session in the background so a
  // container/NAS restart does not look like an authorization loss.
  //
  // 必须早于 startWorkerLoop()：会话恢复要拉起 Chromium（十几秒量级），而 worker
  // 每秒 tick；顺序反了就会在「页面还没 ready」的窗口里认领任务并按 not_connected
  // 烧掉 attempts（2026-12-05 08:11:46 重启，#168/#170/#171 就是这么失败的）。
  // 仍然不 await：恢复慢不能拖住 HTTP 监听。
  //
  // 恢复结算（成功或失败）后把**运行期自愈**接上：启动恢复只覆盖「进程刚启动」
  // 那一刻，2026-12-11 的事故就是 05:01Z 恢复用尽后 5h38m 没有任何重试，只能
  // 人工重启。arm 之后 `telegramRecoveryTick` 按退避自动拉起会话。
  void restoreTelegramSessionOnStartup()
    .then((result) => {
      if (!result.restored) {
        app.log.info({ reason: result.reason }, 'telegram session not restored automatically');
      } else {
        app.log.info('telegram session restored from persisted browser profile');
      }
    })
    .catch((error: unknown) => {
      app.log.error({ err: error }, 'telegram session restore threw');
    })
    .finally(() => {
      try {
        armTelegramRecovery();
      } catch (error) {
        // 接线失败不能影响启动：没有自愈也只是回到本切片之前的行为。
        app.log.error({ err: error }, 'failed to arm telegram runtime recovery');
      }
    });

  if (config.workerEnabled) {
    await startWorkerLoop(config.workerIntervalMs);
  }
  const address = await app.listen({ host: config.host, port: config.port });
  app.log.info(
    { address, dataDir: config.dataDir, adapter: config.adapterMode },
    'drama tracker started',
  );

  // QQ bot trigger entry (QQ01): start after HTTP is listening so a slow/absent
  // QQ connection never blocks the web UI. Failures are logged, never fatal.
  void startQqRuntime()
    .then((status) => {
      app.log.info(
        {
          enabled: status.enabled,
          state: status.transport.state,
          modules: status.modules,
          note: status.note,
        },
        'qq runtime started',
      );
    })
    .catch((error: unknown) => {
      app.log.error({ err: error }, 'qq runtime failed to start');
    });

  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down gracefully');
    stopWorkerLoop();
    stopAlertScheduler();
    const timer = setTimeout(() => process.exit(1), 20_000);
    timer.unref?.();
    void (async () => {
      try {
        await stopQqRuntime();
      } catch (error) {
        app.log.error({ err: error }, 'qq runtime shutdown failed');
      }
      try {
        // Release before app.close(): onClose closes the database handle.
        releaseInstanceLock(lockOwnerId);
        await app.close();
        process.exit(0);
      } catch (error) {
        app.log.error({ err: error }, 'shutdown failed');
        process.exit(1);
      }
    })();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(async (error: unknown) => {
  console.error('failed to start drama tracker:', error);
  await notifyStartupFailure(error);
  process.exit(1);
});
