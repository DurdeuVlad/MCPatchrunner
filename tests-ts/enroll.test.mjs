import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { importVerifiedList } from '../dist/enroll.js';
import { getSource, listSources } from '../dist/sources.js';
import { completeFixture, coreFile } from './cf-core-fixture.mjs';

const dirs = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'mock-enroll-')); dirs.push(d); return d; };
const temp = () => join(dir(), 'state.db');
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const release = id => ({ id: String(id), draft: false, prerelease: false, published_at: '2026-12-01T00:00:00Z', tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: 'x' });
const gh = (repo = 'owner/repo') => ({ repository: repo, id: '9007199254740993', public: true, pages: [{ releases: [release(1), release(2)], next: null }] });
const verified = { ownership: true, license: 'MIT', evidence: ['https://example.com/proof'] };
const entry = (extra = {}) => ({ name: 'Repo', fork: false, github: { repository: 'owner/repo' }, curseforge: { projectId: '42' }, verified, ...extra });
const readers = { readFixture: ref => ref.provider === 'github' ? gh(ref.source) : completeFixture(ref.projectId, [[coreFile(1, { modId: ref.projectId })]]) };
const run = (db, entries, options = {}) => importVerifiedList(db, { version: 1, entries }, { channel: '123', ...readers, ...options });
const count = (db, sql) => { const h = new DatabaseSync(db); try { return Number(h.prepare(sql).get().n); } finally { h.close(); } };

test('a verified entry is enrolled on both providers, baselined, paired and nothing historic is announced', () => {
  const db = temp();
  assert.deepEqual(run(db, [entry()]), [{ name: 'Repo', status: 'enrolled', reasons: [] }]);
  const sources = listSources(db);
  assert.deepEqual(sources.map(s => [s.provider, s.displayName, s.channel, s.enabled]), [['github', 'Repo', '123', true], ['curseforge', 'Repo', '123', true]]);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM seen_releases'), 2);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cf_seen_files'), 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM announcements') + count(db, 'SELECT COUNT(*) AS n FROM cf_announcements'), 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM source_pairs'), 1);
  assert.equal(run(db, [entry()])[0].status, 'already-enrolled');
});

test('unverified, unlicensed, unevidenced, unowned or unauthorized-fork entries are rejected and never read', () => {
  const db = temp(), reads = [];
  const read = { readFixture: ref => { reads.push(ref); return readers.readFixture(ref); } };
  const cases = [
    [entry({ verified: undefined }), /verification record is missing/], [entry({ verified: { ...verified, ownership: false } }), /ownership is not verified/],
    [entry({ verified: { ...verified, ownership: 'yes' } }), /ownership is not verified/], [entry({ verified: { ...verified, license: undefined } }), /license is not verified/],
    [entry({ verified: { ...verified, license: 'NOASSERTION' } }), /license is not verified/], [entry({ verified: { ...verified, license: 'Unknown' } }), /license is not verified/],
    [entry({ verified: { ...verified, evidence: [] } }), /evidence must be/], [entry({ verified: { ...verified, evidence: ['http://x.test/a'] } }), /evidence must be/],
    [entry({ fork: undefined }), /fork must be stated/], [entry({ fork: true }), /fork is not authorized/], [entry({ github: undefined, curseforge: undefined }), /at least one verified source/],
    [entry({ nickname: 'x' }), /unknown field: nickname/], [entry({ name: ' ' }), /name is required/], [entry({ verified: { ...verified, extra: 1 } }), /unknown verification field/], ['text', /must be an object/]
  ];
  const results = run(db, cases.map(c => c[0]), read);
  results.forEach((r, i) => { assert.equal(r.status, 'rejected', `case ${i}`); assert.match(r.reasons.join(';'), cases[i][1], `case ${i}`); });
  assert.deepEqual(reads, []);
  assert.deepEqual(listSources(db), []);
  assert.equal(run(db, [entry({ fork: true, verified: { ...verified, forkAuthorized: true } })], read)[0].status, 'enrolled');
});

test('opted-out entries are skipped without reading anything and report why', () => {
  const db = temp(), reads = [];
  const results = run(db, [entry({ enroll: false, unknown: ['owner not confirmed'] }), { name: 'Bare', enroll: false }], { readFixture: ref => { reads.push(ref); return gh(); } });
  assert.deepEqual(results, [{ name: 'Repo', status: 'opted-out', reasons: ['owner not confirmed'] }, { name: 'Bare', status: 'opted-out', reasons: [] }]);
  assert.deepEqual(reads, []); assert.deepEqual(listSources(db), []);
});

test('dry run validates fixtures but writes nothing, and failures are reported per entry without partial enrollment', () => {
  const db = temp();
  const broken = { readFixture: ref => ref.provider === 'curseforge' ? { mod: {}, filePages: [] } : gh(ref.source) };
  assert.equal(run(db, [entry()], { dryRun: true })[0].status, 'would-enroll');
  assert.deepEqual(listSources(db), []);
  const bad = run(db, [entry({ name: 'Broken' }), entry({ name: 'Fine', github: { repository: 'other/fine' }, curseforge: undefined })], broken);
  assert.deepEqual(bad.map(r => r.status), ['failed', 'enrolled']);
  assert.deepEqual(listSources(db).map(s => s.source), ['other/fine']);
  assert.equal(run(db, [entry({ name: 'Broken2', github: { repository: 'x/y' }, curseforge: { projectId: '77' } })], { ...broken, dryRun: true })[0].status, 'failed');
  assert.throws(() => getSource(db, { provider: 'github', source: 'x/y' }), /does not exist/);
});

test('duplicate names, repositories or project IDs in one list are rejected', () => {
  const db = temp();
  const results = run(db, [entry(), entry(), entry({ name: 'Other' }), entry({ name: 'Third', github: { repository: 'a/b' }, curseforge: { projectId: '42' } })]);
  assert.deepEqual(results.map(r => r.status), ['enrolled', 'rejected', 'rejected', 'rejected']);
  assert.match(results[1].reasons.join(), /duplicate name/); assert.match(results[2].reasons.join(), /duplicate repository/); assert.match(results[3].reasons.join(), /duplicate project ID/);
  assert.throws(() => importVerifiedList(db, { version: 2, entries: [] }, { channel: '1', ...readers }), /must be/);
});

test('the committed enrollment list only records unknowns and enrolls nothing', () => {
  const db = temp(), list = JSON.parse(readFileSync('docs/research/enrollment-list.json', 'utf8')), reads = [];
  const results = importVerifiedList(db, list, { channel: '123', readFixture: ref => { reads.push(ref); return gh(); } });
  assert.equal(results.length, 12);
  assert.ok(results.every(r => r.status === 'opted-out' && r.reasons.length > 0));
  assert.deepEqual(reads, []); assert.deepEqual(listSources(db), []);
  assert.deepEqual(list.entries.filter(e => e.curseforge).map(e => e.curseforge.projectId), ['1687734', '1689020', '1699446', '1787774', '1693295']);
});

test('the CLI import command enrolls from a fixtures directory, supports dry runs and refuses unsafe identifiers', () => {
  const root = dir(), db = join(root, 'state.db'), fx = join(root, 'fx'), listFile = join(root, 'list.json');
  mkdirSync(fx);
  copyFileSync('fixtures/github-example.json', join(fx, 'github_example__project.json'));
  const list = { version: 1, entries: [entry({ name: 'Example', github: { repository: 'example/project' }, curseforge: undefined }), entry({ name: 'Skipped', enroll: false, unknown: ['pending'] }), entry({ name: 'Evil', github: { repository: 'a/b%2e' }, curseforge: undefined })] };
  writeFileSync(listFile, JSON.stringify(list));
  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings', 'dist/admin-cli.js', 'import', '--db', db, '--list', listFile, '--channel', '123', '--fixtures', fx, ...args], { encoding: 'utf8' });
  const dry = cli('--dry-run');
  assert.match(dry.stdout, /would-enroll: Example/); assert.match(dry.stdout, /opted-out: Skipped \(pending\)/); assert.match(dry.stdout, /failed: Evil \(Unsafe project identifier/);
  assert.equal(dry.status, 1); assert.deepEqual(listSources(db), []);
  const real = cli();
  assert.match(real.stdout, /enrolled: Example/); assert.equal(listSources(db).length, 1);
  assert.match(cli().stdout, /already-enrolled: Example/);
  assert.equal(spawnSync(process.execPath, ['--no-warnings', 'dist/admin-cli.js', 'import', '--db', db, '--channel', '1'], { encoding: 'utf8' }).status, 2);
});
