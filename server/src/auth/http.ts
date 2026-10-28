import type { FastifyRequest } from 'fastify';

export const SESSION_COOKIE = 'drama_session';

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name) continue;
    try {
      result[name] = decodeURIComponent(value);
    } catch {
      result[name] = value;
    }
  }
  return result;
}

export function readSessionToken(request: FastifyRequest): string | null {
  return parseCookies(request.headers.cookie)[SESSION_COOKIE] ?? null;
}

export function buildSessionCookie(token: string, expiresAt: string, secure: boolean): string {
  const maxAge = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/**
 * Browser mutations must be same-origin and carry the explicit client header,
 * which stops drive-by form posts from other origins (plan §10).
 */
export function isMutationAllowed(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (origin) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== request.headers.host) return false;
    } catch {
      return false;
    }
  }
  const client = request.headers['x-dsh-client'];
  if (!client) return false;
  return String(client).toLowerCase() === 'web';
}
