import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { setupAdmin } from '../dist/dashboard-auth.js';
import { createDashboard, listen } from '../dist/dashboard-server.js';
import { addSource, pauseSource, resumeSource } from '../dist/sources.js';
import { completeFixture, coreFile } from './cf-core-fixture.mjs';

const dirs = [], servers = [];
afterEach(async () => { for (const s of servers.splice(0)) await new Promise(r => s.close(r)); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const PASSWORD = 'correct horse battery staple', NOW = Date.now();
const release = (id, ageDays = 1) => ({ id: String(id), draft: false, prerelease: false, published_at: new Date(NOW - ageDays * 86400000).toISOString(), tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: `Notes ${id}` });
const gh = (...releases) => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases, next: null }] });
const ghRef = { provider: 'github', source: 'owner/repo' }, cfRef = { provider: 'curseforge', projectId: '42' };
const sql = (db, text) => { const h = new DatabaseSync(db); try { h.exec(text); } finally { h.close(); } };
const rowsOf = (db, text) => { const h = new DatabaseSync(db); try { return h.prepare(text).all(); } finally { h.close(); } };

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'mock-ann-')); dirs.push(dir);
  const db = join(dir, 'state.db'); await setupAdmin(db, PASSWORD);
  addSource(db, { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: '123', filters: { includePrereleases: false } }, () => gh());
  addSource(db, { provider: 'curseforge', projectId: '42', displayName: 'Mod', channel: '456', filters: { types: ['release'] } }, () => completeFixture('42', [[]]));
  pauseSource(db, ghRef); pauseSource(db, cfRef);
  resumeSource(db, ghRef, () => gh(...[1, 2, 3, 4].map(id => release(id, id))), { catchUp: true, now: NOW });
  resumeSource(db, cfRef, () => completeFixture('42', [[coreFile(1, { fileDate: new Date(NOW - 86400000).toISOString() })]]), { catchUp: true, now: NOW });
  sql(db, "UPDATE announcements SET state='failed',reason='Missing Access token=abc123' WHERE release_id IN (1,2)");
  sql(db, "UPDATE announcements SET state='ambiguous',reason='timeout' WHERE release_id=3");
  sql(db, "UPDATE announcements SET state='sent',message_id='9007199254740993' WHERE release_id=4");
  sql(db, "UPDATE cf_announcements SET state='failed',reason='forbidden' WHERE file_id=1");
  const server = createDashboard(db); servers.push(server);
  const { port } = await listen(server, { port: 0 });
  const call = async (path, { method = 'GET', body, cookie, csrf } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const login = await fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  const auth = { cookie: login.headers.get('set-cookie').split(';')[0], csrf: (await login.json()).csrfToken };
  return { db, call, authed: (path, o = {}) => call(path, { ...auth, ...o }) };
}

test('announcement inspection and retry need a session and, for retry, a CSRF token', async () => {
  const { call, authed, db } = await setup();
  assert.equal((await call('/api/announcements')).status, 401);
  assert.equal((await call('/api/announcements/retry', { method: 'POST', body: { ref: ghRef, itemId: '1' } })).status, 401);
  assert.equal((await authed('/api/announcements/retry', { method: 'POST', body: { ref: ghRef, itemId: '1' }, csrf: 'bad' })).status, 403);
  assert.equal(rowsOf(db, "SELECT COUNT(*) AS n FROM announcements WHERE state='failed'")[0].n, 2);
});

test('recorded jobs show destination, timestamps, message ID, a redacted reason and honest retry flags', async () => {
  const { authed } = await setup();
  const all = (await authed('/api/announcements')).json.announcements;
  assert.equal(all.length, 5);
  const by = (p, id) => all.find(a => a.provider === p && a.itemId === String(id));
  assert.deepEqual([by('github', 1).state, by('github', 1).retryable, by('github', 1).needsReview, by('github', 1).channel], ['failed', true, false, '123']);
  assert.equal(by('github', 1).reason, 'Missing Access [redacted]');
  assert.match(by('github', 1).published, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual([by('github', 3).state, by('github', 3).retryable, by('github', 3).needsReview], ['ambiguous', false, true]);
  assert.deepEqual([by('github', 4).state, by('github', 4).messageId, by('github', 4).retryable], ['sent', '9007199254740993', false]);
  assert.deepEqual([by('curseforge', 1).state, by('curseforge', 1).channel, by('curseforge', 1).retryable], ['failed', '456', true]);
  assert.doesNotMatch(JSON.stringify(all), /abc123/);
  assert.deepEqual((await authed('/api/announcements?state=failed')).json.announcements.map(a => `${a.provider}${a.itemId}`).sort(), ['curseforge1', 'github1', 'github2']);
  const bad = await authed('/api/announcements?state=bogus'); assert.equal(bad.status, 400); assert.match(bad.json.error, /Unknown announcement state/);
});

test('retry requeues exactly one failed job and refuses ambiguous, sent, queued and unknown ones', async () => {
  const { authed, db } = await setup();
  const retry = (ref, itemId) => authed('/api/announcements/retry', { method: 'POST', body: { ref, itemId } });
  assert.equal((await retry(ghRef, '1')).status, 200);
  assert.deepEqual(rowsOf(db, 'SELECT release_id AS id,state,reason FROM announcements ORDER BY release_id').map(r => [r.id, r.state, r.reason]), [[1, 'queued', null], [2, 'failed', 'Missing Access token=abc123'], [3, 'ambiguous', 'timeout'], [4, 'sent', null]]);
  for (const [ref, id, pattern] of [[ghRef, '3', /uncertain sends need operator review/], [ghRef, '4', /definitively failed/], [ghRef, '1', /definitively failed/], [ghRef, '99', /definitively failed/], [ghRef, 'abc', /Invalid announcement ID/], [ghRef, 1, /Invalid announcement ID/], [{ provider: 'github', source: 'x/y' }, '1', /does not exist/]]) {
    const r = await retry(ref, id); assert.equal(r.status, 400, `${id}`); assert.match(r.json.error, pattern);
  }
  assert.equal(rowsOf(db, "SELECT state FROM announcements WHERE release_id=3")[0].state, 'ambiguous');
  assert.equal((await retry(cfRef, '1')).status, 200);
  assert.equal(rowsOf(db, 'SELECT state FROM cf_announcements')[0].state, 'queued');
});
