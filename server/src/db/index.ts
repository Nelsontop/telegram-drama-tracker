import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { nowIso } from '../lib/util.ts';

const migrationsDir = path.join(import.meta.dirname, 'migrations');

let dbHandle: DatabaseSync | null = null;

/**
 * Prepared statements are bound to one connection, so the cache must be tied to
 * `dbHandle` and dropped whenever it is replaced (`initDb` / `closeDb`).
 *
 * Map iteration order is insertion order, which is exactly what an LRU needs:
 * a hit re-inserts the key so it becomes the newest entry again, and eviction
 * takes `keys().next()`, i.e. the least recently used key.
 */
const stmtCache = new Map<string, StatementSync>();
let stmtHits = 0;
let stmtMisses = 0;

/**
 * 256 distinct statements is far above what this codebase uses at steady state
 * (≈90 static SQL texts in `server/src`), so in practice every steady-state
 * query stays cached. The cap only exists to bound the damage from dynamically
 * built SQL (IN-lists, optional clause builders) that would otherwise grow the
 * Map without limit for the lifetime of the process.
 */
const STMT_CACHE_LIMIT = 256;

/** SQLite default `cache_size` is -2000 (2 MB); see `tunePragmas` for our floor. */
const CACHE_SIZE_FLOOR_KB = 16 * 1024;
const CACHE_SIZE_CAP_KB = 64 * 1024;

/**
 * Checkpoint the WAL every 1000 pages (4 MB at the 4 KiB page size in use).
 * The previous value was the SQLite default of 1000 as well — setting it
 * explicitly pins the bound instead of inheriting whatever a future connection
 * default or `PRAGMA` from another process says: a busy scan cycle writes
 * thousands of rows, and with a larger bound the WAL (and the recovery replay
 * on every open) grows with it.
 */
const WAL_AUTOCHECKPOINT_PAGES = 1000;

/**
 * Row budget for `ANALYZE` / `PRAGMA optimize`. Bounding it keeps the one
 * `optimize` we run after migrations in the tens of milliseconds on the 58k-row
 * `candidates` table instead of a full statistics build on every start.
 */
const ANALYSIS_LIMIT_ROWS = 1000;

/**
 * Opens (and migrates) the business database. SQLite lives on a local
 * filesystem only: WAL is not safe on SMB/NFS (plan §7).
 */
export function initDb(dbPath: string): DatabaseSync {
  if (dbHandle) throw new Error('database already initialized');
  // A previous handle may have been closed without going through `closeDb`
  // (e.g. an aborted test); statements always belong to one connection.
  clearStatementCache();
  const db = new DatabaseSync(dbPath);
  tunePragmas(db, dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const appliedMigrations = applyMigrations(db);
  // Only after a schema/index change: the planner needs `sqlite_stat1` rows for
  // the new indexes, and `analysis_limit` bounds the sampling. It is *not* run
  // on every open — measured 0.9-1.2 s on the 58k-row file on this disk, versus
  // a steady-state open of ~50 ms, and nothing can have gone stale since the
  // previous start wrote those rows.
  if (appliedMigrations > 0) db.exec('PRAGMA optimize');
  dbHandle = db;
  return db;
}

/**
 * Connection-level settings, applied before any statement runs.
 *
 * Every value here is justified by a measurement on the real 51 MB database
 * (58 217 `candidates` rows, 29 390 `events` rows) on the slow data disk this
 * service runs on — see `server/src/db/migrations/033_perf_indexes.sql` and the
 * perf report for the numbers.
 */
function tunePragmas(db: DatabaseSync, dbPath: string): void {
  // WAL is the concurrency baseline (readers never block the writer).
  db.exec('PRAGMA journal_mode = WAL');
  // Deleting a drama must cascade; without this the child rows would survive.
  db.exec('PRAGMA foreign_keys = ON');
  // A scan cycle and the API share one connection, but `wal_checkpoint` and
  // backups can still hold a write lock for a moment.
  db.exec('PRAGMA busy_timeout = 5000');

  // `cache_size` is in KiB when negative. The database is 51 MB while the
  // SQLite default cache is 2 MB, i.e. 96 % of page lookups had to re-enter the
  // kernel after the first pass. Size the page cache to the file (plus WAL,
  // plus 25 % headroom for the index pages a scan cycle touches), clamped to
  // [16 MiB, 64 MiB]: below 16 MiB a fresh database would thrash once it grows,
  // above 64 MiB the extra pages are cold data that only pushes the OS page
  // cache out. In-memory databases (`:memory:`) have no file to stat and keep
  // the floor, which is harmless — their pages never hit the disk anyway.
  const cacheKb = Math.min(
    CACHE_SIZE_CAP_KB,
    Math.max(CACHE_SIZE_FLOOR_KB, Math.ceil(fileBytesWithWal(dbPath) / 1024 * 1.25)),
  );
  db.exec(`PRAGMA cache_size = -${cacheKb}`);

  // mmap is OFF by default; `APP_SQLITE_MMAP_MB` opts in (see below).
  //
  // A 256 MB `mmap_size` used to be set here on the theory that page reads turn
  // into pointer dereferences. Measured on this machine it is the opposite, by
  // two orders of magnitude — same data, cold page cache, 51 MB file:
  //
  //   app_settings (48 rows)              8 ms  → 4800 ms
  //   events ORDER BY id DESC LIMIT 100  101 ms → 9366 ms
  //
  // Root cause: mmap bypasses SQLite's buffered `pread`, which reads ahead, and
  // replaces it with 4 KiB page faults. The filesystem here is btrfs (CoW), so
  // every fault also walks the extent tree, and cold reads on this disk run at
  // ~0.8 MB/s. That trades sequential read-ahead for a much higher per-page
  // cost — a pure loss in exactly the case WAL + OS page cache is good at: a
  // working set the kernel already keeps resident.
  //
  // No filesystem sniffing on purpose: btrfs/CoW is this box's situation, and an
  // auto-detect would misfire on hosts where mmap does pay (warm NVMe, no CoW).
  // Deployments that want it set `APP_SQLITE_MMAP_MB=<n>`; unset or `0` leaves
  // SQLite's default (no mmap).
  const mmapBytes = mmapBytesFromEnv();
  if (mmapBytes > 0) db.exec(`PRAGMA mmap_size = ${mmapBytes}`);

  // Sorting/grouping scratch files: the temporary directory here is the same
  // slow spinning disk, so an ORDER BY spill costs milliseconds per row batch.
  db.exec('PRAGMA temp_store = MEMORY');

  // WAL + NORMAL: a commit is durable against a process crash (the WAL frame is
  // written before COMMIT returns) but not against OS/power loss, which can
  // drop the last transactions. What FULL costs is one fsync *per commit*, so
  // the penalty depends on the number of commits, not on the number of rows.
  // Measured on this disk (2000 event rows, warm):
  //
  //   2000 rows in ONE transaction   NORMAL 11.4-12.8 ms   FULL 16.6-18.1 ms
  //   2000 rows in 2000 transactions NORMAL 566 ms         FULL 8910 ms
  //
  // So a batch transaction stays in the tens of milliseconds either way — FULL
  // would be affordable there — while the per-statement write paths become
  // seconds (15.7x). This codebase has both shapes (scan batches and single-row
  // status updates), and what NORMAL can lose is re-derivable: candidates are
  // re-scanned, tasks retried, events are logs. Integrity is identical in both
  // modes — NORMAL never corrupts the database, it only forgets.
  db.exec('PRAGMA synchronous = NORMAL');

  // Bound the WAL without checkpointing on every commit (see the constant).
  db.exec(`PRAGMA wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES}`);

  // Cap the sampling of the `PRAGMA optimize` run at the end of `initDb`.
  db.exec(`PRAGMA analysis_limit = ${ANALYSIS_LIMIT_ROWS}`);
}

/**
 * `APP_SQLITE_MMAP_MB` → bytes, or 0 for "do not enable mmap".
 *
 * Opt-in rather than automatic: the measurement in `tunePragmas` shows mmap is a
 * 600x regression on this CoW + slow-disk host, while it does pay off on warm
 * NVMe. Unset, empty, non-numeric, negative and `0` all mean "leave SQLite's
 * default", so a typo can only fail to speed things up — never fall back into
 * the slow path silently expecting a value it did not get.
 */
function mmapBytesFromEnv(): number {
  const raw = process.env.APP_SQLITE_MMAP_MB;
  if (raw === undefined) return 0;
  const mb = Number(raw.trim());
  if (!Number.isFinite(mb) || mb <= 0) return 0;
  return Math.floor(mb) * 1024 * 1024;
}

/**
 * Database size on disk including the WAL, or 0 for databases without a file.
 *
 * The WAL matters: right after a busy scan cycle it can hold several MB that
 * the next page reads will need, and sizing the cache from the main file alone
 * would under-count exactly the pages that are hot.
 */
function fileBytesWithWal(dbPath: string): number {
  if (dbPath === '' || dbPath === ':memory:' || dbPath.includes('mode=memory')) return 0;
  let bytes = 0;
  for (const candidate of [dbPath, `${dbPath}-wal`]) {
    try {
      bytes += statSync(candidate).size;
    } catch {
      // A missing WAL just means everything is checkpointed.
    }
  }
  return bytes;
}

/** Returns how many migrations this call applied (0 for an up-to-date file). */
function applyMigrations(db: DatabaseSync): number {
  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as { version: string }[]).map(
      (row) => row.version,
    ),
  );
  const files = readdirSync(migrationsDir)
    .filter((name) => /^\d+.*\.sql$/.test(name))
    .sort();
  let count = 0;
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(path.join(migrationsDir, file), 'utf8');
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        file,
        nowIso(),
      );
      db.exec('COMMIT');
      count += 1;
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${file} failed: ${(error as Error).message}`, { cause: error });
    }
  }
  return count;
}

export function getDb(): DatabaseSync {
  if (!dbHandle) throw new Error('database not initialized; call initDb() first');
  return dbHandle;
}

export function isDbInitialized(): boolean {
  return dbHandle !== null;
}

/**
 * The prepared statement for `sql`, reused across calls.
 *
 * Preparing the same SQL twice measured 0.0407 ms vs 0.0040 ms for a cached
 * statement on this box (5000 samples), i.e. 10x the cost of executing it; the
 * whole point of this module is that callers never pay `sqlite3_prepare` on a
 * repeat query. `node:sqlite`'s `StatementSync` exposes no `finalize()` (Node
 * 24/25 API surface: only `all/get/iterate/run/columns/…`), so an evicted
 * statement is released by dropping the last reference: the native handle is
 * finalized when V8 collects the wrapper. Nothing else can be done from user
 * land without a dependency, and the 256-entry cap keeps that garbage bounded;
 * `DatabaseSync.close()` finalizes whatever is still alive.
 */
function preparedStatement(sql: string): StatementSync {
  const cached = stmtCache.get(sql);
  if (cached !== undefined) {
    stmtHits += 1;
    // Re-insert to move the entry to the newest end of the Map (LRU order).
    stmtCache.delete(sql);
    stmtCache.set(sql, cached);
    return cached;
  }
  stmtMisses += 1;
  const db = getDb();
  const stmt = db.prepare(sql);
  if (stmtCache.size >= STMT_CACHE_LIMIT) {
    const oldest = stmtCache.keys().next();
    if (!oldest.done) stmtCache.delete(oldest.value);
  }
  stmtCache.set(sql, stmt);
  return stmt;
}

function clearStatementCache(): void {
  stmtCache.clear();
  stmtHits = 0;
  stmtMisses = 0;
}

export interface DbStatementStats {
  /** Calls served by a cached statement since the database was opened. */
  hits: number;
  /** Calls that had to run `sqlite3_prepare` (plus the one that did). */
  misses: number;
  /** Statements currently cached (never above `STMT_CACHE_LIMIT`). */
  size: number;
}

/** Prepared-statement cache counters, for tests and the diagnostics endpoint. */
export function dbStats(): DbStatementStats {
  return { hits: stmtHits, misses: stmtMisses, size: stmtCache.size };
}

/**
 * Closes the connection. Safe to call twice, and safe after a failed `initDb`:
 * the handle is dropped first, so a second call is a no-op and a `close()` that
 * throws cannot leave a half-open handle registered.
 *
 * The cache is cleared before the connection goes away — every cached statement
 * belongs to that connection and would otherwise throw "database is closed" on
 * the next use instead of re-preparing on the next one.
 */
export function closeDb(): void {
  const db = dbHandle;
  dbHandle = null;
  clearStatementCache();
  if (!db) return;
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    /* best effort */
  }
  db.close();
}

export function schemaVersion(db: DatabaseSync = getDb()): string | null {
  const row = db
    .prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')
    .get() as { version: string } | undefined;
  return row?.version ?? null;
}

/** Test helper: a typed query convenience without leaking `any` everywhere. */
export function all<T>(sql: string, ...params: (string | number | null)[]): T[] {
  return preparedStatement(sql).all(...params) as T[];
}

export function get<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
  return preparedStatement(sql).get(...params) as T | undefined;
}

export function run(
  sql: string,
  ...params: (string | number | null)[]
): { changes: number; lastInsertRowid: number } {
  const result = preparedStatement(sql).run(...params);
  return {
    changes: Number(result.changes),
    lastInsertRowid: Number(result.lastInsertRowid),
  };
}

export function transaction<T>(fn: () => T): T {
  const db = getDb();
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
