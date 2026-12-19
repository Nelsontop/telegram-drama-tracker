/**
 * D6：secret envelope + webhook 配置归一化。
 *
 * 钉住的契约：
 *  - 旧实现写下的 QQ / webhook `v1:` 密文仍解出相同明文（字面 salt、旧格式）；
 *  - 新封装可被旧实现的算法解开，布局逐字节同构（12B IV、16B tag、base64url）；
 *  - 两个 scope 独立（key 不同、跨 scope 解不开）；
 *  - 非法密文策略：QQ 抛错（格式/解密两种文案），webhook 降级无签名且每进程一次 warning；
 *  - URL / 事件类别 / 密文前缀归一化只有一个 owner，返回值与错误文案不变。
 */

import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, scryptSync } from 'node:crypto';
import { test } from 'node:test';
import { get } from '../src/db/index.ts';
import {
  deliverWebhook,
  openWebhookSecret,
  resetWebhookDepsForTests,
  setWebhookDepsForTests,
} from '../src/services/notify/webhook.ts';
import { decryptQqSecret, encryptQqSecret } from '../src/services/qq/credentials.ts';
import { deriveSecretKey, openSecret, sealSecret } from '../src/services/secret-envelope.ts';
import { getSettings, updateSettings } from '../src/services/settings.ts';
import {
  DEFAULT_WEBHOOK_EVENTS,
  normalizeWebhookEvents,
  normalizeWebhookSecret,
  normalizeWebhookUrl,
  webhookEndpoint,
  webhookEventsList,
} from '../src/services/webhook-config.ts';
import { createTestApp } from '../src/testing/harness.ts';

const LEGACY_SESSION_SECRET = 'd6-legacy-session-secret-0123456789';
const LEGACY_QQ_SALT = 'drama-tracker:qq-credentials:v1';
const LEGACY_WEBHOOK_SALT = 'drama-tracker:webhook-secret:v1';

// 用旧实现（Node 默认 scrypt 参数、旧 salt、固定 IV）预先写下的密文。
const LEGACY_QQ_CIPHER = 'v1:AQIDBAUGBwgJCgsM:zwW-w6KnoP_H3opj0-rRIw:GKomIH-2d5qkIn7yu4gcD0veuyk';
const LEGACY_QQ_PLAINTEXT = 'qq-legacy-secret-值';
const LEGACY_WEBHOOK_CIPHER = 'v1:oaKjpKWmp6ipqqus:y7wUXC8om87fp2wbbDJUkA:W4UA0_PY1d1os0eJw9lpPMEWMzCD12LyyQ';
const LEGACY_WEBHOOK_PLAINTEXT = 'webhook-legacy-secret-值';

/** 旧实现的解读算法：测试里独立重写，验证新密文对旧数据逐字节兼容。 */
function legacyOpen(salt: string, sessionSecret: string, sealed: string): string {
  const parts = sealed.split(':');
  assert.equal(parts.length, 4);
  assert.equal(parts[0], 'v1');
  const key = scryptSync(sessionSecret, salt, 32);
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const data = Buffer.from(parts[3], 'base64url');
  assert.equal(iv.length, 12);
  assert.equal(tag.length, 16);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/** 旧实现的封装算法（固定 IV 仅用于测试对照）。 */
function legacySeal(salt: string, sessionSecret: string, iv: Buffer, plaintext: string): string {
  const key = scryptSync(sessionSecret, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [
    'v1',
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':');
}

function warningCount(): number {
  const row = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM events WHERE category = 'webhook.secret_unreadable'",
  );
  return Number(row?.n ?? 0);
}

test('secret envelope：旧 v1 密文解出相同明文，新密文与旧格式逐字节同构', () => {
  const qqKey = deriveSecretKey('qq-credentials', LEGACY_SESSION_SECRET);
  const webhookKey = deriveSecretKey('webhook-secret', LEGACY_SESSION_SECRET);

  // Key derivation must reproduce the legacy scrypt inputs exactly.
  assert.ok(qqKey.equals(scryptSync(LEGACY_SESSION_SECRET, LEGACY_QQ_SALT, 32)));
  assert.ok(webhookKey.equals(scryptSync(LEGACY_SESSION_SECRET, LEGACY_WEBHOOK_SALT, 32)));
  assert.equal(qqKey.equals(webhookKey), false, '两个 scope 的 key 必须不同');

  // 旧密文 → 新实现。
  assert.equal(decryptQqSecret(LEGACY_QQ_CIPHER, qqKey), LEGACY_QQ_PLAINTEXT);
  const openedLegacy = openSecret('webhook-secret', LEGACY_WEBHOOK_CIPHER, webhookKey);
  assert.deepEqual(openedLegacy, { ok: true, plaintext: LEGACY_WEBHOOK_PLAINTEXT });

  // 新实现 → 旧算法（布局/编码/派生参数完全兼容）。
  const sealedQq = encryptQqSecret('new-qq-secret-值', qqKey);
  const sealedWebhook = sealSecret('webhook-secret', 'new-webhook-secret-值', webhookKey);
  assert.match(sealedQq, /^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
  assert.match(sealedWebhook, /^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
  assert.equal(decryptQqSecret(sealedQq, qqKey), 'new-qq-secret-值');
  assert.equal(legacyOpen(LEGACY_QQ_SALT, LEGACY_SESSION_SECRET, sealedQq), 'new-qq-secret-值');
  assert.equal(
    legacyOpen(LEGACY_WEBHOOK_SALT, LEGACY_SESSION_SECRET, sealedWebhook),
    'new-webhook-secret-值',
  );
  assert.deepEqual(openSecret('webhook-secret', sealedWebhook, webhookKey), {
    ok: true,
    plaintext: 'new-webhook-secret-值',
  });

  // 旧实现加密的新向量也必须被新实现解开（反向对照）。
  const legacySealedNow = legacySeal(
    LEGACY_WEBHOOK_SALT,
    LEGACY_SESSION_SECRET,
    Buffer.from('a1a2a3a4a5a6a7a8a9aaabac', 'hex'),
    'old-code-new-secret',
  );
  assert.deepEqual(openSecret('webhook-secret', legacySealedNow, webhookKey), {
    ok: true,
    plaintext: 'old-code-new-secret',
  });

  // 随机 IV：同一明文两次封装不同，但布局一致。
  const first = sealSecret('qq-credentials', 'same', qqKey);
  const second = sealSecret('qq-credentials', 'same', qqKey);
  assert.notEqual(first, second);
  for (const sealed of [first, second]) {
    const parts = sealed.split(':');
    assert.equal(parts.length, 4);
    assert.equal(parts[0], 'v1');
    assert.equal(Buffer.from(parts[1], 'base64url').length, 12);
    assert.equal(Buffer.from(parts[2], 'base64url').length, 16);
    assert.equal(Buffer.from(parts[3], 'base64url').length, Buffer.byteLength('same', 'utf8'));
  }
});

test('secret envelope：scope 隔离、篡改失败与非法密文的 QQ 抛错策略', () => {
  const qqKey = deriveSecretKey('qq-credentials', LEGACY_SESSION_SECRET);
  const webhookKey = deriveSecretKey('webhook-secret', LEGACY_SESSION_SECRET);

  // 跨 scope：webhook 密文用 QQ key 解不开。
  assert.deepEqual(openSecret('webhook-secret', LEGACY_WEBHOOK_CIPHER, qqKey), {
    ok: false,
    reason: 'decrypt',
  });

  // 篡改密文 → 认证失败。
  const sealed = sealSecret('webhook-secret', 'tamper-me', webhookKey);
  const parts = sealed.split(':');
  const dataPart = parts[3]!;
  const brokenData = `${dataPart[0] === 'A' ? 'B' : 'A'}${dataPart.slice(1)}`;
  const broken = [...parts.slice(0, 3), brokenData].join(':');
  assert.deepEqual(openSecret('webhook-secret', broken, webhookKey), {
    ok: false,
    reason: 'decrypt',
  });

  // 结构不合法 → format。
  assert.deepEqual(openSecret('webhook-secret', 'not-a-payload', webhookKey), {
    ok: false,
    reason: 'format',
  });
  assert.deepEqual(openSecret('webhook-secret', 'v2:a:b:c', webhookKey), {
    ok: false,
    reason: 'format',
  });
  assert.deepEqual(openSecret('webhook-secret', 'v1:a:b', webhookKey), {
    ok: false,
    reason: 'format',
  });

  // QQ 策略：格式错误与解密失败分别抛既有文案。
  assert.throws(() => decryptQqSecret('not-a-payload', qqKey), /QQ 凭据格式不合法，请重新填写 AppSecret/);
  assert.throws(
    () => decryptQqSecret(LEGACY_QQ_CIPHER, Buffer.alloc(32, 7)),
    /QQ 凭据解密失败（APP_SESSION_SECRET 可能已更换），请重新填写 AppSecret/,
  );
});

test('webhook：密文不可读时降级为无签名请求，每进程只记一条 warning', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    updateSettings({
      webhookEnabled: true,
      webhookUrl: 'https://example.invalid/hook',
      webhookSecret: 'v1:not-a-real-envelope',
    });
    assert.equal(getSettings().webhookSecret, 'v1:not-a-real-envelope');

    let sentHeaders: Record<string, string> = {};
    const fetchImpl: typeof fetch = async (_input, init) => {
      sentHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response('ok', { status: 200 });
    };
    setWebhookDepsForTests({ fetchImpl, sleepImpl: async () => {} });

    const payload = {
      event: 'alert',
      severity: 'P0',
      title: '测试告警',
      detail: '密文不可读',
      at: new Date().toISOString(),
      id: 1,
    };
    const before = warningCount();
    const first = await deliverWebhook(payload);
    const second = await deliverWebhook(payload);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(Object.hasOwn(sentHeaders, 'x-drama-signature'), false, '无签名降级投递');
    assert.equal(warningCount() - before, 1, '两条投递只记一条 warning');

    // openWebhookSecret 走同一个降级策略。
    assert.equal(openWebhookSecret(getSettings()), null);
  } finally {
    await t.close();
    resetWebhookDepsForTests();
  }
});

test('webhook-config：URL / 事件 / 密文前缀归一化行为与错误文案不变', async () => {
  // URL：空串表示未配置；http/https 规范化；其余拒绝。
  assert.equal(normalizeWebhookUrl(''), '');
  assert.equal(normalizeWebhookUrl(null), '');
  assert.equal(
    normalizeWebhookUrl('  HTTPS://Example.COM:443/hook?x=1#frag  '),
    'https://example.com/hook?x=1#frag',
  );
  assert.throws(() => normalizeWebhookUrl('not a url'), /通知地址必须是合法的 http\/https URL/);
  assert.throws(() => normalizeWebhookUrl('ftp://example.com/hook'), /通知地址只支持 http\/https/);

  // 投递侧非抛出入口：非法/非 http 一律空串（跳过投递）。
  assert.equal(webhookEndpoint(''), '');
  assert.equal(webhookEndpoint('not a url'), '');
  assert.equal(webhookEndpoint('ftp://example.com/hook'), '');
  assert.equal(webhookEndpoint(' http://127.0.0.1:9/hook '), 'http://127.0.0.1:9/hook');

  // 事件类别：读侧过滤 + 回落默认；写侧拒绝未知类别 + 去重排序。
  assert.equal(DEFAULT_WEBHOOK_EVENTS, 'alert,incident');
  assert.deepEqual(webhookEventsList(undefined), ['alert', 'incident']);
  assert.deepEqual(webhookEventsList(' Alert , daily , nope, ALERT '), ['alert', 'daily']);
  assert.deepEqual(webhookEventsList('nope'), ['alert', 'incident']);
  assert.equal(normalizeWebhookEvents(''), 'alert,incident');
  assert.equal(normalizeWebhookEvents(['ALERT', 'daily', 'alert']), 'alert,daily');
  assert.throws(
    () => normalizeWebhookEvents('alert,nope'),
    /通知事件类别只能是 alert \/ incident \/ daily（收到 nope）/,
  );

  // 密文前缀：空串放行（清除），v1 前缀放行，其余拒绝（文案不变）。
  assert.equal(normalizeWebhookSecret(''), '');
  assert.equal(normalizeWebhookSecret('  v1:abc  '), 'v1:abc');
  assert.throws(
    () => normalizeWebhookSecret('plain-text'),
    /通知签名密钥只接受服务端封装的密文（sealWebhookSecret）/,
  );

  // settings 写入口消费同一实现：错误文案不变。
  const t = await createTestApp({ initialized: true });
  try {
    assert.throws(
      () => updateSettings({ webhookEvents: 'alert,nope' }),
      /通知事件类别只能是 alert \/ incident \/ daily（收到 nope）/,
    );
    assert.throws(
      () => updateSettings({ webhookSecret: 'plain-text' }),
      /通知签名密钥只接受服务端封装的密文（sealWebhookSecret）/,
    );
    assert.throws(
      () => updateSettings({ webhookUrl: 'ftp://example.com/hook' }),
      /通知地址只支持 http\/https/,
    );
  } finally {
    await t.close();
  }
});
