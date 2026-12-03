/** Operational health: error classification, bounded backoff, grouped persisted alerts with recovery, per-source isolation and a database health probe.
 *  Pure of network and clocks: callers inject `now`, `sleep` and `rng`; alert text is returned for the caller to deliver to a private admin channel. */
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { transaction } from './announce.js';

export type ErrorClass = 'transient' | 'rate_limit' | 'auth' | 'permission' | 'destination' | 'database' | 'unknown';
export class ProviderError extends Error {
  constructor(message: string, readonly kind?: ErrorClass, readonly status?: number, readonly retryAfterSeconds?: number) { super(message); }
}
const persistent: ErrorClass[] = ['auth', 'permission', 'destination', 'database'];
const retryable: ErrorClass[] = ['transient', 'rate_limit'];

export function classify(error: unknown): { kind: ErrorClass; retryAfterSeconds?: number } {
  if (error instanceof ProviderError) {
    const retryAfterSeconds = error.retryAfterSeconds;
    const kind = error.kind ?? (error.status === 401 ? 'auth' : error.status === 403 ? 'permission' : error.status === 404 ? 'destination' : error.status === 429 ? 'rate_limit'
      : error.status !== undefined && error.status >= 500 ? 'transient' : 'unknown');
    return retryAfterSeconds === undefined ? { kind } : { kind, retryAfterSeconds };
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND)$/.test(code)) return { kind: 'transient' };
  if (typeof code === 'string' && /^ERR_SQLITE/.test(code)) return { kind: 'database' };
  return { kind: 'unknown' };
}

export type Backoff = { baseSeconds?: number; maxSeconds?: number };
/** Rate-limit guidance wins when supplied (never shorter than asked); otherwise capped exponential delay with up to 20% jitter. */
export function retryDelaySeconds(attempt: number, kind: { retryAfterSeconds?: number }, backoff: Backoff = {}, rng: () => number = Math.random): number {
  const { baseSeconds = 30, maxSeconds = 3600 } = backoff;
  if (typeof kind.retryAfterSeconds === 'number' && Number.isFinite(kind.retryAfterSeconds) && kind.retryAfterSeconds >= 0) return Math.min(Math.max(kind.retryAfterSeconds, 1), 86400);
  const exponential = Math.min(baseSeconds * 2 ** Math.max(0, attempt - 1), maxSeconds);
  return Math.min(maxSeconds, exponential * (1 + 0.2 * Math.min(Math.max(rng(), 0), 1)));
}
/** Retry only transient and rate-limit failures a bounded number of times; everything else fails immediately. */
export async function withRetry<T>(work: () => Promise<T> | T, options: { maxAttempts?: number; backoff?: Backoff; sleep: (seconds: number) => Promise<void>; rng?: () => number }): Promise<T> {
  const max = options.maxAttempts ?? 3;
  for (let attempt = 1; ; attempt++) {
    try { return await work(); } catch (error) {
      const kind = classify(error);
      if (attempt >= max || !retryable.includes(kind.kind)) throw error;
      await options.sleep(retryDelaySeconds(attempt, kind, options.backoff, options.rng));
    }
  }
}

const patterns = [/\bauthorization\b["']?\s*[=:]\s*(?:[A-Za-z]+\s+)?[^\s"',;]+/gi, /[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}/g, /\bBearer\s+\S+/gi, /\b(?:x-api-key|api[_-]?key|token|secret|password|authorization)\b["']?\s*[=:]\s*["']?[^\s"',;]+/gi];
/** Remove credential-like values without bounding the length. */
export function scrub(text: string): string {
  let out = String(text);
  for (const pattern of patterns) out = out.replace(pattern, '[redacted]');
  return out;
}
export function redact(text: string): string { return scrub(text).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300); }

function schema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS health_alerts (source_key TEXT NOT NULL, class TEXT NOT NULL, first_at REAL NOT NULL, last_at REAL NOT NULL,
    failures INTEGER NOT NULL, notified_at REAL, notified_failures INTEGER NOT NULL DEFAULT 0, last_message TEXT NOT NULL, open INTEGER NOT NULL CHECK(open IN (0,1)),
    PRIMARY KEY(source_key,class));`);
}
export type AlertOptions = { threshold?: number; cooldownSeconds?: number };
export type Notification = { sourceKey: string; kind: 'alert' | 'recovery'; content: string; allowedMentions: { parse: [] } };
const note = (sourceKey: string, kind: Notification['kind'], content: string): Notification => ({ sourceKey, kind, content, allowedMentions: { parse: [] } });
const safeKey = (key: string) => redact(key).slice(0, 100);

/** Record one failure. Persistent classes alert at once; transient ones after `threshold` consecutive failures. Repeats are grouped within the cooldown. */
export function recordFailure(path: string, sourceKey: string, error: unknown, now: number, options: AlertOptions = {}): Notification | null {
  const { threshold = 3, cooldownSeconds = 3600 } = options, { kind } = classify(error), key = safeKey(sourceKey);
  const message = redact(error instanceof Error ? error.message : 'unknown error'), db = new DatabaseSync(path);
  try {
    schema(db);
    return transaction(db, () => {
      const row = db.prepare('SELECT failures,notified_at,notified_failures,open FROM health_alerts WHERE source_key=? AND class=?').get(key, kind);
      const fresh = !row || row.open === 0, failures = fresh ? 1 : Number(row!.failures) + 1;
      const notifiedAt = fresh ? null : (row!.notified_at as number | null), notifiedFailures = fresh ? 0 : Number(row!.notified_failures);
      const alertable = persistent.includes(kind) || failures >= threshold;
      const send = alertable && (notifiedAt === null || now - notifiedAt >= cooldownSeconds);
      db.prepare(`INSERT INTO health_alerts(source_key,class,first_at,last_at,failures,notified_at,notified_failures,last_message,open) VALUES (?,?,?,?,?,?,?,?,1)
        ON CONFLICT(source_key,class) DO UPDATE SET first_at=CASE WHEN open=0 THEN excluded.first_at ELSE first_at END, last_at=excluded.last_at, failures=excluded.failures,
        notified_at=excluded.notified_at, notified_failures=excluded.notified_failures, last_message=excluded.last_message, open=1`)
        .run(key, kind, now, now, failures, send ? now : notifiedAt, send ? failures : notifiedFailures, message);
      if (!send) return null;
      const since = failures - notifiedFailures;
      return note(key, 'alert', `Alert: ${key} ${kind} failure — ${message}${notifiedAt === null ? '' : ` (${since} more failure(s) since the last alert)`}${persistent.includes(kind) ? ' Action needed.' : ''}`);
    });
  } finally { db.close(); }
}
/** A success closes every open alert for the source; recovery is announced only for alerts that were actually sent. */
export function recordSuccess(path: string, sourceKey: string): Notification[] {
  const key = safeKey(sourceKey), db = new DatabaseSync(path);
  try {
    schema(db);
    return transaction(db, () => {
      const rows = db.prepare('SELECT class,notified_at FROM health_alerts WHERE source_key=? AND open=1 ORDER BY class').all(key);
      db.prepare('UPDATE health_alerts SET open=0 WHERE source_key=? AND open=1').run(key);
      return rows.filter(row => row.notified_at !== null).map(row => note(key, 'recovery', `Recovered: ${key} ${String(row.class)} problem is resolved.`));
    });
  } finally { db.close(); }
}
export type OpenAlert = { sourceKey: string; kind: ErrorClass; failures: number; since: number; message: string };
export function openAlerts(path: string): OpenAlert[] {
  const db = new DatabaseSync(path);
  try {
    schema(db);
    return db.prepare('SELECT source_key,class,failures,first_at,last_message FROM health_alerts WHERE open=1 ORDER BY source_key,class').all()
      .map(r => ({ sourceKey: String(r.source_key), kind: String(r.class) as ErrorClass, failures: Number(r.failures), since: Number(r.first_at), message: String(r.last_message) }));
  } finally { db.close(); }
}

/** Run one unit of work per source; a failing source never stops the others. Returns notifications to deliver to the admin channel. */
export async function runSources<T>(path: string, keys: string[], work: (key: string) => Promise<T> | T, now: () => number, options: AlertOptions = {}): Promise<{ notifications: Notification[]; results: Map<string, T> }> {
  const notifications: Notification[] = [], results = new Map<string, T>();
  for (const key of keys) {
    try { results.set(key, await work(key)); notifications.push(...recordSuccess(path, key)); }
    catch (error) { const n = recordFailure(path, key, error, now(), options); if (n) notifications.push(n); }
  }
  return { notifications, results };
}

/** Health probe: the database must open, pass a quick check and accept a (rolled back) write transaction. Never leaks paths or errors. */
export function healthCheck(path: string): { ok: boolean; reason?: string } {
  let db: DatabaseSync | undefined;
  try {
    if (!existsSync(path)) return { ok: false, reason: 'database unavailable' };
    db = new DatabaseSync(path);
    db.exec('PRAGMA busy_timeout=2000');
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') return { ok: false, reason: 'database integrity check failed' };
    db.exec('BEGIN IMMEDIATE; ROLLBACK');
    return { ok: true };
  } catch { return { ok: false, reason: 'database unavailable' }; } finally { try { db?.close(); } catch { /* already closed */ } }
}
