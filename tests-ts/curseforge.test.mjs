import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { add, get, pause, resume, scanActive } from '../dist/curseforge.js';

const dirs = [];
function dbPath() { const dir = mkdtempSync(join(tmpdir(), 'mcpatch-cf-')); dirs.push(dir); return join(dir, 'state.db'); }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const file = (id, more = {}) => ({ id: String(id), available: true, type: 'release', loader: 'fabric', gameVersion: '1.21.1', ...more });
const page = (files, next = null) => ({ files, next });
const fixture = (...pages) => ({ projectId: '42', public: true, pages });
const filters = { types: ['release'], loader: 'fabric', gameVersion: '1.21.1' };
function create(path, data = fixture(page([]))) { add(path, '42', 'Example', '123456789012345678', filters, () => data); }
function seen(path) { const db = new DatabaseSync(path); try { const q = db.prepare('SELECT file_id FROM cf_seen_files ORDER BY file_id'); q.setReadBigInts(true); return q.all().map(row => row.file_id); } finally { db.close(); } }

test('complete pages filter files, deduplicate and retain large IDs across restart', () => {
  const path = dbPath(), large = '9007199254740995';
  const data = fixture(page([file(1), file(2, { type: 'beta' }), file(3, { loader: 'forge' })], 2), page([file(1), file(large), file(4, { available: false })]));
  create(path, data);
  assert.deepEqual(seen(path), [1n, 9007199254740995n]);
  assert.deepEqual(get(path, '42'), { projectId: '42', displayName: 'Example', channel: '123456789012345678', filters, enabled: true });
  assert.deepEqual(scanActive(path, '42', () => fixture(page([file(1), file(5)]))), [5n]);
});

test('release types and optional filters are validated and configurable', () => {
  const path = dbPath();
  add(path, '42', 'Exámple 🎮', '5', { types: ['beta', 'alpha'] }, () => fixture(page([file(1), file(2, { type: 'beta' }), file(3, { type: 'alpha' })])));
  assert.deepEqual(seen(path), [2n, 3n]);
  assert.deepEqual(get(path, '42').filters.types, ['alpha', 'beta']);
  for (const bad of [{ types: [] }, { types: ['release', 'release'] }, { types: ['wrong'] }, { types: ['release'], loader: '' }, { types: ['release'], gameVersion: '\ud800' }, { types: ['release'], token: 'secret' }]) {
    assert.throws(() => add(dbPath(), '42', 'Example', '5', bad, () => { throw Error('invalid input scanned'); }));
  }
  assert.throws(() => add(dbPath(), '42', '\ud800', '5', filters, () => { throw Error('invalid name scanned'); }));
  assert.throws(() => add(dbPath(), '42', 'Name', '0', filters, () => { throw Error('invalid channel scanned'); }));
  assert.throws(() => add(dbPath(), '0', 'Name', '5', filters, () => { throw Error('invalid project scanned'); }));
});

test('empty baseline succeeds; bad, private, incomplete and conflicting pages never enable', () => {
  const path = dbPath();
  const attempts = [
    { ...fixture(page([])), public: false }, { ...fixture(page([])), projectId: '43' },
    fixture(page([file(1)], 2)), fixture(page([file(1)], 2), { error: 'failed', files: [], next: null }),
    fixture(page([{ ...file(1), available: 'yes' }])), fixture(page([file('9223372036854775808')])),
    fixture(page([file(1), file(1, { type: 'beta' })])),
  ];
  for (const value of attempts) assert.throws(() => create(path, value));
  create(path);
  assert.deepEqual(seen(path), []);
  assert.equal(get(path, '42').enabled, true);
});

test('pause blocks scanning; skip resume is atomic, retryable and preserves existing baseline', () => {
  const path = dbPath(); create(path, fixture(page([file(1)]))); pause(path, '42');
  assert.throws(() => scanActive(path, '42', () => { throw Error('must not scan'); }), /paused/);
  assert.throws(() => resume(path, '42', () => fixture(page([file(1)], 2))), /pagination/);
  assert.equal(get(path, '42').enabled, false); assert.deepEqual(seen(path), [1n]);
  resume(path, '42', () => fixture(page([file(1), file(2), file(2)])));
  assert.equal(get(path, '42').enabled, true); assert.deepEqual(seen(path), [1n, 2n]);
  assert.deepEqual(scanActive(path, '42', () => fixture(page([file(1), file(2), file(3)]))), [3n]);
});

test('state changes during a scan fail closed and transaction errors roll back skip', () => {
  const path = dbPath(); create(path);
  assert.throws(() => scanActive(path, '42', () => { pause(path, '42'); return fixture(page([file(2)])); }), /state changed/);
  assert.throws(() => resume(path, '42', () => {
    const db = new DatabaseSync(path); db.prepare('UPDATE cf_sources SET version=version+1').run(); db.close(); return fixture(page([file(2)]));
  }), /state changed/);
  const db = new DatabaseSync(path); db.exec("CREATE TRIGGER reject_cf BEFORE INSERT ON cf_seen_files BEGIN SELECT RAISE(ABORT, 'fail'); END"); db.close();
  assert.throws(() => resume(path, '42', () => fixture(page([file(2)]))));
  assert.equal(get(path, '42').enabled, false); assert.deepEqual(seen(path), []);
});

test('Python legacy database and same numeric GitHub/CurseForge identities remain independent', () => {
  const path = dbPath();
  const script = `import sqlite3,sys\nfrom unittest.mock import patch\nfrom mcpatchrunner import baseline,announce\np=sys.argv[1]\nwith patch.object(baseline,'fetch_releases',return_value=(42,[{'id':9007199254740995}])):\n baseline.create_baseline('owner/repo',p)\nwith sqlite3.connect(p) as db:\n announce.schema(db)\n db.execute('INSERT INTO destinations VALUES (?,?)',('owner/repo','123456789012345678'))\n for i,state in enumerate(('queued','inflight','ambiguous','sent','failed')):\n  db.execute('INSERT INTO announcements(repository,release_id,published,content,channel,state,message_id,retry_at) VALUES (?,?,?,?,?,?,?,?)',('owner/repo',i+1,'2026-01-01','unchanged','123456789012345678',state,'987654321098765432',42))`;
  execFileSync('python', ['-c', script, path]);
  const db = new DatabaseSync(path); const before = JSON.stringify(db.prepare('SELECT * FROM announcements ORDER BY release_id').all()); db.close();
  create(path, fixture(page([file('9007199254740995')])));
  const check = new DatabaseSync(path); assert.equal(JSON.stringify(check.prepare('SELECT * FROM announcements ORDER BY release_id').all()), before);
  const query = check.prepare('SELECT github_id FROM sources'); query.setReadBigInts(true); assert.equal(query.get().github_id, 42n); check.close();
  assert.deepEqual(seen(path), [9007199254740995n]);
});

test('separate process reopens persisted mock project and IDs', () => {
  const path = dbPath(); create(path, fixture(page([file(100)])));
  const script = `import {get,scanActive} from './dist/curseforge.js'; const source=get(process.argv[1],'42'); console.log(JSON.stringify({enabled:source.enabled, unseen:scanActive(process.argv[1],'42',()=>({projectId:'42',public:true,pages:[{next:null,files:[{id:'100',available:true,type:'release',loader:'fabric',gameVersion:'1.21.1'},{id:'101',available:true,type:'release',loader:'fabric',gameVersion:'1.21.1'}]}]})).map(String)}));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, path], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout), { enabled: true, unseen: ['101'] });
});
