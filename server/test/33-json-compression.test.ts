import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { run } from '../src/db/index.ts';
import { nowIso } from '../src/lib/util.ts';
import { createTestApp, type TestApp } from '../src/testing/harness.ts';

/**
 * E2 — on-the-fly JSON compression for GET/HEAD API responses.
 *
 * Only `application/json` payloads of at least 1 KiB are compressed, and only
 * when the client advertises br/gzip. Static assets keep their pre-compressed
 * siblings and SSE replies hijack the socket, so neither is affected.
 */

function header(headers: Record<string, unknown>, name: string): string {
  const value = headers[name];
  if (Array.isArray(value)) return value.join(', ');
  return value === undefined ? '' : String(value);
}

function insertTask(index: number): void {
  const now = nowIso();
  run(
    `INSERT INTO download_tasks
       (idempotency_key, kind, target_path, state, created_at, updated_at)
     VALUES (?, 'download', ?, 'completed', ?, ?)`,
    `json-compression-${index}`,
    `media/压缩测试剧集/S01E${index}/` + 'padding-'.repeat(40) + '.mp4',
    now,
    now,
  );
}

async function loggedInCookie(t: TestApp): Promise<string> {
  const login = await t.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'x-dsh-client': 'web', 'content-type': 'application/json' },
    payload: JSON.stringify({ username: 'admin', password: 'test-password-123' }),
  });
  assert.equal(login.statusCode, 200, login.body);
  const raw = login.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  assert.ok(first, 'login must set a session cookie');
  return first.split(';')[0] ?? '';
}

test('json compression: br/gzip round-trip, thresholds and SSE passthrough', async (t) => {
  const app = await createTestApp({ initialized: true });
  try {
    const cookie = await loggedInCookie(app);
    for (let index = 0; index < 40; index += 1) insertTask(index);

    const plain = await app.app.inject({
      method: 'GET',
      url: '/api/tasks?limit=100',
      headers: { cookie },
    });
    assert.equal(plain.statusCode, 200);
    assert.ok(plain.rawPayload.length >= 1024, `fixture JSON too small: ${plain.rawPayload.length}`);
    assert.equal(header(plain.headers, 'content-encoding'), '');

    await t.test('gzip response decompresses to the exact bytes', async () => {
      const compressed = await app.app.inject({
        method: 'GET',
        url: '/api/tasks?limit=100',
        headers: { cookie, 'accept-encoding': 'gzip' },
      });
      assert.equal(compressed.statusCode, 200);
      assert.equal(header(compressed.headers, 'content-encoding'), 'gzip');
      assert.match(header(compressed.headers, 'vary'), /accept-encoding/i);
      assert.equal(
        Number(header(compressed.headers, 'content-length')),
        compressed.rawPayload.length,
      );
      assert.deepEqual(gunzipSync(compressed.rawPayload), plain.rawPayload);
      assert.ok(compressed.rawPayload.length < plain.rawPayload.length);
    });

    await t.test('brotli wins when both encodings are accepted', async () => {
      const compressed = await app.app.inject({
        method: 'GET',
        url: '/api/tasks?limit=100',
        headers: { cookie, 'accept-encoding': 'gzip, deflate, br' },
      });
      assert.equal(compressed.statusCode, 200);
      assert.equal(header(compressed.headers, 'content-encoding'), 'br');
      assert.match(header(compressed.headers, 'vary'), /accept-encoding/i);
      assert.equal(
        Number(header(compressed.headers, 'content-length')),
        compressed.rawPayload.length,
      );
      assert.deepEqual(brotliDecompressSync(compressed.rawPayload), plain.rawPayload);
    });

    await t.test('no accept-encoding leaves the body untouched', async () => {
      const response = await app.app.inject({
        method: 'GET',
        url: '/api/tasks?limit=100',
        headers: { cookie },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(header(response.headers, 'content-encoding'), '');
      assert.deepEqual(response.rawPayload, plain.rawPayload);
    });

    await t.test('small JSON stays uncompressed even when encodings are accepted', async () => {
      const response = await app.app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { 'accept-encoding': 'gzip, br' },
      });
      assert.equal(response.statusCode, 200);
      assert.match(header(response.headers, 'content-type'), /^application\/json/);
      assert.ok(response.rawPayload.length < 1024);
      assert.equal(header(response.headers, 'content-encoding'), '');
    });

    await t.test('HEAD keeps headers but drops the body', async () => {
      const response = await app.app.inject({
        method: 'HEAD',
        url: '/api/tasks?limit=100',
        headers: { cookie, 'accept-encoding': 'br' },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(header(response.headers, 'content-encoding'), 'br');
      assert.equal(response.rawPayload.length, 0);
    });

    await t.test('POST JSON is never transparently encoded', async () => {
      const response = await app.app.inject({
        method: 'POST',
        url: '/api/tasks/999999/retry',
        headers: {
          cookie,
          'x-dsh-client': 'web',
          'content-type': 'application/json',
          'accept-encoding': 'gzip, br',
        },
        payload: JSON.stringify({}),
      });
      assert.equal(response.statusCode, 404);
      assert.equal(header(response.headers, 'content-encoding'), '');
    });

    await t.test('SSE stays a plain event stream', async () => {
      const address = await app.app.listen({ port: 0, host: '127.0.0.1' });
      const controller = new AbortController();
      try {
        const response = await fetch(`${address}/api/events`, {
          headers: { cookie, 'accept-encoding': 'gzip, br' },
          signal: controller.signal,
        });
        assert.equal(response.status, 200);
        assert.match(header(Object.fromEntries(response.headers), 'content-type'), /^text\/event-stream/);
        assert.equal(header(Object.fromEntries(response.headers), 'content-encoding'), '');
        const reader = response.body?.getReader();
        assert.ok(reader, 'SSE response must expose a body stream');
        const chunk = await reader.read();
        assert.ok(chunk.value && chunk.value.length > 0, 'SSE must deliver the first frame');
        assert.match(Buffer.from(chunk.value).toString('utf8'), /connected|event:/);
        await reader.cancel();
      } finally {
        controller.abort();
      }
    });
  } finally {
    await app.close();
  }
});
