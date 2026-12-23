import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { createOpenAiProvider, MAX_OUTPUT_TOKENS } from '../dist/live/openai.js';
import { budgetAllows, monthSpend, overBudget, pricesFromEnv, recordSpend } from '../dist/ai-spend.js';
import { setAiSettings } from '../dist/ai-settings.js';
import { addSource } from '../dist/sources.js';
import { runWorkerOnce } from '../dist/worker-cli.js';
import { collectEvidence } from '../dist/evidence.js';
import { generateReport } from '../dist/luna.js';
import { writeAnnouncement } from '../dist/terra.js';

const servers = [], dirs = [];
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'live-openai-')); dirs.push(dir); return join(dir, 'state.db'); };
const KEY = 'sk-test-secret-DO-NOT-LEAK-12345', CHANNEL = '123456789012345678';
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
      const body = text ? JSON.parse(text) : undefined;
      request.body = body;
      requests.push({ url: request.url, method: request.method, headers: request.headers, body });
      Promise.resolve(handler(request, response, requests.length)).catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
    });
  });
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
const responseBody = text => ({ output: [{ type: 'message', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 } });
const request = { model: 'luna-test', instructions: 'instructions', input: 'input', timeoutMs: 1000 };

test('Responses API request shape, authorization, text extraction, usage and cost math are exact', async () => {
  const api = await stub((request, response) => send(response, 200, responseBody('{"ok":true}')));
  const usage = [];
  const provider = createOpenAiProvider({ apiKey: KEY, baseUrl: api.baseUrl, prices: { 'luna-test': { inputPerMTok: 1000, outputPerMTok: 2000 } }, onUsage: row => usage.push(row) });
  const result = await provider.complete(request, new AbortController().signal);
  assert.equal(result.text, '{"ok":true}');
  assert.equal(api.requests.length, 1);
  const seen = api.requests[0];
  assert.equal(seen.url, '/v1/responses');
  assert.equal(seen.method, 'POST');
  assert.equal(seen.headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(seen.body, { model: 'luna-test', instructions: 'instructions', input: 'input', store: false, max_output_tokens: MAX_OUTPUT_TOKENS });
  assert.equal(usage.length, 1);
  assert.equal(usage[0].inputTokens, 120);
  assert.equal(usage[0].outputTokens, 30);
  assert.ok(Math.abs(usage[0].costUsd - 0.18) < 0.000000001);
});

test('authentication, rate-limit, server, malformed and network errors are provider errors without the key', async () => {
  for (const [status, pattern] of [[401, /authentication|permission/], [429, /rate limit/], [503, /server error/]]) {
    const api = await stub((request, response) => send(response, status, { error: `echo ${KEY}` }));
    const provider = createOpenAiProvider({ apiKey: KEY, baseUrl: api.baseUrl });
    await assert.rejects(() => provider.complete(request, new AbortController().signal), error => {
      assert.match(error.message, pattern);
      assert.ok(!error.message.includes(KEY));
      return true;
    });
  }
  const malformed = await stub((request, response) => send(response, 200, '{broken'));
  await assert.rejects(() => createOpenAiProvider({ apiKey: KEY, baseUrl: malformed.baseUrl }).complete(request, new AbortController().signal), /malformed JSON/);
  const badUsage = await stub((request, response) => send(response, 200, { output: [], usage: { input_tokens: 'x' } }));
  await assert.rejects(() => createOpenAiProvider({ apiKey: KEY, baseUrl: badUsage.baseUrl }).complete(request, new AbortController().signal), /malformed usage/);
  const failingFetch = async () => { throw new Error(`network echo ${KEY}`); };
  await assert.rejects(() => createOpenAiProvider({ apiKey: KEY, fetch: failingFetch, baseUrl: 'http://127.0.0.1:1' }).complete(request, new AbortController().signal), error => {
    assert.ok(!error.message.includes(KEY));
    return true;
  });
});

test('timeout aborts a hanging response and malformed successful output still records known usage', async () => {
  const hanging = await stub(async () => { await new Promise(() => {}); });
  await assert.rejects(() => createOpenAiProvider({ apiKey: KEY, baseUrl: hanging.baseUrl, timeoutMs: 20 }).complete(request, new AbortController().signal), /failed|timed out/);
  const external = new AbortController();
  setTimeout(() => external.abort(), 20);
  await assert.rejects(() => createOpenAiProvider({ apiKey: KEY, baseUrl: hanging.baseUrl, timeoutMs: 1000 }).complete(request, external.signal), /failed|timed out/);
  const usage = [];
  const malformedOutput = await stub((request, response) => send(response, 200, { output: [], usage: { input_tokens: 10, output_tokens: 2 } }));
  const provider = createOpenAiProvider({ apiKey: KEY, baseUrl: malformedOutput.baseUrl, prices: { 'luna-test': { inputPerMTok: 1, outputPerMTok: 1 } }, onUsage: row => usage.push(row) });
  await assert.rejects(() => provider.complete(request, new AbortController().signal), /malformed output/);
  assert.equal(usage.length, 1);
});

test('Terra uses basic text without a provider call when already over budget', async () => {
  const release = { id: '1', tag: 'v1', publishedAt: '2026-01-01T00:00:00Z', prerelease: false, draft: false };
  const pack = collectEvidence({ repository: { name: 'owner/repo', private: false }, releases: [release], release: { ...release, body: 'Startup improved.', url: 'https://github.com/owner/repo/releases/tag/v1' } });
  const report = { version: 1, changes: [{ text: 'Startup improved.', evidence: ['notes'] }], warnings: [], unknowns: [] };
  let calls = 0;
  const provider = { complete: async () => { calls++; return { text: '{}' }; } };
  const result = await writeAnnouncement(report, pack, { displayName: 'Repo', tag: 'v1', links: ['https://github.com/owner/repo/releases/tag/v1'] }, { enabled: true, model: 'terra-test', style: '', overBudget: true }, provider, 'basic text');
  assert.deepEqual([result.mode, result.attempts, calls], ['basic', 0, 0]);
  assert.match(result.reason, /budget/);
  assert.equal(result.content, 'basic text');
});

test('monthly spend, rollover and fail-closed budget decisions are correct', () => {
  const db = temp(), jan = Date.UTC(2026, 0, 31, 12) / 1000, feb = Date.UTC(2026, 1, 1) / 1000, mar = Date.UTC(2026, 2, 1) / 1000;
  recordSpend(db, { role: 'luna', model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0.4, at: jan }, () => jan);
  assert.equal(monthSpend(db, jan), 0.4);
  assert.equal(monthSpend(db, feb), 0);
  recordSpend(db, { role: 'terra', model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0.2, at: feb + 10 }, () => feb + 10);
  assert.ok(Math.abs(monthSpend(db, feb + 20) - 0.2) < 0.0000001);
  assert.equal(monthSpend(db, mar), 0);
  recordSpend(db, { role: 'luna', model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 9, at: mar + 10 }, () => mar + 10);
  assert.equal(monthSpend(db, feb + 20), 0.2);
  const prices = { m: { inputPerMTok: 1, outputPerMTok: 1 } };
  assert.equal(overBudget(db, feb + 20, undefined), true);
  assert.equal(overBudget(db, feb + 20, 0), true);
  assert.equal(overBudget(db, feb + 20, 0.2), true);
  assert.equal(budgetAllows(db, feb + 20, 1, 'm', 100, MAX_OUTPUT_TOKENS, prices, false), true);
  assert.equal(budgetAllows(db, feb + 20, 0.201, 'm', 100, MAX_OUTPUT_TOKENS, prices, false), false);
  assert.equal(budgetAllows(db, feb + 20, 1, 'unpriced', 1, 16, prices, false), false);
  assert.equal(budgetAllows(db, feb + 20, 1, 'unpriced', 1, 16, prices, true), true);
});

const rel = (id, stamp = '2026-12-02T00:00:00Z') => ({ id, draft: false, prerelease: false, published_at: stamp, tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: `Notes for ${id}. Startup improved.`, name: `Release ${id}` });
const ghFixture = releases => ({ repository: 'owner/repo', id: '123', public: true, pages: [{ releases, next: null }] });
async function githubApi(state) {
  return stub((request, response) => {
    if (request.url === '/repos/owner/repo') return send(response, 200, { id: 123, full_name: 'owner/repo', private: false });
    if (request.url === '/repos/owner/repo/releases?per_page=100') return send(response, 200, state.releases);
    send(response, 404, {});
  });
}
async function discordServer() {
  let next = 0;
  return stub((request, response) => request.method === 'POST' ? send(response, 200, { id: String(300000000000000000n + BigInt(next++)) }) : send(response, 404, {}));
}
const lunaAnswer = JSON.stringify({ version: 1, changes: [{ text: 'Startup improved.', evidence: ['notes'] }], warnings: [], unknowns: [] });
const terraAnswer = JSON.stringify({ version: 1, headline: 'Startup improved', summary: 'A concise supported release.', bullets: [{ text: 'Startup is faster.', evidence: ['notes'] }], warnings: [] });
function openAiHandler(request, response) {
  const payload = request.body.model === 'luna-test' ? lunaAnswer : terraAnswer;
  send(response, 200, responseBody(payload));
}
function settings(db, timeoutMs = 3000) {
  setAiSettings(db, {
    mode: 'ai', instructions: 'Be concise.',
    luna: { model: 'luna-test', credentialEnv: 'OPENAI_API_KEY', timeoutMs },
    terra: { model: 'terra-test', credentialEnv: 'OPENAI_API_KEY', timeoutMs }
  });
}
async function githubWorld(options = {}) {
  const state = { releases: [rel('1')] };
  const github = await githubApi(state), discord = await discordServer(), openai = await stub(options.openaiHandler ?? openAiHandler), db = temp();
  addSource(db, { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: CHANNEL, filters: { includePrereleases: false } }, () => ghFixture([rel('1')]));
  if (options.ai !== false) settings(db, options.aiTimeoutMs);
  const prices = JSON.stringify({ 'luna-test': { inputPerMTok: 1, outputPerMTok: 2 }, 'terra-test': { inputPerMTok: 1, outputPerMTok: 2 } });
  const env = {
    DASHBOARD_DB: db, DISCORD_BOT_TOKEN: 'discord-test-token', DISCORD_TEST_CHANNEL_ID: CHANNEL, GITHUB_API_BASE: github.baseUrl, DISCORD_API_BASE: discord.baseUrl,
    OPENAI_API_KEY: KEY, OPENAI_API_BASE: openai.baseUrl, AI_BUDGET_USD: '1', AI_PRICES_JSON: prices, ...options.env
  };
  state.releases.unshift(rel('2'));
  return { db, env, github, discord, openai };
}
const posts = api => api.requests.filter(row => row.method === 'POST').map(row => row.body);

test('end-to-end worker AI mode posts validated copy with the original link, records spend, and leaks no key', async () => {
  const w = await githubWorld(), logs = [];
  const result = await runWorkerOnce(w.env, line => logs.push(line));
  assert.equal(result.failed.length, 0);
  assert.equal(posts(w.discord).length, 1);
  const content = posts(w.discord)[0].content;
  assert.match(content, /^Repo — v2\n\*\*/);
  assert.match(content, /Startup improved/);
  assert.match(content, /Startup is faster\./);
  assert.match(content, /Full release: https:\/\/github\.com\/owner\/repo\/releases\/tag\/v2/);
  assert.ok(content.length <= 2000);
  assert.doesNotMatch(content, /@everyone|@here|<[@#&!]/);
  assert.equal(posts(w.discord)[0].allowed_mentions.parse.length, 0);
  assert.equal(w.openai.requests.length, 2);
  assert.deepEqual(w.openai.requests.map(row => row.body.model), ['luna-test', 'terra-test']);
  assert.ok(w.openai.requests.every(row => row.headers.authorization === `Bearer ${KEY}`));
  const db = new DatabaseSync(w.db);
  try {
    const rows = db.prepare('SELECT role,model,input_tokens,output_tokens,cost_usd FROM ai_spend ORDER BY role').all();
    assert.deepEqual(rows.map(row => row.role), ['luna', 'terra']);
    assert.ok(rows.every(row => row.input_tokens === 120 && row.output_tokens === 30 && !JSON.stringify(row).includes(KEY)));
    assert.ok(rows.every(row => Math.abs(row.cost_usd - 0.00018) < 0.000000001));
  } finally { db.close(); }
  assert.ok(!logs.join('\n').includes(KEY));
});

test('end-to-end worker AI off uses basic text and makes zero OpenAI requests', async () => {
  const w = await githubWorld({ ai: false });
  const result = await runWorkerOnce(w.env);
  assert.equal(result.failed.length, 0);
  assert.equal(w.openai.requests.length, 0);
  const content = posts(w.discord)[0].content;
  assert.match(content, /Notes for 2/);
  assert.doesNotMatch(content, /Startup is faster\./);
  assert.equal(posts(w.discord)[0].allowed_mentions.parse.length, 0);
});

test('the explicit unpriced escape hatch allows calls and records unknown cost as null', async () => {
  const w = await githubWorld({ env: { AI_PRICES_JSON: '{}', AI_ALLOW_UNPRICED: '1' } });
  const result = await runWorkerOnce(w.env);
  assert.equal(result.failed.length, 0);
  assert.equal(w.openai.requests.length, 2);
  const db = new DatabaseSync(w.db);
  try { assert.deepEqual(db.prepare('SELECT cost_usd FROM ai_spend ORDER BY role').all().map(row => row.cost_usd), [null, null]); }
  finally { db.close(); }
});

test('end-to-end worker OpenAI failure falls back to basic text without blocking delivery', async () => {
  const w = await githubWorld({ openaiHandler: (request, response) => send(response, 500, { error: KEY }) });
  const result = await runWorkerOnce(w.env);
  assert.equal(result.failed.length, 0);
  assert.equal(w.openai.requests.length, 1);
  const content = posts(w.discord)[0].content;
  assert.match(content, /Notes for 2/);
  assert.doesNotMatch(content, /Startup is faster\./);
});

test('end-to-end worker OpenAI timeout is bounded and still posts basic text', async () => {
  const hanging = async () => { await new Promise(() => {}); };
  const w = await githubWorld({ openaiHandler: hanging, aiTimeoutMs: 1000 });
  const started = Date.now();
  const result = await runWorkerOnce(w.env);
  assert.equal(result.failed.length, 0);
  assert.ok(Date.now() - started < 5000);
  assert.match(posts(w.discord)[0].content, /Notes for 2/);
});

test('a malformed Luna response still records known usage and falls back to basic text', async () => {
  const malformedUsage = (request, response) => send(response, 200, { output: [], usage: { input_tokens: 11, output_tokens: 3 } });
  const w = await githubWorld({ openaiHandler: malformedUsage });
  const result = await runWorkerOnce(w.env);
  assert.equal(result.failed.length, 0);
  assert.equal(w.openai.requests.length, 1);
  assert.match(posts(w.discord)[0].content, /Notes for 2/);
  const db = new DatabaseSync(w.db);
  try {
    const rows = db.prepare('SELECT role,input_tokens,output_tokens,cost_usd FROM ai_spend').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].role, 'luna');
    assert.deepEqual([rows[0].input_tokens, rows[0].output_tokens], [11, 3]);
  } finally { db.close(); }
});

test('spend recorded by Luna makes Terra over budget before any Terra request', async () => {
  let database;
  const expensiveLuna = (request, response) => {
    if (request.body.model === 'luna-test') recordSpend(database, { role: 'operations', model: 'other', inputTokens: 1, outputTokens: 1, costUsd: 1 }, () => Date.now() / 1000);
    send(response, 200, responseBody(request.body.model === 'luna-test' ? lunaAnswer : terraAnswer));
  };
  const w = await githubWorld({ openaiHandler: expensiveLuna });
  database = w.db;
  const result = await runWorkerOnce(w.env);
  assert.equal(result.failed.length, 0);
  assert.equal(w.openai.requests.length, 1);
  assert.equal(w.openai.requests[0].body.model, 'luna-test');
  assert.match(posts(w.discord)[0].content, /Notes for 2/);
  assert.doesNotMatch(posts(w.discord)[0].content, /Startup is faster\./);
});

test('missing, exhausted or unpriced budgets refuse before any OpenAI request', async () => {
  for (const options of [
    { env: { AI_BUDGET_USD: undefined } },
    { env: { AI_BUDGET_USD: '0' } },
    { env: { AI_BUDGET_USD: '0.0001' } },
    { env: { AI_PRICES_JSON: '{}' } }
  ]) {
    const w = await githubWorld(options);
    const result = await runWorkerOnce(w.env);
    assert.equal(result.failed.length, 0);
    assert.equal(w.openai.requests.length, 0);
    assert.match(posts(w.discord)[0].content, /Notes for 2/);
  }
  const exhausted = await githubWorld();
  recordSpend(exhausted.db, { role: 'luna', model: 'luna-test', inputTokens: 1, outputTokens: 1, costUsd: 2 }, () => Date.now() / 1000);
  const result = await runWorkerOnce(exhausted.env);
  assert.equal(result.failed.length, 0);
  assert.equal(exhausted.openai.requests.length, 0);
  assert.match(posts(exhausted.discord)[0].content, /Notes for 2/);
});

const cfFile = (id, more = {}) => ({ id, gameId: 432, modId: 42, isAvailable: true, displayName: `Version ${id}`, fileName: `example-${id}.jar`, releaseType: 1, fileStatus: 4, fileDate: '2026-12-01T10:00:00Z', downloadUrl: `https://edge.forgecdn.net/files/42/${id}/example-${id}.jar`, gameVersions: ['1.21.1', 'fabric'], ...more });
async function curseforgeApi(state) {
  return stub((request, response) => {
    if (request.url === '/v1/mods/42') return send(response, 200, { data: { id: 42, gameId: 432, links: { websiteUrl: 'https://www.curseforge.com/minecraft/mc-mods/project-42' } } });
    if (request.url === '/v1/mods/42/files?index=0&pageSize=50') return send(response, 200, { data: state.files, pagination: { index: 0, pageSize: 50, resultCount: state.files.length, totalCount: state.files.length } });
    const match = /^\/v1\/mods\/42\/files\/(\d+)\/changelog$/.exec(request.url ?? '');
    if (match) return send(response, 200, { data: state.changelog ?? `<p>Notes ${match[1]}. Startup improved.</p>` });
    send(response, 404, {});
  });
}
const cfFixture = files => ({ mod: { data: { id: 42, gameId: 432, links: { websiteUrl: 'https://www.curseforge.com/minecraft/mc-mods/project-42' } } }, filePages: [{ data: files, pagination: { index: 0, pageSize: 50, resultCount: files.length, totalCount: files.length } }], changelogs: Object.fromEntries(files.map(file => [String(file.id), { data: `<p>Notes ${file.id}</p>` }])) });
test('end-to-end CurseForge AI copy preserves source link and compatibility', async () => {
  const state = { files: [cfFile(10)] }, cf = await curseforgeApi(state), discord = await discordServer(), openai = await stub(openAiHandler), db = temp();
  addSource(db, { provider: 'curseforge', projectId: '42', displayName: 'Mod', channel: CHANNEL, filters: { types: ['release'] } }, () => cfFixture([cfFile(10)]));
  settings(db);
  state.files = [cfFile(11), cfFile(10)];
  const prices = JSON.stringify({ 'luna-test': { inputPerMTok: 1, outputPerMTok: 2 }, 'terra-test': { inputPerMTok: 1, outputPerMTok: 2 } });
  const env = { DASHBOARD_DB: db, DISCORD_BOT_TOKEN: 'discord-test-token', DISCORD_TEST_CHANNEL_ID: CHANNEL, CURSEFORGE_API_KEY: 'cf-test-key', CURSEFORGE_API_BASE: cf.baseUrl, DISCORD_API_BASE: discord.baseUrl, OPENAI_API_KEY: KEY, OPENAI_API_BASE: openai.baseUrl, AI_BUDGET_USD: '1', AI_PRICES_JSON: prices };
  const result = await runWorkerOnce(env);
  assert.equal(result.failed.length, 0);
  assert.equal(openai.requests.length, 2);
  const content = posts(discord)[0].content;
  assert.match(content, /Startup is faster\./);
  assert.match(content, /https:\/\/www\.curseforge\.com\/minecraft\/mc-mods\/project-42\/files\/11/);
  assert.match(content, /Compatibility: 1\.21\.1, fabric/);
  assert.match(content, /https:\/\/edge\.forgecdn\.net\/files\/42\/11\/example-11\.jar/);
  assert.match(content, /Full file: https:\/\/www\.curseforge\.com/);
  assert.match(content, /Download: https:\/\/edge\.forgecdn\.net/);
});

test('end-to-end grouped CurseForge AI copy preserves every member source link', async () => {
  const state = { files: [cfFile(10)], changelog: '<p>Shared notes. Startup improved.</p>' }, cf = await curseforgeApi(state), discord = await discordServer(), openai = await stub(openAiHandler), db = temp();
  addSource(db, { provider: 'curseforge', projectId: '42', displayName: 'Mod', channel: CHANNEL, filters: { types: ['release'] } }, () => cfFixture([cfFile(10)]));
  settings(db);
  state.files = [cfFile(12, { gameVersions: ['1.21.1', 'neoforge'] }), cfFile(11), cfFile(10)];
  const prices = JSON.stringify({ 'luna-test': { inputPerMTok: 1, outputPerMTok: 2 }, 'terra-test': { inputPerMTok: 1, outputPerMTok: 2 } });
  const env = { DASHBOARD_DB: db, DISCORD_BOT_TOKEN: 'discord-test-token', DISCORD_TEST_CHANNEL_ID: CHANNEL, CURSEFORGE_API_KEY: 'cf-test-key', CURSEFORGE_API_BASE: cf.baseUrl, DISCORD_API_BASE: discord.baseUrl, OPENAI_API_KEY: KEY, OPENAI_API_BASE: openai.baseUrl, AI_BUDGET_USD: '1', AI_PRICES_JSON: prices };
  const result = await runWorkerOnce(env);
  assert.equal(result.failed.length, 0);
  assert.equal(posts(discord).length, 1);
  const content = posts(discord)[0].content;
  assert.match(content, /\/files\/11/);
  assert.match(content, /\/files\/12/);
  assert.match(content, /1\.21\.1, fabric, neoforge|1\.21\.1, neoforge, fabric/);
  assert.equal(openai.requests.length, 2);
});

test('opt-in real OpenAI smoke call', { skip: !(process.env.LIVE === '1' && process.env.OPENAI_API_KEY && process.env.LUNA_MODEL && process.env.TERRA_MODEL) }, async () => {
  const db = temp(), usage = [];
  const providerFor = role => createOpenAiProvider({ apiKey: process.env.OPENAI_API_KEY, prices: pricesFromEnv(process.env), onUsage: row => usage.push({ role, ...row }) });
  const release = { id: '1', tag: 'v1.0.0', publishedAt: '2026-01-01T00:00:00Z', prerelease: false, draft: false };
  const pack = collectEvidence({ repository: { name: 'owner/repo', private: false }, releases: [release], release: { ...release, body: 'Initial release.', url: 'https://github.com/owner/repo/releases/tag/v1.0.0' } });
  const report = await generateReport(db, pack, { model: process.env.LUNA_MODEL, instructions: '', timeoutMs: 30000 }, providerFor('luna'));
  assert.equal(report.ok, true);
  const written = await writeAnnouncement(report.report, pack, { displayName: 'Repo', tag: 'v1.0.0', links: ['https://github.com/owner/repo/releases/tag/v1.0.0'] }, { enabled: true, model: process.env.TERRA_MODEL, style: '', timeoutMs: 30000 }, providerFor('terra'), 'basic');
  assert.equal(written.mode, 'ai');
  console.log('live OpenAI usage', usage);
});

test('end-to-end worker tries each role\'s fallback model once when the first model fails, and still posts AI copy', async () => {
  const handler = (request, response) => request.body.model === 'big-test' ? send(response, 500, { error: 'overloaded' }) : openAiHandler(request, response);
  const prices = JSON.stringify({ 'big-test': { inputPerMTok: 1, outputPerMTok: 2 }, 'luna-test': { inputPerMTok: 1, outputPerMTok: 2 }, 'terra-test': { inputPerMTok: 1, outputPerMTok: 2 } });
  const w = await githubWorld({ openaiHandler: handler, env: { AI_PRICES_JSON: prices } });
  setAiSettings(w.db, {
    luna: { model: 'big-test', fallbackModel: 'luna-test', credentialEnv: 'OPENAI_API_KEY', timeoutMs: 3000 },
    terra: { model: 'big-test', fallbackModel: 'terra-test', credentialEnv: 'OPENAI_API_KEY', timeoutMs: 3000 }
  });
  const logs = [];
  const result = await runWorkerOnce(w.env, line => logs.push(line));
  assert.equal(result.failed.length, 0);
  assert.deepEqual(w.openai.requests.map(row => row.body.model), ['big-test', 'luna-test', 'big-test', 'terra-test']);
  assert.match(posts(w.discord)[0].content, /Startup is faster\./);
  assert.ok(logs.some(line => /failed on big-test.*trying terra-test/.test(line)));
});

test('a fallback model must differ from the main model', () => {
  assert.throws(() => setAiSettings(temp(), { luna: { model: 'a', fallbackModel: 'a', credentialEnv: 'OPENAI_API_KEY' } }), /fallbackModel/);
});
