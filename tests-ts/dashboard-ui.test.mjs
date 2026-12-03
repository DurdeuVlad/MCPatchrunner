import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { setupAdmin } from '../dist/dashboard-auth.js';
import { createDashboard, listen } from '../dist/dashboard-server.js';
import { ProviderError, recordFailure } from '../dist/health.js';
import { addSource, listSources, pauseSource } from '../dist/sources.js';

const PASSWORD = 'correct horse battery staple', NOW = Date.now();
const release = (id, ageDays = 1) => ({ id: String(id), draft: false, prerelease: false, published_at: new Date(NOW - ageDays * 86400000).toISOString(), tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: `Notes ${id}` });
const gh = (...releases) => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases, next: null }] });
const ghSpec = { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: '123', filters: { includePrereleases: false } };
const ghRef = { provider: 'github', source: 'owner/repo' };

let dir, server, base, dom, React, act, createRoot, Dashboard, createApi, fixture = gh(release(1)), db;
const roots = [];
let inflight = 0;
before(async () => {
  dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, Event: dom.window.Event, MouseEvent: dom.window.MouseEvent, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  await import('../scripts/build-web.mjs');
  await build({ entryPoints: ['web/Dashboard.tsx', 'web/api.ts'], outdir: 'web-dist/ui-test', bundle: true, jsx: 'automatic', platform: 'node', format: 'esm', packages: 'external', outExtension: { '.js': '.mjs' } });
  ({ Dashboard } = await import(pathToFileURL(join(process.cwd(), 'web-dist/ui-test/Dashboard.mjs')).href));
  ({ createApi } = await import(pathToFileURL(join(process.cwd(), 'web-dist/ui-test/api.mjs')).href));
  ({ default: React, act } = await import('react'));
  ({ createRoot } = await import('react-dom/client'));
  dir = mkdtempSync(join(tmpdir(), 'mock-ui-')); db = join(dir, 'state.db');
  await setupAdmin(db, PASSWORD);
  server = createDashboard(db, { readFixture: () => fixture, staticDir: 'web-dist' });
  base = `http://127.0.0.1:${(await listen(server, { port: 0 })).port}`;
});
after(async () => { for (const r of roots) await act(async () => r.unmount()); await new Promise(r => server.close(r)); dom.window.close(); rmSync(dir, { recursive: true, force: true }); });

const browserApi = () => {
  let cookie = '';
  return createApi(async (path, init) => {
    inflight++;
    let res;
    try { res = await fetch(base + path, { ...init, headers: { ...init.headers, ...(cookie ? { cookie } : {}) } }); } finally { setTimeout(() => inflight--, 0); }
    const set = res.headers.get('set-cookie');
    if (set) cookie = /Max-Age=0/.test(set) ? '' : set.split(';')[0];
    return res;
  });
};
const settle = () => act(async () => { const pause = () => new Promise(r => setTimeout(r, 15)); await pause(); for (let i = 0; i < 400 && inflight > 0; i++) await pause(); await pause(); await pause(); });
async function mount(api = browserApi()) {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  await act(async () => root.render(React.createElement(Dashboard, { api })));
  await settle();
  return { host, api, text: () => host.textContent };
}
const find = (host, selector, text) => [...host.querySelectorAll(selector)].find(el => el.textContent.trim().startsWith(text) || el.getAttribute('aria-label') === text);
const field = (host, label) => [...host.querySelectorAll('label')].find(l => l.textContent.trim().startsWith(label)).querySelector('input,select');
const type = async (el, value) => { await act(async () => { const proto = el.tagName === 'SELECT' ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(value)); el.dispatchEvent(new dom.window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); }); };
const click = async el => { await act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })); }); await settle(); };
async function signIn(host, password = PASSWORD) { await type(field(host, 'Admin password'), password); await click(find(host, 'button', 'Sign in')); }

test('unauthenticated visitors see only the login form and wrong passwords show a clear error', async () => {
  const { host, text } = await mount();
  assert.ok(find(host, 'button', 'Sign in'));
  assert.doesNotMatch(text(), /Release overview|Sources|owner\/repo/);
  await signIn(host, 'wrong wrong wrong');
  assert.match(host.querySelector('[role=alert]').textContent, /Invalid credentials/);
  assert.ok(find(host, 'button', 'Sign in'));
});

test('signing in shows persisted sources, health alerts and recent announcements without secrets', async () => {
  addSource(db, ghSpec, () => gh(release(1)));
  pauseSource(db, ghRef);
  recordFailure(db, 'github:owner/repo', new ProviderError('Missing Access token=abc123', 'permission'), 1);
  const { host, text } = await mount();
  await signIn(host);
  assert.match(text(), /Release overview/);
  assert.match(text(), /Repo/); assert.match(text(), /github \/ owner\/repo \/ channel 123/); assert.match(text(), /Paused/);
  assert.match(text(), /github:owner\/repo: permission problem, 1 failure\(s\) — Missing Access \[redacted\]/);
  assert.match(text(), /Needs attention/); assert.match(text(), /No announcements yet/);
  assert.doesNotMatch(text(), /abc123|password|csrf/i);
  const again = await mount();
  assert.ok(find(again.host, 'button', 'Sign in'), 'a fresh browser without the session cookie must log in again');
});

test('resume defaults to skipping, catch-up needs explicit burst confirmation, and errors stay visible', async () => {
  fixture = gh(...[1, 2, 3, 4, 5, 6, 7].map(id => release(id)));
  const { host, text } = await mount(); await signIn(host);
  await click(find(host, 'button', 'Resume'));
  const form = find(host, 'form', 'Resume Repo');
  assert.equal(field(form, 'Skip releases').checked, true);
  assert.equal([...form.querySelectorAll('label')].some(l => /I confirm posting more than 5/.test(l.textContent)), false);
  await click(field(form, 'Catch up'));
  assert.ok([...form.querySelectorAll('label')].some(l => /I confirm posting more than 5/.test(l.textContent)));
  await click(find(form, 'button', 'Resume'));
  assert.match(host.querySelector('[role=alert].notice').textContent, /confirm burst/);
  assert.equal(listSources(db)[0].enabled, false); assert.match(text(), /Paused/);
  await click(field(find(host, 'form', 'Resume Repo'), 'I confirm'));
  await click(find(find(host, 'form', 'Resume Repo'), 'button', 'Resume'));
  assert.equal(listSources(db)[0].enabled, true);
  assert.match(text(), /Enabled/); assert.match(text(), /queued 6/);
  assert.match(text(), /Recent announcements/); assert.doesNotMatch(host.querySelector('section[aria-label="Recent announcements"]').textContent, /No announcements yet/);
});

test('add, edit and pause go through the API and validation errors are shown without changing anything', async () => {
  const { host, text } = await mount(); await signIn(host);
  await click(find(host, 'button', 'Pause'));
  assert.equal(listSources(db)[0].enabled, false); assert.match(text(), /Paused/);
  const add = find(host, 'form', 'Add source');
  await type(field(add, 'Provider'), 'curseforge');
  await type(field(add, 'Project ID'), '42'); await type(field(add, 'Display name'), 'Mod'); await type(field(add, 'Discord channel ID'), 'not-a-channel');
  fixture = { mod: {}, filePages: [] };
  await click(find(add, 'button', 'Add and baseline'));
  assert.match(host.querySelector('[role=alert].notice').textContent, /Invalid mock channel ID/);
  assert.equal(listSources(db).length, 1);
  await click(find(host, 'button', 'Edit'));
  const edit = find(host, 'form', 'Edit Repo');
  await type(field(edit, 'Display name'), 'Renamed'); await click(find(edit, 'button', 'Save'));
  assert.equal(listSources(db)[0].displayName, 'Renamed'); assert.match(text(), /Renamed/);
  await click(find(host, 'button', 'Edit'));
  await type(field(find(host, 'form', 'Edit Renamed'), 'Display name'), '');
  await click(find(find(host, 'form', 'Edit Renamed'), 'button', 'Save'));
  assert.match(host.querySelector('[role=alert].notice').textContent, /Display name/);
  assert.equal(listSources(db)[0].displayName, 'Renamed');
});

test('sign out returns to the login form and the API rejects the old session', async () => {
  const { host, api } = await mount(); await signIn(host);
  await click(find(host, 'button', 'Sign out'));
  assert.ok(find(host, 'button', 'Sign in'));
  await assert.rejects(api.overview(), error => error.status === 401);
});

test('static assets are served with a strict CSP, only from an allowlist, and never expose the API without login', async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200); assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'.*frame-ancestors 'none'/);
  assert.equal((await fetch(`${base}/app.js`)).status, 200);
  for (const path of ['/package.json', '/../package.json', '/%2e%2e/package.json', '/app.js/../../package.json', '/web-dist/app.js']) assert.equal((await fetch(base + path)).status, 401, path);
  assert.equal((await fetch(`${base}/api/overview`)).status, 401);
});
