import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { nowIso } from '../lib/util.ts';

const migrationsDir = path.join(import.meta.dirname, 'migrations');

let dbHandle: DatabaseSync | null = null;

/**
 * Opens (and migrates) the business database. SQLite lives on a local
 * filesystem only: WAL is not safe on SMB/NFS (plan §7).
 */
export function initDb(dbPath: string): DatabaseSync {
  if (dbHandle) throw new Error('database already initialized');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  applyMigrations(db);
  dbHandle = db;
  return db;
}

function applyMigrations(db: DatabaseSync): void {
  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as { version: string }[]).map(
      (row) => row.version,
    ),
  );
  const files = readdirSync(migrationsDir)
    .filter((name) => /^\d+.*\.sql$/.test(name))
    .sort();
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
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${file} failed: ${(error as Error).message}`, { cause: error });
    }
  }
}

export function getDb(): DatabaseSync {
  if (!dbHandle) throw new Error('database not initialized; call initDb() first');
  return dbHandle;
}

export function isDbInitialized(): boolean {
  return dbHandle !== null;
}

export function closeDb(): void {
  if (!dbHandle) return;
  try {
    dbHandle.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    /* best effort */
  }
  dbHandle.close();
  dbHandle = null;
}

export function schemaVersion(db: DatabaseSync = getDb()): string | null {
  const row = db
    .prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')
    .get() as { version: string } | undefined;
  return row?.version ?? null;
}

/** Test helper: a typed query convenience without leaking `any` everywhere. */
export function all<T>(sql: string, ...params: (string | number | null)[]): T[] {
  return getDb().prepare(sql).all(...params) as T[];
}

export function get<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
  return getDb().prepare(sql).get(...params) as T | undefined;
}

export function run(
  sql: string,
  ...params: (string | number | null)[]
): { changes: number; lastInsertRowid: number } {
  const result = getDb().prepare(sql).run(...params);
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
