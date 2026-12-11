import type { FastifyInstance } from 'fastify';
import { isAdapterError, type ChannelInfo } from '../adapters/types.ts';
import { AppError, errors } from '../lib/errors.ts';
import { bodyObject, requiredString } from '../lib/validate.ts';
import { getAdapter } from '../runtime.ts';
import {
  applyAdapterStateToSources,
  markAllSourcesReauthRequired,
  sourceHealthSummary,
} from '../services/sources.ts';
import {
  loadTelegramStatus,
  markAuthRequired,
  refreshStatusFromAdapter,
  telegramProfileLabel,
  toTelegramAppError,
} from '../services/telegram.ts';
import { armTelegramRecovery, pauseTelegramRecovery } from '../services/telegram-recovery.ts';

/**
 * VS02 authorization surface. The adapter owns the live page; the service
 * mirrors it into `telegram_profile`. Responses only expose a profile label,
 * never the absolute directory, session keys or passwords.
 */
export function register(app: FastifyInstance): void {
  app.get('/api/telegram/status', async () => {
    const status = await loadTelegramStatus();
    applyAdapterStateToSources(status.state, { authError: status.lastError });
    return {
      status,
      profile: {
        dirLabel: telegramProfileLabel(),
        persisted: true,
      },
      sources: sourceHealthSummary(),
    };
  });

  app.post('/api/telegram/connect', async () => {
    try {
      await getAdapter().connect();
    } catch (error) {
      await refreshStatusFromAdapter().catch(() => undefined);
      throw toTelegramAppError(error);
    }
    const status = await refreshStatusFromAdapter();
    applyAdapterStateToSources(status.state, { authError: status.lastError });
    // 人工连接成功即解除「需要扫码/两步验证」或「管理员断开」的暂停：运行期
    // 自愈从这里重新接管，否则一次人工恢复会把自动重连永久关掉。
    armTelegramRecovery();
    return { status };
  });

  app.get('/api/telegram/qr', async () => {
    const status = await loadTelegramStatus();
    if (status.state !== 'qr_pending' && status.state !== 'password_pending') {
      throw errors.notFound('当前没有待扫码的二维码');
    }
    let qr;
    try {
      qr = await getAdapter().getQr();
    } catch (error) {
      throw toTelegramAppError(error);
    }
    if (!qr) throw errors.notFound('当前没有待扫码的二维码');
    return { qr };
  });

  app.post('/api/telegram/password', async (request) => {
    const body = bodyObject(request.body);
    const password = requiredString(body, 'password', { min: 1, max: 256, label: '两步验证密码' });
    try {
      const submitted = await getAdapter().submitPassword(password);
      const status =
        submitted.state === 'ready' ? await refreshStatusFromAdapter() : submitted;
      applyAdapterStateToSources(status.state, { authError: status.lastError });
      // 两步验证通过（或扫码那一步已经把人带到 ready）：解除暂停，交回自动重连。
      if (status.state === 'ready') armTelegramRecovery();
      return { status };
    } catch (error) {
      if (isAdapterError(error) && error.code === 'unauthorized') {
        // Generic 401: never echo the passcode or reveal which step failed.
        await refreshStatusFromAdapter().catch(() => undefined);
        throw new AppError(401, 'unauthorized', '验证失败，请重试');
      }
      throw toTelegramAppError(error);
    }
  });

  app.post('/api/telegram/disconnect', async () => {
    // 必须先暂停再断开：否则运行期自愈会在下一拍（≤15s）把管理员刚断开的会话
    // 立刻重连回来，管理员的「注销」看起来完全没生效。
    pauseTelegramRecovery('管理员主动断开');
    try {
      await getAdapter().disconnect();
    } catch (error) {
      throw toTelegramAppError(error);
    }
    const status = await refreshStatusFromAdapter();
    markAllSourcesReauthRequired('管理员已注销 Telegram 授权，请重新授权');
    markAuthRequired('管理员已注销 Telegram 授权，请重新授权');
    return { status };
  });

  app.post('/api/telegram/diagnostics', async () => {
    const status = await loadTelegramStatus();
    let probe: { ok: boolean; reason: string | null } = {
      ok: false,
      reason: status.lastError ?? '适配器不可用',
    };
    try {
      probe = await getAdapter().probe();
    } catch (error) {
      probe = {
        ok: false,
        reason: isAdapterError(error) ? error.message : '适配器探测失败',
      };
    }

    let channels: ChannelInfo[] = [];
    let channelError: string | null = null;
    try {
      channels = await getAdapter().listChannels();
    } catch (error) {
      if (isAdapterError(error)) {
        channelError = error.code === 'not_connected' ? '尚未授权' : error.message;
      } else {
        channelError = '频道读取失败';
      }
    }

    const accessible = channels
      .filter((channel) => channel.accessible)
      .map((channel) => ({
        channelKey: channel.channelKey,
        title: channel.title,
        username: channel.username,
      }));
    const inaccessible = channels
      .filter((channel) => !channel.accessible)
      .map((channel) => ({
        channelKey: channel.channelKey,
        title: channel.title,
        username: channel.username,
        reason: channel.reason,
      }));

    return {
      adapter: { ok: status.state === 'ready', reason: status.lastError },
      channels: { accessible, inaccessible, error: channelError },
      probe,
    };
  });
}
