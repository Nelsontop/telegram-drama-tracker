import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { getDb } from '../db/index.ts';
import { nowIso } from '../lib/util.ts';

export interface AdminRecord {
  id: number;
  username: string;
  createdAt: string;
}

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function hashPassword(password: string): { hash: string; salt: string } {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return { hash, salt };
}

export function verifyPassword(password: string, hash: string, salt: string): boolean {
  const expected = Buffer.from(hash, 'hex');
  const actual = scryptSync(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function adminCount(): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM admins').get() as { n: number };
  return Number(row.n);
}

export function getAdminByUsername(username: string): (AdminRecord & { passwordHash: string; passwordSalt: string }) | null {
  const row = getDb().prepare('SELECT * FROM admins WHERE username = ?').get(username) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return {
    id: Number(row.id),
    username: String(row.username),
    createdAt: String(row.created_at),
    passwordHash: String(row.password_hash),
    passwordSalt: String(row.password_salt),
  };
}

/** Only one administrator may ever exist (VS01 scenario 4). */
export function createAdmin(username: string, password: string): AdminRecord {
  if (adminCount() > 0) throw new Error('administrator already exists');
  const { hash, salt } = hashPassword(password);
  const createdAt = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO admins (id, username, password_hash, password_salt, created_at)
       VALUES (1, ?, ?, ?, ?)`,
    )
    .run(username, hash, salt, createdAt);
  if (Number(result.changes) !== 1) throw new Error('failed to create administrator');
  return { id: 1, username, createdAt };
}

export function createSession(adminId = 1): { token: string; expiresAt: string } {
  const token = randomBytes(32).toString('base64url');
  const tokenHash = sha256Token(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  getDb()
    .prepare(
      `INSERT INTO admin_sessions (token_hash, admin_id, created_at, expires_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(tokenHash, adminId, now.toISOString(), expiresAt, now.toISOString());
  return { token, expiresAt };
}

export function sha256Token(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function getSessionAdmin(token: string): AdminRecord | null {
  if (!token) return null;
  const row = getDb()
    .prepare(
      `SELECT s.token_hash, s.expires_at, a.id, a.username, a.created_at
       FROM admin_sessions s JOIN admins a ON a.id = s.admin_id
       WHERE s.token_hash = ?`,
    )
    .get(sha256Token(token)) as Record<string, unknown> | undefined;
  if (!row) return null;
  if (Date.parse(String(row.expires_at)) < Date.now()) {
    getDb().prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(String(row.token_hash));
    return null;
  }
  getDb()
    .prepare('UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?')
    .run(nowIso(), String(row.token_hash));
  return {
    id: Number(row.id),
    username: String(row.username),
    createdAt: String(row.created_at),
  };
}

export function deleteSession(token: string): void {
  getDb().prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(sha256Token(token));
}

export function deleteAllSessions(): void {
  getDb().prepare('DELETE FROM admin_sessions').run();
}
