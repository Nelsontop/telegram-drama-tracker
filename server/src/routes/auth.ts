import type { FastifyInstance } from 'fastify';
import {
  buildClearCookie,
  buildSessionCookie,
  readSessionToken,
} from '../auth/http.ts';
import {
  createSession,
  deleteSession,
  getAdminByUsername,
  verifyPassword,
} from '../auth/store.ts';
import { errors } from '../lib/errors.ts';
import { bodyObject, requiredString } from '../lib/validate.ts';

const FAILURE_WINDOW_MS = 60_000;
const MAX_FAILURES = 5;

/**
 * Administrator session routes. The failure counter is per app instance and
 * per attempted username, so a restart clears it and tests do not leak state
 * into each other. Error messages never reveal whether the account exists.
 */
export function register(app: FastifyInstance): void {
  const failures = new Map<string, number[]>();

  app.post('/api/auth/login', async (request, reply) => {
    const body = bodyObject(request.body);
    const username = requiredString(body, 'username', { min: 1, max: 64, label: '用户名' });
    const password = requiredString(body, 'password', { min: 1, max: 256, label: '密码' });

    const key = username.toLowerCase();
    const now = Date.now();
    const recent = (failures.get(key) ?? []).filter((at) => now - at < FAILURE_WINDOW_MS);
    if (recent.length >= MAX_FAILURES) {
      failures.set(key, recent);
      throw errors.tooManyRequests('登录尝试过于频繁，请稍后再试', 60);
    }

    const admin = getAdminByUsername(username);
    const valid = admin
      ? verifyPassword(password, admin.passwordHash, admin.passwordSalt)
      : false;
    if (!admin || !valid) {
      recent.push(now);
      failures.set(key, recent);
      throw errors.unauthorized('用户名或密码错误');
    }

    failures.delete(key);
    const session = createSession(admin.id);
    reply.header(
      'set-cookie',
      buildSessionCookie(session.token, session.expiresAt, request.protocol === 'https'),
    );
    return {
      admin: { id: admin.id, username: admin.username, createdAt: admin.createdAt },
    };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const token = readSessionToken(request);
    if (token) deleteSession(token);
    reply.header('set-cookie', buildClearCookie());
    return { ok: true };
  });

  app.get('/api/auth/me', async (request) => {
    const admin = request.admin;
    if (!admin) throw errors.unauthorized();
    return { admin };
  });
}
