import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { SESSION_SECONDS, THROTTLE, hasAdmin, hashPassword, login, setupAdmin, verifyPassword } from '../dist/dashboard-auth.js';
import { createDashboard, isPrivateHost, listen, resolveBind } from '../dist/dashboard-server.js';
import { addSource, getSource } from '../dist/sources.js';

const dirs = [], servers = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'mock-dash-')); dirs.push(d); return join(d, 'state.db'); };
afterEach(async () => { for (const s of servers.splice(0)) await new Promise(r => s.close(r)); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const PASSWORD = 'correct horse battery staple';
const release = id => ({ id: String(id), draft: false, prerelease: false, published_at: '2026-12-01T00:00:00Z', tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: 'x' });
const gh = () => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases: [release(1)], next: null }] });

async function start(options = {}) {
  const db = temp(), clock = { t: 1_000_000 }, logs = [];
  await setupAdmin(db, PASSWORD);
  addSource(db, { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: '123', filters: { includePrereleases: false } }, gh);
  const server = createDashboard(db, { now: () => clock.t, log: line => logs.push(line), ...options });
  servers.push(server);
  const { port } = await listen(server, { port: 0 });
  const call = async (path, { method = 'GET', body, cookie, csrf, headers = {} } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
  };
  const signIn = async () => { const r = await call('/api/login', { method: 'POST', body: { password: PASSWORD } }); assert.equal(r.status, 200); return { cookie: r.headers.get('set-cookie').split(';')[0], csrf: r.json.csrfToken, response: r }; };
  return { db, clock, logs, call, signIn };
}

test('there is no default password and setup is explicit, validated and one-time', async () => {
  const db = temp();
  assert.equal(hasAdmin(db), false);
  assert.deepEqual(await login(db, 'admin', 'c', 1), { ok: false, reason: 'invalid' });
  assert.deepEqual(await login(db, '', 'c', 1), { ok: false, reason: 'invalid' });
  for (const bad of ['short', undefined, 'x'.repeat(257), 12345678901234]) await assert.rejects(setupAdmin(db, bad), /Password must be/);
  assert.equal(hasAdmin(db), false);
  await setupAdmin(db, PASSWORD);
  assert.equal(hasAdmin(db), true);
  await assert.rejects(setupAdmin(db, 'another long password'), /already exists/);
  assert.equal((await login(db, PASSWORD, 'c', 2)).ok, true);
});

test('passwords are salted and slow-hashed and verify only the right value', async () => {
  const a = await hashPassword(PASSWORD), b = await hashPassword(PASSWORD);
  assert.notEqual(a, b);
  assert.match(a, /^scrypt\$16384\$8\$1\$/);
  assert.doesNotMatch(a, /correct horse/);
  assert.equal(await verifyPassword(PASSWORD, a), true);
  assert.equal(await verifyPassword(`${PASSWORD}x`, a), false);
  for (const junk of ['', 'plain', 'scrypt$1$1$1$a$b', 'scrypt$x$8$1$AA==$AA==', 'bcrypt$1$2$3$a$b', 'scrypt$999999999$8$1$AA==$AA==']) assert.equal(await verifyPassword(PASSWORD, junk), false);
  const db = temp(); await setupAdmin(db, PASSWORD);
  const handle = new DatabaseSync(db);
  try { assert.doesNotMatch(String(handle.prepare('SELECT password_hash FROM admin_account').get().password_hash), /correct horse/); } finally { handle.close(); }
});

test('unauthenticated requests cannot read or mutate anything', async () => {
  const { call, db } = await start();
  for (const [path, method, body] of [['/api/sources', 'GET'], ['/api/session', 'GET'], ['/api/logout', 'POST', {}], ['/api/sources/pause', 'POST', { provider: 'github', source: 'owner/repo' }], ['/api/unknown', 'GET']]) {
    const r = await call(path, { method, body });
    assert.equal(r.status, 401, `${method} ${path}`);
    assert.deepEqual(r.json, { error: 'Authentication required' });
  }
  assert.equal((await call('/api/sources', { cookie: 'mcpr_session=forged' })).status, 401);
  assert.equal(getSource(db, { provider: 'github', source: 'owner/repo' }).enabled, true);
});

test('login sets an HttpOnly SameSite cookie, Secure only when configured, and wrong passwords get one generic answer', async () => {
  const plain = await start(), good = await plain.signIn();
  const cookie = good.response.headers.get('set-cookie');
  assert.match(cookie, /^mcpr_session=[A-Za-z0-9_-]{40,}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=28800$/);
  assert.equal(good.response.headers.get('cache-control'), 'no-store');
  assert.equal(good.response.headers.get('x-frame-options'), 'DENY');
  const wrong = await plain.call('/api/login', { method: 'POST', body: { password: 'nope nope nope nope' } });
  assert.equal(wrong.status, 401); assert.deepEqual(wrong.json, { error: 'Invalid credentials' });
  assert.equal(wrong.headers.get('set-cookie'), null);
  const proxied = await start({ secureCookies: true });
  assert.match((await proxied.signIn()).response.headers.get('set-cookie'), /; Secure$/);
  const bad = await plain.call('/api/login', { method: 'POST', body: { password: { $ne: 1 } } });
  assert.equal(bad.status, 401);
});

test('an authenticated session reads data; mutations need a valid CSRF token and JSON', async () => {
  const { call, signIn, db } = await start(), { cookie, csrf } = await signIn();
  assert.deepEqual((await call('/api/session', { cookie })).json, { authenticated: true, csrfToken: csrf });
  const sources = await call('/api/sources', { cookie });
  assert.equal(sources.status, 200); assert.equal(sources.json.sources[0].source, 'owner/repo');
  assert.doesNotMatch(JSON.stringify(sources.json), /password|token|secret/i);
  const ref = { provider: 'github', source: 'owner/repo' };
  for (const headers of [{}, { csrf: 'wrong' }, { csrf: `${csrf}x` }, { csrf: '' }]) {
    const r = await call('/api/sources/pause', { method: 'POST', body: ref, cookie, ...headers });
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  assert.equal((await call('/api/logout', { method: 'POST', body: {}, cookie })).status, 403);
  assert.equal(getSource(db, { provider: 'github', source: 'owner/repo' }).enabled, true);
  assert.equal((await call('/api/sources/pause', { method: 'POST', body: ref, cookie, csrf, headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await call('/api/sources/pause', { method: 'POST', body: '{bad', cookie, csrf })).status, 400);
  assert.equal((await call('/api/sources/pause', { method: 'POST', body: 'x'.repeat(9000), cookie, csrf })).status, 413);
  assert.equal((await call('/api/sources/pause', { method: 'POST', body: ref, cookie, csrf })).status, 200);
  assert.equal(getSource(db, { provider: 'github', source: 'owner/repo' }).enabled, false);
  const again = await call('/api/sources/pause', { method: 'POST', body: ref, cookie, csrf });
  assert.equal(again.status, 400); assert.match(again.json.error, /already paused/);
});

test('logout and expiry end the session; tokens are stored only as hashes', async () => {
  const { call, signIn, clock, db } = await start(), { cookie, csrf } = await signIn();
  const handle = new DatabaseSync(db);
  try { assert.doesNotMatch(JSON.stringify(handle.prepare('SELECT * FROM admin_sessions').all()), new RegExp(cookie.split('=')[1])); } finally { handle.close(); }
  const out = await call('/api/logout', { method: 'POST', body: {}, cookie, csrf });
  assert.equal(out.status, 200); assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await call('/api/sources', { cookie })).status, 401);
  const second = await signIn();
  clock.t += SESSION_SECONDS - 1;
  assert.equal((await call('/api/sources', { cookie: second.cookie })).status, 200);
  clock.t += 2;
  assert.equal((await call('/api/sources', { cookie: second.cookie })).status, 401);
});

test('repeated wrong passwords lock out login, even with the right password, until the lock expires', async () => {
  const { call, clock } = await start();
  for (let i = 0; i < THROTTLE.maxFailures; i++) assert.equal((await call('/api/login', { method: 'POST', body: { password: 'wrong wrong wrong' } })).status, 401);
  const locked = await call('/api/login', { method: 'POST', body: { password: PASSWORD } });
  assert.equal(locked.status, 429); assert.equal(locked.headers.get('retry-after'), String(THROTTLE.lockSeconds)); assert.equal(locked.headers.get('set-cookie'), null);
  clock.t += THROTTLE.lockSeconds - 1;
  assert.equal((await call('/api/login', { method: 'POST', body: { password: PASSWORD } })).status, 429);
  clock.t += 2;
  assert.equal((await call('/api/login', { method: 'POST', body: { password: PASSWORD } })).status, 200);
});

test('failures spread across many client addresses still lock the account', async () => {
  const db = temp(); await setupAdmin(db, PASSWORD);
  for (let i = 0; i < THROTTLE.globalMaxFailures; i++) assert.equal((await login(db, 'wrong wrong wrong', `10.0.0.${i}`, 5)).reason, 'invalid');
  const result = await login(db, PASSWORD, '10.9.9.9', 6);
  assert.equal(result.ok, false); assert.equal(result.reason, 'throttled');
});

test('credentials and session tokens never reach the logs', async () => {
  const { call, signIn, logs } = await start();
  await call('/api/login', { method: 'POST', body: { password: 'wrong wrong wrong' } });
  const { cookie, csrf } = await signIn();
  await call('/api/sources/pause', { method: 'POST', body: '{"password":"leak-me-please-1"', cookie, csrf });
  assert.ok(logs.length >= 3);
  const all = logs.join('\n');
  for (const secret of [PASSWORD, 'wrong wrong wrong', 'leak-me-please-1', cookie.split('=')[1], csrf]) assert.ok(!all.includes(secret));
});

test('binding is private by default and public or unspecified addresses need an explicit opt-in', () => {
  assert.deepEqual(resolveBind({}), { host: '127.0.0.1', port: 8080 });
  for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.5', '169.254.1.1', 'fd12:3456::1', 'fe80::1']) assert.equal(resolveBind({ host }).host, host, host);
  for (const host of ['0.0.0.0', '::', '8.8.8.8', '172.32.0.1', '192.169.0.1', 'example.com', '']) assert.throws(() => resolveBind({ host }), /non-private/, host);
  assert.equal(resolveBind({ host: '0.0.0.0', acceptRemote: true }).host, '0.0.0.0');
  assert.throws(() => resolveBind({ port: 70000 }), /port/);
  assert.equal(isPrivateHost('10.0.0.256'), false);
});

test('the dashboard CLI refuses to serve without an admin or on a public address and never echoes the password', async () => {
  const { spawnSync } = await import('node:child_process');
  const db = temp(), env = { ...process.env, DASHBOARD_DB: db };
  const run = (args, extra = {}, input) => spawnSync(process.execPath, ['--no-warnings', 'dist/dashboard-cli.js', ...args], { encoding: 'utf8', env: { ...env, ...extra }, input });
  assert.equal(run(['serve']).status, 1); assert.match(run(['serve']).stderr, /No admin account/);
  assert.equal(run(['set-password'], {}, 'short\n').status, 1);
  const created = run(['set-password'], {}, `${PASSWORD}\n`);
  assert.equal(created.status, 0); assert.doesNotMatch(created.stdout + created.stderr, /correct horse/);
  assert.equal(run(['set-password'], {}, `${PASSWORD}\n`).status, 1);
  const refused = run(['serve'], { DASHBOARD_HOST: '0.0.0.0' });
  assert.equal(refused.status, 1); assert.match(refused.stderr, /non-private/);
  assert.equal(run(['bogus']).status, 1);
});

test('replacing the admin password is explicit, rotates the hash and ends every session', async () => {
  const db = temp(); await setupAdmin(db, PASSWORD);
  const first = await login(db, PASSWORD, 'c', 1);
  await assert.rejects(setupAdmin(db, 'a brand new long password'), /already exists/);
  await setupAdmin(db, 'a brand new long password', { replace: true });
  assert.equal((await login(db, PASSWORD, 'c', 2)).ok, false);
  assert.equal((await login(db, 'a brand new long password', 'c', 3)).ok, true);
  const { session } = await import('../dist/dashboard-auth.js');
  assert.equal(session(db, first.token, 3), null);
  await assert.rejects(setupAdmin(db, 'short', { replace: true }), /Password must be/);
});
