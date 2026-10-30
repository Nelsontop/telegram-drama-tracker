import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import {
  buildProxyFromSettings,
  isValidProxyHost,
  resolveEffectiveProxy,
} from '../src/services/network.ts';
import { createTestApp } from '../src/testing/harness.ts';

test('buildProxyFromSettings 只接受启用的 IP+端口组合', () => {
  assert.equal(
    buildProxyFromSettings({
      networkProxyEnabled: false,
      networkProxyHost: '127.0.0.1',
      networkProxyPort: 3067,
      networkProxyProtocol: 'socks5',
    }),
    null,
  );
  assert.equal(
    buildProxyFromSettings({
      networkProxyEnabled: true,
      networkProxyHost: '',
      networkProxyPort: 3067,
      networkProxyProtocol: 'socks5',
    }),
    null,
  );
  assert.equal(
    buildProxyFromSettings({
      networkProxyEnabled: true,
      networkProxyHost: '127.0.0.1',
      networkProxyPort: null,
      networkProxyProtocol: 'socks5',
    }),
    null,
  );
  assert.deepEqual(
    buildProxyFromSettings({
      networkProxyEnabled: true,
      networkProxyHost: ' 127.0.0.1 ',
      networkProxyPort: 3067,
      networkProxyProtocol: 'socks5',
    }),
    { server: 'socks5://127.0.0.1:3067' },
  );
  assert.deepEqual(
    buildProxyFromSettings({
      networkProxyEnabled: true,
      networkProxyHost: 'proxy.lan',
      networkProxyPort: 7890,
      networkProxyProtocol: 'http',
    }),
    { server: 'http://proxy.lan:7890' },
  );
});

test('代理地址校验拒绝协议前缀、端口与空值', () => {
  assert.equal(isValidProxyHost('127.0.0.1'), true);
  assert.equal(isValidProxyHost('proxy.lan'), true);
  assert.equal(isValidProxyHost('::1'), true);
  assert.equal(isValidProxyHost('[::1]'), true);
  assert.equal(isValidProxyHost('http://127.0.0.1'), false);
  assert.equal(isValidProxyHost('127.0.0.1:3067'), false);
  assert.equal(isValidProxyHost(''), false);
  assert.equal(isValidProxyHost('bad host'), false);
});

test('设置 API 保存网络代理并在有效代理生效', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);
    const initial = await t.client.get('/api/settings');
    assert.equal(initial.status, 200);
    const initialBody = initial.body as Record<string, unknown>;
    assert.equal(initialBody.networkProxyEnabled, false);
    assert.equal(initialBody.networkProxyProtocol, 'socks5');

    const saved = await t.client.put('/api/settings', {
      networkProxyEnabled: true,
      networkProxyHost: '127.0.0.1',
      networkProxyPort: 3067,
      networkProxyProtocol: 'socks5',
    });
    assert.equal(saved.status, 200);
    const savedBody = saved.body as Record<string, unknown>;
    assert.equal(savedBody.networkProxyEnabled, true);
    assert.equal(savedBody.networkProxyHost, '127.0.0.1');
    assert.equal(savedBody.networkProxyPort, 3067);

    // Persisted in app_settings, not only in the in-memory cache.
    const readSetting = (key: string): string | undefined =>
      (
        getDb().prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
          | { value: string }
          | undefined
      )?.value;
    assert.equal(readSetting('networkProxyPort'), '3067');
    assert.equal(readSetting('networkProxyHost'), '127.0.0.1');

    const effective = resolveEffectiveProxy();
    assert.deepEqual(effective, { server: 'socks5://127.0.0.1:3067' });

    const diagnostics = await t.client.get('/api/diagnostics');
    assert.equal(diagnostics.status, 200);
    const proxyInfo = (diagnostics.body as { networkProxy?: Record<string, unknown> }).networkProxy;
    assert.equal(proxyInfo?.effective, 'socks5://127.0.0.1:3067');

    const disabled = await t.client.put('/api/settings', { networkProxyEnabled: false });
    assert.equal(disabled.status, 200);
    assert.equal(resolveEffectiveProxy(), null);
  } finally {
    await t.close();
  }
});

test('启用代理但地址或端口非法时拒绝保存', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const login = await t.client.login('admin', 'test-password-123');
    assert.equal(login.status, 200);
    const withScheme = await t.client.put('/api/settings', {
      networkProxyEnabled: true,
      networkProxyHost: 'socks5://127.0.0.1',
      networkProxyPort: 3067,
    });
    assert.equal(withScheme.status, 400);

    const badPort = await t.client.put('/api/settings', {
      networkProxyEnabled: true,
      networkProxyHost: '127.0.0.1',
      networkProxyPort: 70000,
    });
    assert.equal(badPort.status, 400);

    const missingPort = await t.client.put('/api/settings', {
      networkProxyEnabled: true,
      networkProxyHost: '127.0.0.1',
    });
    assert.equal(missingPort.status, 400);

    const badProtocol = await t.client.put('/api/settings', {
      networkProxyEnabled: true,
      networkProxyHost: '127.0.0.1',
      networkProxyPort: 3067,
      networkProxyProtocol: 'ftp',
    });
    assert.equal(badProtocol.status, 400);

    const settings = await t.client.get('/api/settings');
    assert.equal((settings.body as { networkProxyEnabled: boolean }).networkProxyEnabled, false);
  } finally {
    await t.close();
  }
});
