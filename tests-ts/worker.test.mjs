import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { ProviderError, openAlerts } from '../dist/health.js';
import { addSource, pauseSource, resumeSource } from '../dist/sources.js';
import { acquireLease, releaseLease, runCycle, runLoop } from '../dist/worker.js';
import { completeFixture, coreFile } from './cf-core-fixture.mjs';

const dirs = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'mock-worker-')); dirs.push(d); return join(d, 'state.db'); };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const release = id => ({ id: String(id), draft: false, prerelease: false, published_at: '2026-12-02T00:00:00Z', tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: `Notes ${id}` });
const gh = (...ids) => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases: ids.map(release), next: null }] });
const cf = (...ids) => completeFixture('42', [ids.map(id => coreFile(id, { fileDate: '2026-12-02T00:00:00Z' }))]);
const OUTBOX = '00000000-0000-4000-8000-000000000001';
const sinkOf = (outcome = () => ({ state: 'sent', messageId: '9001' })) => { const sent = []; const sink = Object.assign(m => { sent.push(m); return outcome(m); }, { outboxId: OUTBOX }); return { sink, sent }; };
function setup() {
  const db = temp();
  addSource(db, { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: '123', filters: { includePrereleases: false } }, () => gh(1));
  addSource(db, { provider: 'curseforge', projectId: '42', displayName: 'Mod', channel: '456', filters: { types: ['release'] } }, () => cf(1));
  return db;
}
const ghRef = { provider: 'github', source: 'owner/repo' }, cfRef = { provider: 'curseforge', projectId: '42' };
let t = 1_000_000;
const clock = () => t;
const base = (providers, sink, extra = {}) => ({ providers, sink, owner: 'w1', now: clock, sleep: async () => {}, ...extra });
const counts = (db, sql) => { const h = new DatabaseSync(db); try { return h.prepare(sql).all().map(r => Object.values(r)); } finally { h.close(); } };

test('new items are announced once per source; baseline items never replay; restarts add nothing', async () => {
  const db = setup(), { sink, sent } = sinkOf(), calls = { github: 0, curseforge: 0 };
  const providers = { github: async () => { calls.github++; return gh(1, 2); }, curseforge: async () => { calls.curseforge++; return cf(1, 2); } };
  const first = await runCycle(db, base(providers, sink));
  assert.equal(first.ran, true); assert.deepEqual(first.failed, []); assert.deepEqual(first.outcomes.map(o => [o.key, o.status, o.queued, o.delivery]), [['github:owner/repo', 'delivered', 1, 'complete'], ['curseforge:42', 'delivered', 1, 'complete']]);
  assert.equal(sent.length, 2); assert.deepEqual(sent.map(m => m.channel), ['123', '456']); assert.ok(sent.every(m => m.allowedMentions.parse.length === 0));
  assert.match(sent[0].content, /v2/); assert.doesNotMatch(sent[0].content, /v1\b/); assert.match(sent[1].content, /Version 2/);
  const again = await runCycle(db, base(providers, sink, { owner: 'restarted' }));
  assert.deepEqual(again.outcomes.map(o => o.queued), [0, 0]); assert.equal(sent.length, 2); assert.deepEqual(calls, { github: 2, curseforge: 2 });
});

test('paused sources are skipped without contacting the provider and resume skips what was missed', async () => {
  const db = setup(), { sink, sent } = sinkOf(), calls = [];
  const providers = { github: async () => { calls.push('github'); return gh(1, 2, 3); }, curseforge: async () => { calls.push('curseforge'); return cf(1); } };
  pauseSource(db, ghRef);
  const paused = await runCycle(db, base(providers, sink));
  assert.deepEqual(paused.outcomes.map(o => o.status), ['paused', 'delivered']); assert.deepEqual(calls, ['curseforge']); assert.equal(sent.length, 0);
  resumeSource(db, ghRef, () => gh(1, 2, 3), { now: t * 1000 });
  const after = await runCycle(db, base({ ...providers, github: async () => gh(1, 2, 3, 4) }, sink));
  assert.equal(sent.length, 1); assert.match(sent[0].content, /v4/); assert.equal(after.outcomes[0].queued, 1);
});

test('a failing source never blocks the others; transient errors retry with backoff; persistent errors alert once and recovery is reported', async () => {
  const db = setup(), { sink, sent } = sinkOf(), sleeps = [];
  let githubFailures = 2, forgeError = new ProviderError('Forbidden', undefined, 403);
  const providers = { github: async () => { if (githubFailures-- > 0) throw new ProviderError('busy', 'transient'); return gh(1, 2); }, curseforge: async () => { if (forgeError) throw forgeError; return cf(1, 2); } };
  const deps = () => base(providers, sink, { sleep: async s => { sleeps.push(s); } });
  const one = await runCycle(db, deps());
  assert.equal(sleeps.length, 2); assert.ok(sleeps[0] >= 30 && sleeps[0] <= 36 && sleeps[1] >= 60 && sleeps[1] <= 72);
  assert.deepEqual(one.outcomes.map(o => o.key), ['github:owner/repo']); assert.deepEqual(one.failed, ['curseforge:42']);
  assert.equal(sent.length, 1);
  assert.equal(one.notifications.length, 1); assert.match(one.notifications[0].content, /Alert: curseforge:42 permission failure — Forbidden/);
  const two = await runCycle(db, deps());
  assert.equal(two.notifications.length, 0); assert.equal(openAlerts(db).length, 1);
  forgeError = null;
  const three = await runCycle(db, deps());
  assert.deepEqual(three.failed, []); assert.equal(three.notifications.length, 1); assert.match(three.notifications[0].content, /Recovered: curseforge:42 permission problem is resolved/);
  assert.equal(sent.length, 2); assert.deepEqual(openAlerts(db), []);
});

test('transient errors alert only after repeated failed cycles and exhausted retries are bounded', async () => {
  const db = setup(), { sink } = sinkOf(); let attempts = 0;
  const providers = { github: async () => { attempts++; throw new ProviderError('rate limited', undefined, 429, 5); }, curseforge: async () => cf(1) };
  const notes = [];
  for (let i = 0; i < 3; i++) notes.push((await runCycle(db, base(providers, sink, { maxAttempts: 2 }))).notifications.length);
  assert.deepEqual(notes, [0, 0, 1]); assert.equal(attempts, 6);
});

test('a rejecting sink records an ambiguous job and the next cycle does not resend it', async () => {
  const db = temp();
  addSource(db, { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: '123', filters: { includePrereleases: false } }, () => gh(1));
  let calls = 0;
  const sink = Object.assign(async () => { calls++; throw new Error('socket closed'); }, { outboxId: OUTBOX });
  const providers = { github: async () => gh(1, 2), curseforge: async () => cf(1) };
  const first = await runCycle(db, base(providers, sink));
  assert.deepEqual(first.failed, ['github:owner/repo']); assert.equal(calls, 1);
  assert.deepEqual(counts(db, 'SELECT state FROM announcements'), [['ambiguous']]);
  await runCycle(db, base(providers, sink));
  assert.equal(calls, 1); assert.deepEqual(counts(db, 'SELECT state FROM announcements'), [['ambiguous']]);
});

test('Discord failures raise destination alerts, are not resent automatically, and ambiguous sends stay held', async () => {
  const db = setup(); let mode = 'failed';
  const { sink, sent } = sinkOf(() => mode === 'ok' ? { state: 'sent', messageId: '9' } : { state: mode, reason: `Missing Access token=abc123 (${mode})` });
  const providers = { github: async () => gh(1, 2), curseforge: async () => cf(1, 2) };
  const first = await runCycle(db, base(providers, sink));
  assert.deepEqual(first.failed.sort(), ['curseforge:42', 'github:owner/repo']);
  assert.equal(first.notifications.length, 2); assert.ok(first.notifications.every(n => /destination failure/.test(n.content) && !/abc123/.test(n.content)));
  assert.deepEqual(counts(db, 'SELECT state FROM announcements'), [['failed']]);
  mode = 'ok';
  const calls = sent.length;
  await runCycle(db, base(providers, sink));
  assert.equal(sent.length, calls); assert.deepEqual(counts(db, 'SELECT state FROM announcements'), [['failed']]);
  const amb = setup(); mode = 'ambiguous';
  const second = await runCycle(amb, base(providers, sink));
  assert.equal(second.notifications.length, 2);
  mode = 'ok'; const before = sent.length;
  await runCycle(amb, base(providers, sink));
  assert.equal(sent.length, before); assert.deepEqual(counts(amb, 'SELECT state FROM cf_announcements'), [['ambiguous']]);
});

test('only one worker holds the lease; expired leases are taken over and released after each cycle', async () => {
  const db = setup(), { sink } = sinkOf(); let polled = 0;
  const providers = { github: async () => { polled++; return gh(1); }, curseforge: async () => { polled++; return cf(1); } };
  assert.equal(acquireLease(db, 'other', t, 60), true);
  const blocked = await runCycle(db, base(providers, sink, { owner: 'me' }));
  assert.deepEqual([blocked.ran, blocked.reason, polled], [false, 'Another worker holds the lease', 0]);
  releaseLease(db, 'someone-else'); assert.equal((await runCycle(db, base(providers, sink, { owner: 'me' }))).ran, false);
  t += 61;
  assert.equal((await runCycle(db, base(providers, sink, { owner: 'me' }))).ran, true); assert.equal(polled, 2);
  assert.equal(acquireLease(db, 'other', t, 60), true);
  assert.equal(acquireLease(db, 'other', t, 60), true);
  assert.equal(acquireLease(db, 'third', t, 60), false);
  releaseLease(db, 'other'); assert.equal(acquireLease(db, 'third', t, 60), true);
});

test('the loop runs cycles until asked to stop and sleeps between them', async () => {
  const db = setup(), { sink } = sinkOf(), sleeps = [], results = []; let cycles = 0;
  const providers = { github: async () => gh(1), curseforge: async () => cf(1) };
  await runLoop(db, base(providers, sink, { sleep: async s => { sleeps.push(s); } }), { intervalSeconds: 120, shouldStop: () => cycles >= 3, onCycle: r => { cycles++; results.push(r.ran); } });
  assert.deepEqual([cycles, sleeps, results], [3, [120, 120], [true, true, true]]);
});
