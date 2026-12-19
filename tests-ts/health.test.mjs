import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { deliver } from '../dist/announce.js';
import { ProviderError, classify, healthCheck, openAlerts, recordFailure, recordSuccess, redact, retryDelaySeconds, runSources, withRetry } from '../dist/health.js';

const dirs = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'mock-health-')); dirs.push(d); return d; };
const temp = () => join(dir(), 'state.db');
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

test('errors are classified by kind, HTTP status and system code', async () => {
  assert.equal(classify(new ProviderError('x', undefined, 401)).kind, 'auth');
  assert.equal(classify(new ProviderError('x', undefined, 403)).kind, 'permission');
  assert.equal(classify(new ProviderError('x', undefined, 404)).kind, 'destination');
  assert.deepEqual(classify(new ProviderError('x', undefined, 429, 12)), { kind: 'rate_limit', retryAfterSeconds: 12 });
  assert.equal(classify(new ProviderError('x', undefined, 503)).kind, 'transient');
  assert.equal(classify(new ProviderError('x', 'destination')).kind, 'destination');
  assert.equal(classify(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })).kind, 'transient');
  assert.equal(classify(Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR' })).kind, 'database');
  assert.equal(classify(new Error('x')).kind, 'unknown');
  assert.equal(classify('weird').kind, 'unknown');
});

test('backoff grows to a cap, jitters within 20 percent and never undercuts rate-limit guidance', async () => {
  assert.equal(retryDelaySeconds(1, {}, {}, () => 0), 30);
  assert.equal(retryDelaySeconds(3, {}, {}, () => 0), 120);
  assert.equal(retryDelaySeconds(2, {}, {}, () => 1), 72);
  assert.equal(retryDelaySeconds(20, {}, { maxSeconds: 600 }, () => 1), 600);
  assert.equal(retryDelaySeconds(1, { retryAfterSeconds: 90 }, {}, () => 0), 90);
  assert.equal(retryDelaySeconds(1, { retryAfterSeconds: 0 }, {}), 1);
  assert.equal(retryDelaySeconds(1, { retryAfterSeconds: 1e9 }), 86400);
  assert.equal(retryDelaySeconds(1, { retryAfterSeconds: Number.NaN }, {}, () => 0), 30);
});

test('only transient and rate-limit failures are retried, boundedly, using the supplied delays', async () => {
  const sleeps = [];
  const options = { sleep: async s => { sleeps.push(s); }, rng: () => 0 };
  let calls = 0;
  assert.equal(await withRetry(() => { if (++calls < 3) throw new ProviderError('busy', 'transient'); return 'ok'; }, options), 'ok');
  assert.deepEqual(sleeps, [30, 60]);
  sleeps.length = 0; calls = 0;
  await assert.rejects(withRetry(() => { calls++; throw new ProviderError('slow down', undefined, 429, 45); }, { ...options, maxAttempts: 3 }), /slow down/);
  assert.equal(calls, 3); assert.deepEqual(sleeps, [45, 45]);
  for (const kind of ['auth', 'permission', 'destination', 'database', 'unknown']) {
    calls = 0; sleeps.length = 0;
    await assert.rejects(withRetry(() => { calls++; throw new ProviderError('no', kind); }, options));
    assert.equal(calls, 1); assert.equal(sleeps.length, 0);
  }
});

test('secrets are redacted from alert text', async () => {
  const token = ['MTA1ODg5MjQ3NjIzNDU2Nzg5', 'GaBcDe', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('.');
  for (const secret of [token, 'Bearer abc.def-ghi', 'api_key=sk-live-123', 'x-api-key: abc123', 'Authorization: Basic zzz', 'password = hunter2'])
    assert.doesNotMatch(redact(`failed with ${secret} for user`), /abc123|hunter2|sk-live|zzz|GaBcDe|abc\.def/);
  assert.equal(redact('a\u0000b'), 'a b');
  assert.equal(redact('x'.repeat(1000)).length, 300);
});

test('persistent failures alert once, group repeats during the cooldown, and report recovery', async () => {
  const db = temp(), error = new ProviderError('Missing Access with token=abc123', 'permission');
  const first = recordFailure(db, 'github:owner/repo', error, 1000);
  assert.match(first.content, /Alert: github:owner\/repo permission failure — Missing Access with \[redacted\] Action needed/);
  assert.doesNotMatch(first.content, /abc123/);
  assert.deepEqual(first.allowedMentions, { parse: [] });
  for (let i = 1; i <= 5; i++) assert.equal(recordFailure(db, 'github:owner/repo', error, 1000 + i * 60), null);
  const repeat = recordFailure(db, 'github:owner/repo', error, 1000 + 3600);
  assert.match(repeat.content, /6 more failure\(s\) since the last alert/);
  assert.equal(openAlerts(db).length, 1);
  assert.equal(openAlerts(db)[0].failures, 7);
  const recovered = recordSuccess(db, 'github:owner/repo');
  assert.equal(recovered.length, 1); assert.match(recovered[0].content, /Recovered: github:owner\/repo permission problem is resolved/);
  assert.deepEqual(openAlerts(db), []);
  assert.deepEqual(recordSuccess(db, 'github:owner/repo'), []);
  assert.match(recordFailure(db, 'github:owner/repo', error, 99999).content, /Alert:/);
});

test('transient failures stay quiet until the threshold and silent recovery is not announced', async () => {
  const db = temp(), error = new ProviderError('timeout', 'transient');
  assert.equal(recordFailure(db, 'cf:42', error, 1), null);
  assert.equal(recordFailure(db, 'cf:42', error, 2), null);
  assert.deepEqual(recordSuccess(db, 'cf:42'), []);
  assert.equal(recordFailure(db, 'cf:42', error, 3), null);
  assert.equal(recordFailure(db, 'cf:42', error, 4), null);
  assert.match(recordFailure(db, 'cf:42', error, 5).content, /Alert: cf:42 transient/);
  assert.equal(recordFailure(db, 'cf:42', error, 6, { threshold: 1 }), null);
  assert.equal(recordSuccess(db, 'cf:42').length, 1);
  assert.match(recordFailure(db, 'cf:42', error, 7, { threshold: 1 }).content, /Alert:/);
});

test('independent sources continue after one fails, and alerts are tracked per source and class', async () => {
  const db = temp(); let t = 0;
  const work = async key => { if (key === 'bad') throw new ProviderError('forbidden', undefined, 403); return key.toUpperCase(); };
  const first = await runSources(db, ['a', 'bad', 'c'], work, () => ++t);
  assert.deepEqual([...first.results], [['a', 'A'], ['c', 'C']]);
  assert.equal(first.notifications.length, 1); assert.match(first.notifications[0].content, /bad permission/);
  assert.equal((await runSources(db, ['a', 'bad'], work, () => ++t)).notifications.length, 0);
  const healed = await runSources(db, ['bad'], async () => 1, () => ++t);
  assert.match(healed.notifications[0].content, /Recovered: bad permission/);
  recordFailure(db, 'bad', new ProviderError('x', 'auth'), 50);
  recordFailure(db, 'bad', new ProviderError('x', 'destination'), 50);
  assert.deepEqual(openAlerts(db).map(a => a.kind), ['auth', 'destination']);
});

test('an unavailable database fails health checks and stops unrecorded sends', async () => {
  const root = dir(), good = join(root, 'ok.db'), unusable = join(root, 'a-directory');
  recordFailure(good, 'x', new ProviderError('x', 'auth'), 1);
  assert.deepEqual(healthCheck(good), { ok: true });
  mkdirSync(unusable);
  const result = healthCheck(unusable);
  assert.deepEqual(result, { ok: false, reason: 'database unavailable' });
  assert.doesNotMatch(JSON.stringify(result), /a-directory/);
  let sends = 0;
  const sink = Object.assign(() => { sends++; return { state: 'sent', messageId: '1' }; }, { outboxId: '00000000-0000-4000-8000-000000000001' });
  await assert.rejects(deliver(unusable, 'owner/repo', sink));
  assert.equal(sends, 0);
});
