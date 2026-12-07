/**
 * Data-access-layer performance contract.
 *
 * Covers the three pieces of the perf change that can silently regress:
 *  - the prepared-statement cache (`all/get/run` must not re-prepare a repeated
 *    SQL text, must stay bounded, must survive `closeDb()`);
 *  - the connection pragmas from `tunePragmas` (file and in-memory databases);
 *  - migration 033's indexes, which only pay off while they exist.
 *
 * The numbers behind these assertions (10x prepare cost, 58k-row plans) live in
 * `server/src/db/migrations/033_perf_indexes.sql` and `server/src/db/index.ts`.
 *
 * Run: node --test --test-concurrency=1 server/test/90-db-perf.test.ts
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { all, closeDb, dbStats, get, getDb, initDb, run, transaction } from '../src/db/index.ts';

async function withDb(fn: (dbPath: string) => void | Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-db-perf-'));
  const dbPath = path.join(dir, 'app.db');
  try {
    initDb(dbPath);
    await fn(dbPath);
  } finally {
    closeDb();
    await rm(dir, { recursive: true, force: true });
  }
}

/** One column of a `PRAGMA x` result row, as a number. */
function pragmaNumber(name: string): number {
  const row = getDb().prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
  return Number(row?.[name] ?? NaN);
}

test('repeated SQL text is served from the statement cache', async () => {
  await withDb(() => {
    // A fresh database starts with empty counters: `initDb` resets them.
    assert.deepEqual(dbStats(), { hits: 0, misses: 0, size: 0 });

    const sql = 'SELECT COUNT(*) AS n FROM events';
    assert.equal(get<{ n: number }>(sql)?.n, 0);
    assert.deepEqual(dbStats(), { hits: 0, misses: 1, size: 1 });

    assert.equal(get<{ n: number }>(sql)?.n, 0);
    assert.deepEqual(dbStats(), { hits: 1, misses: 1, size: 1 });

    // A different text is a different cache entry.
    get<{ n: number }>('SELECT COUNT(*) AS n FROM events WHERE severity = ?', 'info');
    assert.deepEqual(dbStats(), { hits: 1, misses: 2, size: 2 });
  });
});

test('cache is bounded: 300 distinct statements evict by LRU without breaking', async () => {
  await withDb(() => {
    // Every distinct text is its own entry, like the dynamically built IN-lists
    // and optional-clause queries in the services.
    for (let i = 0; i < 300; i += 1) {
      assert.equal(get<{ n: number }>(`SELECT ${i} AS n`)?.n, i);
    }
    const afterBurst = dbStats();
    assert.equal(afterBurst.size, 256, 'cache must stop at the configured limit');
    assert.equal(afterBurst.misses, 300);

    // The oldest entry was evicted; preparing it again works and counts as a miss.
    assert.equal(get<{ n: number }>('SELECT 0 AS n')?.n, 0);
    assert.deepEqual(dbStats(), { hits: 0, misses: 301, size: 256 });

    // The newest entry is still cached.
    assert.equal(get<{ n: number }>('SELECT 299 AS n')?.n, 299);
    assert.deepEqual(dbStats(), { hits: 1, misses: 301, size: 256 });

    // Read/write through the cache keeps working after the eviction storm.
    run(
      "INSERT INTO events (created_at, severity, category, message) VALUES ('2026-01-01T00:00:00.000Z', 'info', 'test', 'after-eviction')",
    );
    assert.equal(get<{ n: number }>('SELECT COUNT(*) AS n FROM events')?.n, 1);
  });
});

test('closeDb() empties the cache, is idempotent, and the path can be reopened', async () => {
  await withDb((dbPath) => {
    get('SELECT 1 AS n');
    assert.equal(dbStats().size, 1);

    closeDb();
    assert.deepEqual(dbStats(), { hits: 0, misses: 0, size: 0 });
    // Second call: there is no handle left, and it must not throw.
    closeDb();
    assert.deepEqual(dbStats(), { hits: 0, misses: 0, size: 0 });

    // Re-opening after a close must re-prepare instead of reusing a statement
    // that belongs to the closed connection.
    initDb(dbPath);
    try {
      assert.equal(get<{ n: number }>('SELECT 1 AS n')?.n, 1);
      assert.equal(dbStats().misses, 1);
    } finally {
      closeDb();
    }
  });
});

test('migration 033 creates the measured indexes', async () => {
  await withDb(() => {
    const names = new Set(
      (
        getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as {
          name: string;
        }[]
      ).map((row) => row.name),
    );
    assert.ok(names.has('idx_candidates_usable'), 'partial usable-candidate index');
    assert.ok(names.has('idx_candidates_drama_source_episode'), 'per-episode source index');
    assert.ok(names.has('idx_events_drama_ref'), 'event-by-drama index');

    // The partial index must serve the real query shape: if the predicate in
    // `services/candidates.ts` and the migration ever drift, SQLite silently
    // stops using it and the 14 258-row scan comes back.
    const plan = (
      getDb()
        .prepare(
          `EXPLAIN QUERY PLAN
             SELECT * FROM candidates
              WHERE drama_id = ?
                AND (verdict = 'matched' OR review_state = 'confirmed')
                AND episode_number IS NOT NULL`,
        )
        .all(1) as { detail: string }[]
    )
      .map((row) => row.detail)
      .join(' | ');
    assert.match(plan, /idx_candidates_usable/);

    // And the non-partial one for the scheduler's per-episode decision.
    const schedulerPlan = (
      getDb()
        .prepare(
          `EXPLAIN QUERY PLAN
             SELECT review_state, verdict FROM candidates
              WHERE drama_id = ? AND source_id = ? AND episode_number = ?
                AND COALESCE(season_number, 1) = ?`,
        )
        .all(1, 1, 1, 1) as { detail: string }[]
    )
      .map((row) => row.detail)
      .join(' | ');
    assert.match(schedulerPlan, /idx_candidates_drama_source_episode/);
  });
});

test('transaction() still rolls back when the callback throws', async () => {
  await withDb(() => {
    const insert = (message: string): void => {
      run(
        "INSERT INTO events (created_at, severity, category, message) VALUES ('2026-01-01T00:00:00.000Z', 'info', 'test', ?)",
        message,
      );
    };

    insert('committed');
    assert.throws(() =>
      transaction(() => {
        insert('rolled back');
        throw new Error('boom');
      }),
    );
    const messages = all<{ message: string }>('SELECT message FROM events ORDER BY id').map(
      (row) => row.message,
    );
    assert.deepEqual(messages, ['committed']);

    // A successful transaction still commits and returns its value.
    const value = transaction(() => {
      insert('committed-2');
      return 42;
    });
    assert.equal(value, 42);
    assert.equal(get<{ n: number }>('SELECT COUNT(*) AS n FROM events')?.n, 2);
  });
});

test('connection pragmas are applied for file databases', async () => {
  await withDb(() => {
    const journalMode = String(
      getDb().prepare('PRAGMA journal_mode').get()?.journal_mode ?? '',
    ).toLowerCase();
    assert.equal(journalMode, 'wal');

    // Negative `cache_size` means KiB. A fresh database is small, so it gets the
    // 16 MiB floor; the cap is 64 MiB for the real 51 MB file.
    const cacheKb = -pragmaNumber('cache_size');
    assert.ok(cacheKb >= 16 * 1024 && cacheKb <= 64 * 1024, `cache_size=${cacheKb}`);

    // mmap must stay OFF by default: enabling it is a 600x cold-read regression
    // on this CoW filesystem (see `tunePragmas` in db/index.ts).
    assert.equal(pragmaNumber('mmap_size'), 0, 'mmap 默认关闭');
    // 2 = MEMORY
    assert.equal(pragmaNumber('temp_store'), 2);
    // 1 = NORMAL: durable against a process crash, not against power loss.
    assert.equal(pragmaNumber('synchronous'), 1);
    assert.equal(pragmaNumber('wal_autocheckpoint'), 1000);
    assert.equal(pragmaNumber('analysis_limit'), 1000);
    assert.equal(pragmaNumber('foreign_keys'), 1);
  });
});

test('in-memory databases take the same pragma block without throwing', async () => {
  // No file to size and no WAL: `tunePragmas` must degrade, not throw. This is
  // the shape any future in-memory test harness would use.
  initDb(':memory:');
  try {
    const mode = String(getDb().prepare('PRAGMA journal_mode').get()?.journal_mode ?? '');
    assert.equal(mode, 'memory');
    const cacheKb = -pragmaNumber('cache_size');
    assert.ok(cacheKb >= 16 * 1024 && cacheKb <= 64 * 1024, `cache_size=${cacheKb}`);
    run('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    run('INSERT INTO t (v) VALUES (?)', 'x');
    assert.equal(get<{ v: string }>('SELECT v FROM t WHERE id = 1')?.v, 'x');
  } finally {
    closeDb();
  }
});

test('mmap is opt-in only: APP_SQLITE_MMAP_MB, never a default', async () => {
  // Regression pin. A default `PRAGMA mmap_size = 268435456` made the first cold
  // reads 600x slower on this btrfs host (app_settings 48 rows: 8 ms → 4800 ms,
  // events LIMIT 100: 101 ms → 9366 ms). The pragma value — not a wall-clock
  // measurement, which is unstable on this shared disk — is what must stay 0.
  const dir = await mkdtemp(path.join(tmpdir(), 'drama-db-mmap-'));
  const dbPath = path.join(dir, 'app.db');
  const saved = process.env.APP_SQLITE_MMAP_MB;
  try {
    initDb(dbPath);
    assert.equal(pragmaNumber('mmap_size'), 0, 'unset env ⇒ no mmap');
    closeDb();

    for (const bogus of ['', '0', '0.0', '-64', 'not-a-number']) {
      process.env.APP_SQLITE_MMAP_MB = bogus;
      initDb(dbPath);
      assert.equal(pragmaNumber('mmap_size'), 0, `APP_SQLITE_MMAP_MB=${bogus} ⇒ no mmap`);
      closeDb();
    }

    process.env.APP_SQLITE_MMAP_MB = '128';
    initDb(dbPath);
    assert.equal(pragmaNumber('mmap_size'), 128 * 1024 * 1024, 'opt-in value is applied');
    closeDb();

    delete process.env.APP_SQLITE_MMAP_MB;
    initDb(dbPath);
    assert.equal(pragmaNumber('mmap_size'), 0, 'removing the env var turns mmap off again');
  } finally {
    closeDb();
    if (saved === undefined) delete process.env.APP_SQLITE_MMAP_MB;
    else process.env.APP_SQLITE_MMAP_MB = saved;
    await rm(dir, { recursive: true, force: true });
  }
});
