/**
 * QQ bot credential storage (QQ01).
 *
 * Only the AES-256-GCM ciphertext of the client secret is persisted, and the
 * key is derived from APP_SESSION_SECRET via the shared secret-envelope module
 * (QQ scope). The plaintext never leaves this module: HTTP responses only ever
 * expose `****abcd` masks.
 */

import { get, run } from '../../db/index.ts';
import { errors } from '../../lib/errors.ts';
import { nowIso } from '../../lib/util.ts';
import { getConfig } from '../../runtime.ts';
import { deriveSecretKey, openSecret, sealSecret } from '../secret-envelope.ts';
import { maskAppId, maskSecret } from './transport.ts';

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

/** scrypt(APP_SESSION_SECRET) → 32-byte AES key for the QQ credentials scope. */
export function deriveQqCredentialKey(sessionSecret: string): Buffer {
  return deriveSecretKey('qq-credentials', sessionSecret);
}

function currentKey(): Buffer {
  return deriveQqCredentialKey(getConfig().sessionSecret);
}

/** Encrypt `plaintext` as `v1:iv:tag:ciphertext` (base64url parts). */
export function encryptQqSecret(plaintext: string, key: Buffer = currentKey()): string {
  return sealSecret('qq-credentials', plaintext, key);
}

export function decryptQqSecret(payload: string, key: Buffer = currentKey()): string {
  const opened = openSecret('qq-credentials', payload, key);
  if (opened.ok) return opened.plaintext;
  if (opened.reason === 'format') {
    throw errors.internal('QQ 凭据格式不合法，请重新填写 AppSecret');
  }
  throw errors.internal('QQ 凭据解密失败（APP_SESSION_SECRET 可能已更换），请重新填写 AppSecret');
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
