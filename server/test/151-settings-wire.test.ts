/**
 * D12：settings 公开 wire 形状。
 *
 * 钉住的契约：
 *  - 共享 `WirePublicSettings` / `WireSettingsResponse` 与 key 列表是唯一声明；
 *  - `GET/PUT /api/settings` 逐键等于共享响应外壳，公开字段等于 `publicSettings()`；
 *  - 不带 `workerConcurrency`（废弃）与 `webhookSecret`（只写密钥），只回
 *    `webhookSecretSet` 与 `storage`；
 *  - 服务端 `publicSettingsResponse()` 是 GET/PUT 共用的唯一组装点；
 *  - `publicSettings` / `publicSettingsResponse` 返回类型与共享形状一致（tsc 守卫）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  WIRE_PUBLIC_SETTINGS_KEYS,
  WIRE_SETTINGS_RESPONSE_KEYS,
  WIRE_SETTINGS_STORAGE_KEYS,
  WIRE_STORAGE_DIAGNOSIS_KEYS,
} from '../../shared/wire.ts';
import type {
  WirePublicSettings,
  WireSettingsResponse,
  WireSettingsStorage,
  WireStorageDiagnosis,
} from '../../shared/wire.ts';
import {
  getSettings,
  probeStorage,
  publicSettings,
  publicSettingsResponse,
  type PublicAppSettings,
  type StorageDiagnosis,
} from '../src/services/settings.ts';
import { createTestApp } from '../src/testing/harness.ts';
import { readObject } from '../../web/src/decode.ts';
import { api, toApiError } from '../../web/src/api.ts';
import type {
  AppSettings as WebAppSettings,
  SetupResult as WebSetupResult,
  StorageDiagnosis as WebStorageDiagnosis,
} from '../../web/src/types.ts';

const ADMIN = 'admin';
const PASSWORD = 'test-password-123';

test('settings wire：GET /api/settings 逐键等于共享响应外壳，公开字段等于 publicSettings()', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    assert.equal((await t.client.login(ADMIN, PASSWORD)).status, 200);
    const response = await t.client.get('/api/settings');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as Record<string, unknown>;

    assert.deepEqual(Object.keys(body).sort(), [...WIRE_SETTINGS_RESPONSE_KEYS].sort());
    assert.equal('workerConcurrency' in body, false, '废弃字段不得外发');
    assert.equal('webhookSecret' in body, false, '密钥不得外发');

    const settings = getSettings();
    assert.deepEqual(Object.keys(publicSettings(settings)).sort(), [...WIRE_PUBLIC_SETTINGS_KEYS].sort());
    const { webhookSecretSet, storage, ...projected } = body;
    assert.equal(webhookSecretSet, false);
    assert.deepEqual(projected, publicSettings(settings));
    // 真实响应走 web 的严格解码器：逐字段通过校验并原样还原。
    assert.deepEqual(readObject(body, 'settings'), body);

    const storageBody = storage as Record<string, unknown>;
    assert.deepEqual(Object.keys(storageBody).sort(), [...WIRE_SETTINGS_STORAGE_KEYS].sort());
    for (const key of ['downloads', 'media'] as const) {
      const diagnosis = storageBody[key] as Record<string, unknown>;
      assert.deepEqual(
        Object.keys(diagnosis).sort(),
        [...WIRE_STORAGE_DIAGNOSIS_KEYS].sort(),
        `storage.${key} 字段集合漂移`,
      );
    }
  } finally {
    await t.close();
  }
});

test('settings wire：PUT 与 GET 共用同一投影，密钥只回 webhookSecretSet', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    assert.equal((await t.client.login(ADMIN, PASSWORD)).status, 200);

    // 一次保存密钥、一次保存普通字段：两条 PUT 路径都走同一个响应投影。
    const saved = await t.client.put('/api/settings', { webhookSecret: 'wire-secret-value' });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const body = saved.body as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), [...WIRE_SETTINGS_RESPONSE_KEYS].sort());
    assert.equal(body.webhookSecretSet, true);
    assert.equal(Object.hasOwn(body, 'webhookSecret'), false);
    assert.equal(JSON.stringify(body).includes('wire-secret-value'), false);

    const settings = getSettings();
    assert.ok(settings.webhookSecret.startsWith('v1:'), '密钥只以密文落库');
    assert.notEqual(settings.webhookSecret, 'wire-secret-value');
    assert.deepEqual(body, publicSettingsResponse(settings, body.storage as WireSettingsStorage));
    assert.deepEqual(readObject(body, 'settings'), body);

    const second = await t.client.put('/api/settings', { schedulerIntervalSeconds: 120 });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const secondBody = second.body as Record<string, unknown>;
    assert.deepEqual(Object.keys(secondBody).sort(), [...WIRE_SETTINGS_RESPONSE_KEYS].sort());
    assert.equal(secondBody.webhookSecretSet, true);
    assert.equal(secondBody.schedulerIntervalSeconds, 120);
    assert.deepEqual(
      secondBody,
      publicSettingsResponse(getSettings(), secondBody.storage as WireSettingsStorage),
    );

    // PUT 校验错误文案保持（字段级 400 由 normalize* 抛出）。
    const badEvents = await t.client.put('/api/settings', { webhookEvents: 'alert,nope' });
    assert.equal(badEvents.status, 400, JSON.stringify(badEvents.body));
    assert.match(
      String((badEvents.body as { error: { message: string } }).error.message),
      /通知事件类别只能是 alert \/ incident \/ daily（收到 nope）/,
    );
  } finally {
    await t.close();
  }
});

test('settings wire：publicSettings / publicSettingsResponse 与共享 key 列表逐键一致', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const settings = getSettings();
    const projected = publicSettings(settings);
    assert.deepEqual(Object.keys(projected).sort(), [...WIRE_PUBLIC_SETTINGS_KEYS].sort());
    assert.equal(Object.hasOwn(projected, 'workerConcurrency'), false);
    assert.equal(Object.hasOwn(projected, 'webhookSecret'), false);

    const storage = {
      downloads: await probeStorage('downloads', t.downloadsDir),
      media: await probeStorage('media', t.mediaDir),
    };
    const response = publicSettingsResponse(settings, storage);
    assert.deepEqual(Object.keys(response).sort(), [...WIRE_SETTINGS_RESPONSE_KEYS].sort());
    assert.equal(response.webhookSecretSet, false);
    assert.deepEqual(response.storage, storage);
  } finally {
    await t.close();
  }
});

test('settings wire：api.getSettings 经 decodeSettings 校验，坏载荷统一 bad_response', async () => {
  const originalFetch = globalThis.fetch;
  let requested = '';
  const fakeFetch: typeof fetch = async (input, _init) => {
    requested = String(input);
    return new Response(JSON.stringify({ timezone: 'Asia/Shanghai' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  globalThis.fetch = fakeFetch;
  try {
    let caught: unknown;
    try {
      await api.getSettings();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, '缺字段的 settings 载荷必须被 decodeSettings 拒绝');
    const failure = toApiError(caught);
    assert.equal(failure.code, 'bad_response');
    assert.equal(failure.status, 0);
    assert.equal(requested, '/api/settings');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ------------------------------------------------------------------ */
/* type-level: the shared shape is the one both trees bind to          */
/* ------------------------------------------------------------------ */

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
type Extends<A, B> = [A] extends [B] ? true : false;

void (0 as unknown as Assert<Equal<PublicAppSettings, WirePublicSettings>>);
void (0 as unknown as Assert<Equal<StorageDiagnosis, WireStorageDiagnosis>>);
void (0 as unknown as Assert<Equal<WebStorageDiagnosis, WireStorageDiagnosis>>);
void (0 as unknown as Assert<Equal<WebAppSettings, WireSettingsResponse>>);
void (0 as unknown as Assert<Extends<WireSettingsResponse, WebAppSettings>>);
void (0 as unknown as Assert<Extends<WebAppSettings, WireSettingsResponse>>);
void (0 as unknown as Assert<Equal<NonNullable<WebSetupResult['settings']>, WirePublicSettings>>);
void (0 as unknown as Assert<Equal<keyof PublicAppSettings, (typeof WIRE_PUBLIC_SETTINGS_KEYS)[number]>>);
void (0 as unknown as Assert<
  Equal<keyof WireSettingsResponse, (typeof WIRE_SETTINGS_RESPONSE_KEYS)[number]>
>);
void (0 as unknown as Assert<Equal<keyof WireSettingsStorage, (typeof WIRE_SETTINGS_STORAGE_KEYS)[number]>>);
void (0 as unknown as Assert<
  Equal<keyof WireStorageDiagnosis, (typeof WIRE_STORAGE_DIAGNOSIS_KEYS)[number]>
>);
