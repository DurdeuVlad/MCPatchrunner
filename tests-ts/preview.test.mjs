import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { handleInteraction, TEST_LABEL, commandDefinition } from '../dist/commands.js';
import { addSource } from '../dist/sources.js';
import { completeFixture, coreFile } from './cf-core-fixture.mjs';

const dirs = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'mock-preview-')); dirs.push(dir); return join(dir, 'state.db'); };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const release = (id, stamp, body = 'changes') => ({ id: String(id), draft: false, prerelease: false, published_at: stamp, tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body });
const gh = (...releases) => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases, next: null }] });
const admin = { permissions: '8', user: { id: '1' } };
const call = (sub, options = {}, member = admin) => ({ type: 2, guild_id: '10', member, data: { name: 'patchrunner', options: [{ name: sub, type: 1, options: Object.entries(options).map(([name, value]) => ({ name, type: 3, value })) }] } });
const github = { provider: 'github', id: 'owner/repo' }, forge = { provider: 'curseforge', id: '42' };
const old = '2026-11-01T00:00:00Z', mid = '2026-11-20T00:00:00Z', fresh = '2026-12-01T00:00:00Z';
const fixtures = (overrides = {}) => ({ readFixture: ref => ref.provider === 'github' ? (overrides.github ?? gh(release(1, old), release(3, fresh), release(2, mid))) : (overrides.curseforge ?? completeFixture('42', [[coreFile(1, { fileDate: old }), coreFile(3, { fileDate: fresh, displayName: 'Newest' }), coreFile(2, { fileDate: mid })]])) });
function setup() {
  const db = temp();
  addSource(db, { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: '123', filters: { includePrereleases: false } }, () => gh(release(1, old)));
  addSource(db, { provider: 'curseforge', projectId: '42', displayName: 'Mod', channel: '456', filters: { types: ['release'] } }, () => completeFixture('42', [[coreFile(1, { fileDate: old })]]));
  return db;
}
function dump(path) {
  const db = new DatabaseSync(path);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
    const q = name => { const stmt = db.prepare(`SELECT * FROM ${name}`); stmt.setReadBigInts(true); return JSON.stringify(stmt.all(), (_, v) => typeof v === 'bigint' ? `${v}n` : v); };
    return Object.fromEntries(tables.map(name => [name, q(name)]));
  } finally { db.close(); }
}
const text = response => response.data.content;
const sink = (outcome = { state: 'sent', messageId: '99' }) => { const calls = []; return { calls, sendTest: message => { calls.push(message); return typeof outcome === 'function' ? outcome() : outcome; } }; };

test('preview shows the latest eligible item privately and changes no state', async () => {
  const db = setup(), before = dump(db);
  const gr = await handleInteraction(db, call('preview', github), fixtures()), cr = await handleInteraction(db, call('preview', forge), fixtures());
  for (const response of [gr, cr]) { assert.equal(response.data.flags, 64); assert.deepEqual(response.data.allowed_mentions, { parse: [] }); assert.match(text(response), /nothing was posted or recorded/); }
  assert.match(text(gr), /v3/); assert.doesNotMatch(text(gr), /v2|v1/);
  assert.match(text(cr), /Newest/);
  assert.deepEqual(dump(db), before);
});

test('preview failures explain the problem and leave state unchanged', async () => {
  const db = setup(), before = dump(db);
  const cases = [
    [call('preview', { provider: 'github', id: 'other/repo' }), fixtures(), /does not exist/],
    [call('preview', github), fixtures({ github: gh() }), /no eligible release/],
    [call('preview', forge), fixtures({ curseforge: completeFixture('42', [[]]) }), /no eligible file/],
    [call('preview', forge), fixtures({ curseforge: { mod: {} } }), /./],
    [call('preview', github), { readFixture: () => { throw new Error('boom'); } }, /command failed/]
  ];
  for (const [interaction, deps, pattern] of cases) { const response = await handleInteraction(db, interaction, deps); assert.equal(response.data.flags, 64); assert.match(text(response), pattern); }
  assert.deepEqual(dump(db), before);
});

test('preview and test require an administrator', async () => {
  const db = setup(), before = dump(db), s = sink();
  for (const sub of [['preview', github], ['test', { ...github, channel: '777' }]]) {
    const response = await handleInteraction(db, call(sub[0], sub[1], { permissions: '0', user: { id: '2' } }), { ...fixtures(), testChannels: ['777'], ...s });
    assert.match(text(response), /must be a server administrator/);
  }
  assert.equal(s.calls.length, 0);
  assert.deepEqual(dump(db), before);
});

test('a test post goes only to an explicitly authorized channel, is labeled, mention-free and bounded', async () => {
  const db = setup(), before = dump(db), s = sink();
  const deps = { ...fixtures({ github: gh(release(1, old), release(3, fresh, `@everyone <@&5> ${'x'.repeat(5000)}`)) }), testChannels: ['777'], ...s };
  const response = await handleInteraction(db, call('test', { ...github, channel: '777' }), deps);
  assert.match(text(response), /Labeled test post sent\. No release was marked delivered/);
  assert.equal(s.calls.length, 1);
  const [message] = s.calls;
  assert.equal(message.channel, '777');
  assert.ok(message.content.startsWith(TEST_LABEL));
  assert.ok(message.content.length <= 2000);
  assert.deepEqual(message.allowedMentions, { parse: [] });
  assert.deepEqual(dump(db), before);
  await handleInteraction(db, call('test', { ...forge, channel: '777' }), deps);
  assert.equal(s.calls.length, 2); assert.ok(s.calls[1].content.startsWith(TEST_LABEL));
  assert.deepEqual(dump(db), before);
});

test('missing channel authorization or sender refuses before any send', async () => {
  const db = setup(), before = dump(db), s = sink();
  for (const deps of [{ ...fixtures(), ...s }, { ...fixtures(), testChannels: ['777'] }, { ...fixtures(), testChannels: ['777'], ...s }]) {
    for (const channel of ['123', '999', '7777']) {
      const response = await handleInteraction(db, call('test', { ...github, channel }), deps);
      assert.match(text(response), /not an authorized test channel; nothing was sent/);
    }
  }
  assert.match(text(await handleInteraction(db, call('test', github), { ...fixtures(), testChannels: ['777'], ...s })), /Option channel must be text/);
  assert.equal(s.calls.length, 0);
  assert.deepEqual(dump(db), before);
});

test('failed, uncertain and throwing test sends are reported privately without retries or state changes', async () => {
  const db = setup(), before = dump(db);
  const run = async outcome => { const s = sink(outcome); const response = await handleInteraction(db, call('test', { ...github, channel: '777' }), { ...fixtures(), testChannels: ['777'], ...s }); return { response, s }; };
  const failed = await run({ state: 'failed', reason: 'forbidden' }), unknown = await run({ state: 'ambiguous', reason: 'timeout' }), thrown = await run(() => { throw new Error('socket'); });
  assert.match(text(failed.response), /not delivered/); assert.match(text(unknown.response), /unknown.*not retried/); assert.match(text(thrown.response), /command failed/);
  for (const r of [failed, unknown, thrown]) { assert.equal(r.s.calls.length, 1); assert.equal(r.response.data.flags, 64); }
  assert.deepEqual(dump(db), before);
});

test('the command definition exposes preview and test with the channel as a required option', async () => {
  const test_ = commandDefinition.options.find(o => o.name === 'test');
  assert.ok(commandDefinition.options.some(o => o.name === 'preview'));
  assert.ok(test_.options.find(o => o.name === 'channel').required);
});
