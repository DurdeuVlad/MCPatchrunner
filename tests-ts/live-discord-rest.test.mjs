import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { baseline } from '../dist/baseline.js';
import { enqueue, deliver } from '../dist/announce.js';
import { createDiscordSink, discordSinkFromEnv, loadOrCreateSinkId, sendAdminAlert } from '../dist/live/discord-rest.js';
import { embedPayload } from '../dist/discord-embed.js';

const servers = [], dirs = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function stub(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body });
      Promise.resolve().then(() => handler(request, response, requests.length, body)).catch(error => {
        if (!response.headersSent) response.writeHead(500);
        response.end(JSON.stringify({ error: String(error) }));
      });
    });
  });
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
function send(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
}
const token = 'discord-secret-token-never-print';
const channel = '123456789012345678', otherChannel = '234567890123456789', messageId = '345678901234567890';
const message = (content = 'Release notes', target = channel) => ({ channel: target, content, allowedMentions: { parse: [] } });
const sinkFor = (baseUrl, options = {}) => createDiscordSink({ baseUrl, token, timeoutMs: 3000, allowedChannels: [channel], ...options });
function tempDir() { const dir = mkdtempSync(join(tmpdir(), 'mcpatch-discord-')); dirs.push(dir); return dir; }

test('posts the exact mention-safe body with bot authorization and returns sent', async () => {
  const api = await stub((request, response) => {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, `/channels/${channel}/messages`);
    assert.equal(request.headers.authorization, `Bot ${token}`);
    assert.equal(request.headers['user-agent'], 'DiscordBot (https://github.com/DurdeuVlad/MCPatchrunner, 0.1.0)');
    assert.equal(request.headers['content-type'], 'application/json');
    send(response, 201, { id: messageId });
  });
  const sink = sinkFor(api.baseUrl), outcome = await sink(message('A safe release'));
  assert.deepEqual(outcome, { state: 'sent', messageId });
  assert.match(sink.outboxId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(api.requests.length, 1);
  assert.deepEqual(JSON.parse(api.requests[0].body), { content: 'A safe release', allowed_mentions: { parse: [] } });
  assert.equal(JSON.stringify(outcome).includes(token), false);
});

test('invalid messages and non-allow-listed channels fail locally without a request', async () => {
  const api = await stub((request, response) => send(response, 500, {}));
  const sink = sinkFor(api.baseUrl);
  const cases = [
    message('x', otherChannel), message('x', '0'), message(''), message('x'.repeat(2001)),
    { ...message('x'), allowedMentions: { parse: ['users'] } }
  ];
  for (const item of cases) {
    const outcome = await sink(item);
    assert.equal(outcome.state, 'failed');
    assert.equal(JSON.stringify(outcome).includes(token), false);
  }
  assert.equal((await sink.edit('not-a-message', message())).state, 'failed');
  assert.equal(api.requests.length, 0);
  assert.throws(() => discordSinkFromEnv({ DISCORD_BOT_TOKEN: token }), /allow-list is empty/);
});

test('client and permission failures are definitive with truncated redacted Discord details', async () => {
  const statuses = [400, 401, 403, 404];
  const api = await stub((request, response, count) => send(response, statuses[count - 1], { code: 50001, message: `bad request using ${token}` }));
  const sink = sinkFor(api.baseUrl);
  for (let index = 0; index < statuses.length; index++) {
    const outcome = await sink(message());
    assert.equal(outcome.state, 'failed');
    assert.match(outcome.reason, /50001/);
    assert.match(outcome.reason, /\[redacted\]/);
    assert.equal(outcome.reason.includes(token), false);
    assert.ok(outcome.reason.length <= 180);
  }
  assert.equal(api.requests.length, statuses.length);
});

test('rate limits produce queued retry outcomes from JSON or headers with a sane cap', async () => {
  const bodies = [
    response => send(response, 429, { retry_after: 2.5, global: true }),
    response => send(response, 429, {}, { 'retry-after': '4' }),
    response => send(response, 429, { retry_after: 999999 })
  ];
  const api = await stub((request, response, count) => bodies[count - 1](response));
  const sink = sinkFor(api.baseUrl), expected = [2.5, 4, 86400];
  for (const delay of expected) {
    const before = Date.now() / 1000, outcome = await sink(message()), after = Date.now() / 1000;
    assert.equal(outcome.state, 'queued');
    assert.ok(outcome.retryAt >= before + delay, `${outcome.retryAt} before ${before + delay}`);
    assert.ok(outcome.retryAt <= after + delay + 0.1, `${outcome.retryAt} after ${after + delay}`);
  }
  assert.equal(api.requests.length, 3);
});

test('server errors, malformed success, redirects, network errors and timeouts are ambiguous', async () => {
  const unavailable = await stub((request, response) => send(response, 503, {}));
  assert.equal((await sinkFor(unavailable.baseUrl)(message())).state, 'ambiguous');
  const malformed = await stub((request, response) => send(response, 200, '{broken'));
  assert.equal((await sinkFor(malformed.baseUrl)(message())).state, 'ambiguous');
  const wrongShape = await stub((request, response) => send(response, 200, { id: '0' }));
  assert.equal((await sinkFor(wrongShape.baseUrl)(message())).state, 'ambiguous');
  const redirected = await stub((request, response) => { response.writeHead(301, { location: 'http://example.invalid/' }); response.end(); });
  assert.equal((await sinkFor(redirected.baseUrl)(message())).state, 'ambiguous');
  const failingFetch = async () => { throw new Error(`network failed using Bot ${token}`); };
  const network = await createDiscordSink({ fetch: failingFetch, token, baseUrl: 'http://127.0.0.1:1', allowedChannels: [channel] })(message());
  assert.equal(network.state, 'ambiguous');
  assert.equal(network.reason.includes(token), false);
  assert.match(network.reason, /\[redacted\]/);
  const hangingFetch = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const timeout = await createDiscordSink({ fetch: hangingFetch, token, timeoutMs: 5, baseUrl: 'http://127.0.0.1:1', allowedChannels: [channel] })(message());
  assert.equal(timeout.state, 'ambiguous');
});

test('edits patch the exact message and mismatched returned IDs are ambiguous', async () => {
  const api = await stub((request, response, count, body) => {
    assert.equal(request.method, 'PATCH');
    assert.equal(request.url, `/channels/${channel}/messages/${messageId}`);
    assert.deepEqual(JSON.parse(body), { content: 'edited release', allowed_mentions: { parse: [] } });
    send(response, 200, { id: count === 1 ? messageId : otherChannel });
  });
  const sink = sinkFor(api.baseUrl);
  assert.deepEqual(await sink.edit(messageId, message('edited release')), { state: 'sent', messageId });
  assert.equal((await sink.edit(messageId, message('edited release'))).state, 'ambiguous');
  assert.equal(api.requests.length, 2);
});

test('sink identity persists, environment allow-lists are enforced, and admin alerts stay plain', async () => {
  const dir = tempDir(), db = join(dir, 'state.db');
  const first = loadOrCreateSinkId(db), second = loadOrCreateSinkId(db);
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.throws(() => discordSinkFromEnv({ DISCORD_BOT_TOKEN: token, DISCORD_TEST_CHANNEL_ID: 'abc' }), /snowflake/);
  assert.throws(() => discordSinkFromEnv({}), /DISCORD_BOT_TOKEN/);
  assert.doesNotThrow(() => discordSinkFromEnv({ DISCORD_BOT_TOKEN: token, DISCORD_ALLOW_ANY_CHANNEL: '1' }));
  const api = await stub((request, response, count, body) => {
    assert.deepEqual(JSON.parse(body), { content: 'Plain alert', allowed_mentions: { parse: [] } });
    send(response, 200, { id: messageId });
  });
  const sink = discordSinkFromEnv({ DISCORD_BOT_TOKEN: token, DISCORD_TEST_CHANNEL_ID: channel }, { baseUrl: api.baseUrl, outboxId: first });
  assert.equal(sink.outboxId, first);
  assert.deepEqual(await sendAdminAlert(sink, channel, 'Plain alert'), { state: 'sent', messageId });
});

test('embed format posts and edits the embed layout of the stored text; alerts stay plain; the format is validated', async () => {
  const content = 'Gatehouse — Version 2 (v2)\nFixed the gate.\nFull release: https://github.com/owner/repo/releases/tag/v2';
  const look = { color: 0x3ba55c, imageUrl: 'https://raw.githubusercontent.com/o/r/main/banner.png' };
  const api = await stub((request, response) => send(response, request.method === 'POST' ? 201 : 200, { id: messageId }));
  const sink = discordSinkFromEnv({ DISCORD_BOT_TOKEN: token, DISCORD_TEST_CHANNEL_ID: channel, DISCORD_MESSAGE_FORMAT: 'embed' }, { baseUrl: api.baseUrl });
  assert.deepEqual(await sink({ ...message(content), look }), { state: 'sent', messageId });
  assert.deepEqual(await sink.edit(messageId, { ...message(content), look }), { state: 'sent', messageId });
  assert.deepEqual(await sendAdminAlert(sink, channel, 'Plain alert'), { state: 'sent', messageId });
  const [post, edit, alert] = api.requests.map(request => JSON.parse(request.body));
  assert.deepEqual(post, embedPayload(content, look));
  assert.deepEqual(edit, post);
  assert.equal(post.content, '');
  assert.deepEqual(post.allowed_mentions, { parse: [] });
  assert.deepEqual(post.embeds[0].image, { url: look.imageUrl });
  assert.deepEqual(post.components[0].components[0], { type: 2, style: 5, label: 'GitHub release', url: 'https://github.com/owner/repo/releases/tag/v2' });
  assert.deepEqual(alert, { content: 'Plain alert', allowed_mentions: { parse: [] } });
  assert.throws(() => discordSinkFromEnv({ DISCORD_BOT_TOKEN: token, DISCORD_TEST_CHANNEL_ID: channel, DISCORD_MESSAGE_FORMAT: 'html' }), /DISCORD_MESSAGE_FORMAT/);
  assert.throws(() => createDiscordSink({ token, allowedChannels: [channel], format: 'html' }), /format/);
  const plain = await stub((request, response, count, body) => { assert.deepEqual(JSON.parse(body), { content, allowed_mentions: { parse: [] } }); send(response, 201, { id: messageId }); });
  assert.equal((await sinkFor(plain.baseUrl)({ ...message(content), look })).state, 'sent');
});

test('webhook mode posts and edits through the webhook with components, checks its channel and never leaks the URL secret', async () => {
  const hookId = '111111111111111111', secret = 'webhook-secret-token-never-print-abcdefghijklmnop';
  const webhookUrl = `https://discord.com/api/webhooks/${hookId}/${secret}`;
  const api = await stub((request, response) => {
    assert.equal(request.headers.authorization, undefined);
    if (request.method === 'GET') return send(response, 200, { id: hookId, channel_id: channel });
    send(response, 200, { id: messageId });
  });
  const sink = discordSinkFromEnv({ DISCORD_WEBHOOK_URL: webhookUrl, DISCORD_MESSAGE_FORMAT: 'embed' }, { baseUrl: api.baseUrl });
  const content = 'Mod — 1.0\nNotes\nFull file: https://www.curseforge.com/minecraft/mc-mods/mod/files/1';
  assert.deepEqual(await sink(message(content)), { state: 'sent', messageId });
  assert.deepEqual(await sink.edit(messageId, message(content)), { state: 'sent', messageId });
  const wrong = await sink(message(content, otherChannel));
  assert.deepEqual(wrong, { state: 'failed', reason: 'Discord channel is not the webhook channel' });
  assert.deepEqual(api.requests.map(request => `${request.method} ${request.url}`), [
    `GET /webhooks/${hookId}/${secret}`,
    `POST /webhooks/${hookId}/${secret}?wait=true&with_components=true`,
    `PATCH /webhooks/${hookId}/${secret}/messages/${messageId}?with_components=true`
  ]);
  assert.deepEqual(JSON.parse(api.requests[1].body), embedPayload(content));
  assert.throws(() => discordSinkFromEnv({ DISCORD_WEBHOOK_URL: 'https://evil.example/api/webhooks/1/2' }), /DISCORD_WEBHOOK_URL/);
  assert.throws(() => discordSinkFromEnv({ DISCORD_WEBHOOK_URL: webhookUrl, DISCORD_BOT_TOKEN: token }), /not both/);
  const gone = await stub((request, response) => send(response, 404, { message: `Unknown Webhook ${secret}`, code: 10015 }));
  const dead = await discordSinkFromEnv({ DISCORD_WEBHOOK_URL: webhookUrl }, { baseUrl: gone.baseUrl })(message());
  assert.equal(dead.state, 'failed');
  assert.equal(JSON.stringify(dead).includes(secret), false);
  const down = await discordSinkFromEnv({ DISCORD_WEBHOOK_URL: webhookUrl }, { baseUrl: 'http://127.0.0.1:1' })(message());
  assert.equal(down.state, 'queued');
});

const release = (id, extra = {}) => ({ id: String(id), draft: false, prerelease: false, published_at: `2026-01-0${id}T00:00:00Z`, tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, name: `Version ${id}`, body: 'Details', ...extra });
const fixture = releases => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases, next: null }] });
function deliveryDb() {
  const db = join(tempDir(), 'state.db');
  baseline(db, 'owner/repo', false, () => fixture([release(1)]));
  enqueue(db, 'owner/repo', channel, fixture([release(1), release(2)]));
  return db;
}
function deliveryRow(path) {
  const db = new DatabaseSync(path);
  try { return db.prepare('SELECT state,message_id,retry_at FROM announcements WHERE repository=? AND release_id=2').get('owner/repo'); }
  finally { db.close(); }
}

test('deliver records sent, queued retry, failed and ambiguous outcomes without unsafe resend', async () => {
  const sentApi = await stub((request, response) => send(response, 200, { id: messageId }));
  const sentDb = deliveryDb();
  assert.equal(await deliver(sentDb, 'owner/repo', sinkFor(sentApi.baseUrl)), 'complete');
  assert.equal(deliveryRow(sentDb).state, 'sent');
  assert.equal(deliveryRow(sentDb).message_id, messageId);

  const limitedApi = await stub((request, response, count) => count === 1 ? send(response, 429, { retry_after: 1 }) : send(response, 200, { id: messageId }));
  const limitedDb = deliveryDb(), limitedSink = sinkFor(limitedApi.baseUrl);
  assert.equal(await deliver(limitedDb, 'owner/repo', limitedSink), 'held: queued');
  assert.equal(deliveryRow(limitedDb).state, 'queued');
  assert.equal(await deliver(limitedDb, 'owner/repo', limitedSink), 'held: queued');
  assert.equal(limitedApi.requests.length, 1);
  assert.equal(await deliver(limitedDb, 'owner/repo', limitedSink, Date.now() / 1000 + 2), 'complete');
  assert.equal(limitedApi.requests.length, 2);
  assert.equal(deliveryRow(limitedDb).state, 'sent');

  const failedApi = await stub((request, response) => send(response, 403, { code: 50013, message: 'Missing Permissions' }));
  const failedDb = deliveryDb(), failedSink = sinkFor(failedApi.baseUrl);
  assert.equal(await deliver(failedDb, 'owner/repo', failedSink), 'held: failed');
  assert.equal(deliveryRow(failedDb).state, 'failed');
  assert.equal(await deliver(failedDb, 'owner/repo', failedSink), 'held: failed');
  assert.equal(failedApi.requests.length, 1);

  const ambiguousApi = await stub((request, response) => send(response, 503, {}));
  const ambiguousDb = deliveryDb(), ambiguousSink = sinkFor(ambiguousApi.baseUrl);
  assert.equal(await deliver(ambiguousDb, 'owner/repo', ambiguousSink), 'held: ambiguous');
  assert.equal(deliveryRow(ambiguousDb).state, 'ambiguous');
  assert.equal(await deliver(ambiguousDb, 'owner/repo', ambiguousSink), 'held: ambiguous');
  assert.equal(ambiguousApi.requests.length, 1);
});

test('opt-in live Discord post and edit', { skip: !(process.env.LIVE === '1' && process.env.DISCORD_BOT_TOKEN && process.env.DISCORD_TEST_CHANNEL_ID) }, async () => {
  const sink = discordSinkFromEnv(process.env), target = process.env.DISCORD_TEST_CHANNEL_ID.trim();
  const content = `[LIVE TEST] MCPatchrunner Discord REST sink ${new Date().toISOString()}`;
  const sent = await sink({ channel: target, content, allowedMentions: { parse: [] } });
  assert.equal(sent.state, 'sent');
  console.log(`Live Discord test message ID: ${sent.messageId}`);
  const edited = await sink.edit(sent.messageId, { channel: target, content: `${content} (edited)`, allowedMentions: { parse: [] } });
  assert.equal(edited.state, 'sent');
  assert.equal(edited.messageId, sent.messageId);
});
