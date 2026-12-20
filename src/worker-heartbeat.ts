/** Durable worker heartbeat shared by the worker entrypoint, health endpoint and container healthcheck. */
import { DatabaseSync } from 'node:sqlite';
import { redact } from './health.js';

function schema(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS worker_heartbeat (id INTEGER PRIMARY KEY CHECK(id=1), updated_at REAL NOT NULL, last_ok_at REAL, last_error TEXT)');
}
/** Record one completed cycle. A successful cycle advances both timestamps; a failed one updates only `updated_at` and stores a redacted summary. */
export function writeHeartbeat(path: string, error?: unknown, now: number = Date.now() / 1000): void {
  const db = new DatabaseSync(path);
  try {
    schema(db);
    if (error === undefined) {
      db.prepare(`INSERT INTO worker_heartbeat(id,updated_at,last_ok_at,last_error) VALUES (1,?, ?, NULL)
        ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,last_ok_at=excluded.last_ok_at,last_error=NULL`).run(now, now);
    } else {
      const message = redact(error instanceof Error ? error.message : String(error));
      db.prepare(`INSERT INTO worker_heartbeat(id,updated_at,last_ok_at,last_error) VALUES (1,?, NULL, ?)
        ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,last_error=excluded.last_error`).run(now, message);
    }
  } finally { db.close(); }
}
export type Heartbeat = { updatedAt: number; lastOkAt: number | null; lastError: string | null };
/** Read the heartbeat without creating the table or database file. */
export function readHeartbeat(path: string): Heartbeat | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { open: true, readOnly: true });
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_heartbeat'").get();
    if (!table) return null;
    const row = db.prepare('SELECT updated_at,last_ok_at,last_error FROM worker_heartbeat WHERE id=1').get();
    return row ? { updatedAt: Number(row.updated_at), lastOkAt: row.last_ok_at === null ? null : Number(row.last_ok_at), lastError: row.last_error === null ? null : String(row.last_error) } : null;
  } catch { return null; } finally { try { db?.close(); } catch { /* already closed */ } }
}
/** Staleness is defined only once a worker heartbeat exists, so dashboard-only deployments remain healthy. */
export function heartbeatStale(path: string, now: number, intervalSeconds: number): boolean {
  const row = readHeartbeat(path);
  return row !== null && now - row.updatedAt > intervalSeconds * 3;
}
