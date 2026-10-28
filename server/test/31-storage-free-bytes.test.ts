import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { probeStorage } from '../src/services/settings.ts';
import { createTestApp } from '../src/testing/harness.ts';

/**
 * task-17 — storage diagnosis `freeBytes` on network shares.
 *
 * `probeStorage` must report the *available* bytes via `fs.statfs`
 * (`bavail * bsize`), which also works for SMB/UNC paths where Node's
 * Windows `fs.stat` has no bsize/blocks. When a path cannot be measured the
 * value stays `null` (UI shows "未知") instead of a misleading 0.
 */
test('存储诊断：freeBytes 为 statfs 可用空间，无法测量时返回 null', async () => {
  const t = await createTestApp({ initialized: true, telegramReady: true });
  try {
    const media = await probeStorage('media', t.mediaDir);
    assert.equal(media.ok, true, JSON.stringify(media));
    assert.equal(media.writable, true);
    assert.equal(media.readable, true);
    assert.equal(typeof media.freeBytes, 'number', JSON.stringify(media));
    assert.ok(Number(media.freeBytes) > 0, `freeBytes 应为正数: ${media.freeBytes}`);

    const downloads = await probeStorage('downloads', t.downloadsDir);
    assert.equal(downloads.ok, true, JSON.stringify(downloads));
    assert.equal(typeof downloads.freeBytes, 'number', JSON.stringify(downloads));
    assert.ok(Number(downloads.freeBytes) > 0);

    // A downloads dir that does not exist yet is created and still measured.
    const freshDownloads = await probeStorage(
      'downloads',
      path.join(t.dataDir, 'fresh-downloads'),
    );
    assert.equal(freshDownloads.ok, true, JSON.stringify(freshDownloads));
    assert.equal(typeof freshDownloads.freeBytes, 'number');
    assert.ok(Number(freshDownloads.freeBytes) > 0);

    // Unmeasurable / absent media root: null, never 0.
    const missing = await probeStorage('media', path.join(t.dataDir, 'missing-media-dir'));
    assert.equal(missing.ok, false);
    assert.equal(missing.freeBytes, null);
    assert.match(missing.reason ?? '', /不存在/);
  } finally {
    await t.close();
  }
});
