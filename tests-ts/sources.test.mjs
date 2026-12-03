import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { addSource, exportSources, getSource, listSources, pauseSource, resumeSource } from '../dist/sources.js';
import { completeFixture, coreFile } from './cf-core-fixture.mjs';

const dirs = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'mock-sources-')); dirs.push(dir); return join(dir, 'state.db'); };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const now = Date.parse('2026-12-03T00:00:00Z');
const release = (id, stamp = '2026-12-02T00:00:00Z') => ({ id: String(id), draft: false, prerelease: false, published_at: stamp, tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: 'changes' });
const gh = (...releases) => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases, next: null }] });
const cf = (...files) => completeFixture('42', [files]);
const ghSpec = { provider: 'github', source: 'Owner/Repo', displayName: 'Repo', channel: '123', filters: { includePrereleases: false } };
const cfSpec = { provider: 'curseforge', projectId: '42', displayName: 'Mod', channel: '456', filters: { types: ['release'], loader: 'fabric' } };
const count = (path, sql) => { const db = new DatabaseSync(path); try { return Number(db.prepare(sql).get().n); } finally { db.close(); } };

test('both providers share one validated, deterministic, secret-free configuration surface', () => {
  const db = temp();
  assert.deepEqual(listSources(db), []);
  addSource(db, cfSpec, () => cf(coreFile(1)));
  addSource(db, ghSpec, () => gh(release(1)));
  assert.deepEqual(getSource(db, { provider: 'github', source: 'OWNER/REPO' }), { ...ghSpec, source: 'owner/repo', enabled: true });
  assert.deepEqual(getSource(db, { provider: 'curseforge', projectId: '42' }), { ...cfSpec, enabled: true });
  assert.deepEqual(listSources(db).map(s => s.provider), ['github', 'curseforge']);
  const exported = exportSources(db);
  assert.equal(exported.version, 1);
  assert.deepEqual(exported.sources, listSources(db));
  assert.doesNotMatch(JSON.stringify(exported), /token|secret|password|credential/i);
});

test('invalid providers, unknown fields, channels and filters are rejected without scanning or persisting', () => {
  const db = temp(), boom = () => { throw new Error('must not scan'); };
  for (const bad of [null, [], { provider: 'gitlab' }, { ...ghSpec, token: 'x' }, { ...ghSpec, filters: { includePrereleases: false, extra: 1 } }, { ...ghSpec, filters: {} },
    { ...cfSpec, apiKey: 'x' }, { ...cfSpec, projectId: '0' }, { ...cfSpec, channel: 'nope' }, { ...cfSpec, filters: { types: [] } }, { ...cfSpec, filters: { types: ['stable'] } }])
    assert.throws(() => addSource(db, bad, boom), (error) => error.message !== 'must not scan', JSON.stringify(bad));
  assert.throws(() => getSource(db, { provider: 'github', source: 'owner/repo', token: 'x' }), /Unknown source configuration field/);
  assert.deepEqual(listSources(db), []);
});

test('a failed baseline leaves no source and duplicates are refused', () => {
  const db = temp();
  assert.throws(() => addSource(db, ghSpec, () => ({ ...gh(), public: false })));
  assert.throws(() => addSource(db, cfSpec, () => ({ mod: {}, filePages: [] })));
  assert.deepEqual(listSources(db), []);
  addSource(db, ghSpec, () => gh(release(1)));
  assert.throws(() => addSource(db, ghSpec, () => gh(release(1))), /already exists/);
  assert.equal(listSources(db).length, 1);
});

test('pause then default resume skips missed releases for both providers', () => {
  const db = temp();
  addSource(db, ghSpec, () => gh(release(1)));
  addSource(db, cfSpec, () => cf(coreFile(1)));
  const refs = [{ provider: 'github', source: 'owner/repo' }, { provider: 'curseforge', projectId: '42' }];
  for (const ref of refs) pauseSource(db, ref);
  assert.deepEqual(listSources(db).map(s => s.enabled), [false, false]);
  assert.throws(() => pauseSource(db, refs[0]));
  assert.equal(resumeSource(db, refs[0], () => gh(release(1), release(2)), { now }), 0);
  assert.equal(resumeSource(db, refs[1], () => cf(coreFile(1), coreFile(2)), { now }), 0);
  assert.deepEqual(listSources(db).map(s => s.enabled), [true, true]);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM announcements'), 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cf_announcements'), 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM seen_releases'), 2);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cf_seen_files'), 2);
});

test('explicit catch-up queues recent releases and bursts require confirmation', () => {
  const db = temp();
  addSource(db, ghSpec, () => gh(release(1)));
  addSource(db, cfSpec, () => cf(coreFile(1)));
  const ref = { provider: 'github', source: 'owner/repo' }, many = [2, 3, 4, 5, 6, 7].map(id => release(id));
  pauseSource(db, ref);
  assert.throws(() => resumeSource(db, ref, () => gh(release(1), ...many), { catchUp: true, now }), /confirm burst/);
  assert.equal(getSource(db, ref).enabled, false);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM announcements'), 0);
  assert.equal(resumeSource(db, ref, () => gh(release(1), ...many), { catchUp: true, confirmBurst: true, now }), 6);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM announcements'), 6);
  const cref = { provider: 'curseforge', projectId: '42' };
  pauseSource(db, cref);
  const old = coreFile(2, { fileDate: '2026-01-01T00:00:00Z' }), fresh = coreFile(3, { fileDate: '2026-12-02T00:00:00Z' });
  assert.equal(resumeSource(db, cref, () => cf(coreFile(1), old, fresh), { catchUp: true, now }), 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cf_announcements'), 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cf_seen_files'), 3);
});

test('a failed resume scan keeps the source paused and records nothing', () => {
  const db = temp(), cref = { provider: 'curseforge', projectId: '42' };
  addSource(db, cfSpec, () => cf(coreFile(1)));
  pauseSource(db, cref);
  assert.throws(() => resumeSource(db, cref, () => ({ mod: {}, filePages: [] })));
  assert.equal(getSource(db, cref).enabled, false);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cf_seen_files'), 1);
});
