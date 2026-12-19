import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { createGithubProvider, createMemoryEtagStore, createSqliteEtagStore } from '../dist/live/github.js';
import { ProviderError } from '../dist/health.js';

const servers = [], dirs = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function stub(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    Promise.resolve(handler(request, response, requests.length)).catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
  });
  servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
function send(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
}
const metadata = (extra = {}) => ({ id: 123, full_name: 'owner/repo', private: false, ...extra });
const release = (id, extra = {}) => ({ id, draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z', ...extra });
const providerFor = (baseUrl, options = {}) => createGithubProvider({ baseUrl, timeoutMs: 3000, ...options });
function assertProviderError(error, kind) {
  assert.ok(error instanceof ProviderError, `expected ProviderError, got ${error}`);
  assert.equal(error.kind, kind);
}

test('fetches public metadata, validates headers, follows in-scope pagination and returns fixture shape', async () => {
  const seen = [];
  const { requests, baseUrl } = await stub((request, response) => {
    seen.push(request.url);
    if (request.url === '/repos/owner/repo') return send(response, 200, metadata());
    if (request.url === '/repos/owner/repo/releases?per_page=100') return send(response, 200, [release(11)], { Link: `<${baseUrl}/repos/owner/repo/releases?page=2&per_page=100>; rel="next"` });
    if (request.url === '/repos/owner/repo/releases?page=2&per_page=100') return send(response, 200, [release(12, { prerelease: true }), release(13, { draft: true, published_at: null })]);
    send(response, 404, {});
  });
  const scan = await providerFor(baseUrl)('Owner/Repo');
  assert.equal(scan.repository, 'owner/repo');
  assert.equal(scan.id, '123');
  assert.equal(scan.public, true);
  assert.equal(scan.pages.length, 2);
  assert.equal(scan.pages[0].next, 2);
  assert.equal(scan.pages[1].next, null);
  assert.deepEqual(scan.pages[0].releases.map(row => row.id), ['11']);
  assert.deepEqual(scan.pages[1].releases.map(row => row.id), ['12', '13']);
  assert.equal(seen.length, 3);
  for (const request of requests) {
    assert.equal(request.headers.accept, 'application/vnd.github+json');
    assert.equal(request.headers['x-github-api-version'], '2022-11-28');
    assert.equal(request.headers['user-agent'], 'MCPatchrunner');
    assert.equal(request.headers.authorization, undefined);
  }
});

test('sends bearer authorization only when configured and reuses ETag bodies on 304', async () => {
  const token = 'secret-token-never-logged';
  const counts = new Map();
  const { requests, baseUrl } = await stub((request, response) => {
    counts.set(request.url, (counts.get(request.url) ?? 0) + 1);
    const second = counts.get(request.url) === 2;
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    if (second) {
      assert.equal(request.headers['if-none-match'], `etag-${request.url.includes('releases') ? 'releases' : 'repo'}`);
      return send(response, 304, '');
    }
    if (request.url === '/repos/owner/repo') return send(response, 200, metadata(), { ETag: 'etag-repo' });
    return send(response, 200, [release(21)], { ETag: 'etag-releases' });
  });
  const etagStore = createMemoryEtagStore(), provider = providerFor(baseUrl, { token, etagStore });
  const first = await provider('owner/repo'), second = await provider('owner/repo');
  assert.deepEqual(second.pages[0].releases.map(row => row.id), ['21']);
  assert.deepEqual(second, first);
  assert.equal(requests.length, 4);
});

test('sqlite ETag store persists cache entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcpatch-etag-')); dirs.push(dir);
  const path = join(dir, 'state.db'), store = createSqliteEtagStore(path);
  store.set('https://api.github.test/x', { etag: 'abc', body: '{"ok":true}', link: null });
  assert.deepEqual(store.get('https://api.github.test/x'), { etag: 'abc', body: '{"ok":true}', link: null });
  store.close();
});

test('404 and private repositories are persistent permission failures', async () => {
  const missing = await stub((request, response) => send(response, 404, { message: 'Not Found' }));
  await providerFor(missing.baseUrl)('owner/repo').then(() => assert.fail('resolved'), error => assertProviderError(error, 'permission'));
  const privately = await stub((request, response) => send(response, 200, metadata({ private: true })));
  await providerFor(privately.baseUrl)('owner/repo').then(() => assert.fail('resolved'), error => assertProviderError(error, 'permission'));
});

test('rate-limit responses honor retry-after and reset guidance', async () => {
  const retry = await stub((request, response) => send(response, 403, {}, { 'retry-after': '7', 'x-ratelimit-remaining': '0' }));
  await providerFor(retry.baseUrl)('owner/repo').then(() => assert.fail('resolved'), error => {
    assertProviderError(error, 'rate_limit');
    assert.equal(error.retryAfterSeconds, 7);
  });
  const reset = Math.floor(Date.now() / 1000) + 30;
  const limited = await stub((request, response) => send(response, 429, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }));
  await providerFor(limited.baseUrl)('owner/repo').then(() => assert.fail('resolved'), error => {
    assertProviderError(error, 'rate_limit');
    assert.ok(error.retryAfterSeconds >= 1 && error.retryAfterSeconds <= 31);
  });
});

test('server errors are transient and malformed JSON or shapes are persistent failures', async () => {
  const unavailable = await stub((request, response) => send(response, 503, {}));
  await providerFor(unavailable.baseUrl)('owner/repo').then(() => assert.fail('resolved'), error => assertProviderError(error, 'transient'));
  const malformedJson = await stub((request, response) => send(response, 200, '{not json'));
  await providerFor(malformedJson.baseUrl)('owner/repo').then(() => assert.fail('resolved'), error => assertProviderError(error, 'unknown'));
  const malformedRelease = await stub((request, response) => {
    if (request.url === '/repos/owner/repo') return send(response, 200, metadata());
    send(response, 200, [{ id: '42', draft: 'false', prerelease: false, published_at: '2026-01-01T00:00:00Z' }]);
  });
  await providerFor(malformedRelease.baseUrl)('owner/repo').then(() => assert.fail('resolved'), error => assertProviderError(error, 'unknown'));
});

test('redirects are rejected rather than followed', async () => {
  const redirected = await stub((request, response) => {
    response.writeHead(301, { location: 'http://example.invalid/target' });
    response.end();
  });
  await providerFor(redirected.baseUrl)('owner/repo').then(() => assert.fail('resolved'), error => assertProviderError(error, 'unknown'));
  assert.equal(redirected.requests.length, 1);
});

test('numeric ids above the safe integer range remain exact decimal strings', async () => {
  const exact = await stub((request, response) => {
    if (request.url === '/repos/owner/repo') return send(response, 200, '{"id":9007199254740993,"full_name":"owner/repo","private":false}');
    send(response, 200, '[{"id":9007199254740995,"draft":false,"prerelease":false,"published_at":"2026-01-01T00:00:00Z"}]');
  });
  const scan = await providerFor(exact.baseUrl)('owner/repo');
  assert.equal(scan.id, '9007199254740993');
  assert.equal(scan.pages[0].releases[0].id, '9007199254740995');
});

test('tokens are redacted from network error text', async () => {
  const token = 'very-secret-token';
  const failingFetch = async () => { throw new Error(`network failed using ${token}`); };
  await createGithubProvider({ fetch: failingFetch, token, baseUrl: 'http://127.0.0.1:1' })('owner/repo').then(() => assert.fail('resolved'), error => {
    assertProviderError(error, 'transient');
    assert.doesNotMatch(error.message, /very-secret-token/);
    assert.match(error.message, /\[redacted\]/);
  });
});

test('request timeouts are transient', async () => {
  const hangingFetch = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  await createGithubProvider({ fetch: hangingFetch, timeoutMs: 5, baseUrl: 'http://127.0.0.1:1' })('owner/repo').then(() => assert.fail('resolved'), error => assertProviderError(error, 'transient'));
});

test('off-host or wrong-repository pagination links are rejected before being fetched', async () => {
  const offHost = await stub((request, response) => {
    if (request.url === '/repos/owner/repo') return send(response, 200, metadata());
    send(response, 200, [], { Link: '<https://api.github.com/repos/owner/repo/releases?page=2&per_page=100>; rel="next"' });
  });
  await assert.rejects(providerFor(offHost.baseUrl)('owner/repo'), /Unsafe or invalid GitHub pagination URL/);
  assert.equal(offHost.requests.length, 2);
  const wrongPath = await stub((request, response) => {
    if (request.url === '/repos/owner/repo') return send(response, 200, metadata());
    send(response, 200, [], { Link: `<${wrongPath.baseUrl}/repos/other/repo/releases?page=2&per_page=100>; rel="next"` });
  });
  await assert.rejects(providerFor(wrongPath.baseUrl)('owner/repo'), /Unsafe or invalid GitHub pagination URL/);
});

test('pagination is capped without fetching beyond the configured maximum', async () => {
  const paging = await stub((request, response) => {
    if (request.url === '/repos/owner/repo') return send(response, 200, metadata());
    const page = Number(new URL(`http://x${request.url}`).searchParams.get('page') ?? 1);
    send(response, 200, [], { Link: `<${paging.baseUrl}/repos/owner/repo/releases?page=${page + 1}&per_page=100>; rel="next"` });
  });
  await assert.rejects(providerFor(paging.baseUrl, { maxPages: 2 })('owner/repo'), /exceeded the safety limit/);
  assert.equal(paging.requests.filter(row => row.url.includes('/releases')).length, 2);
});

test('opt-in live GitHub scan remains read-only and fixture-shaped', { skip: process.env.LIVE !== '1' }, async () => {
  const scan = await createGithubProvider({ token: process.env.GITHUB_TOKEN })('DurdeuVlad/MCPatchrunner');
  assert.equal(scan.repository, 'durdeuvlad/mcpatchrunner');
  assert.equal(scan.public, true);
  assert.match(scan.id, /^[1-9][0-9]*$/);
  assert.ok(Array.isArray(scan.pages));
});
