import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { addSource } from '../dist/sources.js';
import { pair } from '../dist/associations.js';
import { runCycle } from '../dist/worker.js';
import { createLiveProviders } from '../dist/worker-cli.js';
import { discordSinkFromEnv, loadOrCreateSinkId } from '../dist/live/discord-rest.js';

const servers = [], dirs = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'live-pairing-')); dirs.push(dir); return join(dir, 'state.db'); };
const CHANNEL = '123456789012345678', ALERT_CHANNEL = '223456789012345678', FIRST_MESSAGE = '300000000000000000';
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
      requests.push({ url: request.url, method: request.method, body: text ? JSON.parse(text) : undefined });
      Promise.resolve(handler(request, response)).catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
    });
  });
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
const release = (id, tag = `v${id}`) => ({
  id, draft: false, prerelease: false, published_at: '2026-12-02T00:00:00Z', tag_name: tag,
  html_url: `https://github.com/owner/repo/releases/tag/${tag}`, body: `GitHub notes ${tag}`, name: `Release ${tag}`
});
const cfFile = (id, more = {}) => ({
  id, gameId: 432, modId: 42, isAvailable: true, displayName: `Version ${id}`, fileName: `example-${id}.jar`, releaseType: 1,
  fileStatus: 4, fileDate: '2026-12-01T10:00:00Z', downloadUrl: `https://edge.forgecdn.net/files/42/${id}/example-${id}.jar`,
  gameVersions: ['1.21.1', 'fabric'], ...more
});
const releaseLink = (tag, repo = 'owner/repo') => `https://github.com/${repo}/releases/tag/${tag}`;
const linkHtml = (tag, repo = 'owner/repo') => `<p>CurseForge notes <a href="${releaseLink(tag, repo)}">release</a></p>`;
async function githubStub(state) {
  return stub((request, response) => {
    if (request.url === '/repos/owner/repo') return send(response, 200, { id: 123, full_name: 'owner/repo', private: false }, { ETag: `meta-${state.releases.length}` });
    if (request.url === '/repos/owner/repo/releases?per_page=100') return send(response, 200, state.releases, { ETag: `releases-${state.releases.map(row => row.id).join('-')}` });
    send(response, 404, {});
  });
}
async function curseforgeStub(state) {
  return stub((request, response) => {
    const mod = /^\/v1\/mods\/(\d+)$/.exec(request.url ?? '');
    if (mod) return send(response, 200, { data: { id: Number(mod[1]), gameId: 432, links: { websiteUrl: `https://www.curseforge.com/minecraft/mc-mods/project-${mod[1]}` } } });
    const files = /^\/v1\/mods\/(\d+)\/files\?index=0&pageSize=50$/.exec(request.url ?? '');
    if (files) {
      const data = state.files[files[1]] ?? [];
      return send(response, 200, { data, pagination: { index: 0, pageSize: 50, resultCount: data.length, totalCount: data.length } });
    }
    const changelog = /^\/v1\/mods\/(\d+)\/files\/(\d+)\/changelog$/.exec(request.url ?? '');
    if (changelog) {
      state.changelogRequests.push(`${changelog[1]}:${changelog[2]}`);
      return send(response, 200, { data: state.changelogs[`${changelog[1]}:${changelog[2]}`] ?? `<p>Notes ${changelog[2]}</p>` });
    }
    send(response, 404, {});
  });
}
async function discordStub(state = {}) {
  let next = 0;
  return stub((request, response) => {
    if (request.method === 'PATCH' && state.patchStatus) return send(response, state.patchStatus, { message: 'edit failed' });
    if (request.method === 'POST') {
      const status = state.postStatuses?.length ? state.postStatuses.shift() : state.postStatus;
      if (status) return send(response, status, { retry_after: 0, message: 'post failed' });
      return send(response, 200, { id: String(300000000000000000n + BigInt(next++)) });
    }
    if (request.method === 'PATCH') return send(response, 200, { id: request.url.split('/').pop() });
    send(response, 404, {});
  });
}
async function world(discordState = {}) {
  const ghState = { releases: [release(1)] };
  const cfState = { files: { 42: [cfFile(10)] }, changelogs: {}, changelogRequests: [] };
  const github = await githubStub(ghState), curseforge = await curseforgeStub(cfState), discord = await discordStub(discordState);
  const db = temp();
  const env = {
    DASHBOARD_DB: db, DISCORD_BOT_TOKEN: 'pairing-test-token', DISCORD_TEST_CHANNEL_ID: CHANNEL, DISCORD_ALERT_CHANNEL_ID: ALERT_CHANNEL,
    CURSEFORGE_API_KEY: 'pairing-cf-key', GITHUB_API_BASE: github.baseUrl, CURSEFORGE_API_BASE: curseforge.baseUrl, DISCORD_API_BASE: discord.baseUrl
  };
  return { db, env, ghState, cfState, github, curseforge, discord };
}
async function liveRead(w, ref) {
  const live = createLiveProviders(w.db, w.env);
  try { return ref.provider === 'github' ? await live.providers.github(ref.source) : await live.providers.curseforge(ref.projectId); }
  finally { live.close(); }
}
async function baselineGithub(w) {
  const data = await liveRead(w, { provider: 'github', source: 'owner/repo' });
  addSource(w.db, { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: CHANNEL, filters: { includePrereleases: false } }, () => data);
}
async function baselineCurseforge(w, project = '42') {
  if (!w.cfState.files[project]) w.cfState.files[project] = [cfFile(project === '42' ? 10 : 30, { modId: Number(project) })];
  const data = await liveRead(w, { provider: 'curseforge', projectId: project });
  addSource(w.db, { provider: 'curseforge', projectId: project, displayName: `Mod ${project}`, channel: CHANNEL, filters: { types: ['release'] } }, () => data);
}
async function baselineAll(w, paired = true) {
  await baselineGithub(w); await baselineCurseforge(w);
  if (paired) pair(w.db, 'owner/repo', '42');
}
async function cycle(w, logs = []) {
  const live = createLiveProviders(w.db, w.env);
  try {
    const sink = discordSinkFromEnv(w.env, { outboxId: loadOrCreateSinkId(w.db), baseUrl: w.env.DISCORD_API_BASE });
    return await runCycle(w.db, { providers: live.providers, sink, owner: 'live-pairing-test', leaseSeconds: 120, maxAttempts: 1, sleep: async () => {}, now: () => w.now ?? Date.now() / 1000, log: line => logs.push(line) });
  } finally { live.close(); }
}
const testPosts = w => w.discord.requests.filter(row => row.method === 'POST' && row.url === `/channels/${CHANNEL}/messages`);
const edits = w => w.discord.requests.filter(row => row.method === 'PATCH');
async function postedReleaseThenLinkedFile(w, tag = 'v2', fileId = 11) {
  await baselineAll(w);
  w.ghState.releases.unshift(release(2, tag));
  const first = await cycle(w);
  assert.equal(first.failed.length, 0);
  assert.equal(testPosts(w).length, 1);
  w.cfState.files[42] = [cfFile(10), cfFile(fileId)];
  w.cfState.changelogs[`42:${fileId}`] = linkHtml(tag);
}

test('a later linked CurseForge file edits the already-sent paired GitHub message once', async () => {
  const w = await world();
  await postedReleaseThenLinkedFile(w);
  const result = await cycle(w);
  assert.equal(result.failed.length, 0);
  assert.equal(testPosts(w).length, 1);
  assert.equal(edits(w).length, 1);
  assert.equal(edits(w)[0].url, `/channels/${CHANNEL}/messages/${FIRST_MESSAGE}`);
  assert.ok(edits(w)[0].body.content.includes(`Full release: ${releaseLink('v2')}`));
  assert.ok(edits(w)[0].body.content.includes('Full file: https://www.curseforge.com/minecraft/mc-mods/project-42/files/11'));
  assert.ok(edits(w)[0].body.content.length <= 2000);
});

test('grouped multi-loader files with the same unique link all associate before one edit', async () => {
  const w = await world();
  await baselineAll(w);
  w.ghState.releases.unshift(release(2, 'v2'));
  assert.equal((await cycle(w)).failed.length, 0);
  w.cfState.files[42] = [
    cfFile(10),
    cfFile(11, { gameVersions: ['1.21.1', 'fabric'] }),
    cfFile(12, { gameVersions: ['1.21.1', 'neoforge'] })
  ];
  w.cfState.changelogs['42:11'] = linkHtml('v2');
  w.cfState.changelogs['42:12'] = linkHtml('v2');
  assert.equal((await cycle(w)).failed.length, 0);
  assert.equal(testPosts(w).length, 1);
  assert.equal(edits(w).length, 1);
  assert.match(edits(w)[0].body.content, /example-11\.jar/);
  assert.match(edits(w)[0].body.content, /example-12\.jar/);
  const db = new DatabaseSync(w.db);
  try { assert.equal(db.prepare("SELECT COUNT(*) AS count FROM release_associations WHERE project_id='42'").get().count, 2); }
  finally { db.close(); }
});

test('two different GitHub release links are ambiguous and produce a separate post', async () => {
  const w = await world();
  await baselineAll(w);
  w.ghState.releases.unshift(release(3, 'v3'), release(2, 'v2'));
  assert.equal((await cycle(w)).failed.length, 0);
  assert.equal(testPosts(w).length, 2);
  w.cfState.files[42] = [cfFile(10), cfFile(11)];
  w.cfState.changelogs['42:11'] = `<p><a href="${releaseLink('v2')}">one</a><a href="${releaseLink('v3')}">two</a></p>`;
  assert.equal((await cycle(w)).failed.length, 0);
  assert.equal(edits(w).length, 0);
  assert.equal(testPosts(w).length, 3);
});

test('a link to a non-paired repository produces a separate post', async () => {
  const w = await world();
  await baselineAll(w);
  w.ghState.releases.unshift(release(2, 'v2'));
  assert.equal((await cycle(w)).failed.length, 0);
  w.cfState.files[42] = [cfFile(10), cfFile(11)];
  w.cfState.changelogs['42:11'] = linkHtml('v2', 'owner/other');
  assert.equal((await cycle(w)).failed.length, 0);
  assert.equal(edits(w).length, 0);
  assert.equal(testPosts(w).length, 2);
});

test('valid evidence without a configured pair produces a separate post', async () => {
  const w = await world();
  await baselineAll(w, false);
  w.ghState.releases.unshift(release(2, 'v2'));
  assert.equal((await cycle(w)).failed.length, 0);
  w.cfState.files[42] = [cfFile(10), cfFile(11)];
  w.cfState.changelogs['42:11'] = linkHtml('v2');
  assert.equal((await cycle(w)).failed.length, 0);
  assert.equal(edits(w).length, 0);
  assert.equal(testPosts(w).length, 2);
});

test('a rejected edit falls back separately while a server-error edit remains ambiguous without duplication', async () => {
  const rejected = await world({ patchStatus: 403 });
  await postedReleaseThenLinkedFile(rejected);
  const fallback = await cycle(rejected);
  assert.equal(edits(rejected).length, 1);
  assert.equal(testPosts(rejected).length, 2);
  assert.match(testPosts(rejected)[1].body.content, /CurseForge notes/);
  assert.ok(fallback.failed.includes('curseforge:42'));

  const uncertain = await world({ patchStatus: 500 });
  await postedReleaseThenLinkedFile(uncertain);
  const held = await cycle(uncertain);
  assert.equal(edits(uncertain).length, 1);
  assert.equal(testPosts(uncertain).length, 1);
  assert.ok(held.failed.includes('curseforge:42'));
  const db = new DatabaseSync(uncertain.db);
  try { assert.equal(db.prepare("SELECT state FROM cf_announcements WHERE project_id='42' AND file_id=11").get().state, 'ambiguous'); }
  finally { db.close(); }
});

test('a CurseForge-first message can be edited when the queued GitHub delivery is later sent', async () => {
  const w = await world({ postStatuses: [429] });
  await baselineAll(w);
  w.ghState.releases.unshift(release(2, 'v2'));
  w.cfState.files[42] = [cfFile(10), cfFile(11)];
  w.cfState.changelogs['42:11'] = linkHtml('v2');
  w.now = Date.now() / 1000;
  const first = await cycle(w);
  assert.equal(first.failed.length, 0);
  assert.equal(testPosts(w).length, 2);
  assert.equal(edits(w).length, 0);
  w.now += 2;
  const second = await cycle(w);
  assert.equal(second.failed.length, 0);
  assert.equal(testPosts(w).length, 2);
  assert.equal(edits(w).length, 1);
  assert.equal(edits(w)[0].url, `/channels/${CHANNEL}/messages/${FIRST_MESSAGE}`);
  assert.ok(edits(w)[0].body.content.includes(`Full release: ${releaseLink('v2')}`));
  assert.ok(edits(w)[0].body.content.includes('Full file: https://www.curseforge.com/minecraft/mc-mods/project-42/files/11'));
});

test('a restart does not repeat the paired edit or post another message', async () => {
  const w = await world();
  await postedReleaseThenLinkedFile(w);
  assert.equal((await cycle(w)).failed.length, 0);
  assert.equal(edits(w).length, 1);
  assert.equal((await cycle(w)).failed.length, 0);
  assert.equal(edits(w).length, 1);
  assert.equal(testPosts(w).length, 1);
});

test('an association failure is logged and does not stop another source delivery', async () => {
  const w = await world();
  await baselineAll(w);
  await baselineCurseforge(w, '43');
  w.cfState.files[42] = [cfFile(10), cfFile(11)];
  w.cfState.changelogs['42:11'] = linkHtml('v9');
  assert.equal((await cycle(w)).failed.length, 0);
  assert.equal(testPosts(w).length, 1);
  const tamper = new DatabaseSync(w.db);
  tamper.prepare("UPDATE cf_file_evidence SET candidate_links='not json' WHERE project_id='42' AND file_id=11").run();
  tamper.close();
  w.cfState.files[43] = [cfFile(30, { modId: 43 }), cfFile(31, { modId: 43 })];
  const logs = [], result = await cycle(w, logs);
  assert.equal(result.failed.length, 0);
  assert.ok(logs.some(line => line.includes('Automatic release association skipped')));
  assert.equal(testPosts(w).length, 2);
  assert.match(testPosts(w)[1].body.content, /example-31\.jar/);
});
