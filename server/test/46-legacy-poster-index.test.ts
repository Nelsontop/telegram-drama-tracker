/**
 * Legacy poster index import (`posters/index.json` → `poster_assets`).
 *
 * The startup import runs against a real SQLite database and a real data
 * directory: valid entries move into `poster_assets`, the legacy file is
 * deleted, and only rows whose drama still exists are kept.
 *
 * Run: node --test server/test/46-legacy-poster-index.test.ts
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { getDb } from '../src/db/index.ts';
import { migrateLegacyPosterIndex } from '../src/services/metadata/poster.ts';
import { createTestApp } from '../src/testing/harness.ts';

const STAMP = '2026-10-30T00:00:00.000Z';

test('旧海报索引：启动迁移导入 poster_assets 并删除 index.json', async () => {
  const t = await createTestApp({ initialized: true });
  try {
    const drama = getDb()
      .prepare(`INSERT INTO dramas (title, created_at, updated_at) VALUES ('海报剧', ?, ?)`)
      .run(STAMP, STAMP);
    const dramaId = Number(drama.lastInsertRowid);
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const postersDir = path.join(t.dataDir, 'posters');
    await mkdir(postersDir, { recursive: true });
    await writeFile(path.join(postersDir, `${sha256}.jpg`), bytes);
    await writeFile(
      path.join(postersDir, 'index.json'),
      JSON.stringify({
        byDramaId: {
          [String(dramaId)]: {
            sha256,
            ext: 'jpg',
            mimeType: 'image/jpeg',
            bytes: bytes.length,
            sourceUrl: 'https://img.example/poster.jpg',
            updatedAt: STAMP,
          },
          '9999': {
            sha256,
            ext: 'jpg',
            mimeType: 'image/jpeg',
            bytes: bytes.length,
            sourceUrl: 'https://img.example/missing.jpg',
            updatedAt: STAMP,
          },
          bad: { sha256: 'not-a-sha', ext: 'jpg', bytes: 1 },
        },
      }),
      'utf8',
    );

    await migrateLegacyPosterIndex(t.dataDir);

    const rows = (
      getDb()
        .prepare(
          'SELECT drama_id, sha256, ext, mime_type, bytes, source_url, local_path, updated_at FROM poster_assets',
        )
        .all() as Record<string, unknown>[]
    ).map((row) => ({ ...row }));
    assert.deepEqual(rows, [
      {
        drama_id: dramaId,
        sha256,
        ext: 'jpg',
        mime_type: 'image/jpeg',
        bytes: bytes.length,
        source_url: 'https://img.example/poster.jpg',
        local_path: `posters/${sha256}.jpg`,
        updated_at: STAMP,
      },
    ]);
    assert.equal(existsSync(path.join(postersDir, 'index.json')), false);
    assert.equal(existsSync(path.join(postersDir, `${sha256}.jpg`)), true);
  } finally {
    await t.close();
  }
});
