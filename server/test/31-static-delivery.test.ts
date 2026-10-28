import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  gunzipSync,
  gzipSync,
} from 'node:zlib';
import { createTestApp } from '../src/testing/harness.ts';

const INDEX_HTML = Buffer.from(
  '<!doctype html><html><head><title>drama</title></head><body><div id="root"></div></body></html>\n',
);
const HASHED_JS = Buffer.from(
  'console.log("hashed asset fixture");\n'.repeat(64),
);
const HASHED_CSS = Buffer.from('body{margin:0}\n'.repeat(32));
const PLAIN_JS = Buffer.from('console.log("no precompressed sibling");\n'.repeat(16));

const HASHED_CACHE_CONTROL = 'public, max-age=31536000, immutable';

function brotli(buffer: Buffer): Buffer {
  return brotliCompressSync(buffer, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  });
}

async function makeStaticDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-static-'));
  await mkdir(path.join(dir, 'assets'), { recursive: true });
  await writeFile(path.join(dir, 'index.html'), INDEX_HTML);
  await writeFile(path.join(dir, 'assets', 'app-abc.js'), HASHED_JS);
  await writeFile(path.join(dir, 'assets', 'app-abc.js.br'), brotli(HASHED_JS));
  await writeFile(path.join(dir, 'assets', 'app-abc.js.gz'), gzipSync(HASHED_JS, { level: 9 }));
  await writeFile(path.join(dir, 'assets', 'app-abc.css'), HASHED_CSS);
  await writeFile(path.join(dir, 'assets', 'app-abc.css.br'), brotli(HASHED_CSS));
  await writeFile(path.join(dir, 'assets', 'plain-def.js'), PLAIN_JS);
  return dir;
}

function header(headers: Record<string, unknown>, name: string): string {
  const value = headers[name];
  if (Array.isArray(value)) return value.join(', ');
  return value === undefined ? '' : String(value);
}

test('static delivery: caching, precompression and asset 404s', async (t) => {
  const staticDir = await makeStaticDir();
  const app = await createTestApp({ staticDir });
  try {
    await t.test('root serves index.html with no-cache and vary', async () => {
      const response = await app.app.inject({ method: 'GET', url: '/' });
      assert.equal(response.statusCode, 200);
      assert.match(header(response.headers, 'content-type'), /^text\/html/);
      assert.equal(header(response.headers, 'cache-control'), 'no-cache');
      assert.match(header(response.headers, 'vary'), /accept-encoding/i);
      assert.deepEqual(response.rawPayload, INDEX_HTML);
    });

    await t.test('unknown route falls back to index.html with 200', async () => {
      const response = await app.app.inject({ method: 'GET', url: '/dramas/1' });
      assert.equal(response.statusCode, 200);
      assert.match(header(response.headers, 'content-type'), /^text\/html/);
      assert.equal(header(response.headers, 'cache-control'), 'no-cache');
      assert.deepEqual(response.rawPayload, INDEX_HTML);
    });

    await t.test('hashed asset without accept-encoding is plain but immutable', async () => {
      const response = await app.app.inject({ method: 'GET', url: '/assets/app-abc.js' });
      assert.equal(response.statusCode, 200);
      assert.equal(header(response.headers, 'content-encoding'), '');
      assert.equal(header(response.headers, 'cache-control'), HASHED_CACHE_CONTROL);
      assert.match(header(response.headers, 'vary'), /accept-encoding/i);
      assert.deepEqual(response.rawPayload, HASHED_JS);
    });

    await t.test('hashed asset honours brotli and round-trips bytes', async () => {
      const response = await app.app.inject({
        method: 'GET',
        url: '/assets/app-abc.js',
        headers: { 'accept-encoding': 'br' },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(header(response.headers, 'content-encoding'), 'br');
      assert.equal(header(response.headers, 'cache-control'), HASHED_CACHE_CONTROL);
      assert.match(header(response.headers, 'vary'), /accept-encoding/i);
      assert.deepEqual(brotliDecompressSync(response.rawPayload), HASHED_JS);
    });

    await t.test('hashed asset honours gzip and round-trips bytes', async () => {
      const response = await app.app.inject({
        method: 'GET',
        url: '/assets/app-abc.js',
        headers: { 'accept-encoding': 'gzip' },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(header(response.headers, 'content-encoding'), 'gzip');
      assert.deepEqual(gunzipSync(response.rawPayload), HASHED_JS);
    });

    await t.test('HEAD with brotli keeps encoding headers and drops the body', async () => {
      const response = await app.app.inject({
        method: 'HEAD',
        url: '/assets/app-abc.js',
        headers: { 'accept-encoding': 'br' },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(header(response.headers, 'content-encoding'), 'br');
      assert.equal(header(response.headers, 'cache-control'), HASHED_CACHE_CONTROL);
      assert.equal(response.rawPayload.length, 0);
    });

    await t.test('missing asset is a real 404, not the SPA document', async () => {
      const response = await app.app.inject({ method: 'GET', url: '/assets/missing.js' });
      assert.equal(response.statusCode, 404);
      const contentType = header(response.headers, 'content-type');
      assert.match(contentType, /^text\/plain/);
      assert.doesNotMatch(contentType, /html/);
      assert.equal(header(response.headers, 'cache-control'), 'no-store');
      assert.equal(response.rawPayload.toString('utf8'), 'Not Found');
      assert.notDeepEqual(response.rawPayload, INDEX_HTML);
    });

    await t.test('asset without compressed sibling falls back to plain 200', async () => {
      const response = await app.app.inject({
        method: 'GET',
        url: '/assets/plain-def.js',
        headers: { 'accept-encoding': 'br' },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(header(response.headers, 'content-encoding'), '');
      assert.equal(header(response.headers, 'cache-control'), HASHED_CACHE_CONTROL);
      assert.deepEqual(response.rawPayload, PLAIN_JS);
    });

    await t.test('query string does not break hashed asset lookup', async () => {
      const response = await app.app.inject({ method: 'GET', url: '/assets/app-abc.js?v=1' });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.rawPayload, HASHED_JS);
    });
  } finally {
    await app.close();
    await rm(staticDir, { recursive: true, force: true });
  }
});

test('static delivery: an "assets" ancestor of the static dir does not mark index.html immutable', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'drama-ancestor-'));
  const staticDir = path.join(parent, 'assets', 'static');
  await mkdir(path.join(staticDir, 'assets'), { recursive: true });
  await writeFile(path.join(staticDir, 'index.html'), INDEX_HTML);
  await writeFile(path.join(staticDir, 'assets', 'app.js'), HASHED_JS);
  const app = await createTestApp({ staticDir });
  try {
    const root = await app.app.inject({ method: 'GET', url: '/' });
    assert.equal(root.statusCode, 200);
    assert.equal(header(root.headers, 'cache-control'), 'no-cache');
    assert.deepEqual(root.rawPayload, INDEX_HTML);

    const asset = await app.app.inject({ method: 'GET', url: '/assets/app.js' });
    assert.equal(asset.statusCode, 200);
    assert.equal(header(asset.headers, 'cache-control'), HASHED_CACHE_CONTROL);
    assert.deepEqual(asset.rawPayload, HASHED_JS);
  } finally {
    await app.close();
    await rm(parent, { recursive: true, force: true });
  }
});

test('static delivery: missing build still 404s asset requests as plain text', async (t) => {
  const emptyDir = await mkdtemp(path.join(tmpdir(), 'drama-static-empty-'));
  const app = await createTestApp({ staticDir: emptyDir });
  try {
    await t.test('asset request is not the "frontend not built" hint', async () => {
      const response = await app.app.inject({ method: 'GET', url: '/assets/app-abc.js' });
      assert.equal(response.statusCode, 404);
      assert.match(header(response.headers, 'content-type'), /^text\/plain/);
      assert.equal(header(response.headers, 'cache-control'), 'no-store');
      assert.equal(response.rawPayload.toString('utf8'), 'Not Found');
    });

    await t.test('non-asset route keeps the build hint', async () => {
      const response = await app.app.inject({ method: 'GET', url: '/dramas/1' });
      assert.equal(response.statusCode, 404);
      assert.match(response.rawPayload.toString('utf8'), /前端尚未构建/);
    });
  } finally {
    await app.close();
    await rm(emptyDir, { recursive: true, force: true });
  }
});
