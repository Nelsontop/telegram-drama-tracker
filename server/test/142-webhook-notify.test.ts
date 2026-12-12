/**
 * 切片 8：通用通知渠道（Webhook）。
 *
 * 钉住的契约：
 *  - 关闭时不发（默认配置就是关的）；
 *  - 开启后**告警落库**触发一次 POST，签名可用 `X-Drama-Signature` 复算；
 *  - 类别白名单（`webhookEvents`）按 `alert` / `incident` / `daily` 过滤；
 *  - 5xx 重试到上限后**只**记一条 warning（状态码/错误类别，不含 body/URL/密钥）；
 *  - 单次超时 5s，投递是 fire-and-forget：慢 endpoint 不阻塞告警入队；
 *  - 密钥只以密文落库，永不出现在响应、事件或告警文本里；
 *  - 非法 URL/未知类别保存被拒（400）。
 */

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { all, get } from '../src/db/index.ts';
import { enqueueAlertOnly } from '../src/services/alerts.ts';
import {
  WEBHOOK_TIMEOUT_MS,
  awaitWebhookIdle,
  resetWebhookDepsForTests,
  setWebhookDepsForTests,
} from '../src/services/notify/webhook.ts';
import { updateSettings } from '../src/services/settings.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

interface HookRequest {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface HookServer {
  url: string;
  requests: HookRequest[];
  close: () => Promise<void>;
}

/** 本地收包器：`status` 决定回的 HTTP 码，`delayMs` 用来模拟慢/挂死的 endpoint。 */
async function startHookServer(
  handler: (request: HookRequest) => { status: number; delayMs?: number },
): Promise<HookServer> {
  const requests: HookRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const entry: HookRequest = {
        path: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(entry);
      const { status, delayMs = 0 } = handler(entry);
      const finish = (): void => {
        if (response.writableEnded || response.destroyed) return;
        response.statusCode = status;
        response.end(status >= 200 && status < 300 ? 'ok' : 'fail');
      };
      if (delayMs > 0) {
        const timer = setTimeout(finish, delayMs);
        timer.unref?.();
        return;
      }
      finish();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

let alertSeq = 0;

/**
 * 每次用独立的 dedupeKey：告警的 1 小时去重是既有语义，同一个 key 的第二次
 * 入队会被折叠（不落库、也就没有 webhook），那不是本用例要测的东西。
 */
function fireAlert(eventType = 'task.awaiting_manual', title = '任务转人工'): void {
  alertSeq += 1;
  void enqueueAlertOnly({
    level: 'P0',
    eventType,
    dedupeKey: `webhook-test:${eventType}:${alertSeq}`,
    title,
    content: `${title}：测试剧 S01E01 等待人工确认`,
  });
}

async function login(t: TestApp): Promise<void> {
  const response = await t.client.login('admin', 'test-password-123');
  assert.equal(response.status, 200, JSON.stringify(response.body));
}

function failureEvents(): { message: string; data_json: string }[] {
  return all<{ message: string; data_json: string }>(
    "SELECT message, data_json FROM events WHERE category = 'webhook.delivery_failed' ORDER BY id ASC",
  );
}

function countEvents(category: string): number {
  const row = get<{ n: number }>('SELECT COUNT(*) AS n FROM events WHERE category = ?', category);
  return Number(row?.n ?? 0);
}

test('webhook：默认关闭不发，启用后告警入队触发一次带签名的 POST', async () => {
  const hook = await startHookServer(() => ({ status: 200 }));
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);

    // 1) 默认配置 = 关闭：告警照常落库，但没有一个 HTTP 请求。
    fireAlert();
    await awaitWebhookIdle();
    assert.equal(hook.requests.length, 0, '关闭时不得发出任何请求');

    // 2) 启用 + 密钥：保存后 GET 只回「已设置」，不回明文。
    const secret = 'hook-secret-abc123';
    const saved = await t.client.put('/api/settings', {
      webhookEnabled: true,
      webhookUrl: hook.url,
      webhookSecret: secret,
      webhookEvents: ['alert', 'incident'],
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const savedBody = saved.body as Record<string, unknown>;
    assert.equal(savedBody.webhookSecretSet, true);
    assert.equal(Object.hasOwn(savedBody, 'webhookSecret'), false, '响应不得回显密钥');
    assert.equal(JSON.stringify(savedBody).includes(secret), false);

    const stored = get<{ value: string }>("SELECT value FROM app_settings WHERE key = 'webhookSecret'");
    assert.ok(stored?.value.startsWith('v1:'), '库里只存密文信封');
    assert.equal(stored?.value.includes(secret), false);

    fireAlert();
    await awaitWebhookIdle();
    assert.equal(hook.requests.length, 1, '一次告警入队 = 一次 POST');
    const received = hook.requests[0]!;
    assert.equal(received.path, '/hook');
    const payload = JSON.parse(received.body) as Record<string, unknown>;
    assert.deepEqual(Object.keys(payload).sort(), ['at', 'detail', 'event', 'id', 'severity', 'title']);
    assert.equal(payload.event, 'alert');
    assert.equal(payload.severity, 'P0');
    assert.equal(payload.title, '任务转人工');
    const expectedSignature = `sha256=${createHmac('sha256', secret).update(received.body, 'utf8').digest('hex')}`;
    assert.equal(received.headers['x-drama-signature'], expectedSignature, '签名必须可复算');

    // 3) 读接口与事件里都没密钥。
    const read = await t.client.get('/api/settings');
    assert.equal(read.status, 200);
    assert.equal(JSON.stringify(read.body).includes(secret), false);
    const eventDump = JSON.stringify(all<Record<string, unknown>>('SELECT * FROM events'));
    assert.equal(eventDump.includes(secret), false, '事件不得包含密钥');
    const alertDump = JSON.stringify(all<Record<string, unknown>>('SELECT * FROM alert_messages'));
    assert.equal(alertDump.includes(secret), false);
  } finally {
    await awaitWebhookIdle();
    await hook.close();
    await t.close();
    resetWebhookDepsForTests();
  }
});

test('webhook：类别白名单过滤（incident 开、alert 关时不发告警）', async () => {
  const hook = await startHookServer(() => ({ status: 200 }));
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);
    assert.equal(
      (
        await t.client.put('/api/settings', {
          webhookEnabled: true,
          webhookUrl: hook.url,
          webhookEvents: 'incident',
        })
      ).status,
      200,
    );

    fireAlert('task.awaiting_manual');
    await awaitWebhookIdle();
    assert.equal(hook.requests.length, 0, 'alert 不在白名单，不得投递');

    fireAlert('incident.http_5xx', '接口请求异常');
    await awaitWebhookIdle();
    assert.equal(hook.requests.length, 1, 'incident 在白名单，必须投递');
    const payload = JSON.parse(hook.requests[0]!.body) as Record<string, unknown>;
    assert.equal(payload.event, 'incident');

    // 日报默认不在白名单（默认 alert,incident）：显式只留 incident 时同样不发。
    fireAlert('daily.summary', '追剧日报');
    await awaitWebhookIdle();
    assert.equal(hook.requests.length, 1);
  } finally {
    await awaitWebhookIdle();
    await hook.close();
    await t.close();
    resetWebhookDepsForTests();
  }
});

test('webhook：5xx 重试到上限后只记一条 warning，且不阻塞告警入队', async () => {
  const hook = await startHookServer(() => ({ status: 503 }));
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);
    assert.equal(
      (
        await t.client.put('/api/settings', {
          webhookEnabled: true,
          webhookUrl: hook.url,
        })
      ).status,
      200,
    );
    // 只压缩重试间隔：语义（重试 2 次 = 共 3 次尝试）不变。
    setWebhookDepsForTests({ retryDelaysMs: [10, 20] });

    const startedAt = Date.now();
    fireAlert();
    const enqueueMs = Date.now() - startedAt;
    assert.ok(enqueueMs < 300, `告警入队不得等 HTTP（实测 ${enqueueMs}ms）`);

    await awaitWebhookIdle();
    assert.equal(hook.requests.length, 3, '1 次首发 + 2 次重试');
    const warnings = failureEvents();
    assert.equal(warnings.length, 1, '整次投递只记一条 warning');
    const data = JSON.parse(warnings[0]!.data_json) as Record<string, unknown>;
    assert.equal(data.status, 503);
    assert.equal(data.error, 'http_5xx');
    assert.equal(data.attempts, 3);
    assert.equal(warnings[0]!.message.includes('hook-secret'), false);
    assert.equal(warnings[0]!.data_json.includes(hook.url), false, '事件不得包含 endpoint');

    // 告警本身照常落库（失败只影响通知渠道）。
    const alerts = get<{ n: number }>('SELECT COUNT(*) AS n FROM alert_messages');
    assert.ok(Number(alerts?.n ?? 0) >= 1);
  } finally {
    await awaitWebhookIdle();
    await hook.close();
    await t.close();
    resetWebhookDepsForTests();
  }
});

test('webhook：单次超时 5s（可用测试 seam 缩短），超时不阻塞主流程', async () => {
  assert.equal(WEBHOOK_TIMEOUT_MS, 5000);
  // 挂死：连接建立但永不应答，靠 AbortSignal.timeout 收场。
  const hook = await startHookServer(() => ({ status: 200, delayMs: 10_000 }));
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);
    assert.equal(
      (
        await t.client.put('/api/settings', {
          webhookEnabled: true,
          webhookUrl: hook.url,
        })
      ).status,
      200,
    );
    setWebhookDepsForTests({ timeoutMs: 100, retryDelaysMs: [10, 10] });

    const startedAt = Date.now();
    fireAlert();
    assert.ok(Date.now() - startedAt < 300, '入队不得等超时');

    await awaitWebhookIdle();
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 3000, `投递应在上限内结束（实测 ${elapsed}ms）`);
    const warnings = failureEvents();
    assert.equal(warnings.length, 1);
    const data = JSON.parse(warnings[0]!.data_json) as Record<string, unknown>;
    assert.equal(data.error, 'timeout');
    assert.equal(data.status, null);
    assert.equal(data.attempts, 3);
  } finally {
    await awaitWebhookIdle();
    await hook.close();
    await t.close();
    resetWebhookDepsForTests();
  }
});

test('webhook：URL/类别非法保存被拒；清除密钥走显式标记', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    await login(t);

    const badProtocol = await t.client.put('/api/settings', {
      webhookEnabled: true,
      webhookUrl: 'ftp://example.com/hook',
    });
    assert.equal(badProtocol.status, 400, JSON.stringify(badProtocol.body));

    const noUrl = await t.client.put('/api/settings', { webhookEnabled: true });
    assert.equal(noUrl.status, 400, JSON.stringify(noUrl.body));
    assert.match(String((noUrl.body as { error: { message: string } }).error.message), /地址/);

    const badCategory = await t.client.put('/api/settings', { webhookEvents: 'alert,nope' });
    assert.equal(badCategory.status, 400, JSON.stringify(badCategory.body));

    // HTTP 入口会把明文封成密文（这是正常路径）；直接调服务层塞明文必须被挡，
    // 否则 app_settings 里就会出现一个"看起来是密钥、其实是明文"的值。
    assert.throws(() => updateSettings({ webhookSecret: 'plain-text' }), /密文|sealWebhookSecret/);

    // 合法保存：http 地址、类别数组、密钥；再显式清除。
    const ok = await t.client.put('/api/settings', {
      webhookEnabled: false,
      webhookUrl: 'http://127.0.0.1:9/hook',
      webhookEvents: ['daily'],
      webhookSecret: 'clear-me-please',
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((ok.body as { webhookSecretSet: boolean }).webhookSecretSet, true);
    assert.equal((ok.body as { webhookEvents: string }).webhookEvents, 'daily');

    // F1：空口令 / null **不清除**已存密钥。`optionalString()` 会把 '' 归一成
    // null，路由若把它当"清除"，curl 传空串就会静默丢掉签名（对端从此收无签名
    // 请求）。清除只有 `clearWebhookSecret: true` 一条路。
    for (const [label, body] of [
      ['空串', { webhookSecret: '' }],
      ['null', { webhookSecret: null }],
      ['缺省', {}],
    ] as const) {
      const kept = await t.client.put('/api/settings', body);
      assert.equal(kept.status, 200, `${label}: ${JSON.stringify(kept.body)}`);
      assert.equal(
        (kept.body as { webhookSecretSet: boolean }).webhookSecretSet,
        true,
        `${label} 不得清掉已存密钥`,
      );
    }
    const stillStored = get<{ value: string }>("SELECT value FROM app_settings WHERE key = 'webhookSecret'");
    assert.ok(stillStored?.value.startsWith('v1:'), '密钥仍在库里且仍是密文');

    const cleared = await t.client.put('/api/settings', { clearWebhookSecret: true });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal((cleared.body as { webhookSecretSet: boolean }).webhookSecretSet, false);
    assert.equal(countEvents('webhook.delivery_failed'), 0, '没有启用过地址，不该有投递事件');
  } finally {
    await t.close();
    resetWebhookDepsForTests();
  }
});
