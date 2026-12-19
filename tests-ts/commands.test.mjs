import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { commandDefinition, handleInteraction } from '../dist/commands.js';
import { getSource, listSources } from '../dist/sources.js';
import { completeFixture, coreFile } from './cf-core-fixture.mjs';

const dirs = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'mock-commands-')); dirs.push(dir); return join(dir, 'state.db'); };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const release = id => ({ id: String(id), draft: false, prerelease: false, published_at: new Date(Date.now() - 86400000).toISOString(), tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: 'changes' });
const gh = (...releases) => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases, next: null }] });
const deps = { readFixture: ref => ref.provider === 'github' ? gh(release(1)) : completeFixture('42', [[coreFile(1)]]) };
const opts = obj => Object.entries(obj).map(([name, value]) => ({ name, type: typeof value === 'boolean' ? 5 : 3, value }));
const call = (sub, options = {}, member = { permissions: '8', user: { id: '1' } }, extra = {}) =>
  ({ type: 2, guild_id: '10', channel_id: '20', ...(member ? { member } : {}), data: { name: 'patchrunner', options: [{ name: sub, type: 1, options: opts(options) }] }, ...extra });
const text = response => response.data.content;
const addGithub = { provider: 'github', id: 'owner/repo', name: 'Repo', channel: '123' };

function assertPrivate(response) {
  assert.equal(response.type, 4);
  assert.equal(response.data.flags, 64);
  assert.deepEqual(response.data.allowed_mentions, { parse: [] });
  assert.ok(response.data.content.length <= 2000);
}

test('command definition is administrator-only, guild-only and has no credential options', async () => {
  assert.equal(commandDefinition.default_member_permissions, '8');
  assert.equal(commandDefinition.dm_permission, false);
  assert.doesNotMatch(JSON.stringify(commandDefinition), /token|secret|password|api.?key/i);
  assert.deepEqual(commandDefinition.options.map(o => o.name), ['help', 'list', 'status', 'diagnostics', 'add', 'pause', 'preview', 'test', 'resume']);
});

test('administrators add, list, pause and resume sources with only private replies', async () => {
  const db = temp();
  const responses = [
    await handleInteraction(db, call('add', addGithub), deps),
    await handleInteraction(db, call('add', { provider: 'curseforge', id: '42', name: 'Mod', channel: '456', types: 'release,beta', loader: 'fabric' }), deps),
    await handleInteraction(db, call('list'), deps), await handleInteraction(db, call('status'), deps), await handleInteraction(db, call('diagnostics'), deps),
    await handleInteraction(db, call('pause', { provider: 'github', id: 'owner/repo' }), deps),
    await handleInteraction(db, call('resume', { provider: 'github', id: 'owner/repo' }), deps)
  ];
  responses.forEach(assertPrivate);
  assert.match(text(responses[0]), /baselined; no announcements/);
  assert.match(text(responses[2]), /github: Repo \(enabled\)\ncurseforge: Mod \(enabled\)/);
  assert.match(text(responses[3]), /queued 0, sent 0, failed 0, ambiguous 0/);
  assert.match(text(responses[4]), /No issues found/);
  assert.match(text(responses[6]), /skipped, not posted/);
  assert.deepEqual(listSources(db).map(s => s.enabled), [true, true]);
});

test('unauthorized, non-administrator, malformed-permission and direct-message callers cannot read or mutate', async () => {
  const db = temp();
  await handleInteraction(db, call('add', addGithub), deps);
  for (const member of [{ permissions: '0', user: { id: '2' } }, { permissions: '2147483639', user: { id: '2' } }, { permissions: 'abc', user: { id: '2' } }, { user: { id: '2' } }, { permissions: 8, user: { id: '2' } }, null]) {
    for (const [sub, options] of [['add', { ...addGithub, id: 'other/repo' }], ['pause', { provider: 'github', id: 'owner/repo' }], ['resume', { provider: 'github', id: 'owner/repo' }], ['list', {}], ['status', {}], ['diagnostics', {}]]) {
      const response = await handleInteraction(db, call(sub, options, member), deps);
      assertPrivate(response);
      assert.match(text(response), /must be a server administrator/);
    }
  }
  assert.match(text(await handleInteraction(db, call('list', {}, { permissions: '8', user: { id: '1' } }, { guild_id: undefined }), deps)), /must be a server administrator/);
  assert.deepEqual(getSource(db, { provider: 'github', source: 'owner/repo' }).enabled, true);
  assert.equal(listSources(db).length, 1);
});

test('an optional user allowlist is enforced in addition to the administrator permission', async () => {
  const db = temp(), restricted = { ...deps, allowedUserIds: ['1'] };
  assert.match(text(await handleInteraction(db, call('list', {}, { permissions: '8', user: { id: '2' } }), restricted)), /must be a server administrator/);
  assert.match(text(await handleInteraction(db, call('list'), restricted)), /No sources configured/);
});

test('help works for everyone and reveals no configuration', async () => {
  const db = temp();
  await handleInteraction(db, call('add', addGithub), deps);
  const response = await handleInteraction(db, call('help', {}, { permissions: '0', user: { id: '9' } }), deps);
  assertPrivate(response);
  assert.match(text(response), /catch_up/);
  assert.doesNotMatch(text(response), /owner\/repo|Repo/);
});

test('invalid input receives a clear private reply and leaves no state or echoed secrets', async () => {
  const db = temp(), secret = 'MTA1ODg5.secretvalue.token';
  const cases = [
    ['add', { ...addGithub, channel: 'not-a-channel' }, /Invalid mock channel ID/],
    ['add', { ...addGithub, token: secret }, /Unknown option: token/],
    ['add', { ...addGithub, types: 'beta' }, /apply to curseforge only/],
    ['add', { provider: 'curseforge', id: '42', name: 'Mod', channel: '1', include_prereleases: true }, /applies to github only/],
    ['add', { provider: 'gitlab', id: 'x', name: 'n', channel: '1' }, /provider must be github or curseforge/],
    ['add', { provider: 'curseforge', id: '42', name: 'Mod', channel: '1', types: 'stable' }, /release types/],
    ['pause', { provider: 'github', id: 'owner/repo' }, /does not exist|missing|Source/],
    ['resume', { provider: 'github', id: 'owner/repo', confirm_burst: true }, /confirm_burst requires catch_up/],
    ['resume', { provider: 'github', id: 'owner/repo', catch_up: 'yes' }, /true or false/]
  ];
  for (const [sub, options, pattern] of cases) {
    const response = await handleInteraction(db, call(sub, options), deps);
    assertPrivate(response);
    assert.match(text(response), pattern, sub);
    assert.doesNotMatch(text(response), /secretvalue/);
  }
  const broken = await handleInteraction(db, call('add', addGithub), { readFixture: () => { throw new TypeError('internal path C:\\secret'); } });
  assert.match(text(broken), /command failed/);
  assert.doesNotMatch(text(broken), /secret/);
  assert.deepEqual(listSources(db), []);
});

test('catch-up bursts need confirmation and malformed routing is refused privately', async () => {
  const db = temp(), ref = { provider: 'github', id: 'owner/repo' };
  const many = { readFixture: () => gh(...[1, 2, 3, 4, 5, 6, 7].map(release)) };
  await handleInteraction(db, call('add', addGithub), { readFixture: () => gh() });
  await handleInteraction(db, call('pause', ref), deps);
  assert.match(text(await handleInteraction(db, call('resume', { ...ref, catch_up: true }), many)), /confirm burst/);
  assert.equal(getSource(db, { provider: 'github', source: 'owner/repo' }).enabled, false);
  assert.match(text(await handleInteraction(db, call('resume', { ...ref, catch_up: true, confirm_burst: true }), many)), /7 missed announcement/);
  for (const bad of [{ type: 1 }, { type: 2, data: { name: 'other' } }, call('list', {}, undefined, { data: { name: 'patchrunner', options: [] } }), call('list', {}, undefined, { data: { name: 'patchrunner', options: [{ name: 'list', type: 3, value: 'x' }] } })]) {
    assertPrivate(await handleInteraction(db, bad, deps));
  }
});

test('diagnostics lists open health alerts privately, with secrets already redacted', async () => {
  const { recordFailure, ProviderError } = await import('../dist/health.js');
  const db = temp();
  recordFailure(db, 'github:owner/repo', new ProviderError('Missing Access token=abc123', 'permission'), 1);
  const response = await handleInteraction(db, call('diagnostics'), deps);
  assertPrivate(response);
  assert.match(text(response), /Open permission alert for github:owner\/repo: 1 failure\(s\) — Missing Access \[redacted\]/);
  assert.doesNotMatch(text(response), /abc123/);
});

test('async readSource is preferred and prefetched before command state changes', async () => {
  const db = temp(), events = [], snapshots = [];
  const readSource = async ref => {
    events.push('read');
    snapshots.push(listSources(db).map(source => source.enabled));
    return gh(release(1), release(2));
  };
  const liveDeps = { readSource, readFixture: () => { throw new Error('fixture path must not be used'); } };
  const added = await handleInteraction(db, call('add', addGithub), liveDeps);
  assert.match(text(added), /Source added/);
  assert.deepEqual(events, ['read']);
  assert.deepEqual(snapshots, [[]]);

  events.length = 0;
  const previewed = await handleInteraction(db, call('preview', { provider: 'github', id: 'owner/repo' }), liveDeps);
  assert.match(text(previewed), /Preview only/);
  assert.deepEqual(events, ['read']);

  events.length = 0;
  const sendTest = async () => { events.push('send'); return { state: 'sent', messageId: '123456789012345678' }; };
  const tested = await handleInteraction(db, call('test', { provider: 'github', id: 'owner/repo', channel: '777' }), { ...liveDeps, testChannels: ['777'], sendTest });
  assert.match(text(tested), /test post sent/i);
  assert.deepEqual(events, ['read', 'send']);

  await handleInteraction(db, call('pause', { provider: 'github', id: 'owner/repo' }), liveDeps);
  events.length = 0; snapshots.length = 0;
  const resumed = await handleInteraction(db, call('resume', { provider: 'github', id: 'owner/repo' }), liveDeps);
  assert.match(text(resumed), /resumed/);
  assert.deepEqual(events, ['read']);
  assert.deepEqual(snapshots, [[false]]);
  assert.equal(getSource(db, { provider: 'github', source: 'owner/repo' }).enabled, true);
});

test('a rejecting readSource returns a safe ephemeral error before any state change', async () => {
  const db = temp(), secret = 'live-provider-secret';
  await handleInteraction(db, call('add', addGithub), deps);
  await handleInteraction(db, call('pause', { provider: 'github', id: 'owner/repo' }), deps);
  const rejecting = { readFixture: deps.readFixture, readSource: async () => { throw new Error(`provider failed with ${secret}`); } };
  const response = await handleInteraction(db, call('resume', { provider: 'github', id: 'owner/repo', catch_up: true }), rejecting);
  assertPrivate(response);
  assert.match(text(response), /command failed/);
  assert.doesNotMatch(text(response), new RegExp(secret));
  assert.equal(getSource(db, { provider: 'github', source: 'owner/repo' }).enabled, false);
});
