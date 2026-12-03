import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { DISCLOSURE, describeSettings, effectiveSettings, getAiSettings, resolveMode, setAiSettings, setProjectOverride } from '../dist/ai-settings.js';
import { setupAdmin } from '../dist/dashboard-auth.js';
import { createDashboard, listen } from '../dist/dashboard-server.js';
import { addSource } from '../dist/sources.js';

const dirs = [], servers = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'mock-ai-')); dirs.push(d); return join(d, 'state.db'); };
afterEach(async () => { for (const s of servers.splice(0)) await new Promise(r => s.close(r)); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const SECRET = 'sk-test-DO-NOT-LEAK-123456789';
const roles = { luna: { model: 'luna-test', credentialEnv: 'LUNA_API_KEY' }, terra: { model: 'terra-test', credentialEnv: 'TERRA_API_KEY', timeoutMs: 20000 } };
const gh = () => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases: [], next: null }] });
const ref = { provider: 'github', source: 'owner/repo' };
const seed = db => addSource(db, { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: '123', filters: { includePrereleases: false } }, gh);

test('the default is basic and the view is non-secret with a clear disclosure', () => {
  const db = temp(), view = describeSettings(db, { LUNA_API_KEY: SECRET });
  assert.deepEqual(view.settings, { mode: 'basic', luna: null, terra: null, instructions: '' });
  assert.deepEqual([view.effectiveMode, view.credentialConfigured, view.disclosure], ['basic', { luna: false, terra: false }, DISCLOSURE]);
  assert.match(DISCLOSURE, /evidence.*instructions.*hosted/s); assert.match(DISCLOSURE, /credentials are never included/);
});

test('roles, instructions and mode persist, and invalid settings are rejected with a reason', () => {
  const db = temp();
  const saved = setAiSettings(db, { ...roles, instructions: ' Keep it friendly. ' });
  assert.deepEqual(saved.luna, { model: 'luna-test', credentialEnv: 'LUNA_API_KEY', timeoutMs: 30000 }); assert.equal(saved.terra.timeoutMs, 20000); assert.equal(saved.instructions, 'Keep it friendly.');
  assert.equal(setAiSettings(db, { mode: 'ai' }).mode, 'ai');
  assert.deepEqual(getAiSettings(db), { ...saved, mode: 'ai', instructions: 'Keep it friendly.' });
  assert.throws(() => setAiSettings(db, { luna: null }), /needs both the luna and terra roles/);
  assert.equal(getAiSettings(db).luna.model, 'luna-test');
  const bad = [
    [{ mode: 'turbo' }, /mode must be/], [{ extra: 1 }, /Unknown AI settings field: extra/], [{ luna: { ...roles.luna, apiKey: SECRET } }, /Unknown luna field: apiKey/], [{ luna: { ...roles.luna, model: '' } }, /luna model must be/],
    [{ luna: { ...roles.luna, model: 'bad model!' } }, /luna model must be/], [{ luna: { ...roles.luna, credentialEnv: SECRET } }, /NAME of an environment variable/], [{ luna: { ...roles.luna, credentialEnv: 'lower_case' } }, /NAME of an environment variable/],
    [{ luna: { ...roles.luna, timeoutMs: 10 } }, /timeoutMs/], [{ luna: { ...roles.luna, timeoutMs: 'x' } }, /timeoutMs/], [{ instructions: 'x'.repeat(2001) }, /at most 2000/], [{ instructions: 'bad\u0007' }, /at most 2000/],
    [{ instructions: 'use token=abc123 for access' }, /credential/], [{ instructions: 'Authorization: Bearer abcdef' }, /credential/], [null, /must be an object/]
  ];
  for (const [patch, pattern] of bad) assert.throws(() => setAiSettings(db, patch), pattern, JSON.stringify(patch));
  assert.throws(() => setAiSettings(temp(), { mode: 'ai' }), /needs both the luna and terra roles/);
  assert.equal(getAiSettings(db).instructions, 'Keep it friendly.');
});

test('a disconnected provider reports why and resolves to basic; secrets are never returned', () => {
  const db = temp(); setAiSettings(db, { ...roles, mode: 'ai' });
  assert.deepEqual(resolveMode(getAiSettings(db), {}), { mode: 'basic', reason: 'The luna provider is disconnected: environment variable LUNA_API_KEY is not set' });
  assert.match(resolveMode(getAiSettings(db), { LUNA_API_KEY: SECRET }).reason, /terra provider is disconnected: environment variable TERRA_API_KEY/);
  assert.deepEqual(resolveMode(getAiSettings(db), { LUNA_API_KEY: SECRET, TERRA_API_KEY: SECRET }), { mode: 'ai' });
  assert.deepEqual(resolveMode({ mode: 'ai', luna: null, terra: null, instructions: '' }, {}), { mode: 'basic', reason: 'The luna role is not configured' });
  const view = describeSettings(db, { LUNA_API_KEY: SECRET, TERRA_API_KEY: SECRET });
  assert.deepEqual([view.effectiveMode, view.credentialConfigured], ['ai', { luna: true, terra: true }]);
  assert.ok(!JSON.stringify(view).includes(SECRET));
});

test('per-project overrides change mode and instructions only, and can be cleared', () => {
  const db = temp(); seed(db);
  assert.throws(() => setProjectOverride(db, ref, { mode: 'ai' }), /needs both the luna and terra roles/);
  setAiSettings(db, { ...roles, instructions: 'Global style.' });
  setProjectOverride(db, ref, { mode: 'ai', instructions: 'Project style.' });
  assert.deepEqual([effectiveSettings(db, ref).mode, effectiveSettings(db, ref).instructions, getAiSettings(db).mode, getAiSettings(db).instructions], ['ai', 'Project style.', 'basic', 'Global style.']);
  assert.equal(effectiveSettings(db, { provider: 'github', source: 'OWNER/REPO' }).mode, 'ai');
  for (const [override, pattern] of [[{}, /Provide mode or instructions/], [{ model: 'x' }, /Unknown override field: model/], [{ instructions: 'password: hunter2' }, /credential/], [{ mode: 'x' }, /mode must be/]]) assert.throws(() => setProjectOverride(db, ref, override), pattern);
  assert.throws(() => setProjectOverride(db, { provider: 'github', source: 'other/repo' }, { mode: 'basic' }), /does not exist/);
  setProjectOverride(db, ref, null);
  assert.deepEqual([effectiveSettings(db, ref).mode, effectiveSettings(db, ref).instructions], ['basic', 'Global style.']);
});

test('the dashboard API shows only non-secret settings and enforces session, CSRF and validation', async () => {
  const db = temp(); await setupAdmin(db, 'correct horse battery staple'); seed(db);
  const server = createDashboard(db, { env: { LUNA_API_KEY: SECRET, TERRA_API_KEY: SECRET } }); servers.push(server);
  const { port } = await listen(server, { port: 0 }), url = path => `http://127.0.0.1:${port}${path}`;
  const call = async (path, { method = 'GET', body, auth } = {}) => { const res = await fetch(url(path), { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(auth ? { cookie: auth.cookie, 'x-csrf-token': auth.csrf } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: res.status, text: await res.text() }; };
  assert.equal((await call('/api/ai-settings')).status, 401);
  assert.equal((await call('/api/ai-settings', { method: 'POST', body: { mode: 'ai' } })).status, 401);
  const login = await fetch(url('/api/login'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'correct horse battery staple' }) });
  const auth = { cookie: login.headers.get('set-cookie').split(';')[0], csrf: (await login.json()).csrfToken };
  const noCsrf = await fetch(url('/api/ai-settings'), { method: 'POST', headers: { 'content-type': 'application/json', cookie: auth.cookie }, body: JSON.stringify({ mode: 'ai' }) });
  assert.equal(noCsrf.status, 403);
  const saved = await call('/api/ai-settings', { method: 'POST', body: { ...roles, mode: 'ai' }, auth });
  assert.equal(saved.status, 200); assert.equal(JSON.parse(saved.text).effectiveMode, 'ai'); assert.ok(!saved.text.includes(SECRET));
  const read = await call('/api/ai-settings', { auth }); assert.ok(!read.text.includes(SECRET)); assert.equal(JSON.parse(read.text).credentialConfigured.luna, true);
  const bad = await call('/api/ai-settings', { method: 'POST', body: { luna: { ...roles.luna, credentialEnv: SECRET } }, auth });
  assert.equal(bad.status, 400); assert.match(bad.text, /NAME of an environment variable/); assert.ok(!bad.text.includes(SECRET));
  assert.equal((await call('/api/ai-settings/project', { method: 'POST', body: { ref, override: { mode: 'basic', instructions: 'Short.' } }, auth })).status, 200);
  assert.equal(effectiveSettings(db, ref).instructions, 'Short.');
  assert.equal((await call('/api/ai-settings/project', { method: 'POST', body: { ref, override: { x: 1 } }, auth })).status, 400);
});

test('the CLI shows and sets AI settings without ever printing a key', () => {
  const db = temp(); seed(db);
  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings', 'dist/admin-cli.js', ...args, '--db', db], { encoding: 'utf8', env: { ...process.env, LUNA_API_KEY: SECRET, TERRA_API_KEY: SECRET } });
  const shown = cli('ai-show'); assert.equal(shown.status, 0); assert.equal(JSON.parse(shown.stdout).settings.mode, 'basic');
  assert.equal(cli('ai-set', '--mode', 'ai').status, 1);
  assert.equal(cli('ai-set', '--luna-model', 'luna-test').status, 2);
  assert.equal(cli('ai-set').status, 2);
  const set = cli('ai-set', '--luna-model', 'luna-test', '--luna-env', 'LUNA_API_KEY', '--terra-model', 'terra-test', '--terra-env', 'TERRA_API_KEY', '--mode', 'ai', '--instructions', 'Be brief.');
  assert.equal(set.status, 0); const view = JSON.parse(set.stdout); assert.deepEqual([view.effectiveMode, view.credentialConfigured], ['ai', { luna: true, terra: true }]);
  const leaked = cli('ai-set', '--luna-model', 'luna-test', '--luna-env', SECRET);
  assert.equal(leaked.status, 1); assert.ok(!(leaked.stdout + leaked.stderr).includes(SECRET));
  assert.equal(cli('ai-override', '--provider', 'github', '--id', 'owner/repo', '--mode', 'basic').status, 0);
  assert.equal(effectiveSettings(db, ref).mode, 'basic');
  assert.equal(cli('ai-override', '--provider', 'github', '--id', 'owner/repo', '--clear', '--mode', 'ai').status, 2);
  assert.equal(cli('ai-override', '--provider', 'github', '--id', 'owner/repo', '--clear').status, 0);
  assert.equal(effectiveSettings(db, ref).mode, 'ai');
  assert.equal(cli('ai-set', '--instructions', 'api_key=abc123').status, 1);
});
