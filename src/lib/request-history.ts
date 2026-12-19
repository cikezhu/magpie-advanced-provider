import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ensurePrivateDirectory, initializePrivateFile, securePrivateFile } from "./private-files.ts";

export const REQUEST_HISTORY_BUCKET_MS = 30 * 60 * 1000;
export const REQUEST_HISTORY_BUCKETS = 30 * 24 * 60 / 30;
export const REQUEST_HISTORY_WINDOW_MS = REQUEST_HISTORY_BUCKETS * REQUEST_HISTORY_BUCKET_MS;

function firstRetainedBucket(at: number) {
  return Math.floor(at / REQUEST_HISTORY_BUCKET_MS) * REQUEST_HISTORY_BUCKET_MS - (REQUEST_HISTORY_BUCKETS - 1) * REQUEST_HISTORY_BUCKET_MS;
}

type SqlStatement = { run(...params: (string | number)[]): unknown; all(...params: (string | number)[]): unknown[] };
type SqlDatabase = Pick<DatabaseSync, "exec" | "close"> & { query?: (sql: string) => SqlStatement; prepare?: (sql: string) => SqlStatement };
type SqlDatabaseConstructor = new (file: string) => SqlDatabase;
let databaseClass: Promise<SqlDatabaseConstructor> | undefined;

async function openDatabase(file: string): Promise<SqlDatabase> {
  databaseClass ??= (async () => {
    if (globalThis.Bun) return (await import("bun:sqlite")).Database as unknown as SqlDatabaseConstructor;
    return (await import("node:sqlite")).DatabaseSync as unknown as SqlDatabaseConstructor;
  })();
  const Database = await databaseClass;
  try {
    const handle = await open(file, "wx", 0o600);
    await handle.close();
    await initializePrivateFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await securePrivateFile(file);
  }
  return new Database(file);
}

function statement(db: SqlDatabase, sql: string): SqlStatement {
  if (db.query) return db.query(sql);
  if (db.prepare) return db.prepare(sql);
  throw new Error("SQLite statements are unavailable");
}

export interface RequestHistoryBucket { at: number; successCount: number; failureCount: number }

/** Private, bounded request-count history, grouped by account and 30-minute UTC buckets. */
export class RequestHistoryStore {
  readonly file: string;
  #database?: Promise<SqlDatabase>;
  constructor(file: string) { this.file = resolve(file); }

  async #db(): Promise<SqlDatabase> {
    if (!this.#database) this.#database = (async () => {
      await ensurePrivateDirectory(dirname(this.file));
      const db = await openDatabase(this.file);
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("CREATE TABLE IF NOT EXISTS request_history (provider_id TEXT NOT NULL, account_id TEXT NOT NULL, bucket_start INTEGER NOT NULL, success_count INTEGER NOT NULL DEFAULT 0 CHECK (success_count >= 0), failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0), PRIMARY KEY (provider_id, account_id, bucket_start)) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS request_history_bucket_idx ON request_history (bucket_start);");
      statement(db, "DELETE FROM request_history WHERE bucket_start < ?").run(firstRetainedBucket(Date.now()));
      return db;
    })().catch((error) => { this.#database = undefined; throw error; });
    return this.#database;
  }

  async record(providerId: string, accountId: string, ok: boolean, at = Date.now()): Promise<void> {
    const bucket = Math.floor(at / REQUEST_HISTORY_BUCKET_MS) * REQUEST_HISTORY_BUCKET_MS;
    const db = await this.#db();
    statement(db, "INSERT INTO request_history (provider_id, account_id, bucket_start, success_count, failure_count) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider_id, account_id, bucket_start) DO UPDATE SET success_count = success_count + excluded.success_count, failure_count = failure_count + excluded.failure_count")
      .run(providerId, accountId, bucket, ok ? 1 : 0, ok ? 0 : 1);
    statement(db, "DELETE FROM request_history WHERE bucket_start < ?").run(firstRetainedBucket(at));
  }

  async read(providerId: string, accountId: string, now = Date.now()): Promise<RequestHistoryBucket[]> {
    const db = await this.#db();
    const firstBucket = firstRetainedBucket(now);
    statement(db, "DELETE FROM request_history WHERE bucket_start < ?").run(firstBucket);
    const currentBucketEnd = Math.floor(now / REQUEST_HISTORY_BUCKET_MS) * REQUEST_HISTORY_BUCKET_MS + REQUEST_HISTORY_BUCKET_MS;
    return statement(db, "SELECT bucket_start AS at, success_count AS successCount, failure_count AS failureCount FROM request_history WHERE provider_id = ? AND account_id = ? AND bucket_start >= ? AND bucket_start < ? ORDER BY bucket_start")
      .all(providerId, accountId, firstBucket, currentBucketEnd).map((row) => {
        const bucket = row as RequestHistoryBucket;
        return { at: bucket.at, successCount: bucket.successCount, failureCount: bucket.failureCount };
      });
  }

  async close(): Promise<void> {
    if (!this.#database) return;
    const pending = this.#database;
    this.#database = undefined;
    try { (await pending).close(); } catch { /* failed lazy initialization owns no open database */ }
  }
}
