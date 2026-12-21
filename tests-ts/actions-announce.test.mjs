import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

const servers = [], dirs = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function stub(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => { requests.push({ method: request.method, url: request.url, body }); handler(request, response); });
  });
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
const send = (response, status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
const hookId = '111111111111111111', secret = 'webhook-secret-for-actions-test-abcdefghijklmnop', channel = '123456789012345678';
const cfFile = (id, releaseType = 1) => ({
  id, gameId: 432, modId: 42, isAvailable: true, displayName: `Mod ${id}`, fileName: `mod-${id}.jar`, releaseType, fileStatus: 4,
  fileDate: '2026-12-01T10:00:00Z', downloadUrl: `https://edge.forgecdn.net/files/42/${id}/mod-${id}.jar`, gameVersions: ['1.21.1', 'NeoForge']
});
function run(env, config) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--no-warnings', 'scripts/actions-announce.mjs', config], { env: { PATH: process.env.PATH, ...env } });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { out += chunk; });
    child.on('close', code => resolve({ code, out }));
  });
}

test('the Actions pass baselines new sources silently, then posts only new files as webhook embeds with the look', async () => {
  const files = [cfFile(10)];
  const curseforge = await stub((request, response) => {
    if (request.url === '/v1/mods/42') return send(response, 200, { data: { id: 42, gameId: 432, links: { websiteUrl: 'https://www.curseforge.com/minecraft/mc-mods/mod' } } });
    if (request.url === '/v1/mods/42/files?index=0&pageSize=50') return send(response, 200, { data: files, pagination: { index: 0, pageSize: 50, resultCount: files.length, totalCount: files.length } });
    if (/\/changelog$/.test(request.url)) return send(response, 200, { data: '<p>New ores</p>' });
    send(response, 404, {});
  });
  let next = 0;
  const discord = await stub((request, response) => {
    if (request.method === 'GET') return send(response, 200, { id: hookId, channel_id: channel });
    send(response, 200, { id: String(300000000000000000n + BigInt(next++)) });
  });
  const dir = mkdtempSync(join(tmpdir(), 'mcp-actions-')); dirs.push(dir);
  const config = join(dir, 'sources.json');
  writeFileSync(config, JSON.stringify({ sources: [{ projectId: '42', name: 'Mod', types: ['release', 'beta'], look: { color: '#3BA55C', image: 'https://raw.githubusercontent.com/o/r/main/banner.png' } }] }));
  const env = {
    DASHBOARD_DB: join(dir, 'state.db'), DISCORD_WEBHOOK_URL: `https://discord.com/api/webhooks/${hookId}/${secret}`, CURSEFORGE_API_KEY: 'cf-key-never-print',
    DISCORD_MESSAGE_FORMAT: 'embed', POLL_INTERVAL_SECONDS: '300', CURSEFORGE_API_BASE: curseforge.baseUrl, DISCORD_API_BASE: discord.baseUrl
  };
  const first = await run(env, config);
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /Added Mod \(42\); existing files baselined, nothing posted/);
  assert.equal(discord.requests.filter(request => request.method === 'POST').length, 0);

  files.unshift(cfFile(11, 2));
  const second = await run(env, config);
  assert.equal(second.code, 0, second.out);
  assert.doesNotMatch(second.out, /Added Mod/);
  const posts = discord.requests.filter(request => request.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, `/webhooks/${hookId}/${secret}?wait=true&with_components=true`);
  const body = JSON.parse(posts[0].body);
  assert.equal(body.embeds[0].title, 'Mod: Mod 11');
  assert.equal(body.embeds[0].color, 0x3ba55c);
  assert.deepEqual(body.embeds[0].image, { url: 'https://raw.githubusercontent.com/o/r/main/banner.png' });
  assert.deepEqual(body.embeds[0].fields.slice(0, 3).map(field => field.value), ['1.21.1', 'NeoForge', 'Beta']);
  assert.deepEqual(body.allowed_mentions, { parse: [] });

  const third = await run(env, config);
  assert.equal(third.code, 0, third.out);
  assert.equal(discord.requests.filter(request => request.method === 'POST').length, 1);
  for (const result of [first, second, third]) { assert.equal(result.out.includes(secret), false); assert.equal(result.out.includes('cf-key-never-print'), false); }
});

test('a bad project ID fails the run but the other mods are still set up and announced', async () => {
  const curseforge = await stub((request, response) => {
    if (request.url === '/v1/mods/42') return send(response, 200, { data: { id: 42, gameId: 432, links: { websiteUrl: 'https://www.curseforge.com/minecraft/mc-mods/mod' } } });
    if (request.url === '/v1/mods/42/files?index=0&pageSize=50') return send(response, 200, { data: [cfFile(10)], pagination: { index: 0, pageSize: 50, resultCount: 1, totalCount: 1 } });
    send(response, 404, {});
  });
  const discord = await stub((request, response) => send(response, 200, request.method === 'GET' ? { id: hookId, channel_id: channel } : { id: '300000000000000000' }));
  const dir = mkdtempSync(join(tmpdir(), 'mcp-actions-')); dirs.push(dir);
  const config = join(dir, 'sources.json');
  writeFileSync(config, JSON.stringify({ sources: [{ projectId: '99', name: 'Missing' }, { projectId: '42', name: 'Mod' }] }));
  const env = { DASHBOARD_DB: join(dir, 'state.db'), DISCORD_WEBHOOK_URL: `https://discord.com/api/webhooks/${hookId}/${secret}`, CURSEFORGE_API_KEY: 'k', CURSEFORGE_API_BASE: curseforge.baseUrl, DISCORD_API_BASE: discord.baseUrl };
  const result = await run(env, config);
  assert.equal(result.code, 1);
  assert.match(result.out, /Could not set up Missing \(99\)/);
  assert.match(result.out, /Added Mod \(42\)/);
  assert.match(result.out, /Cycle finished: 1 source\(s\), 0 failure\(s\)/);
});

test('missing secrets are a usage error, not a crash', async () => {
  const result = await run({}, 'deploy/durdy-workshop/sources.json');
  assert.equal(result.code, 2);
  assert.match(result.out, /DISCORD_WEBHOOK_URL/);
});
