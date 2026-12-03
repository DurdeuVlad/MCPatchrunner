import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { backup, restore } from '../dist/backup.js';
import { setupAdmin } from '../dist/dashboard-auth.js';
import { createDashboard, listen } from '../dist/dashboard-server.js';
import { addSource, getSource, pauseSource } from '../dist/sources.js';

const dirs = [], servers = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'mock-backup-')); dirs.push(d); return d; };
afterEach(async () => { for (const s of servers.splice(0)) await new Promise(r => s.close(r)); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const release = id => ({ id: String(id), draft: false, prerelease: false, published_at: '2026-12-01T00:00:00Z', tag_name: `v${id}`, html_url: `https://github.com/owner/repo/releases/tag/v${id}`, body: 'x' });
const gh = () => ({ repository: 'owner/repo', id: '9007199254740993', public: true, pages: [{ releases: [release(1)], next: null }] });
const ref = { provider: 'github', source: 'owner/repo' };
const seed = db => addSource(db, { provider: 'github', source: 'owner/repo', displayName: 'Repo', channel: '123', filters: { includePrereleases: false } }, gh);
const rows = (db, sql) => { const h = new DatabaseSync(db); try { return h.prepare(sql).all(); } finally { h.close(); } };

test('backup is a verified consistent copy that never overwrites and restore returns the earlier state', () => {
  const root = dir(), db = join(root, 'state.db'), copy = join(root, 'b', 'backup.db');
  seed(db);
  backup(db, copy);
  assert.deepEqual(rows(copy, 'SELECT release_id FROM seen_releases').map(r => Number(r.release_id)), [1]);
  assert.throws(() => backup(db, copy), /refusing to overwrite/);
  assert.throws(() => backup(db, db), /must differ/);
  assert.throws(() => backup(join(root, 'missing.db'), join(root, 'x.db')), /does not exist/);
  pauseSource(db, ref);
  assert.equal(getSource(db, ref).enabled, false);
  assert.throws(() => restore(copy, db), /pass force/);
  assert.equal(getSource(db, ref).enabled, false);
  restore(copy, db, { force: true });
  assert.equal(getSource(db, ref).enabled, true);
  assert.equal(rows(`${db}.pre-restore`, 'SELECT enabled FROM source_settings')[0].enabled, 0);
  assert.equal(existsSync(`${db}.restoring`), false);
  restore(copy, join(root, 'fresh', 'new.db'));
  assert.equal(getSource(join(root, 'fresh', 'new.db'), ref).enabled, true);
});

test('corrupt or non-database files are refused and leave the live database untouched', () => {
  const root = dir(), db = join(root, 'state.db'), junk = join(root, 'junk.db');
  seed(db);
  writeFileSync(junk, 'this is not sqlite '.repeat(100));
  assert.throws(() => backup(junk, join(root, 'out.db')), /not a readable SQLite database/);
  assert.equal(existsSync(join(root, 'out.db')), false);
  assert.throws(() => restore(junk, db, { force: true }), /not a readable SQLite database/);
  assert.throws(() => restore(join(root, 'nope.db'), db, { force: true }), /does not exist/);
  assert.equal(getSource(db, ref).enabled, true);
  assert.equal(existsSync(`${db}.pre-restore`), false);
});

test('the backup CLI works from the environment and guards restore with --force', () => {
  const root = dir(), db = join(root, 'state.db'), copy = join(root, 'cli.db');
  seed(db);
  const run = (...args) => spawnSync(process.execPath, ['--no-warnings', 'dist/backup-cli.js', ...args], { encoding: 'utf8', env: { ...process.env, DASHBOARD_DB: db } });
  assert.equal(run('backup', copy).status, 0);
  assert.equal(run('backup', copy).status, 1);
  assert.equal(run('restore', copy).status, 1);
  assert.equal(run('restore', copy, '--force').status, 0);
  assert.equal(run('bogus', copy).status, 1);
  assert.equal(run('backup', copy, '--force').status, 1);
  assert.equal(spawnSync(process.execPath, ['--no-warnings', 'dist/backup-cli.js', 'backup', copy], { encoding: 'utf8', env: { ...process.env, DASHBOARD_DB: '' } }).status, 1);
});

test('/healthz is unauthenticated, leaks nothing, and fails (without recreating the file) when storage is lost', async () => {
  const root = dir(), db = join(root, 'state.db');
  await setupAdmin(db, 'correct horse battery staple');
  const server = createDashboard(db); servers.push(server);
  const { port } = await listen(server, { port: 0 });
  const ok = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(ok.status, 200); assert.deepEqual(await ok.json(), { ok: true });
  unlinkSync(db);
  const bad = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(bad.status, 503); assert.deepEqual(await bad.json(), { ok: false });
  assert.equal(existsSync(db), false);
});
