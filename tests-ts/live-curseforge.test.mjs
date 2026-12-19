import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { afterEach, test } from 'node:test';
import { createCurseforgeProvider } from '../dist/live/curseforge.js';
import { scan } from '../dist/curseforge.js';
import { ProviderError } from '../dist/health.js';

const servers = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve)); });
async function stub(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    Promise.resolve(handler(request, response)).catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
  });
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
function send(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
}
const key = 'cf-key-for-tests';
const providerFor = (baseUrl, options = {}) => createCurseforgeProvider({ baseUrl, apiKey: key, timeoutMs: 3000, ...options });
const mod = project => ({ data: { id: Number(project), gameId: 432, links: { websiteUrl: `https://www.curseforge.com/minecraft/mc-mods/project-${project}` } } });
const file = (id, project = 42, more = {}) => ({ id, gameId: 432, modId: Number(project), isAvailable: true, displayName: `Version ${id}`, fileName: `example-${id}.jar`, releaseType: 1, fileStatus: 4, fileDate: '2026-12-01T10:00:00Z', downloadUrl: `https://edge.forgecdn.net/files/${project}/${id}/example-${id}.jar`, gameVersions: ['1.21.1', 'fabric'], ...more });
const page = (files, index, totalCount, pageSize = 2) => ({ data: files, pagination: { index, pageSize, resultCount: files.length, totalCount } });
function expectKind(error, kind) { assert.ok(error instanceof ProviderError); assert.equal(error.kind, kind); }

test('collects boundary pages, rewrites unusable out-of-range totals and passes existing validation', async () => {
  const files = [file(1), file(2), file(3), file(4)];
  const api = await stub((request, response) => {
    assert.equal(request.headers['x-api-key'], key);
    if (request.url === '/v1/mods/42') return send(response, 200, mod(42));
    if (request.url === '/v1/mods/42/files?index=0&pageSize=2') return send(response, 200, page(files.slice(0, 2), 0, 5));
    if (request.url === '/v1/mods/42/files?index=2&pageSize=2') return send(response, 200, page(files.slice(2), 2, 5));
    if (request.url === '/v1/mods/42/files?index=4&pageSize=2') return send(response, 200, page([], 4, 0));
    send(response, 404, {});
  });
  const scanData = await providerFor(api.baseUrl, { pageSize: 2 })('42');
  assert.equal(scanData.filePages.length, 2);
  assert.deepEqual(scanData.filePages.map(row => row.pagination.totalCount), [4, 4]);
  assert.equal(scan('42', scanData, { types: ['release'] }).length, 4);
  assert.equal(api.requests.filter(row => row.url.includes('/files?')).length, 3);
});

test('fetches changelogs only for files the caller says are unseen', async () => {
  const requested = [];
  const api = await stub((request, response) => {
    if (request.url === '/v1/mods/42') return send(response, 200, mod(42));
    if (request.url === '/v1/mods/42/files?index=0&pageSize=50') return send(response, 200, page([file(1), file(2), file(3)], 0, 3, 50));
    if (request.url?.includes('/changelog')) { requested.push(request.url); return send(response, 200, { data: `<p>Notes ${requested.length}</p>` }); }
    send(response, 404, {});
  });
  const scanData = await providerFor(api.baseUrl, { needChangelog: id => id !== '1' })('42');
  assert.deepEqual(requested, ['/v1/mods/42/files/2/changelog', '/v1/mods/42/files/3/changelog']);
  assert.deepEqual(Object.keys(scanData.changelogs), ['2', '3']);
});

test('missing key, 403, 404 and 429 map to the required ProviderError classes', async () => {
  await createCurseforgeProvider({ baseUrl: 'http://127.0.0.1:1' })('42').then(() => assert.fail('resolved'), error => expectKind(error, 'auth'));
  const forbidden = await stub((request, response) => send(response, 403, {}));
  await providerFor(forbidden.baseUrl)('42').then(() => assert.fail('resolved'), error => expectKind(error, 'auth'));
  const missing = await stub((request, response) => send(response, 404, {}));
  await providerFor(missing.baseUrl)('42').then(() => assert.fail('resolved'), error => expectKind(error, 'permission'));
  const limited = await stub((request, response) => send(response, 429, {}, { 'retry-after': '9' }));
  await providerFor(limited.baseUrl)('42').then(() => assert.fail('resolved'), error => {
    expectKind(error, 'rate_limit'); assert.equal(error.retryAfterSeconds, 9);
  });
});

test('malformed responses and missing changelogs fail without exposing the key', async () => {
  const badJson = await stub((request, response) => send(response, 200, '{broken'));
  await providerFor(badJson.baseUrl)('42').then(() => assert.fail('resolved'), error => expectKind(error, 'unknown'));
  const noChangelog = await stub((request, response) => {
    if (request.url === '/v1/mods/42') return send(response, 200, mod(42));
    if (request.url === '/v1/mods/42/files?index=0&pageSize=50') return send(response, 200, page([file(1)], 0, 1, 50));
    send(response, 404, {});
  });
  await providerFor(noChangelog.baseUrl, { needChangelog: () => true })('42').then(() => assert.fail('resolved'), error => expectKind(error, 'permission'));
  const failingFetch = async () => { throw new Error(`network failed with ${key}`); };
  await createCurseforgeProvider({ fetch: failingFetch, apiKey: key, baseUrl: 'http://127.0.0.1:1' })('42').then(() => assert.fail('resolved'), error => {
    expectKind(error, 'transient'); assert.doesNotMatch(error.message, /cf-key-for-tests/); assert.match(error.message, /\[redacted\]/);
  });
});

test('redirects are rejected and server errors or timeouts are transient', async () => {
  const redirected = await stub((request, response) => { response.writeHead(301, { location: 'http://example.invalid/' }); response.end(); });
  await providerFor(redirected.baseUrl)('42').then(() => assert.fail('resolved'), error => expectKind(error, 'unknown'));
  const unavailable = await stub((request, response) => send(response, 503, {}));
  await providerFor(unavailable.baseUrl)('42').then(() => assert.fail('resolved'), error => expectKind(error, 'transient'));
  const hangingFetch = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  await createCurseforgeProvider({ fetch: hangingFetch, apiKey: key, timeoutMs: 5, baseUrl: 'http://127.0.0.1:1' })('42').then(() => assert.fail('resolved'), error => expectKind(error, 'transient'));
});

test('opt-in live CurseForge scans remain read-only and fixture-shaped', { skip: process.env.LIVE !== '1' }, async () => {
  const provider = createCurseforgeProvider({ apiKey: process.env.CURSEFORGE_API_KEY });
  for (const [project, minimum] of [['1687734', 30], ['1689020', 46], ['1699446', 18]]) {
    const scanData = await provider(project);
    assert.equal(String(scanData.mod.data.id), project);
    assert.ok(scanData.filePages.reduce((count, row) => count + row.data.length, 0) >= Number(minimum));
    assert.equal(scan(project, scanData, { types: ['release', 'beta', 'alpha'] }).length >= Number(minimum), true);
  }
});
