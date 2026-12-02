import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { baseline, BaselineError } from '../dist/baseline.js';

const dirs = [];
function tmp() { const dir = mkdtempSync(join(tmpdir(), 'mcpatch-ts-')); dirs.push(dir); return dir; }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const release = (id, extra = {}) => ({ id: String(id), draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z', ...extra });
const fixture = (...pages) => ({ repository: 'Owner/Repo', id: '9007199254740993', public: true, pages });
const page = (releases, next = null) => ({ releases, next });
function rows(dbPath) {
  const db = new DatabaseSync(dbPath);
  try { const statement = db.prepare('SELECT release_id FROM seen_releases ORDER BY release_id'); statement.setReadBigInts(true); return statement.all().map(row => row.release_id); }
  finally { db.close(); }
}

test('complete pages filter releases and survive reopen with exact large IDs', () => {
  const db = join(tmp(), 'state.db');
  const data = fixture(page([release('9007199254740995'), release(2, { draft: true })], 2), page([release(3, { prerelease: true }), release(4)]));
  assert.deepEqual(baseline(db, 'Owner/Repo', false, () => data), { created: true, count: 2 });
  assert.deepEqual(rows(db), [4n, 9007199254740995n]);
  assert.deepEqual(baseline(db, 'owner/REPO', false, () => { throw Error('must not rescan'); }), { created: false, count: 2 });
  assert.throws(() => baseline(db, 'OWNER/REPO', true, () => data), BaselineError);
});

test('empty baseline completes; prerelease setting is honored', () => {
  const dir = tmp(), a = join(dir, 'a.db'), b = join(dir, 'b.db');
  assert.deepEqual(baseline(a, 'owner/repo', false, () => fixture(page([]))), { created: true, count: 0 });
  assert.deepEqual(baseline(a, 'OWNER/REPO', false, () => { throw Error('rescan'); }), { created: false, count: 0 });
  assert.equal(baseline(b, 'owner/repo', true, () => fixture(page([release(5, { prerelease: true })]))).count, 1);
});

test('private, malformed, incomplete or failed pages do not commit; retry works', () => {
  const db = join(tmp(), 'state.db');
  const attempts = [
    { ...fixture(page([])), public: false }, fixture(page([], 2)),
    fixture(page([release(1)], 2), { error: 'unavailable', releases: [], next: null }),
    fixture(page([{ ...release(1), id: 9007199254740992 }])),
    fixture(page([release('9223372036854775808')])), fixture(page([release(1, { draft: 'false' })])),
  ];
  for (const data of attempts) assert.throws(() => baseline(db, 'owner/repo', false, () => data), BaselineError);
  assert.deepEqual(baseline(db, 'owner/repo', false, () => fixture(page([release(7)]))), { created: true, count: 1 });
});

test('database insertion failure rolls back baseline marker and IDs', () => {
  const dbPath = join(tmp(), 'state.db');
  assert.throws(() => baseline(dbPath, 'owner/repo', false, () => fixture(page([], 2))), BaselineError);
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TRIGGER fail_seen BEFORE INSERT ON seen_releases BEGIN SELECT RAISE(ABORT, 'failure'); END"); db.close();
  assert.throws(() => baseline(dbPath, 'owner/repo', false, () => fixture(page([release(8)]))));
  const check = new DatabaseSync(dbPath);
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM sources').get().n, 0);
  check.exec('DROP TRIGGER fail_seen'); check.close();
  assert.equal(baseline(dbPath, 'owner/repo', false, () => fixture(page([release(8)]))).count, 1);
});

test('Python-created legacy baseline and delivery history remain unchanged', () => {
  const dbPath = join(tmp(), 'legacy.db');
  const script = `import sqlite3,sys\nfrom unittest.mock import patch\nfrom mcpatchrunner import baseline,announce\np=sys.argv[1]\nwith patch.object(baseline,'fetch_releases',return_value=(9007199254740993,[{'id':9007199254740995}])):\n baseline.create_baseline('owner/repo',p)\nwith sqlite3.connect(p) as db:\n announce.schema(db)\n db.execute('INSERT INTO destinations VALUES (?,?)',('owner/repo','123456789012345678'))\n for i,state in enumerate(('queued','inflight','ambiguous','sent','failed')):\n  db.execute('INSERT INTO announcements(repository,release_id,published,content,channel,state,message_id,retry_at) VALUES (?,?,?,?,?,?,?,?)',('owner/repo',i+1,'2026-01-01','unchanged','123456789012345678',state,'987654321098765432',42))`;
  execFileSync('python', ['-c', script, dbPath]);
  const snapshot = () => { const db = new DatabaseSync(dbPath); try { return JSON.stringify(db.prepare('SELECT * FROM announcements ORDER BY release_id').all()); } finally { db.close(); } };
  const before = snapshot();
  assert.deepEqual(baseline(dbPath, 'OWNER/REPO', false, () => { throw Error('no scan'); }), { created: false, count: 1 });
  assert.deepEqual(rows(dbPath), [9007199254740995n]);
  assert.equal(snapshot(), before);
  const db = new DatabaseSync(dbPath); const query = db.prepare('SELECT github_id FROM sources'); query.setReadBigInts(true);
  assert.equal(query.get().github_id, 9007199254740993n); db.close();
});

test('CLI reads a local fixture, persists state and reports invalid input', () => {
  const dir = tmp(), db = join(dir, 'state.db'), path = join(dir, 'fixture.json');
  writeFileSync(path, JSON.stringify(fixture(page([release(1)]))));
  const run = () => spawnSync(process.execPath, ['dist/cli.js', 'Owner/Repo', '--db', db, '--fixture', path], { encoding: 'utf8' });
  const first = run(); assert.equal(first.status, 0); assert.match(first.stdout, /Created baseline: 1/);
  const second = run(); assert.equal(second.status, 0); assert.match(second.stdout, /Existing baseline: 1/);
  const invalid = spawnSync(process.execPath, ['dist/cli.js', 'bad/repo/extra', '--db', db, '--fixture', path], { encoding: 'utf8' });
  assert.notEqual(invalid.status, 0); assert.match(invalid.stderr, /Baseline failed/);
});
