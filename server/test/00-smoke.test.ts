import assert from 'node:assert/strict';
import { test } from 'node:test';
import { schemaVersion } from '../src/db/index.ts';
import { createTestApp } from '../src/testing/harness.ts';

test('health endpoint is public and reports schema version', async () => {
  const t = await createTestApp();
  try {
    const result = await t.client.get('/api/health');
    assert.equal(result.status, 200);
    const body = result.body as { status: string; schemaVersion: string };
    assert.equal(body.status, 'ok');
    // Compare with the migrated schema rather than pinning one migration file.
    assert.match(body.schemaVersion, /^\d+_.*\.sql$/);
    assert.equal(body.schemaVersion, schemaVersion());
  } finally {
    await t.close();
  }
});

test('protected API rejects anonymous access before routing details', async () => {
  const t = await createTestApp();
  try {
    const unauthorized = await t.client.get('/api/events/recent');
    assert.equal(unauthorized.status, 401);

    const unknown = await t.client.get('/api/definitely-missing');
    assert.equal(unknown.status, 401);
  } finally {
    await t.close();
  }
});

test('anonymous mutations require the same-origin client header', async () => {
  const t = await createTestApp();
  try {
    const result = await t.client.request('POST', '/api/setup', { username: 'a' }, {
      'x-dsh-client': '',
    });
    assert.equal(result.status, 403);
  } finally {
    await t.close();
  }
});
