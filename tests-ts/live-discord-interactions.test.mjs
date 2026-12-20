import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { commandDefinition } from '../dist/commands.js';
import { createGithubProvider } from '../dist/live/github.js';
import { createInteractionBridge } from '../dist/live/discord-interactions.js';
import { createLiveInteractionDeps } from '../dist/live/discord-gateway-runtime.js';
import { serveWorker } from '../dist/worker-cli.js';
import { listSources } from '../dist/sources.js';

const servers = [], dirs = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const token = 'gateway-bot-token-secret', interactionToken = 'interaction-token-secret';
const applicationId = '111111111111111111', guildId = '222222222222222222', adminId = '333333333333333333', channel = '123456789012345678';
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'gateway-interactions-')); dirs.push(dir); return join(dir, 'state.db'); };
function send(response, status, body = {}) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}
async function stub(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: request.method, url: request.url, headers: request.headers, body: text ? JSON.parse(text) : undefined });
      Promise.resolve().then(() => handler(request, response)).catch(() => send(response, 500));
    });
  });
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
async function discordStub(behavior = {}) {
  return stub((request, response) => {
    if (request.method === 'POST' && behavior.callbackStatus) return send(response, behavior.callbackStatus, { message: behavior.callbackMessage ?? 'callback failed' });
    if (request.method === 'PATCH' && behavior.patchStatus) return send(response, behavior.patchStatus, { message: behavior.patchMessage ?? 'patch failed' });
    if (request.method === 'POST' && request.url.startsWith('/channels/')) return send(response, 200, { id: '456789012345678901' });
    if (request.method === 'POST') return send(response, 204);
    if (request.method === 'PATCH' || request.method === 'PUT') return send(response, 200, {});
    send(response, 404, {});
  });
}
const optionList = object => Object.entries(object).map(([name, value]) => ({ name, type: typeof value === 'boolean' ? 5 : 3, value }));
function interaction(subcommand, options = {}, extra = {}) {
  return {
    id: extra.id ?? '444444444444444444', token: interactionToken, type: 2, guild_id: guildId,
    member: { permissions: '8', user: { id: adminId } },
    data: { name: 'patchrunner', options: [{ name: subcommand, type: 1, options: optionList(options) }] },
    ...extra
  };
}
function depsFor(overrides = {}) {
  return { readFixture: () => { throw new Error('fixture unavailable'); }, ...overrides };
}
function bridgeFor(db, baseUrl, logs, deps = depsFor(), options = {}) {
  return createInteractionBridge({
    token, applicationId, guildId, adminUserIds: [adminId], dbPath: db, deps, baseUrl,
    log: line => logs.push(line), ...options
  });
}
const patches = api => api.requests.filter(row => row.method === 'PATCH');
const callbacks = api => api.requests.filter(row => row.method === 'POST');
const addOptions = { provider: 'github', id: 'owner/repo', name: 'Repo', channel };

test('command registration is a guild-scoped PUT with the exact command definition and bot authorization', async () => {
  const api = await discordStub(), logs = [], db = temp();
  await bridgeFor(db, api.baseUrl, logs).registerCommands();
  assert.equal(api.requests.length, 1);
  assert.equal(api.requests[0].method, 'PUT');
  assert.equal(api.requests[0].url, `/applications/${applicationId}/guilds/${guildId}/commands`);
  assert.equal(api.requests[0].headers.authorization, `Bot ${token}`);
  assert.deepEqual(api.requests[0].body, [commandDefinition]);
});

test('deferred callback precedes the router and status/list replies are patched ephemeral without mentions', async () => {
  const api = await discordStub(), logs = [], db = temp(), bridge = bridgeFor(db, api.baseUrl, logs, depsFor({ allowedUserIds: ['999999999999999999'] }));
  await bridge.onDispatch('INTERACTION_CREATE', interaction('status'));
  await bridge.onDispatch('INTERACTION_CREATE', interaction('list', {}, { id: '444444444444444445' }));
  assert.equal(callbacks(api).length, 2);
  assert.equal(patches(api).length, 2);
  for (const [index, request] of patches(api).entries()) {
    assert.equal(request.url, `/webhooks/${applicationId}/${interactionToken}/messages/@original`);
    assert.deepEqual(request.body, { content: 'No sources configured.', allowed_mentions: { parse: [] } });
    assert.ok(request.body.content.length <= 2000);
  }
  assert.equal(api.requests[0].method, 'POST');
  assert.equal(api.requests[1].method, 'PATCH');
  assert.equal(api.requests[2].method, 'POST');
  assert.deepEqual(callbacks(api)[0].body, { type: 5, data: { flags: 64 } });
});

test('registration failures are redacted and live command deps restrict test sends to the test channel', async () => {
  const failing = createInteractionBridge({ token, applicationId, guildId, adminUserIds: [adminId], dbPath: temp(), deps: depsFor(), baseUrl: 'http://discord.invalid', fetch: async () => new Response(JSON.stringify({ message: `bad ${token}` }), { status: 401 }) });
  await assert.rejects(failing.registerCommands(), error => {
    assert.equal(error.message.includes(token), false);
    assert.match(error.message, /\[redacted\]/);
    return true;
  });

  const api = await discordStub(), db = temp();
  const composition = createLiveInteractionDeps({
    DASHBOARD_DB: db, DISCORD_BOT_TOKEN: token, DISCORD_TEST_CHANNEL_ID: channel, DISCORD_ALERT_CHANNEL_ID: '223456789012345678', DISCORD_API_BASE: api.baseUrl
  });
  try {
    assert.deepEqual(composition.deps.testChannels, [channel]);
    const denied = await composition.deps.sendTest({ channel: '223456789012345678', content: 'x', allowedMentions: { parse: [] } });
    assert.equal(denied.state, 'failed');
    assert.equal(api.requests.length, 0);
    const sent = await composition.deps.sendTest({ channel, content: 'x', allowedMentions: { parse: [] } });
    assert.equal(sent.state, 'sent');
    assert.equal(api.requests.length, 1);
    assert.deepEqual(api.requests[0].body.allowed_mentions, { parse: [] });
  } finally { composition.close(); }
});

test('wrong guild and duplicate interactions are ignored without router work', async () => {
  const api = await discordStub(), logs = [], db = temp();
  let reads = 0;
  const bridge = bridgeFor(db, api.baseUrl, logs, depsFor({ readSource: async () => { reads += 1; return {}; } }));
  await bridge.onDispatch('READY', interaction('list'));
  await bridge.onDispatch('INTERACTION_CREATE', interaction('list', {}, { guild_id: '999999999999999999' }));
  await bridge.onDispatch('INTERACTION_CREATE', interaction('list'));
  await bridge.onDispatch('INTERACTION_CREATE', interaction('list'));
  assert.equal(api.requests.length, 2);
  assert.equal(reads, 0);
  assert.equal(patches(api)[0].body.content, 'No sources configured.');
});

test('non-allow-listed users are denied without running the router or changing state', async () => {
  const api = await discordStub(), logs = [], db = temp();
  let reads = 0;
  const bridge = bridgeFor(db, api.baseUrl, logs, depsFor({ readSource: async () => { reads += 1; return {}; } }));
  const outsider = interaction('add', addOptions, { member: { permissions: '8', user: { id: '555555555555555555' } } });
  await bridge.onDispatch('INTERACTION_CREATE', outsider);
  assert.equal(reads, 0);
  assert.deepEqual(listSources(db), []);
  assert.equal(patches(api)[0].body.content, 'Not authorized');

  const notAdministrator = interaction('add', addOptions, { id: '444444444444444446', member: { permissions: '0', user: { id: adminId } } });
  await bridge.onDispatch('INTERACTION_CREATE', notAdministrator);
  assert.equal(reads, 0);
  assert.deepEqual(listSources(db), []);
  assert.match(patches(api)[1].body.content, /must be a server administrator/);
});

test('callback failure prevents router execution and state changes, with both tokens redacted from logs', async () => {
  const api = await discordStub({ callbackStatus: 403, callbackMessage: `bad ${token} and ${interactionToken}` }), logs = [], db = temp();
  let reads = 0;
  const bridge = bridgeFor(db, api.baseUrl, logs, depsFor({ readSource: async () => { reads += 1; return {}; } }));
  await bridge.onDispatch('INTERACTION_CREATE', interaction('add', addOptions));
  assert.equal(api.requests.length, 1);
  assert.equal(reads, 0);
  assert.deepEqual(listSources(db), []);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes(token), false);
  assert.equal(logs[0].includes(interactionToken), false);
  assert.match(logs[0], /\[redacted\]/);
});

test('a throwing interaction handler is replaced by a generic ephemeral failure', async () => {
  const api = await discordStub(), logs = [], db = temp(), bridge = bridgeFor(db, api.baseUrl, logs);
  const broken = interaction('list');
  Object.defineProperty(broken, 'data', { get() { throw new Error(`explode ${interactionToken}`); } });
  await bridge.onDispatch('INTERACTION_CREATE', broken);
  assert.equal(patches(api).length, 1);
  assert.match(patches(api)[0].body.content, /The command failed/);
  assert.equal(patches(api)[0].body.content.includes(interactionToken), false);
  assert.equal(logs.join('\n').includes(interactionToken), false);
});

test('add uses a live GitHub readSource and baselines without posting to a channel', async () => {
  const github = await stub((request, response) => {
    if (request.url === '/repos/owner/repo') return send(response, 200, { id: 123, full_name: 'owner/repo', private: false });
    if (request.url === '/repos/owner/repo/releases?per_page=100') return send(response, 200, [{ id: 1, draft: false, prerelease: false, published_at: '2026-12-02T00:00:00Z', tag_name: 'v1', html_url: 'https://github.com/owner/repo/releases/tag/v1', name: 'Version 1', body: 'Notes' }]);
    send(response, 404, {});
  });
  const api = await discordStub(), logs = [], db = temp();
  const readSource = createGithubProvider({ baseUrl: github.baseUrl });
  const deps = depsFor({ readSource: ref => readSource(ref.source) });
  const bridge = bridgeFor(db, api.baseUrl, logs, deps);
  await bridge.onDispatch('INTERACTION_CREATE', interaction('add', addOptions));
  assert.match(patches(api)[0].body.content, /Source added and baselined/);
  assert.equal(listSources(db).length, 1);
  assert.equal(api.requests.some(row => row.url.startsWith('/channels/')), false);
});

test('worker opt-in wiring registers commands, starts the gateway and stops it with the worker', async () => {
  const api = await discordStub(), db = temp(), gateways = [];
  const env = {
    DASHBOARD_DB: db, DISCORD_BOT_TOKEN: token, DISCORD_TEST_CHANNEL_ID: channel, DISCORD_API_BASE: api.baseUrl,
    DISCORD_APPLICATION_ID: applicationId, DISCORD_GUILD_ID: guildId, DISCORD_ADMIN_USER_ID: adminId, POLL_INTERVAL_SECONDS: '60'
  };
  const factory = options => {
    const gateway = { options, started: 0, stopped: 0, start: async () => { gateway.started += 1; }, stop: async () => { gateway.stopped += 1; }, status: () => ({ state: 'ready', sequence: null, reconnects: 0 }) };
    gateways.push(gateway);
    return gateway;
  };
  const serving = serveWorker(env, () => {}, { gatewayFactory: factory });
  const deadline = Date.now() + 1500;
  while ((!gateways.length || !gateways[0].started) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(gateways[0].started, 1);
  process.emit('SIGTERM');
  await serving;
  assert.equal(gateways[0].stopped, 1);
  assert.equal(api.requests.filter(row => row.method === 'PUT').length, 1);
});

test('live gateway CLI refuses missing required environment before doing any work', async () => {
  const child = spawn(process.execPath, ['dist/live/discord-gateway-cli.js'], { env: { PATH: process.env.PATH, DISCORD_BOT_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stderr.on('data', chunk => { output += chunk; });
  const status = await new Promise(resolve => child.on('close', resolve));
  assert.equal(status, 1);
  assert.match(output, /Missing required environment/);
  assert.equal(output.includes(token), false);
});
