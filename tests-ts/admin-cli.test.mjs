import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { completeFixture, coreFile } from './cf-core-fixture.mjs';

const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'mock-admin-')); dirs.push(dir);
  const file = (name, value) => { const path = join(dir, name); writeFileSync(path, JSON.stringify(value)); return path; };
  return { db: join(dir, 'state.db'), file };
}
const release = (id, stamp = new Date(Date.now() - 86400000).toISOString()) => ({ id: String(id), draft: false, prerelease: false, published_at: stamp, tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: 'changes' });
const gh = (...releases) => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases, next: null }] });
const cli = (...args) => {
  const result = spawnSync(process.execPath, ['--no-warnings', 'dist/admin-cli.js', ...args], { encoding: 'utf8', env: { ...process.env, DISCORD_TOKEN: 'super-secret-token-value', CURSEFORGE_API_KEY: 'super-secret-key-value' } });
  assert.doesNotMatch(result.stdout + result.stderr, /super-secret/);
  return result;
};
const json = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };

test('help documents skip versus explicit catch-up and exit codes', () => {
  for (const args of [[], ['--help'], ['list', '--help']]) {
    const result = cli(...args);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /SKIPS releases missed while paused/);
    assert.match(result.stdout, /--catch-up explicitly queues/);
    assert.match(result.stdout, /Ambiguous sends are NOT retried/);
  }
});

test('usage mistakes exit 2 and runtime failures exit 1 without touching state', () => {
  const { db, file } = workspace(), fixture = file('gh.json', gh(release(1)));
  for (const args of [['bogus', '--db', db], ['list'], ['add', '--db', db, '--provider', 'gitlab', '--id', 'x', '--name', 'n', '--channel', '1', '--fixture', fixture],
    ['list', '--db', db, '--token', 'x'], ['pause', '--db', db, '--provider', 'github'], ['resume', '--db', db, '--provider', 'github', '--id', 'owner/repo', '--fixture', fixture, '--confirm-burst'],
    ['add', '--db', db, '--provider', 'github', '--id', 'owner/repo', '--name', 'n', '--channel', '1', '--fixture', fixture, '--types', 'beta']])
    assert.equal(cli(...args).status, 2, args.join(' '));
  const failed = cli('add', '--db', db, '--provider', 'github', '--id', 'owner/repo', '--name', 'n', '--channel', 'bad', '--fixture', fixture);
  assert.equal(failed.status, 1); assert.match(failed.stderr, /Invalid mock channel ID/);
  assert.equal(cli('add', '--db', db, '--provider', 'github', '--id', 'owner/repo', '--name', 'n', '--channel', '1', '--fixture', join(db, 'missing.json')).status, 1);
  assert.deepEqual(json(cli('list', '--db', db)), []);
});

test('operator lifecycle works on persisted state for both providers', () => {
  const { db, file } = workspace(), cfFixture = file('cf.json', completeFixture('42', [[coreFile(1)]]));
  assert.match(cli('add', '--db', db, '--provider', 'github', '--id', 'Owner/Repo', '--name', 'Repo', '--channel', '123', '--fixture', file('gh.json', gh(release(1)))).stdout, /baselined; no announcements sent/);
  assert.equal(cli('add', '--db', db, '--provider', 'curseforge', '--id', '42', '--name', 'Mod', '--channel', '456', '--types', 'release,beta', '--loader', 'fabric', '--fixture', cfFixture).status, 0);
  const listed = json(cli('list', '--db', db));
  assert.deepEqual(listed.map(s => [s.provider, s.enabled]), [['github', true], ['curseforge', true]]);
  assert.deepEqual(listed[1].filters, { types: ['beta', 'release'], loader: 'fabric' });
  assert.deepEqual(json(cli('export', '--db', db)).sources, listed);
  assert.equal(cli('add', '--db', db, '--provider', 'github', '--id', 'owner/repo', '--name', 'n', '--channel', '1', '--fixture', file('dup.json', gh())).status, 1);
  assert.match(cli('check', '--db', db, '--provider', 'curseforge', '--id', '42', '--fixture', cfFixture).stdout, /1 eligible item/);
  assert.equal(cli('check', '--db', db, '--provider', 'github', '--id', 'owner/repo', '--fixture', file('bad.json', { repository: 'other/repo' })).status, 1);

  assert.equal(cli('pause', '--db', db, '--provider', 'github', '--id', 'owner/repo').status, 0);
  assert.equal(cli('pause', '--db', db, '--provider', 'github', '--id', 'owner/repo').status, 1);
  assert.match(cli('resume', '--db', db, '--provider', 'github', '--id', 'owner/repo', '--fixture', file('gh2.json', gh(release(1), release(2)))).stdout, /skipped, not posted/);
  assert.deepEqual(json(cli('status', '--db', db)).map(s => s.announcements.queued), [0, 0]);

  cli('pause', '--db', db, '--provider', 'github', '--id', 'owner/repo');
  assert.match(cli('resume', '--db', db, '--provider', 'github', '--id', 'owner/repo', '--catch-up', '--fixture', file('gh3.json', gh(release(1), release(2), release(3), release(4)))).stdout, /2 missed announcement\(s\) queued/);
  assert.equal(json(cli('status', '--db', db))[0].announcements.queued, 2);
});

test('catch-up bursts need confirmation and retry-failed never retries ambiguous sends', () => {
  const { db, file } = workspace();
  cli('add', '--db', db, '--provider', 'github', '--id', 'owner/repo', '--name', 'Repo', '--channel', '123', '--fixture', file('a.json', gh()));
  cli('pause', '--db', db, '--provider', 'github', '--id', 'owner/repo');
  const burst = file('b.json', gh(...[1, 2, 3, 4, 5, 6].map(id => release(id)))), base = ['resume', '--db', db, '--provider', 'github', '--id', 'owner/repo', '--catch-up', '--fixture', burst];
  const refused = cli(...base);
  assert.equal(refused.status, 1); assert.match(refused.stderr, /confirm burst/);
  assert.equal(json(cli('status', '--db', db))[0].enabled, false);
  assert.equal(cli(...base, '--confirm-burst').status, 0);
  const handle = new DatabaseSync(db);
  try {
    handle.exec("UPDATE announcements SET state='failed',reason='x' WHERE release_id IN (1,2)");
    handle.exec("UPDATE announcements SET state='ambiguous',reason='unknown' WHERE release_id=3");
  } finally { handle.close(); }
  const retried = cli('retry-failed', '--db', db, '--provider', 'github', '--id', 'owner/repo');
  assert.equal(retried.status, 0); assert.match(retried.stdout, /1 ambiguous send\(s\) were NOT retried/);
  assert.deepEqual(json(cli('status', '--db', db))[0].announcements, { queued: 5, inflight: 0, sent: 0, ambiguous: 1, failed: 0 });
});

test('look sets, shows and clears the embed presentation and rejects unsafe input', () => {
  const { db } = workspace();
  assert.deepEqual(json(cli('look', '--db', db, '--provider', 'curseforge', '--id', '1689020', '--color', '#3BA55C', '--image', 'https://raw.githubusercontent.com/o/r/main/banner.png')), { color: 0x3ba55c, imageUrl: 'https://raw.githubusercontent.com/o/r/main/banner.png' });
  assert.deepEqual(json(cli('look', '--db', db, '--provider', 'curseforge', '--id', '1689020')), { color: 0x3ba55c, imageUrl: 'https://raw.githubusercontent.com/o/r/main/banner.png' });
  const bad = cli('look', '--db', db, '--provider', 'curseforge', '--id', '1689020', '--image', 'http://example.com/a.png');
  assert.equal(bad.status, 1); assert.match(bad.stderr, /https/);
  assert.equal(cli('look', '--db', db, '--provider', 'curseforge', '--id', '1689020', '--clear', '--color', '#000000').status, 2);
  assert.equal(cli('look', '--db', db, '--provider', 'curseforge', '--id', '1689020', '--clear').status, 0);
  assert.deepEqual(json(cli('look', '--db', db, '--provider', 'curseforge', '--id', '1689020')), {});
});
