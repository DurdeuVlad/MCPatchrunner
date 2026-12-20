import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { addSource, listSources } from '../dist/sources.js';
import { setupAdmin } from '../dist/dashboard-auth.js';
import { acquireLease, releaseLease } from '../dist/worker.js';
import { createLiveProviders, runWorkerOnce, serveWorker } from '../dist/worker-cli.js';
import { createDashboard, listen } from '../dist/dashboard-server.js';
import { readHeartbeat, writeHeartbeat } from '../dist/worker-heartbeat.js';

const servers = [], dirs = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'worker-runtime-')); dirs.push(dir); return join(dir, 'state.db'); };
const TEST_CHANNEL = '123456789012345678', ALERT_CHANNEL = '223456789012345678';
function send(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
}
async function stub(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      requests.push({ url: request.url, method: request.method, headers: request.headers, body: text ? JSON.parse(text) : undefined });
      Promise.resolve(handler(request, response)).catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
    });
  });
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
const release = id => ({
  id, draft: false, prerelease: false, published_at: '2026-12-02T00:00:00Z', tag_name: `v${id}`,
  html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: `Notes ${id}`, name: `Release ${id}`
});
async function githubStub(state) {
  return stub((request, response) => {
    if (request.url === '/repos/owner/repo') {
      if (request.headers['if-none-match'] === 'meta') return send(response, 304, '');
      return send(response, 200, { id: 123, full_name: 'owner/repo', private: false }, { ETag: 'meta' });
    }
    if (request.url === '/repos/owner/repo/releases?per_page=100') {
      const etag = `releases-${state.releases.map(row => row.id).join('-')}`;
      if (request.headers['if-none-match'] === etag) return send(response, 304, '');
      return send(response, 200, state.releases, { ETag: etag });
    }
    send(response, 404, {});
  });
}
const cfFile = (id, more = {}) => ({
  id, gameId: 432, modId: 42, isAvailable: true, displayName: `Version ${id}`, fileName: `example-${id}.jar`, releaseType: 1,
  fileStatus: 4, fileDate: '2026-12-01T10:00:00Z', downloadUrl: `https://edge.forgecdn.net/files/42/${id}/example-${id}.jar`,
  gameVersions: ['1.21.1', 'fabric'], ...more
});
async function curseforgeStub(state) {
  return stub((request, response) => {
    if (request.url === '/v1/mods/42') return send(response, 200, { data: { id: 42, gameId: 432, links: { websiteUrl: 'https://www.curseforge.com/minecraft/mc-mods/project-42' } } });
    if (request.url === '/v1/mods/42/files?index=0&pageSize=50') return send(response, 200, { data: state.files, pagination: { index: 0, pageSize: 50, resultCount: state.files.length, totalCount: state.files.length } });
    const match = /^\/v1\/mods\/42\/files\/(\d+)\/changelog$/.exec(request.url ?? '');
    if (match) { state.changelogRequests.push(match[1]); return send(response, 200, { data: state.changelog ?? `<p>Notes ${match[1]}</p>` }); }
    send(response, 404, {});
  });
}
async function discordStub(state) {
  let next = 0;
  return stub(async (request, response) => {
    if (state.delayMs) await new Promise(resolve => setTimeout(resolve, state.delayMs));
    if (state.status) {
      if (state.status === 429) return send(response, 429, { retry_after: 0.1 });
      return send(response, state.status, { message: 'Discord failure' });
    }
    if (request.method === 'POST') return send(response, 200, { id: String(300000000000000000n + BigInt(next++)) });
    if (request.method === 'PATCH') return send(response, 200, { id: request.url.split('/').pop() });
    send(response, 404, {});
  });
}
function envFor(db, github, curseforge, discord) {
  return {
    DASHBOARD_DB: db, DISCORD_BOT_TOKEN: 'worker-test-token', DISCORD_TEST_CHANNEL_ID: TEST_CHANNEL, DISCORD_ALERT_CHANNEL_ID: ALERT_CHANNEL,
    CURSEFORGE_API_KEY: 'worker-cf-key', POLL_INTERVAL_SECONDS: '60', GITHUB_API_BASE: github.baseUrl, CURSEFORGE_API_BASE: curseforge.baseUrl, DISCORD_API_BASE: discord.baseUrl
  };
}
async function world(discordState = {}) {
  const ghState = { releases: [release(1)] }, cfState = { files: [cfFile(10)], changelogRequests: [] };
  const github = await githubStub(ghState), curseforge = await curseforgeStub(cfState), discord = await discordStub(discordState);
  const db = temp();
  return { db, ghState, cfState, github, curseforge, discord, discordState, env: envFor(db, github, curseforge, discord) };
}
async function baselineGithub(w) {
  const live = createLiveProviders(w.db, w.env);
  try {
    const data = await live.providers.github('owner/repo');
    addSource(w.db, { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: TEST_CHANNEL, filters: { includePrereleases: false } }, () => data);
  } finally { live.close(); }
}
async function baselineCurseforge(w) {
  const live = createLiveProviders(w.db, w.env);
  try {
    const data = await live.providers.curseforge('42');
    addSource(w.db, { provider: 'curseforge', projectId: '42', displayName: 'Mod', channel: TEST_CHANNEL, filters: { types: ['release'] } }, () => data);
  } finally { live.close(); }
}

async function startDashboard(env) {
  const child = spawn(process.execPath, ['dist/dashboard-cli.js', 'serve'], { env: { ...process.env, ...env, LIVE_PROVIDERS: '1', DASHBOARD_PORT: '0', DASHBOARD_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const started = await new Promise((resolve, reject) => {
    child.on('exit', code => reject(new Error(`dashboard exited ${code}: ${stderr}`)));
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
      if (match) resolve({ port: Number(match[1]), child });
    });
  });
  return { ...started, async stop() {
    child.kill();
    await Promise.race([new Promise(resolve => child.once('close', resolve)), new Promise(resolve => setTimeout(resolve, 2000))]);
  }, output: () => stdout + stderr };
}

const posts = api => api.requests.filter(row => row.method === 'POST').map(row => row.body);
const runNode = (args, env) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', status => resolve({ status, stdout, stderr }));
});
const runCli = env => runNode(['dist/worker-cli.js', 'once'], env);
const states = (db, table) => { const h = new DatabaseSync(db); try { return h.prepare(`SELECT state FROM ${table}`).all().map(row => row.state); } finally { h.close(); } };

test('baseline posts nothing, a new live release posts once with mentions disabled, and a restart posts nothing again', async () => {
  const w = await world();
  await baselineGithub(w);
  const first = await runWorkerOnce(w.env);
  assert.equal(first.failed.length, 0);
  assert.equal(posts(w.discord).length, 0);
  w.ghState.releases.unshift(release(2));
  const second = await runWorkerOnce(w.env);
  assert.equal(second.failed.length, 0);
  const written = posts(w.discord);
  assert.equal(written.length, 1);
  assert.equal(written[0].allowed_mentions.parse.length, 0);
  assert.match(written[0].content, /Release 2/);
  assert.doesNotMatch(written[0].content, /Release 1/);
  const restart = await runWorkerOnce(w.env);
  assert.equal(restart.failed.length, 0);
  assert.equal(posts(w.discord).length, 1);
  assert.ok(w.github.requests.some(row => row.headers['if-none-match']));
  const db = new DatabaseSync(w.db);
  try {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='github_etag_cache'").get());
    assert.ok(db.prepare('SELECT COUNT(*) AS count FROM github_etag_cache').get().count > 0);
  } finally { db.close(); }
});

test('CurseForge grouped multi-loader files produce one post and changelogs are fetched only for unseen files', async () => {
  const w = await world();
  await baselineCurseforge(w);
  w.cfState.changelogRequests.length = 0;
  w.cfState.files = [
    cfFile(12, { gameVersions: ['1.21.1', 'neoforge'] }),
    cfFile(11, { gameVersions: ['1.21.1', 'fabric'] })
  ];
  w.cfState.changelog = '<p>Same release notes</p>';
  const result = await runWorkerOnce(w.env);
  assert.equal(result.failed.length, 0);
  assert.deepEqual(w.cfState.changelogRequests.sort(), ['11', '12']);
  assert.equal(posts(w.discord).length, 1);
  assert.match(posts(w.discord)[0].content, /example-11\.jar/);
  assert.match(posts(w.discord)[0].content, /example-12\.jar/);
  await runWorkerOnce(w.env);
  assert.equal(posts(w.discord).length, 1);
  assert.deepEqual(w.cfState.changelogRequests.sort(), ['11', '12']);
});


test('admin add --live baselines through the public-provider stub and the worker does not replay history', async () => {
  const w = await world();
  const add = await runNode(['dist/admin-cli.js', 'add', '--db', w.db, '--provider', 'github', '--id', 'owner/repo', '--name', 'Repo', '--channel', TEST_CHANNEL, '--live'], w.env);
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /baselined; no announcements sent/);
  assert.doesNotMatch(add.stdout + add.stderr, /worker-test-token|worker-cf-key/);
  const preview = await runNode(['dist/admin-cli.js', 'preview', '--db', w.db, '--provider', 'github', '--id', 'owner/repo', '--live'], w.env);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Release 1/);
  const result = await runWorkerOnce(w.env);
  assert.equal(result.failed.length, 0);
  assert.equal(posts(w.discord).length, 0);
});


test('dashboard serve with LIVE_PROVIDERS=1 baselines through the live provider seam', async () => {
  const w = await world();
  await setupAdmin(w.db, 'correct horse battery staple');
  const dash = await startDashboard(w.env);
  try {
    const base = `http://127.0.0.1:${dash.port}`;
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'correct horse battery staple' }) });
    assert.equal(login.status, 200);
    const csrf = (await login.json()).csrfToken, cookie = login.headers.get('set-cookie').split(';')[0];
    const added = await fetch(`${base}/api/sources`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: TEST_CHANNEL, filters: { includePrereleases: false } }) });
    assert.equal(added.status, 201, JSON.stringify(await added.json().catch(() => null)));
    assert.deepEqual(listSources(w.db).map(row => row.provider), ['github']);
  } finally { await dash.stop(); }
  const result = await runWorkerOnce(w.env);
  assert.equal(result.failed.length, 0);
  assert.equal(posts(w.discord).length, 0);
});

test('a second worker is blocked by the lease and once exits nonzero through the real CLI wiring', async () => {
  const w = await world();
  await baselineGithub(w);
  assert.equal(acquireLease(w.db, 'other-owner', Date.now() / 1000, 120), true);
  const blocked = await runWorkerOnce(w.env);
  assert.equal(blocked.ran, false);
  assert.match(blocked.reason, /lease/);
  assert.equal(w.github.requests.length, 2);
  const child = await runCli(w.env);
  assert.equal(child.status, 1);
  assert.match(child.stdout, /did not run/);
  assert.doesNotMatch(child.stdout + child.stderr, /worker-test-token|worker-cf-key/);
  releaseLease(w.db, 'other-owner');
  const unlocked = await runCli(w.env);
  assert.equal(unlocked.status, 0, unlocked.stderr);
  assert.match(unlocked.stdout, /Worker cycle finished/);
});

test('Discord server failure makes the send ambiguous, raises one alert attempt, and never resends the job', async () => {
  const w = await world({ status: 500 });
  await baselineGithub(w);
  w.ghState.releases.unshift(release(2));
  const first = await runWorkerOnce(w.env);
  assert.deepEqual(first.failed, ['github:owner/repo']);
  assert.equal(first.notifications.length, 1);
  assert.match(first.notifications[0].content, /destination failure/);
  assert.deepEqual(states(w.db, 'announcements'), ['ambiguous']);
  const sourceAttempts = w.discord.requests.filter(row => row.url?.startsWith(`/channels/${TEST_CHANNEL}/`)).length;
  assert.equal(sourceAttempts, 1);
  assert.equal(posts(w.discord).length, 2);
  assert.equal(w.discord.requests.filter(row => row.url?.startsWith(`/channels/${ALERT_CHANNEL}/`)).length, 1);
  await runWorkerOnce(w.env);
  assert.equal(w.discord.requests.filter(row => row.url?.startsWith(`/channels/${TEST_CHANNEL}/`)).length, sourceAttempts);
  assert.deepEqual(states(w.db, 'announcements'), ['ambiguous']);
});

test('Discord rate limits queue the durable job and delivery resumes after retryAt', async () => {
  const w = await world({ status: 429 });
  await baselineGithub(w);
  w.ghState.releases.unshift(release(2));
  const first = await runWorkerOnce(w.env);
  assert.equal(first.failed.length, 0);
  assert.equal(posts(w.discord).length, 1);
  assert.deepEqual(states(w.db, 'announcements'), ['queued']);
  await runWorkerOnce(w.env);
  assert.equal(posts(w.discord).length, 1);
  delete w.discordState.status;
  await new Promise(resolve => setTimeout(resolve, 1100));
  const retry = await runWorkerOnce(w.env);
  assert.equal(retry.failed.length, 0);
  assert.equal(posts(w.discord).length, 2);
  assert.deepEqual(states(w.db, 'announcements'), ['sent']);
});

test('graceful shutdown waits for an in-flight Discord send and leaves no outcome-less inflight job', async () => {
  const w = await world({ delayMs: 250 });
  await baselineGithub(w);
  w.ghState.releases.unshift(release(2));
  const serving = serveWorker(w.env, () => {});
  await new Promise(resolve => setTimeout(resolve, 80));
  process.emit('SIGTERM');
  await serving;
  assert.equal(posts(w.discord).length, 1);
  assert.deepEqual(states(w.db, 'announcements'), ['sent']);
  const db = new DatabaseSync(w.db);
  try { assert.equal(db.prepare("SELECT COUNT(*) AS count FROM announcements WHERE state='inflight'").get().count, 0); }
  finally { db.close(); }
});


test('graceful shutdown during the interval does not wait for the next poll', async () => {
  const w = await world();
  await baselineGithub(w);
  const serving = serveWorker(w.env, () => {});
  const deadline = Date.now() + 1500;
  while (!readHeartbeat(w.db) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(readHeartbeat(w.db), 'first cycle did not write a heartbeat');
  process.emit('SIGTERM');
  const started = Date.now();
  await serving;
  assert.ok(Date.now() - started < 1000);
});

test('/healthz stays healthy without a heartbeat and turns 503 only for a stale worker heartbeat', async () => {
  const db = temp();
  const initialize = new DatabaseSync(db);
  initialize.close();
  const server = createDashboard(db, { workerIntervalSeconds: 60 });
  servers.push(server);
  const { port } = await listen(server, { port: 0 });
  const url = `http://127.0.0.1:${port}/healthz`;
  assert.equal((await fetch(url)).status, 200);
  const healthEnv = { DASHBOARD_DB: db, POLL_INTERVAL_SECONDS: '60' };
  assert.equal((await runNode(['dist/worker-cli.js', 'health'], healthEnv)).status, 1);
  writeHeartbeat(db);
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await runNode(['dist/worker-cli.js', 'health'], healthEnv)).status, 0);
  const h = new DatabaseSync(db);
  try { h.prepare('UPDATE worker_heartbeat SET updated_at=? WHERE id=1').run(Date.now() / 1000 - 181); }
  finally { h.close(); }
  assert.equal((await runNode(['dist/worker-cli.js', 'health'], healthEnv)).status, 1);
  const stale = await fetch(url);
  assert.equal(stale.status, 503);
  assert.deepEqual(await stale.json(), { ok: false });
});
