/** Single-admin dashboard authentication: scrypt password hash, hashed server-side sessions, per-session CSRF token and persisted login throttling.
 *  There is no default password; the admin password must be supplied explicitly at setup. Clocks are injected (`now` in seconds). */
import { randomBytes, scrypt as scryptCallback, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { transaction } from './announce.js';

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, length: number, options: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;
export class AuthError extends Error {}
export const SESSION_SECONDS = 8 * 3600;
export const THROTTLE = { maxFailures: 5, windowSeconds: 900, lockSeconds: 900, globalMaxFailures: 20 };
const COST = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function schema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS admin_account (id INTEGER PRIMARY KEY CHECK(id=1), password_hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS admin_sessions (token_hash TEXT PRIMARY KEY, csrf TEXT NOT NULL, expires_at REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS login_throttle (key TEXT PRIMARY KEY, failures INTEGER NOT NULL, window_start REAL NOT NULL, locked_until REAL NOT NULL DEFAULT 0);`);
}
const open = (path: string) => { const db = new DatabaseSync(path); db.exec('PRAGMA busy_timeout=5000'); schema(db); return db; };
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const equal = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export function validatePassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256) throw new AuthError('Password must be 12–256 characters');
  return password;
}
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16), key = await scrypt(password, salt, 64, COST);
  return `scrypt$${COST.N}$${COST.r}$${COST.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !key || [n, r, p].some(v => !/^[0-9]{1,7}$/.test(v ?? ''))) return false;
  const expected = Buffer.from(key, 'base64');
  try {
    const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: COST.maxmem });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch { return false; }
}
let dummy: Promise<string> | undefined;

/** Create the one admin account. Refuses to overwrite unless `replace` is explicit; replacing rotates the password and ends every session. */
export async function setupAdmin(path: string, password: unknown, options: { replace?: boolean } = {}): Promise<void> {
  const hash = await hashPassword(validatePassword(password)), db = open(path);
  try { transaction(db, () => {
    const exists = db.prepare('SELECT 1 FROM admin_account').get();
    if (exists && !options.replace) throw new AuthError('Admin account already exists');
    db.prepare('INSERT INTO admin_account(id,password_hash) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET password_hash=excluded.password_hash').run(hash);
    if (exists) db.exec('DELETE FROM admin_sessions; DELETE FROM login_throttle');
  }); } finally { db.close(); }
}
export function hasAdmin(path: string): boolean { const db = open(path); try { return !!db.prepare('SELECT 1 FROM admin_account').get(); } finally { db.close(); } }

type Throttle = { failures: number; windowStart: number; lockedUntil: number };
function throttleRow(db: DatabaseSync, key: string, now: number): Throttle {
  const row = db.prepare('SELECT failures,window_start,locked_until FROM login_throttle WHERE key=?').get(key);
  if (!row || now - Number(row.window_start) >= THROTTLE.windowSeconds) return { failures: 0, windowStart: now, lockedUntil: row && Number(row.locked_until) > now ? Number(row.locked_until) : 0 };
  return { failures: Number(row.failures), windowStart: Number(row.window_start), lockedUntil: Number(row.locked_until) };
}
function save(db: DatabaseSync, key: string, t: Throttle) {
  db.prepare('INSERT INTO login_throttle(key,failures,window_start,locked_until) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET failures=excluded.failures,window_start=excluded.window_start,locked_until=excluded.locked_until').run(key, t.failures, t.windowStart, t.lockedUntil);
}
export type LoginResult = { ok: true; token: string; csrf: string; expiresAt: number } | { ok: false; reason: 'invalid' | 'throttled'; retryAfter?: number };

/** Verify the password and issue a session. Both the client key and the account are throttled; the hash is always computed so timing does not reveal state. */
export async function login(path: string, password: unknown, clientKey: string, now: number): Promise<LoginResult> {
  const keys = [`ip:${clientKey.slice(0, 64)}`, 'account'], db = open(path);
  try {
    const locked = keys.map(k => throttleRow(db, k, now).lockedUntil).filter(u => u > now);
    if (locked.length) return { ok: false, reason: 'throttled', retryAfter: Math.ceil(Math.max(...locked) - now) };
    const row = db.prepare('SELECT password_hash FROM admin_account WHERE id=1').get();
    dummy ??= hashPassword('dummy-password-for-timing');
    const text = typeof password === 'string' && password.length <= 256 ? password : '';
    const good = await verifyPassword(text, row ? String(row.password_hash) : await dummy) && !!row && text !== '';
    return transaction(db, (): LoginResult => {
      if (!good) {
        for (const key of keys) {
          const t = throttleRow(db, key, now); t.failures++;
          if (t.failures >= (key === 'account' ? THROTTLE.globalMaxFailures : THROTTLE.maxFailures)) t.lockedUntil = now + THROTTLE.lockSeconds;
          save(db, key, t);
        }
        return { ok: false, reason: 'invalid' };
      }
      db.prepare('DELETE FROM login_throttle WHERE key=?').run(keys[0]!);
      db.prepare('DELETE FROM admin_sessions WHERE expires_at<=?').run(now);
      const token = randomBytes(32).toString('base64url'), csrf = randomBytes(32).toString('base64url'), expiresAt = now + SESSION_SECONDS;
      db.prepare('INSERT INTO admin_sessions(token_hash,csrf,expires_at) VALUES (?,?,?)').run(sha(token), csrf, expiresAt);
      return { ok: true, token, csrf, expiresAt };
    });
  } finally { db.close(); }
}
export function session(path: string, token: string | undefined, now: number): { csrf: string } | null {
  if (!token || token.length > 128) return null;
  const db = open(path);
  try {
    const row = db.prepare('SELECT csrf,expires_at FROM admin_sessions WHERE token_hash=?').get(sha(token));
    if (!row) return null;
    if (Number(row.expires_at) <= now) { db.prepare('DELETE FROM admin_sessions WHERE token_hash=?').run(sha(token)); return null; }
    return { csrf: String(row.csrf) };
  } finally { db.close(); }
}
export function logout(path: string, token: string | undefined): void {
  if (!token) return;
  const db = open(path);
  try { db.prepare('DELETE FROM admin_sessions WHERE token_hash=?').run(sha(token)); } finally { db.close(); }
}
export function csrfValid(expected: string, supplied: unknown): boolean { return typeof supplied === 'string' && supplied.length > 0 && supplied.length <= 128 && equal(expected, supplied); }
