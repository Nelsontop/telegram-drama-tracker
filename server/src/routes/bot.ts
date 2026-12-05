/**
 * 机器人查询 API（feat-12-05-bot-query design §3）。
 *
 * 路由目录自动加载（`app.ts` 的 `registerRoutes`），不需要改动 `app.ts`；
 * 错误映射全部在 `services/bot-query.ts`（`toBotQueryError`）里，这里只做
 * 参数校验：
 *   POST /api/bot/search   {query, page?}                → BotSearchPage
 *   POST /api/bot/resolve  {token}                       → BotResource
 *   POST /api/bot/import   {token, dramaId?, episode?}   → {dramaId, episodeId, candidateId, duplicate}
 *   GET  /api/bot/status                                 → {enabled, sessionReady, botUsername, cachedQueries}
 */

import type { FastifyInstance } from 'fastify';
import { errors } from '../lib/errors.ts';
import { bodyObject, optionalInt, requiredString } from '../lib/validate.ts';
import {
  botStatus,
  importBotResource,
  isBotResourceToken,
  resolveBotResource,
  searchBot,
} from '../services/bot-query.ts';

/** Token shape is owned by `services/bot-query.ts` (`isBotResourceToken`). */
function tokenField(body: Record<string, unknown>): string {
  // Length bounds stay here so the empty/short/long messages are unchanged;
  // the character set comes from the single owner in bot-query.
  const token = requiredString(body, 'token', { min: 4, max: 128, label: '资源 token' });
  if (!isBotResourceToken(token)) throw errors.badRequest('资源 token 格式不正确');
  return token;
}

export function register(app: FastifyInstance): void {
  app.post('/api/bot/search', async (request) => {
    const body = bodyObject(request.body);
    const query = requiredString(body, 'query', { min: 1, max: 64, label: '查询片名' });
    const page = optionalInt(body, 'page', { min: 1, max: 50, label: '页码' }) ?? 1;
    return searchBot(query, { page });
  });

  app.post('/api/bot/resolve', async (request) => {
    const body = bodyObject(request.body);
    return resolveBotResource(tokenField(body));
  });

  app.post('/api/bot/import', async (request) => {
    const body = bodyObject(request.body);
    const token = tokenField(body);
    const dramaId = optionalInt(body, 'dramaId', { min: 1, label: '剧集 ID' });
    const episode = optionalInt(body, 'episode', { min: 1, max: 9999, label: '集号' });
    return importBotResource({
      token,
      dramaId: dramaId ?? null,
      episode: episode ?? null,
    });
  });

  app.get('/api/bot/status', async () => botStatus());
}
