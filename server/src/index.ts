import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { recordEvent } from './events.ts';
import { startWorkerLoop, stopWorkerLoop } from './workers/registry.ts';
import { awaitDownloadWorkerIdle } from './workers/download-worker.ts';
import { awaitWatchdogIdle } from './services/watchdog/tick.ts';
import { terminateActiveChildProcesses } from './services/media-merge.ts';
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

/* ------------------------------------------------- 关闭收尾（R5）常量 */

/**
 * 关闭收尾的预算分配（总预算仍然是既有 20s 强退之内）：
 * 重型子进程 3s（SIGTERM→宽限→SIGKILL）+ 子进程收尾宽限 0.3s + 下载 worker 10s
 * + 值守扫描 5s ≈ 18.3s，给 `app.close()` 留 1.7s。任何一段超时都只记一条
 * error 事件并继续，绝不把已经开始的收尾卡在这里——强退定时器仍然兜底。
 */
export const SHUTDOWN_HARD_EXIT_MS = 20_000;
export const SHUTDOWN_CHILD_GRACE_MS = 3_000;
/**
 * 子进程被收掉后的收尾宽限：合并 tick 的 `catch` 还要写
 * `media_merge_jobs.state='failed'` 与 `media.merge_failed` 事件。`stopWorkerLoop()`
 * 不 await 正在跑的 tick，所以这里给一拍写库的时间——否则 `app.close()` 关掉
 * 数据库句柄后它才写，就正好回到「closeDb 之后槽位写库报错」的老问题。
 */
export const SHUTDOWN_CHILD_SETTLE_MS = 300;
export const SHUTDOWN_DOWNLOAD_DRAIN_MS = 10_000;
export const SHUTDOWN_WATCHDOG_DRAIN_MS = 5_000;

export type DrainOutcome = 'done' | 'timeout' | 'error';

export interface GracefulShutdownDeps {
  log?: {
    info: (obj: unknown, msg?: string) => void;
    error: (obj: unknown, msg?: string) => void;
  };
  recordEvent?: typeof recordEvent;
  stopWorkerLoop?: () => void;
  stopAlertScheduler?: () => void;
  awaitDownloadIdle?: () => Promise<void>;
  awaitWatchdogIdle?: () => Promise<void>;
  terminateChildren?: (options: { graceMs: number }) => Promise<number>;
  stopQqRuntime?: () => Promise<void>;
  releaseInstanceLock?: () => void;
  closeApp?: () => Promise<void>;
  exit?: (code: number) => void;
  downloadDrainMs?: number;
  watchdogDrainMs?: number;
  childGraceMs?: number;
  childSettleMs?: number;
}

export interface GracefulShutdownResult {
  signal: string;
  childrenSignalled: number;
  downloadDrain: DrainOutcome;
  watchdogDrain: DrainOutcome;
  closed: boolean;
  exitCode: number;
}

/**
 * 有界等待一个 in-flight 收尾动作。
 *
 * `awaitDownloadWorkerIdle` / `awaitWatchdogIdle` 本身**没有**超时参数（它们在
 * 测试路由与 worker 里被复用），所以预算由调用方在这里切：到点就放弃等待、
 * 记一条 error 事件，继续往下走。放弃是安全的——19s 时还在跑的任务本来也
 * 不可能在强退前落库，记录下「谁没等到」比干等有用。
 */
function drainWithin(
  drain: () => Promise<void>,
  budgetMs: number,
): Promise<DrainOutcome> {
  return new Promise<DrainOutcome>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve('timeout');
    }, Math.max(1, budgetMs));
    // 刻意不 unref：收尾阶段没有别的活要干，超时到点必须真的触发（否则事件循环
    // 空下来时进程会直接退出，error 事件就写不出去）。
    void Promise.resolve()
      .then(drain)
      .then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve('done');
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve('error');
        },
      );
  });
}

function shutdownRecord(
  record: typeof recordEvent,
  outcome: DrainOutcome,
  label: string,
  budgetMs: number,
): void {
  if (outcome === 'done') return;
  record({
    severity: 'error',
    category: 'server.shutdown',
    message:
      outcome === 'timeout'
        ? `关闭时等待${label}收尾超时（${budgetMs}ms），未等到的收尾可能留下未落库状态`
        : `关闭时等待${label}收尾抛错，已继续关闭流程`,
    data: { kind: 'server.shutdown_drain', stage: label, outcome, budgetMs },
  });
}

/**
 * 优雅关闭的实际序列（R5）。
 *
 * 顺序是刻意的：
 *  1. 先停调度（不再产生新的 tick/task）、停告警；
 *  2. 给正在跑的重型子进程发信号（ffmpeg 不结束，后面的 drain 只能等满预算）；
 *  3. 等下载 worker（一次下载/校验/归档可能几十秒到几小时）与值守扫描收尾；
 *  4. 停 QQ、释放实例锁、再 `app.close()`（它会关数据库句柄）。
 *
 * 改造前只做了 1 与 4：正在跑的槽位在 `closeDb()` 之后仍会写库（报错），
 * 任务停在 `downloading` 悬挂、staging 残留。
 */
export async function gracefulShutdown(
  signal: string,
  deps: GracefulShutdownDeps = {},
): Promise<GracefulShutdownResult> {
  const record = deps.recordEvent ?? recordEvent;
  const log = deps.log ?? console;
  const downloadBudgetMs = deps.downloadDrainMs ?? SHUTDOWN_DOWNLOAD_DRAIN_MS;
  const watchdogBudgetMs = deps.watchdogDrainMs ?? SHUTDOWN_WATCHDOG_DRAIN_MS;
  const result: GracefulShutdownResult = {
    signal,
    childrenSignalled: 0,
    downloadDrain: 'done',
    watchdogDrain: 'done',
    closed: false,
    exitCode: 0,
  };

  (deps.stopWorkerLoop ?? stopWorkerLoop)();
  (deps.stopAlertScheduler ?? stopAlertScheduler)();

  try {
    result.childrenSignalled = await (deps.terminateChildren ?? terminateActiveChildProcesses)({
      graceMs: deps.childGraceMs ?? SHUTDOWN_CHILD_GRACE_MS,
    });
    if (result.childrenSignalled > 0) {
      record({
        category: 'server.shutdown',
        message: `关闭时终止 ${result.childrenSignalled} 个重型子进程（ffmpeg/ffprobe），对应合并作业按失败重试`,
        data: { kind: 'server.shutdown_children', count: result.childrenSignalled },
      });
      // 让合并 tick 的 catch 把 job 状态与事件写完（见 SHUTDOWN_CHILD_SETTLE_MS）。
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, deps.childSettleMs ?? SHUTDOWN_CHILD_SETTLE_MS)),
      );
    }
  } catch (error) {
    log.error({ err: error }, 'failed to signal heavy child processes during shutdown');
  }

  result.downloadDrain = await drainWithin(
    deps.awaitDownloadIdle ?? awaitDownloadWorkerIdle,
    downloadBudgetMs,
  );
  shutdownRecord(record, result.downloadDrain, '下载 worker', downloadBudgetMs);

  result.watchdogDrain = await drainWithin(
    deps.awaitWatchdogIdle ?? awaitWatchdogIdle,
    watchdogBudgetMs,
  );
  shutdownRecord(record, result.watchdogDrain, '值守扫描', watchdogBudgetMs);

  try {
    await (deps.stopQqRuntime ?? stopQqRuntime)();
  } catch (error) {
    log.error({ err: error }, 'qq runtime shutdown failed');
  }

  try {
    // Release before app.close(): onClose closes the database handle.
    (deps.releaseInstanceLock ?? (() => undefined))();
    await (deps.closeApp ?? (async () => undefined))();
    result.closed = true;
  } catch (error) {
    log.error({ err: error }, 'shutdown failed');
    result.exitCode = 1;
  }
  // 一条收尾结论行：运维/evidence 里用它确认「确实走到了 gracefulShutdown」，
  // 而不是被 20s 强退定时器直接掐掉。
  log.info(
    {
      signal: result.signal,
      childrenSignalled: result.childrenSignalled,
      downloadDrain: result.downloadDrain,
      watchdogDrain: result.watchdogDrain,
      closed: result.closed,
      exitCode: result.exitCode,
    },
    'graceful shutdown finished',
  );
  (deps.exit ?? ((code: number) => process.exit(code)))(result.exitCode);
  return result;
}

/**
 * 本文件是否是被直接执行的入口（`node server/src/index.ts`）。
 *
 * 与服务内既有的 argv 判据一致（`workers/backup.ts`、`scripts/dev-finalizer.mjs`）：
 * 两边都先 realpath，经符号链接调用时不会误判。测试 import 本文件时返回 false，
 * 于是可以在不改任何启动语义的前提下对 `gracefulShutdown` 做真实断言。
 */
function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry === '') return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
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
    // 强退兜底保持 20s；真正的收尾预算分配见 gracefulShutdown 的注释（18s）。
    const timer = setTimeout(() => process.exit(1), SHUTDOWN_HARD_EXIT_MS);
    timer.unref?.();
    void gracefulShutdown(signal, {
      log: app.log,
      stopWorkerLoop,
      stopAlertScheduler,
      awaitDownloadIdle: awaitDownloadWorkerIdle,
      awaitWatchdogIdle,
      terminateChildren: terminateActiveChildProcesses,
      stopQqRuntime,
      // Release before app.close(): onClose closes the database handle.
      releaseInstanceLock: () => releaseInstanceLock(lockOwnerId),
      closeApp: () => app.close(),
      exit: (code) => process.exit(code),
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (isEntrypoint()) {
  main().catch(async (error: unknown) => {
    console.error('failed to start drama tracker:', error);
    await notifyStartupFailure(error);
    process.exit(1);
  });
}
