#!/usr/bin/env node
/**
 * Independent deploy finalizer (Slice 3A).
 *
 * This script is launched by `systemd-run --user --collect --no-block` from the
 * tracker, so it keeps running even if the tracker processes die. It owns the
 * deterministic deploy sequence:
 *
 *   stop -> reset-failed -> start -> health (build.commit = merge sha)
 *   -> push origin HEAD:main -> verify remote sha -> succeeded
 *
 * A failed health check triggers stop -> reset-failed -> git reset --hard prev
 * -> start -> health, ending in `rolled_back`; a failed rollback ends in
 * `rollback_failed` and disables `qqDevEnabled`.
 *
 * It is plain ESM and imports nothing from `server/src`: it talks to SQLite
 * (`node:sqlite`), git and systemctl directly so a broken application build
 * cannot take the finalizer down with it. The core (`runFinalizer`) takes all
 * external effects as dependencies so tests can drive every branch.
 *
 * The one import it does share is `shared/taxonomy.ts` — a dependency-free value
 * module — so the terminal-status list exists once instead of being copied here
 * and compared by `test/86` (S8.6). Loading `.ts` needs Node's type stripping,
 * which the tracker already requires (`node server/src/index.ts`).
 */

import { spawn } from 'node:child_process';
import { appendFile, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { DEV_JOB_TERMINAL_STATES } from '../shared/taxonomy.ts';

/**
 * Terminal dev job statuses, derived from the taxonomy (S8.6).
 *
 * The set was a hand-written copy here until S8.6; `test/86` kept it honest by
 * comparing it with the server and web lists. It is now built from the single
 * owner, and `test/86` still asserts the *loaded* value (a Set built from the
 * tuple keeps insertion order, so an equality check also proves derivation) plus
 * a source-level guard that no literal collection comes back.
 */
export const TERMINAL_STATUSES = new Set(DEV_JOB_TERMINAL_STATES);

export const DEFAULT_HEALTH_TIMEOUT_MS = 90_000;
export const DEFAULT_HEALTH_INTERVAL_MS = 2_000;
export const DEFAULT_ROLLBACK_TIMEOUT_MS = 90_000;
/** Slice 3B1: heartbeat freshness gate and restart-budget window. */
export const DEFAULT_HEARTBEAT_MAX_AGE_MS = 60_000;
export const DEFAULT_RESTART_BUDGET = 2;

/** A running marker is only honoured while its pid is alive. */
export function isProcessAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** Mask credentials/tokens before anything is written to a log or error field. */
export function redactSensitive(value) {
  return String(value ?? '')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, '$1***@')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|glpat)_[A-Za-z0-9_-]{8,}\b/g, '***')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, '***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '***')
    .replace(
      /((?:password|passwd|token|secret|api[_-]?key|authorization)\s*[=:]\s*)([^\s,;]+)/gi,
      '$1***',
    );
}

/**
 * The finalizer's terminal-notification UPDATE is guarded by the same
 * eligibility predicate the application uses. It is imported — not mirrored —
 * from `server/src/services/qq/final-reply-predicate.mjs`: a dependency-free
 * plain-ESM file, so importing it cannot take the finalizer down with a broken
 * application build (the reason this script imports nothing from `server/src`
 * TypeScript).
 */
import { FINAL_REPLY_ELIGIBLE } from '../server/src/services/qq/final-reply-predicate.mjs';

export { FINAL_REPLY_ELIGIBLE };

function tail(value, max = 2_000) {
  const text = String(value ?? '').trim();
  return text.length <= max ? text : text.slice(text.length - max);
}

/* --------------------------------------------------------------------- DB */

/**
 * Minimal SQLite helpers. Every mutation is its own short transaction with a
 * busy timeout; the finalizer never holds the application database open for a
 * long transaction.
 */
export function createDbHelpers(dbPath, options = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  const now = options.now ?? (() => new Date());
  const stamp = () => now().toISOString();

  const transaction = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failures */
      }
      throw error;
    }
  };

  return {
    getJob(jobId) {
      const row = db
        .prepare('SELECT id, command_id, status, head_sha, merge_sha FROM dev_jobs WHERE id = ?')
        .get(jobId);
      return row ?? null;
    },

    updateJob(jobId, patch) {
      const status = String(patch.status ?? '');
      if (status === '') throw new Error('finalizer updateJob 缺少 status');
      const finishedAt = TERMINAL_STATUSES.has(status) ? (patch.finishedAt ?? stamp()) : null;
      const updatedAt = stamp();
      const error = patch.error ?? null;
      transaction(() => {
        db.prepare(
          `UPDATE dev_jobs
              SET status = ?, error = ?, finished_at = ?, updated_at = ?
            WHERE id = ?`,
        ).run(status, error, finishedAt, updatedAt, jobId);
        db.prepare(
          `INSERT INTO dev_job_events (job_id, kind, message, data_json, created_at)
           VALUES (?, 'finalizer', ?, ?, ?)`,
        ).run(
          jobId,
          `finalizer: ${status}`,
          JSON.stringify({ status, error, finishedAt }),
          updatedAt,
        );
      });
      return { status, finishedAt };
    },

    /** Write the terminal QQ notice; the existing flusher retries pending rows. */
    notify(jobId, text) {
      const job = db.prepare('SELECT command_id FROM dev_jobs WHERE id = ?').get(jobId);
      const commandId = job?.command_id ?? null;
      if (commandId === null || commandId === undefined) return false;
      const result = db
        .prepare(
          `UPDATE qq_commands
              SET final_reply_text = ?, final_reply_state = 'pending',
                  final_reply_next_at = NULL, final_reply_attempts = 0,
                  final_reply_error = NULL, updated_at = ?
            WHERE id = ? AND ${FINAL_REPLY_ELIGIBLE}`,
        )
        .run(String(text ?? ''), stamp(), commandId);
      return Number(result.changes) === 1;
    },

    disableDev() {
      const updatedAt = stamp();
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('qqDevEnabled', '0', ?)
         ON CONFLICT(key) DO UPDATE SET value = '0', updated_at = excluded.updated_at`,
      ).run(updatedAt);
      return true;
    },

    close() {
      db.close();
    },
  };
}

/* ------------------------------------------------------------------ runner */

const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

export function createCommandRunner() {
  return (command, args, options = {}) =>
    new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      let child;
      try {
        child = spawn(command, args, {
          env: { ...process.env, ...(options.env ?? {}) },
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        resolve({ ok: false, code: null, stdout: '', stderr: '', error: error.message });
        return;
      }
      child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > 2 * 1024 * 1024) stdout = stdout.slice(-1024 * 1024);
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 2 * 1024 * 1024) stderr = stderr.slice(-1024 * 1024);
      });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, Math.max(1_000, options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS));
      timer.unref?.();

      const finish = (code, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ok: error === null && !timedOut && code === 0,
          code,
          stdout,
          stderr,
          error: error ?? (timedOut ? '命令超时' : null),
        });
      };
      child.on('error', (error) => {
        const code = error?.code;
        finish(null, code === 'ENOENT' ? '可执行文件不存在' : error.message);
      });
      child.on('close', (code) => finish(code, null));
    });
}

function resolveGitCommand() {
  for (const candidate of ['/usr/bin/git', '/bin/git']) {
    if (existsSync(candidate)) return candidate;
  }
  return 'git';
}

/* ------------------------------------------------------------------- core */

function requireDeps(deps) {
  const required = ['runCommand', 'health', 'getJob', 'updateJob'];
  for (const key of required) {
    if (typeof deps[key] !== 'function') throw new Error(`runFinalizer 缺少依赖 ${key}`);
  }
}

/**
 * Core deploy sequence. All I/O is injected:
 *   runCommand(command, args, options) -> {ok,code,stdout,stderr,error}
 *   health(url) -> {ok,status,body}
 *   getJob()/updateJob({status,error})/notify(text)/disableDev()
 *   readMarker()/writeMarker(marker)/log(line)/readFailureTail()
 */
export async function runFinalizer(deps) {
  requireDeps(deps);
  const jobId = Math.trunc(deps.jobId);
  const repoRoot = path.resolve(deps.repoRoot);
  const service = String(deps.service ?? '');
  const port = Math.trunc(deps.port);
  const prevSha = String(deps.prevSha ?? '');
  const mergeSha = String(deps.mergeSha ?? '');
  const expectedSchema = String(deps.expectedSchema ?? '');
  if (!Number.isFinite(jobId) || jobId <= 0) throw new Error('jobId 不合法');
  if (!Number.isFinite(port) || port <= 0) throw new Error('port 不合法');
  if (service === '' || prevSha === '' || mergeSha === '' || expectedSchema === '') {
    throw new Error('finalizer 参数不完整');
  }

  const {
    runCommand,
    health,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => new Date(),
    getJob,
    updateJob,
    notify = () => false,
    disableDev = () => false,
    readMarker = async () => null,
    writeMarker = async () => undefined,
    log = async () => undefined,
    readFailureTail = async () => '',
    gitCommand = resolveGitCommand(),
    healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
    healthIntervalMs = DEFAULT_HEALTH_INTERVAL_MS,
    rollbackTimeoutMs = DEFAULT_ROLLBACK_TIMEOUT_MS,
    heartbeatMaxAgeMs = DEFAULT_HEARTBEAT_MAX_AGE_MS,
    restartBudget = DEFAULT_RESTART_BUDGET,
    isPidAlive = isProcessAlive,
  } = deps;

  const writeLog = async (line) => {
    try {
      await log(redactSensitive(line));
    } catch {
      /* logging must never change the deploy verdict */
    }
  };

  const writeMarkerSafe = async (marker) => {
    try {
      await writeMarker(marker);
    } catch (error) {
      await writeLog(`marker 写入失败：${error.message}`);
    }
  };

  const notifySafe = async (text) => {
    try {
      await notify(text);
    } catch (error) {
      await writeLog(`通知写入失败：${error.message}`);
    }
  };

  const marker = await readMarker();
  const job = await getJob();

  // A `running` marker is only a skip signal while its process is alive: a
  // killed finalizer leaves `state=running` forever and must be taken over.
  const markerPid = Math.trunc(Number(marker?.pid));
  const markerAlive =
    marker?.state === 'running' && isPidAlive(Number.isFinite(markerPid) ? markerPid : 0);
  const markerFinished =
    Boolean(marker) &&
    (marker.state === 'done' ||
      markerAlive ||
      TERMINAL_STATUSES.has(String(marker.status ?? '')));
  if ((job && TERMINAL_STATUSES.has(job.status)) || markerFinished) {
    await writeLog(`skip: 任务 #${jobId} 已结束（${job?.status ?? marker?.status ?? 'unknown'}）`);
    return {
      ok: true,
      skipped: true,
      status: job?.status ?? marker?.status ?? null,
      error: null,
    };
  }

  // Slice 3B1: the launcher's `merge_sha` must match what the runner recorded,
  // otherwise the finalizer could deploy/push a commit nobody verified. Runs
  // after the idempotency check so a terminal job is never overwritten.
  const expectedMergeSha = job ? (job.merge_sha ?? job.head_sha ?? null) : null;
  if (job && expectedMergeSha !== mergeSha) {
    const detail =
      expectedMergeSha === null
        ? '任务缺少合并提交记录，finalizer 拒绝执行'
        : 'finalizer 入参 merge_sha 与任务记录不一致，拒绝执行';
    await writeLog(`abort: ${detail}`);
    try {
      await updateJob({ status: 'deploy_interrupted', error: detail });
    } catch {
      /* the marker still records the refusal */
    }
    await writeMarkerSafe({
      state: 'done',
      jobId,
      status: 'deploy_interrupted',
      error: detail,
      finishedAt: now().toISOString(),
      prevSha,
      mergeSha,
    });
    await notifySafe(`开发任务 #${jobId} 上线中断，请人工检查。`);
    return { ok: false, status: 'deploy_interrupted', error: detail, skipped: false };
  }

  if (marker?.state === 'running') {
    await writeLog('takeover: 上一个 finalizer 进程已消失，接管本次部署');
  }

  const startedAt = now().toISOString();
  await writeMarkerSafe({
    state: 'running',
    jobId,
    pid: process.pid,
    startedAt,
    prevSha,
    mergeSha,
    expectedSchema,
  });
  await writeLog(`finalizer 开始：job #${jobId}`);

  const exec = async (command, args, options = {}) => {
    const printable = [command, ...args].join(' ');
    await writeLog(`$ ${printable}`);
    let result;
    try {
      result = await runCommand(command, args, {
        timeoutMs: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        env: options.env,
      });
    } catch (error) {
      result = { ok: false, code: null, stdout: '', stderr: '', error: error.message };
    }
    if (result.stderr) {
      await writeLog(`stderr: ${tail(redactSensitive(result.stderr))}`);
    }
    if (!result.ok && result.error) {
      await writeLog(`error: ${redactSensitive(result.error)}`);
    }
    return result;
  };

  const systemctl = (verb) =>
    exec('systemctl', ['--user', verb, service], { timeoutMs: 60_000 });

  const failureDetail = async (prefix) => {
    let tailText = '';
    try {
      tailText = await readFailureTail();
    } catch {
      tailText = '';
    }
    const clean = tail(redactSensitive(String(tailText ?? '').replace(/\s+/g, ' ').trim()), 400);
    return clean === '' ? prefix : `${prefix}: ${clean}`;
  };

  const finish = async (status, error, text) => {
    try {
      await updateJob({ status, error: error ?? null });
    } finally {
      await writeMarkerSafe({
        state: 'done',
        jobId,
        status,
        error: error ?? null,
        finishedAt: now().toISOString(),
        prevSha,
        mergeSha,
      });
    }
    if (text) await notifySafe(text);
    await writeLog(`finalizer 结束：${status}${error ? `（${error}）` : ''}`);
    return { ok: status === 'succeeded', status, error: error ?? null, skipped: false };
  };

  const baseUrl = `http://127.0.0.1:${port}`;

  const probeHealth = async (kind, referenceMs) => {
    let live;
    let ready;
    try {
      live = await health(`${baseUrl}/api/health`);
    } catch (error) {
      return { healthy: false, reason: `health_unavailable: ${error.message}` };
    }
    try {
      ready = await health(`${baseUrl}/api/health/ready`);
    } catch (error) {
      return { healthy: false, reason: `ready_unavailable: ${error.message}` };
    }
    if (!live?.ok || !live.body) return { healthy: false, reason: 'health_not_ok' };
    if (!ready?.ok || !ready.body) return { healthy: false, reason: 'ready_not_ok' };

    const schema = ready.body.schemaVersion ?? live.body.schemaVersion;
    const schemaOk = schema === expectedSchema;
    const readyOk = ready.body.status === 'ready';
    const buildCommit = live.body.build?.commit ?? null;
    // A build that reports this deploy's commit is a *new* build. Its worker
    // loop must be ticking: right after boot `worker.lastTickAt` is still null,
    // and treating that as healthy would push a build whose workers never ran.
    // Only legacy builds without `build.commit` (the rollback path) fall back to
    // the startedAt/schema checks and may omit the heartbeat.
    const newBuild = buildCommit !== null && buildCommit === mergeSha;
    const heartbeatRaw = live.body.worker?.lastTickAt ?? live.body.build?.worker?.lastTickAt;
    let heartbeatOk = true;
    let heartbeatAgeMs = null;
    if (newBuild) {
      const heartbeatMs =
        typeof heartbeatRaw === 'string' && heartbeatRaw !== ''
          ? Date.parse(heartbeatRaw)
          : Number.NaN;
      heartbeatAgeMs = Number.isFinite(heartbeatMs)
        ? now().getTime() - heartbeatMs
        : Number.POSITIVE_INFINITY;
      heartbeatOk = Number.isFinite(heartbeatMs) && heartbeatAgeMs <= heartbeatMaxAgeMs;
    } else if (typeof heartbeatRaw === 'string' && heartbeatRaw !== '') {
      // Legacy build that still exposes the heartbeat: keep the same gate.
      const heartbeatMs = Date.parse(heartbeatRaw);
      heartbeatAgeMs = Number.isFinite(heartbeatMs)
        ? now().getTime() - heartbeatMs
        : Number.POSITIVE_INFINITY;
      heartbeatOk = Number.isFinite(heartbeatAgeMs) && heartbeatAgeMs <= heartbeatMaxAgeMs;
    }
    let identityOk;
    if (kind === 'new') {
      identityOk = buildCommit === mergeSha;
    } else if (buildCommit) {
      identityOk = buildCommit === prevSha;
    } else {
      // Old builds predate the `build` field: accept a process that started
      // after this rollback began.
      const started = live.body.build?.startedAt ?? live.body.startedAt;
      const startedMs = Date.parse(started);
      identityOk = Number.isFinite(startedMs) && startedMs >= referenceMs - 1_000;
    }
    return {
      healthy: Boolean(schemaOk && readyOk && identityOk && heartbeatOk),
      schemaOk,
      readyOk,
      identityOk,
      heartbeatOk,
      heartbeatAgeMs,
      schema: schema ?? null,
      commit: buildCommit,
      reason: [
        schemaOk ? null : 'schema_mismatch',
        readyOk ? null : 'not_ready',
        identityOk ? null : 'identity_mismatch',
        heartbeatOk ? null : 'worker_stale',
      ]
        .filter(Boolean)
        .join(','),
    };
  };

  const waitForHealth = async (kind, timeoutMs, referenceMs) => {
    const interval = Math.max(1, Math.trunc(healthIntervalMs));
    const attempts = Math.max(1, Math.ceil(Math.max(0, timeoutMs) / interval));
    let last = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      last = await probeHealth(kind, referenceMs);
      if (last.healthy) return { ok: true, last, attempts: attempt + 1 };
      if (attempt < attempts - 1) await sleep(interval);
    }
    return { ok: false, last, attempts };
  };

  const readServiceState = async () => {
    const result = await exec(
      'systemctl',
      ['--user', 'show', service, '-p', 'MainPID', '-p', 'NRestarts'],
      { timeoutMs: 30_000 },
    );
    if (!result.ok) return null;
    const mainPid = /(?:^|\n)MainPID=(\d+)/.exec(result.stdout);
    if (!mainPid) return null; // older systemd or no service row: skip the gate
    const nRestarts = /(?:^|\n)NRestarts=(\d+)/.exec(result.stdout);
    return {
      mainPid: Number(mainPid[1]),
      nRestarts: nRestarts ? Number(nRestarts[1]) : null,
    };
  };

  /** Slice 3B1: a healthy process must actually be a *new* process. */
  const verifyRestart = async (before) => {
    const after = await readServiceState();
    if (!before || !after) {
      await writeLog('systemctl show 不可用，跳过 MainPID/NRestarts 校验');
      return { ok: true, skipped: true, reason: null };
    }
    const mainPidChanged = after.mainPid > 0 && after.mainPid !== before.mainPid;
    const restartDelta =
      before.nRestarts !== null && after.nRestarts !== null
        ? after.nRestarts - before.nRestarts
        : null;
    const restartsOk = restartDelta !== null ? restartDelta <= restartBudget : true;
    const reason = [
      mainPidChanged ? null : 'mainpid_unchanged',
      restartsOk ? null : 'nrestarts_exceeded',
    ]
      .filter(Boolean)
      .join(',');
    await writeLog(
      `MainPID ${before.mainPid} → ${after.mainPid}，NRestarts ${before.nRestarts ?? '?'} → ${after.nRestarts ?? '?'}（delta ${restartDelta ?? '?'}）`,
    );
    return { ok: mainPidChanged && restartsOk, skipped: false, reason: reason || null };
  };

  const pushMain = async () => {
    const localHead = await exec(gitCommand, ['-C', repoRoot, 'rev-parse', 'HEAD'], {
      timeoutMs: 30_000,
    });
    if (!localHead.ok || localHead.stdout.trim() !== mergeSha) {
      return { ok: false, error: 'live HEAD 与合并提交不一致，拒绝 push' };
    }

    let lastError = 'push 失败';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const pushed = await exec(
        gitCommand,
        ['-C', repoRoot, 'push', 'origin', 'HEAD:main'],
        { timeoutMs: 180_000, env: { GIT_TERMINAL_PROMPT: '0' } },
      );
      if (pushed.ok) {
        const remote = await exec(
          gitCommand,
          ['-C', repoRoot, 'ls-remote', 'origin', 'refs/heads/main'],
          { timeoutMs: 60_000, env: { GIT_TERMINAL_PROMPT: '0' } },
        );
        const remoteSha = remote.ok ? (remote.stdout.trim().split(/\s+/)[0] ?? '') : '';
        if (remoteSha === mergeSha) return { ok: true, error: null };
        lastError = '远程 main SHA 与合并提交不一致';
      } else {
        lastError = redactSensitive(
          tail(pushed.stderr || pushed.error || `git push 退出码 ${pushed.code ?? 'null'}`),
        );
      }
      if (attempt < 2) await sleep(1_000);
    }
    return { ok: false, error: lastError };
  };

  const rollback = async (deployFailure) => {
    const rollbackStartedMs = now().getTime();
    const stop = await systemctl('stop');
    const resetFailed = await systemctl('reset-failed');
    const reset = await exec(gitCommand, ['-C', repoRoot, 'reset', '--hard', prevSha], {
      timeoutMs: 60_000,
    });
    const start = await systemctl('start');
    const verification = await waitForHealth('old', rollbackTimeoutMs, rollbackStartedMs);
    const commandsOk = stop.ok && reset.ok && start.ok;
    if (commandsOk && verification.ok) {
      const reason = await failureDetail('健康检查失败，已回滚');
      return await finish('rolled_back', reason, `开发任务 #${jobId} 上线失败，已回滚。`);
    }
    const detail = [
      stop.ok ? null : `stop 失败`,
      resetFailed.ok ? null : `reset-failed 失败`,
      reset.ok ? null : `git reset 失败`,
      start.ok ? null : `start 失败`,
      verification.ok ? null : `旧版本健康检查失败（${verification.last?.reason ?? 'unknown'}）`,
    ]
      .filter(Boolean)
      .join('；');
    const baseReason = await failureDetail(`回滚失败：${detail || 'unknown'}`);
    let reason = baseReason;
    let killSwitchReloaded = false;
    try {
      await disableDev();
    } catch (error) {
      await writeLog(`关闭 qqDevEnabled 失败：${error.message}`);
    }
    // The running process still holds the old in-memory settings cache: reload
    // it once so the kill switch is effective. If the restart fails, stop the
    // service outright instead of leaving dev enabled in memory.
    const reload = await systemctl('restart');
    if (reload.ok) {
      killSwitchReloaded = true;
      reason = `${baseReason}；已重启服务以重载 kill switch`;
    } else {
      const stopped = await systemctl('stop');
      reason = `${baseReason}；kill switch 重载失败${stopped.ok ? '，服务已停止' : '，停止服务也失败'}`;
    }
    try {
      await updateJob({ status: 'rollback_failed', error: reason });
    } finally {
      await writeMarkerSafe({
        state: 'done',
        jobId,
        status: 'rollback_failed',
        error: reason,
        finishedAt: now().toISOString(),
        prevSha,
        mergeSha,
        killSwitchReloaded,
      });
    }
    await notifySafe(`开发任务 #${jobId} 上线与回滚均失败，开发功能已暂停，请人工处理。`);
    await writeLog(`finalizer 结束：rollback_failed（${deployFailure}）`);
    return { ok: false, status: 'rollback_failed', error: reason, skipped: false };
  };

  try {
    const beforeState = await readServiceState();
    await systemctl('stop');
    await systemctl('reset-failed');
    await systemctl('start');

    const deployStartedMs = Date.parse(startedAt);
    const healthResult = await waitForHealth('new', healthTimeoutMs, deployStartedMs);
    if (!healthResult.ok) {
      const detail = await failureDetail(
        `健康检查失败：${healthResult.last?.reason ?? 'unknown'}`,
      );
      await writeLog(detail);
      return await rollback(detail);
    }
    const restartCheck = await verifyRestart(beforeState);
    if (!restartCheck.ok) {
      const detail = await failureDetail(`服务重启校验失败：${restartCheck.reason ?? 'unknown'}`);
      await writeLog(detail);
      return await rollback(detail);
    }
    await writeLog(`健康检查通过：${mergeSha.slice(0, 12)}`);

    const pushed = await pushMain();
    if (!pushed.ok) {
      const detail = await failureDetail(`push main 失败：${pushed.error ?? 'unknown'}`);
      return await finish(
        'push_failed',
        detail,
        `开发任务 #${jobId} 已上线，但主线推送失败，请人工处理。`,
      );
    }

    return await finish('succeeded', null, `开发任务 #${jobId} 已上线。`);
  } catch (error) {
    const message = redactSensitive(tail(error?.stack ?? error?.message ?? String(error)));
    await writeLog(`finalizer 异常：${message}`);
    const current = await getJob().catch(() => null);
    if (current && !TERMINAL_STATUSES.has(current.status)) {
      try {
        await updateJob({ status: 'deploy_interrupted', error: message });
      } catch {
        /* the database may be unavailable; the marker still records the failure */
      }
      await writeMarkerSafe({
        state: 'done',
        jobId,
        status: 'deploy_interrupted',
        error: message,
        finishedAt: now().toISOString(),
        prevSha,
        mergeSha,
      });
      await notifySafe(`开发任务 #${jobId} 上线中断，请人工检查。`);
    }
    return { ok: false, status: 'deploy_interrupted', error: message, skipped: false };
  }
}

/* ------------------------------------------------------------------- main */

function parseFinalizerArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'job-id': { type: 'string' },
      db: { type: 'string' },
      repo: { type: 'string' },
      service: { type: 'string' },
      port: { type: 'string' },
      'prev-sha': { type: 'string' },
      'merge-sha': { type: 'string' },
      'expected-schema': { type: 'string' },
      log: { type: 'string' },
    },
  });
  const required = [
    'job-id',
    'db',
    'repo',
    'service',
    'port',
    'prev-sha',
    'merge-sha',
    'expected-schema',
  ];
  for (const key of required) {
    if (typeof values[key] !== 'string' || values[key] === '') {
      throw new Error(`缺少参数 --${key}`);
    }
  }
  return values;
}

async function readFailureTail(repoRoot) {
  const file = path.join(repoRoot, 'logs', 'app.log');
  let handle = null;
  try {
    handle = await open(file, 'r');
    const info = await handle.stat();
    const length = Math.min(8_192, Math.max(0, info.size));
    if (length === 0) return '';
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, Math.max(0, info.size - length));
    return tail(buffer.toString('utf8'), 4_000);
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function appendLine(file, line) {
  await appendFile(file, `${line}\n`, 'utf8');
}

export async function main(argv = process.argv.slice(2)) {
  const values = parseFinalizerArgs(argv);
  const jobId = Math.trunc(Number(values['job-id']));
  const port = Math.trunc(Number(values.port));
  const repoRoot = path.resolve(values.repo);
  const dbPath = path.resolve(values.db);
  const logPath = path.resolve(
    values.log || path.join(repoRoot, 'logs', `dev-finalizer-${jobId}.log`),
  );
  const artifactDir = path.join(repoRoot, 'artifacts', 'dev-jobs', String(jobId));
  const artifactLog = path.join(artifactDir, 'finalizer.log');
  const markerPath = path.join(artifactDir, 'finalizer.json');
  await mkdir(path.dirname(logPath), { recursive: true });
  await mkdir(artifactDir, { recursive: true });

  const now = () => new Date();
  const log = async (line) => {
    const text = `${now().toISOString()} ${line}`;
    await Promise.all([appendLine(logPath, text), appendLine(artifactLog, text)]);
  };
  const db = createDbHelpers(dbPath, { now });
  const readMarker = async () => {
    try {
      return JSON.parse(await readFile(markerPath, 'utf8'));
    } catch {
      return null;
    }
  };
  const writeMarker = async (marker) => {
    const temp = `${markerPath}.tmp`;
    await writeFile(temp, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
    await rename(temp, markerPath);
  };
  const health = async (url) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      const body = await response.json();
      return { ok: response.ok, status: response.status, body };
    } catch (error) {
      return { ok: false, status: 0, body: null, error: error.message };
    }
  };

  try {
    const result = await runFinalizer({
      jobId,
      repoRoot,
      dbPath,
      service: values.service,
      port,
      prevSha: values['prev-sha'],
      mergeSha: values['merge-sha'],
      expectedSchema: values['expected-schema'],
      runCommand: createCommandRunner(),
      health,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now,
      getJob: () => db.getJob(jobId),
      updateJob: (patch) => db.updateJob(jobId, patch),
      notify: (text) => db.notify(jobId, text),
      disableDev: () => db.disableDev(),
      readMarker,
      writeMarker,
      log,
      readFailureTail: () => readFailureTail(repoRoot),
      gitCommand: resolveGitCommand(),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok && !result.skipped) process.exitCode = 1;
    return result;
  } finally {
    db.close();
  }
}

const isMain =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((error) => {
    process.stderr.write(`${redactSensitive(error?.stack ?? error?.message ?? String(error))}\n`);
    process.exitCode = 1;
  });
}
