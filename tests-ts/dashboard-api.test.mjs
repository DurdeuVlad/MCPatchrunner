import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { setupAdmin } from '../dist/dashboard-auth.js';
import { createDashboard, listen } from '../dist/dashboard-server.js';
import { pair } from '../dist/associations.js';
import { ProviderError, recordFailure } from '../dist/health.js';
import { addSource, getSource, listSources } from '../dist/sources.js';
import { BaselineError } from '../dist/baseline.js';
import { completeFixture, coreFile } from './cf-core-fixture.mjs';

const dirs = [], servers = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'mock-dashapi-')); dirs.push(d); return join(d, 'state.db'); };
afterEach(async () => { for (const s of servers.splice(0)) await new Promise(r => s.close(r)); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const PASSWORD = 'correct horse battery staple', NOW = Date.now();
const release = (id, ageDays = 1) => ({ id: String(id), draft: false, prerelease: false, published_at: new Date(NOW - ageDays * 86400000).toISOString(), tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: `Notes for ${id}` });
const gh = (...releases) => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases, next: null }] });
const cf = (...files) => completeFixture('42', [files]);
const ghSpec = { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: '123', filters: { includePrereleases: false } };
const cfSpec = { provider: 'curseforge', projectId: '42', displayName: 'Mod', channel: '123', filters: { types: ['release'] } };
const ghRef = { provider: 'github', source: 'owner/repo' };

async function boot(db, options = {}) {
  const server = createDashboard(db, options); servers.push(server);
  const { port } = await listen(server, { port: 0 });
  const call = async (path, { method = 'GET', body, cookie, csrf } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
  };
  const login = await call('/api/login', { method: 'POST', body: { password: PASSWORD } });
  const auth = { cookie: login.headers.get('set-cookie').split(';')[0], csrf: login.json.csrfToken };
  const authed = (path, o = {}) => call(path, { ...auth, ...o });
  return { call, authed, close: () => new Promise(r => { servers.splice(servers.indexOf(server), 1); server.close(r); }) };
}
async function prepared(options = {}) {
  const db = temp(); await setupAdmin(db, PASSWORD);
  return { db, ...(await boot(db, options)) };
}

test('the new reads and changes all require authentication and CSRF', async () => {
  const { db, call, authed } = await prepared({ readFixture: () => gh() });
  const posts = [['/api/sources', ghSpec], ['/api/sources/edit', { ref: ghRef, change: { displayName: 'x' } }], ['/api/sources/resume', { ref: ghRef }]];
  assert.equal((await call('/api/overview')).status, 401);
  for (const [path, body] of posts) assert.equal((await call(path, { method: 'POST', body })).status, 401, path);
  for (const [path, body] of posts) assert.equal((await authed(path, { method: 'POST', body, csrf: 'bad' })).status, 403, path);
  assert.deepEqual(listSources(db), []);
});

test('adding a source baselines without flooding and validation problems are understandable', async () => {
  const { db, authed } = await prepared({ readFixture: ref => ref.provider === 'github' ? gh(release(1), release(2), release(3)) : cf(coreFile(1)) });
  assert.equal((await authed('/api/sources', { method: 'POST', body: ghSpec })).status, 201);
  assert.equal((await authed('/api/sources', { method: 'POST', body: cfSpec })).status, 201);
  const view = (await authed('/api/overview')).json;
  assert.deepEqual(view.recent, []);
  assert.deepEqual(view.sources.map(s => [s.provider, s.enabled, s.announcements.queued]), [['github', true, 0], ['curseforge', true, 0]]);
  const cases = [[{ ...ghSpec, channel: 'nope' }, /Invalid mock channel ID/], [{ ...ghSpec, token: 'x' }, /Unknown source configuration field: token/], [{ provider: 'gitlab' }, /provider must be/], [ghSpec, /already exists/], [null, /Source provider/]];
  for (const [body, pattern] of cases) { const r = await authed('/api/sources', { method: 'POST', body }); assert.equal(r.status, 400, JSON.stringify(body)); assert.match(r.json.error, pattern); }
  assert.equal(listSources(db).length, 2);
});

test('unavailable or failing provider data creates nothing and explains why', async () => {
  const none = await prepared();
  const r = await none.authed('/api/sources', { method: 'POST', body: ghSpec });
  assert.equal(r.status, 501); assert.match(r.json.error, /Provider connections are not configured; nothing was changed/);
  const failing = await prepared({ readFixture: () => { throw new BaselineError('Mock repository is invalid or not public'); } });
  const bad = await failing.authed('/api/sources', { method: 'POST', body: ghSpec });
  assert.equal(bad.status, 400); assert.match(bad.json.error, /not public/);
  const broken = await prepared({ readFixture: () => { throw new TypeError('C:\\secret\\path'); } });
  const crash = await broken.authed('/api/sources', { method: 'POST', body: ghSpec });
  assert.equal(crash.status, 500); assert.deepEqual(crash.json, { error: 'Request failed' });
  for (const t of [none, failing, broken]) assert.deepEqual(listSources(t.db), []);
});

test('the overview reflects persisted state, health and recent announcements across a restart', async () => {
  const { db, authed, close } = await prepared({ readFixture: () => gh(release(1)) });
  await authed('/api/sources', { method: 'POST', body: ghSpec });
  await authed('/api/sources/pause', { method: 'POST', body: ghRef });
  recordFailure(db, 'github:owner/repo', new ProviderError('Missing Access token=abc123', 'permission'), 1);
  const fixture = gh(release(1), release(2, 1), release(3, 2));
  await close();
  const again = await boot(db, { readFixture: () => fixture });
  const resumed = await again.authed('/api/sources/resume', { method: 'POST', body: { ref: ghRef, catchUp: true } });
  assert.equal(resumed.status, 200); assert.equal(resumed.json.queued, 2);
  const view = (await again.authed('/api/overview')).json;
  assert.equal(view.sources[0].enabled, true);
  assert.equal(view.sources[0].announcements.queued, 2);
  assert.deepEqual(view.recent.map(r => [r.itemId, r.state]), [['2', 'queued'], ['3', 'queued']]);
  assert.match(view.recent[0].excerpt, /Repo/);
  assert.equal(view.alerts.length, 1); assert.equal(view.attention, 1);
  assert.doesNotMatch(JSON.stringify(view), /abc123|password|secret/i);
});

test('resume defaults to skip and bursts need explicit confirmation', async () => {
  const many = gh(...[1, 2, 3, 4, 5, 6, 7].map(id => release(id)));
  const { db, authed } = await prepared({ readFixture: () => many });
  addSource(db, ghSpec, () => gh());
  await authed('/api/sources/pause', { method: 'POST', body: ghRef });
  const refused = await authed('/api/sources/resume', { method: 'POST', body: { ref: ghRef, catchUp: true } });
  assert.equal(refused.status, 400); assert.match(refused.json.error, /confirm burst/);
  assert.equal(getSource(db, ghRef).enabled, false);
  const skipped = await authed('/api/sources/resume', { method: 'POST', body: { ref: ghRef } });
  assert.equal(skipped.json.queued, 0);
  assert.equal((await authed('/api/overview')).json.recent.length, 0);
  assert.equal((await authed('/api/sources/resume', { method: 'POST', body: null })).status, 400);
});

test('edits go through the canonical service and are limited to name and an idle destination', async () => {
  const { db, authed } = await prepared({ readFixture: () => gh() });
  addSource(db, ghSpec, () => gh(release(1))); addSource(db, cfSpec, () => cf(coreFile(1)));
  const edit = (ref, change) => authed('/api/sources/edit', { method: 'POST', body: { ref, change } });
  const renamed = await edit(ghRef, { displayName: 'Renamed' });
  assert.equal(renamed.status, 200); assert.equal(renamed.json.source.displayName, 'Renamed');
  assert.equal(getSource(db, ghRef).displayName, 'Renamed');
  assert.equal((await authed('/api/overview')).json.sources[0].displayName, 'Renamed');
  for (const [change, pattern] of [[{}, /Provide displayName or channel/], [{ channel: 'nope' }, /Invalid mock channel ID/], [{ displayName: '' }, /Display name/], [{ filters: { types: ['beta'] } }, /Unknown source configuration field: filters/]]) {
    const r = await edit(ghRef, change); assert.equal(r.status, 400, JSON.stringify(change)); assert.match(r.json.error, pattern);
  }
  pair(db, 'owner/repo', '42');
  assert.match((await edit(ghRef, { channel: '999' })).json.error, /paired source/);
  assert.equal(getSource(db, ghRef).channel, '123');
  const alone = temp(); await setupAdmin(alone, PASSWORD);
  const solo = await boot(alone);
  addSource(alone, cfSpec, () => cf(coreFile(1)));
  const moved = await solo.authed('/api/sources/edit', { method: 'POST', body: { ref: { provider: 'curseforge', projectId: '42' }, change: { channel: '777', displayName: 'Moved' } } });
  assert.equal(moved.status, 200); assert.deepEqual([moved.json.source.channel, moved.json.source.displayName], ['777', 'Moved']);
  assert.equal((await solo.authed('/api/sources/edit', { method: 'POST', body: { ref: { provider: 'curseforge', projectId: '4242' }, change: { displayName: 'x' } } })).status, 400);
});

test('a destination cannot change while announcements are pending, and pairing blocks it for both sources', async () => {
  const { db, authed } = await prepared({ readFixture: () => gh() });
  addSource(db, ghSpec, () => gh());
  const mock = gh(release(1), release(2));
  const { pauseSource, resumeSource } = await import('../dist/sources.js');
  pauseSource(db, ghRef); resumeSource(db, ghRef, () => mock, { catchUp: true, now: NOW });
  const blocked = await authed('/api/sources/edit', { method: 'POST', body: { ref: ghRef, change: { channel: '999' } } });
  assert.equal(blocked.status, 400); assert.match(blocked.json.error, /pending or uncertain/);
  assert.equal(getSource(db, ghRef).channel, '123');
  const same = await authed('/api/sources/edit', { method: 'POST', body: { ref: ghRef, change: { channel: '123', displayName: 'Same' } } });
  assert.equal(same.status, 200);
  addSource(db, cfSpec, () => cf(coreFile(1)));
  pair(db, 'owner/repo', '42');
  const cfBlocked = await authed('/api/sources/edit', { method: 'POST', body: { ref: { provider: 'curseforge', projectId: '42' }, change: { channel: '999' } } });
  assert.match(cfBlocked.json.error, /paired source/);
});

test('dashboard source writes prefer the async live reader', async () => {
  let reads = 0;
  const readSource = async () => { reads++; return gh(release(1), release(2)); };
  const { authed } = await prepared({ readSource, readFixture: () => { throw new Error('fixture path must not be used'); } });
  assert.equal((await authed('/api/sources', { method: 'POST', body: ghSpec })).status, 201);
  await authed('/api/sources/pause', { method: 'POST', body: ghRef });
  const resumed = await authed('/api/sources/resume', { method: 'POST', body: { ref: ghRef } });
  assert.equal(resumed.status, 200);
  assert.equal(reads, 2);
});
