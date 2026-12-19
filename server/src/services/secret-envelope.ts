/**
 * Versioned secret envelope (AES-256-GCM) shared by QQ credentials and the
 * webhook signing secret.
 *
 * Ciphertext layout: `v1:<iv>:<tag>:<ciphertext>` with base64url parts. The IV
 * is 12 bytes, the GCM tag 16 bytes, and the key is scrypt(APP_SESSION_SECRET,
 * scope salt, 32) with Node's default scrypt parameters. Scope salts are frozen
 * to the exact values used before this module existed: changing one makes every
 * stored ciphertext for that scope unreadable.
 *
 * The interface returns results instead of enforcing a failure policy. Callers
 * decide what an unreadable envelope means (QQ credentials throw; webhook
 * delivery degrades to an unsigned request).
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { getConfig } from '../runtime.ts';

export type SecretScope = 'qq-credentials' | 'webhook-secret';

export type SecretOpenResult = { ok: true; plaintext: string } | { ok: false; reason: 'format' | 'decrypt' };

/** Envelope version prefix; frozen with the stored data. */
export const SECRET_ENVELOPE_VERSION = 'v1';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;

/** One frozen salt per scope — these are persisted-data compatibility constants. */
const SCOPE_SALTS: Record<SecretScope, string> = {
  'qq-credentials': 'drama-tracker:qq-credentials:v1',
  'webhook-secret': 'drama-tracker:webhook-secret:v1',
};

const derivedKeys = new Map<SecretScope, { sessionSecret: string; key: Buffer }>();

/** scrypt(APP_SESSION_SECRET, scope salt, 32) — cached per (scope, session secret). */
export function deriveSecretKey(scope: SecretScope, sessionSecret: string): Buffer {
  const cached = derivedKeys.get(scope);
  if (cached && cached.sessionSecret === sessionSecret) return cached.key;
  const key = scryptSync(sessionSecret, SCOPE_SALTS[scope], KEY_BYTES);
  derivedKeys.set(scope, { sessionSecret, key });
  return key;
}

function currentKey(scope: SecretScope): Buffer {
  return deriveSecretKey(scope, getConfig().sessionSecret);
}

/**
 * Encrypt `plaintext` into the versioned envelope with a fresh 12-byte IV.
 * `key` overrides scope-derived key lookup for callers/tests that already hold
 * the scope key.
 */
export function sealSecret(scope: SecretScope, plaintext: string, key?: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key ?? currentKey(scope), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    SECRET_ENVELOPE_VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':');
}

/**
 * Decrypt an envelope without throwing: malformed structure → `format`; a wrong
 * version/key, bad tag, or any decipher failure → `decrypt`.
 */
export function openSecret(scope: SecretScope, sealed: string, key?: Buffer): SecretOpenResult {
  const parts = sealed.split(':');
  if (parts.length !== 4 || parts[0] !== SECRET_ENVELOPE_VERSION) {
    return { ok: false, reason: 'format' };
  }
  try {
    const iv = Buffer.from(parts[1] ?? '', 'base64url');
    const tag = Buffer.from(parts[2] ?? '', 'base64url');
    const data = Buffer.from(parts[3] ?? '', 'base64url');
    const decipher = createDecipheriv(ALGORITHM, key ?? currentKey(scope), iv);
    decipher.setAuthTag(tag);
    return {
      ok: true,
      plaintext: Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'),
    };
  } catch {
    return { ok: false, reason: 'decrypt' };
  }
}
