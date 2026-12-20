import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { adminCount, createAdmin } from '../auth/store.ts';
import { get, transaction } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { errors } from '../lib/errors.ts';
import {
  bodyObject,
  optionalBool,
  optionalString,
  requiredString,
} from '../lib/validate.ts';
import { getConfig } from '../runtime.ts';
import {
  buildEnvironmentStatus,
  startEnvironmentInstall,
} from '../services/environment.ts';
import {
  probeStorage,
  publicSettings,
  resetSettingsCache,
  updateSettings,
} from '../services/settings.ts';

const IDENTITY_FILE = '.drama-storage-id';

function assertTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw errors.badRequest('时区不合法');
  }
}

function normalizeDirectory(
  body: Record<string, unknown>,
  field: string,
  label: string,
  fallback: string,
): string {
  const raw = optionalString(body, field, { max: 1024, label });
  if (raw === undefined) return fallback;
  if (raw === null) throw errors.badRequest(`${label}不能为空`);
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(raw);
}

async function readMediaIdentity(mediaDir: string): Promise<string | null> {
  try {
    const label = (await readFile(path.join(mediaDir, IDENTITY_FILE), 'utf8')).trim();
    return label === '' ? null : label;
  } catch {
    return null;
  }
}

function newMediaIdentity(mediaDir: string): string {
  return `drama-${createHash('sha256')
    .update(`${mediaDir}:${Date.now()}:${process.pid}`)
    .digest('hex')
    .slice(0, 16)}`;
}

/**
 * VS01 initialization: creates the single administrator, persists settings and
 * establishes the media identity. Storage is diagnosed before anything is
 * written, so an unusable directory leaves no admin/settings behind and the
 * request can be retried after fixing the mount.
 */
export function register(app: FastifyInstance): void {
  app.get('/api/setup/status', async () => {
    if (adminCount() === 0) return { initialized: false };
    const row = get<{ username: string }>('SELECT username FROM admins WHERE id = 1');
    return { initialized: true, adminUsername: row?.username ?? null };
  });

  // First-run environment wizard: reachable before any administrator exists,
  // closed for good once the system is initialized.
  app.get('/api/setup/environment', async (request) => {
    if (adminCount() > 0) {
      throw errors.conflict('系统已完成初始化，请登录后使用环境向导');
    }
    const query = request.query as Record<string, unknown> | undefined;
    const refresh = query?.refresh === '1' || query?.refresh === 'true';
    return buildEnvironmentStatus({ refresh });
  });

  app.post('/api/setup/environment/install', async (request, reply) => {
    if (adminCount() > 0) {
      throw errors.conflict('系统已完成初始化，请登录后使用环境向导');
    }
    const body = bodyObject(request.body ?? {});
    const job = await startEnvironmentInstall(body.tool);
    reply.code(202);
    return { job };
  });

  app.post('/api/setup', async (request, reply) => {
    const body = bodyObject(request.body);
    const username = requiredString(body, 'username', { min: 3, max: 32, label: '用户名' });
    const password = requiredString(body, 'password', { min: 8, max: 200, label: '密码' });
    if (adminCount() > 0) throw errors.conflict('系统已完成初始化');

    const config = getConfig();
    const timezone =
      optionalString(body, 'timezone', { max: 64, label: '时区' }) ?? 'Asia/Shanghai';
    assertTimezone(timezone);
    const downloadsDir = normalizeDirectory(body, 'downloadsDir', '下载目录', config.downloadsDir);
    const mediaDir = normalizeDirectory(body, 'mediaDir', '媒体目录', config.mediaDir);
    const establishMedia = optionalBool(body, 'establishMedia', 'establishMedia') ?? true;

    // 1. Diagnose before writing anything. A 422 must leave no settings behind.
    const downloads = await probeStorage('downloads', downloadsDir);
    if (establishMedia) {
      await mkdir(mediaDir, { recursive: true }).catch(() => undefined);
    }
    let media = await probeStorage('media', mediaDir);
    const mediaWritable = media.writable && media.readable;
    const mediaUsable = establishMedia ? mediaWritable : media.ok;
    if (!downloads.ok || !mediaUsable) {
      throw errors.unprocessable('存储目录不可用，初始化未写入任何设置', {
        diagnosis: { downloads, media },
      });
    }

    // 2. Reuse an existing media-volume marker, otherwise mint a new one.
    let identityLabel: string | null = null;
    let identityCreated = false;
    if (establishMedia) {
      identityLabel = await readMediaIdentity(mediaDir);
      if (!identityLabel) {
        identityLabel = newMediaIdentity(mediaDir);
        identityCreated = true;
      }
    }

    // 3. Administrator + settings + media identity marker in one transaction.
    //    The marker is written synchronously so a failure rolls the whole
    //    initialization back (no admin/settings left behind).
    let admin;
    try {
      admin = transaction(() => {
        // Re-checked inside the synchronous transaction: concurrent setup
        // attempts can only produce one administrator.
        if (adminCount() > 0) throw errors.conflict('系统已完成初始化');
        const created = createAdmin(username, password);
        updateSettings({
          timezone,
          downloadsDir,
          mediaDir,
          ...(identityLabel ? { mediaIdentityLabel: identityLabel } : {}),
        });
        if (identityLabel && identityCreated) {
          try {
            writeFileSync(path.join(mediaDir, IDENTITY_FILE), `${identityLabel}\n`, 'utf8');
          } catch (error) {
            throw errors.unprocessable(`媒体目录标识写入失败: ${(error as Error).message}`, {
              diagnosis: { downloads, media },
            });
          }
        }
        return created;
      });
    } catch (error) {
      resetSettingsCache();
      throw error;
    }

    if (identityLabel) {
      media = await probeStorage('media', mediaDir);
    }

    recordEvent({
      category: 'setup',
      message: '管理员初始化完成',
      data: { username: admin.username },
    });

    reply.code(201);
    return {
      admin: { id: admin.id, username: admin.username },
      // G5：`workerConcurrency` 已停用（可写却零消费方）。初始化响应与
      // `GET /api/settings` 必须是同一个公开形状，否则网页会在 setup 阶段又拿到
      // 一个"看起来能调"的并发数。
      settings: publicSettings(),
      storage: { downloads, media },
    };
  });
}
