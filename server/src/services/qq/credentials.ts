/**
 * QQ bot credential storage (QQ01).
 *
 * Only the AES-256-GCM ciphertext of the client secret is persisted, and the
 * key is derived from APP_SESSION_SECRET via scrypt. The plaintext never leaves
 * this module: HTTP responses only ever expose `****abcd` masks.
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { get, run } from '../../db/index.ts';
import { errors } from '../../lib/errors.ts';
import { nowIso } from '../../lib/util.ts';
import { getConfig } from '../../runtime.ts';
import { maskAppId, maskSecret } from './transport.ts';

const ALGORITHM = 'aes-256-gcm';
const PAYLOAD_VERSION = 'v1';
const KEY_SALT = 'drama-tracker:qq-credentials:v1';
const IV_BYTES = 12;
const KEY_BYTES = 32;

interface CredentialRow {
  id: number;
  app_id: string;
  client_secret_cipher: string;
  updated_at: string;
}

export interface QqCredentials {
  appId: string;
  appSecret: string;
}

export interface QqCredentialsSummary {
  configured: boolean;
  appId: string | null;
  appIdMasked: string | null;
  appSecretMasked: string | null;
  updatedAt: string | null;
}

let cachedKey: { secret: string; key: Buffer } | null = null;

/** scrypt(APP_SESSION_SECRET) → 32-byte AES key. Cached per secret. */
export function deriveQqCredentialKey(sessionSecret: string): Buffer {
  if (cachedKey && cachedKey.secret === sessionSecret) return cachedKey.key;
  const key = scryptSync(sessionSecret, KEY_SALT, KEY_BYTES);
  cachedKey = { secret: sessionSecret, key };
  return key;
}

function currentKey(): Buffer {
  return deriveQqCredentialKey(getConfig().sessionSecret);
}

/** Encrypt `plaintext` as `v1:iv:tag:ciphertext` (base64url parts). */
export function encryptQqSecret(plaintext: string, key: Buffer = currentKey()): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    PAYLOAD_VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':');
}

export function decryptQqSecret(payload: string, key: Buffer = currentKey()): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== PAYLOAD_VERSION) {
    throw errors.internal('QQ 凭据格式不合法，请重新填写 AppSecret');
  }
  const [, ivPart, tagPart, dataPart] = parts;
  try {
    const iv = Buffer.from(ivPart ?? '', 'base64url');
    const tag = Buffer.from(tagPart ?? '', 'base64url');
    const data = Buffer.from(dataPart ?? '', 'base64url');
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw errors.internal('QQ 凭据解密失败（APP_SESSION_SECRET 可能已更换），请重新填写 AppSecret');
  }
}

export function readQqCredentialRow(): {
  appId: string;
  clientSecretCipher: string;
  updatedAt: string;
} | null {
  const row = get<CredentialRow>('SELECT * FROM qq_credentials WHERE id = 1');
  if (!row) return null;
  return {
    appId: row.app_id,
    clientSecretCipher: row.client_secret_cipher,
    updatedAt: row.updated_at,
  };
}

export function credentialsSummary(): QqCredentialsSummary {
  const row = readQqCredentialRow();
  if (!row || row.appId === '' || row.clientSecretCipher === '') {
    return {
      configured: false,
      appId: null,
      appIdMasked: null,
      appSecretMasked: null,
      updatedAt: row?.updatedAt ?? null,
    };
  }
  return {
    configured: true,
    appId: row.appId,
    appIdMasked: maskAppId(row.appId),
    // Only reachable through the cipher; masked value is shown for UI confidence.
    appSecretMasked: maskSecret(decryptQqSecretOrNull(row.clientSecretCipher)),
    updatedAt: row.updatedAt,
  };
}

function decryptQqSecretOrNull(cipher: string): string | null {
  try {
    return decryptQqSecret(cipher);
  } catch {
    return null;
  }
}

/** Decrypted credentials for the transport, or null when not configured yet. */
export function loadQqCredentials(): QqCredentials | null {
  const row = readQqCredentialRow();
  if (!row || row.appId === '' || row.clientSecretCipher === '') return null;
  const appSecret = decryptQqSecret(row.clientSecretCipher);
  if (appSecret === '') return null;
  return { appId: row.appId, appSecret };
}

/**
 * Upsert credentials. An omitted/blank `appSecret` keeps the stored cipher, so
 * the settings page can change the AppID without retyping the secret.
 */
export function saveQqCredentials(input: {
  appId?: string;
  appSecret?: string;
}): QqCredentialsSummary {
  const existing = readQqCredentialRow();
  const appId = (input.appId ?? existing?.appId ?? '').trim();
  const secretInput = (input.appSecret ?? '').trim();
  if (appId === '') {
    throw errors.badRequest('请先填写 QQ 机器人 AppID');
  }
  let cipher: string;
  if (secretInput !== '') {
    cipher = encryptQqSecret(secretInput);
  } else if (existing && existing.clientSecretCipher !== '') {
    cipher = existing.clientSecretCipher;
  } else {
    throw errors.badRequest('请填写 QQ 机器人 AppSecret');
  }
  run(
    `INSERT INTO qq_credentials (id, app_id, client_secret_cipher, updated_at)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       app_id = excluded.app_id,
       client_secret_cipher = excluded.client_secret_cipher,
       updated_at = excluded.updated_at`,
    appId,
    cipher,
    nowIso(),
  );
  return credentialsSummary();
}

export function clearQqCredentials(): void {
  run('DELETE FROM qq_credentials WHERE id = 1');
}
