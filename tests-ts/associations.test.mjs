import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { add as addGithub } from '../dist/config.js';
import { add as addCurseForge, enqueue } from '../dist/curseforge.js';
import { pair, associate } from '../dist/associations.js';

const dirs = [];
function dbPath() { const dir = mkdtempSync(join(tmpdir(), 'mcpatch-assoc-')); dirs.push(dir); return join(dir, 'state.db'); }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const url = tag => `https://github.com/owner/repo/releases/tag/${tag}`;
const release = (id, tag) => ({ id: String(id), draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z', tag_name: tag, html_url: url(tag) });
const file = (id, links = [url('v1')], more = {}) => ({ id: String(id), available: true, type: 'release', githubLinks: links, ...more });
const announced = (id, notes) => ({ id: String(id), available: true, type: 'release', name: `File ${id}`, url: `https://www.curseforge.com/projects/42/files/${id}`, publishedAt: '2026-12-01T00:00:00Z', notes });
const gh = (...releases) => ({ repository: 'Owner/Repo', id: '9007199254740993', public: true, pages: [{ next: null, releases }] });
const cf = (...files) => ({ projectId: '42', public: true, pages: [{ next: null, files }] });
const filters = { types: ['release'] };
const ghData = () => gh(release('9007199254740995', 'v1'), release(3, 'v1-fabric'));
const cfData = () => cf(file('9007199254740996'), file(2, [url('v1-fabric')], { loader: 'fabric' }));
function configure(path, reversed = false, channel = '123') {
  const github = () => addGithub(path, 'owner/repo', 'GitHub', '123', false, ghData);
  const curseforge = () => addCurseForge(path, '42', 'CurseForge', channel, filters, cfData);
  if (reversed) { curseforge(); github(); } else { github(); curseforge(); }
}
function associations(path) {
  const db = new DatabaseSync(path);
  try { const q = db.prepare('SELECT * FROM release_associations ORDER BY file_id'); q.setReadBigInts(true); return q.all(); }
  finally { db.close(); }
}

test('explicit pairing and links work for both configuration orders and survive restart', () => {
  for (const reverse of [false, true]) {
    const path = dbPath(); configure(path, reverse); pair(path, 'OWNER/REPO', '42'); pair(path, 'owner/repo', '42');
    const db = new DatabaseSync(path);
    const arrivals = [() => db.prepare("INSERT INTO announcements(repository,release_id,published,content,channel,state,message_id) VALUES (?,?,?,?,?,'sent',?)").run('owner/repo', 3, '2026-01-01', 'github', '123', '51'),
      () => db.prepare("INSERT INTO cf_announcements(project_id,file_id,published,content,channel,state,message_id) VALUES (?,?,?,?,?,'sent',?)").run('42', 2, '2026-01-01', 'curseforge', '123', '52')];
    for (const arrive of reverse ? arrivals.reverse() : arrivals) arrive();
    db.close();
    associate(path, 'owner/repo', '42', '9007199254740996', ghData, cfData, { kind: 'link' });
    associate(path, 'owner/repo', '42', '9007199254740996', ghData, cfData, { kind: 'link' });
    associate(path, 'owner/repo', '42', '2', ghData, cfData, { kind: 'link' });
    const rows = associations(path); assert.equal(rows.length, 2);
    assert.equal(rows[1].release_id, 9007199254740995n); assert.equal(rows[1].file_id, 9007199254740996n);
    assert.equal(rows[0].release_id, 3n); assert.equal(rows[0].evidence_kind, 'link');
    const posts = new DatabaseSync(path); assert.equal(posts.prepare("SELECT count(*) AS n FROM announcements WHERE state='sent' AND message_id='51'").get().n, 1);
    assert.equal(posts.prepare("SELECT count(*) AS n FROM cf_announcements WHERE state='sent' AND message_id='52'").get().n, 1); posts.close();
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `import {DatabaseSync} from 'node:sqlite'; const d=new DatabaseSync(process.argv[1]); console.log(d.prepare('SELECT COUNT(*) AS n FROM release_associations').get().n); d.close()`, path], { encoding: 'utf8' });
    assert.equal(child.status, 0); assert.equal(child.stdout.trim(), '2');
  }
});

test('explicit owner mapping permits many files per release without version inference', () => {
  const path = dbPath(); configure(path); pair(path, 'owner/repo', '42');
  associate(path, 'owner/repo', '42', '2', ghData, cfData, { kind: 'owner', releaseId: '9007199254740995' });
  associate(path, 'owner/repo', '42', '9007199254740996', ghData, cfData, { kind: 'owner', releaseId: '9007199254740995' });
  assert.deepEqual(associations(path).map(x => x.release_id), [9007199254740995n, 9007199254740995n]);
  assert.throws(() => associate(path, 'owner/repo', '42', '2', ghData, cfData, { kind: 'owner', releaseId: '3' }), /conflicting/);
  assert.throws(() => associate(path, 'owner/repo', '42', '2', ghData, cfData, { kind: 'owner', releaseId: '999' }), /eligible/);
});

test('foreign, lookalike, multiple or ambiguous links do not create an association', () => {
  const path = dbPath(); configure(path); pair(path, 'owner/repo', '42');
  const ambiguous = () => gh(release(4, 'v1'), release(5, 'v1'));
  const badFiles = [file(9, ['https://github.com.evil.example/owner/repo/releases/tag/v1']), file(9, ['https://github.com/other/repo/releases/tag/v1']), file(9, [url('v1'), url('v1-fabric')]), file(9, [url('v1'), 'https://evil.example/'])];
  for (const item of badFiles) assert.throws(() => associate(path, 'owner/repo', '42', '9', ghData, () => cf(item), { kind: 'link' }));
  assert.throws(() => associate(path, 'owner/repo', '42', '9', ambiguous, () => cf(file(9)), { kind: 'link' }), /ambiguous/);
  assert.equal(associations(path).length, 0);
});

test('incomplete fixtures, changed configuration and failed writes leave associations empty', () => {
  const path = dbPath(); configure(path); pair(path, 'owner/repo', '42');
  assert.throws(() => associate(path, 'owner/repo', '42', '2', () => ({ ...ghData(), pages: [{ next: 2, releases: [] }] }), cfData, { kind: 'link' }));
  assert.throws(() => associate(path, 'owner/repo', '42', '2', ghData, () => ({ ...cfData(), public: false }), { kind: 'link' }));
  assert.throws(() => associate(path, 'owner/repo', '42', '2', ghData, () => { const db = new DatabaseSync(path); db.prepare('UPDATE cf_sources SET channel=? WHERE project_id=?').run('999', '42'); db.close(); return cfData(); }, { kind: 'link' }), /destination/);
  const db = new DatabaseSync(path); db.prepare('UPDATE cf_sources SET channel=? WHERE project_id=?').run('123', '42');
  db.exec("CREATE TRIGGER reject_association BEFORE INSERT ON release_associations BEGIN SELECT RAISE(ABORT, 'failure'); END"); db.close();
  assert.throws(() => associate(path, 'owner/repo', '42', '2', ghData, cfData, { kind: 'link' }));
  assert.equal(associations(path).length, 0);
});

test('unique captured evidence associates exactly while unknown or ambiguous evidence refuses', () => {
  const path = dbPath(), bigRelease = '9007199254740995', bigFile = '9007199254740996';
  const github = () => gh(release(bigRelease, 'v1'), release(4, 'v1-fabric'));
  const target = announced(bigFile, `<a href="https://github.com/Owner/Repo/releases/tag/v1">source</a>`);
  addGithub(path, 'owner/repo', 'GitHub', '123', false, github);
  addCurseForge(path, '42', 'CurseForge', '123', filters, () => cf());
  pair(path, 'owner/repo', '42');
  enqueue(path, '42', () => cf(target));
  const targetEmpty = announced(bigFile, '');
  associate(path, 'owner/repo', '42', bigFile, github, () => cf(targetEmpty), { kind: 'captured' });
  associate(path, 'owner/repo', '42', bigFile, github, () => cf(targetEmpty), { kind: 'captured' });
  const rows = associations(path); assert.equal(rows.length, 1);
  assert.equal(rows[0].release_id, 9007199254740995n); assert.equal(rows[0].file_id, 9007199254740996n);
  assert.equal(rows[0].evidence_kind, 'link'); assert.equal(rows[0].evidence_url, url('v1'));

  const plain = announced(3, '<p>no source link</p>'), ambiguous = announced(4, `<a href="${url('v1')}">a</a><a href="${url('v1-fabric')}">b</a>`), legacy = announced(5, '');
  enqueue(path, '42', () => cf(target, plain, ambiguous));
  assert.throws(() => associate(path, 'owner/repo', '42', '3', github, () => cf(target, plain, ambiguous, legacy), { kind: 'captured' }), /not unique/);
  assert.throws(() => associate(path, 'owner/repo', '42', '4', github, () => cf(target, plain, ambiguous, legacy), { kind: 'captured' }), /not unique/);
  assert.throws(() => associate(path, 'owner/repo', '42', '5', github, () => cf(target, plain, ambiguous, legacy), { kind: 'captured' }), /missing|not unique/);
  assert.equal(associations(path).length, 1);
});

test('direct synthetic links use canonical owner and repository casing consistently', () => {
  const path = dbPath(), mixed = 'https://github.com/Owner/Repo/releases/tag/v1', item = release(3, 'v1');
  item.html_url = mixed;
  addGithub(path, 'owner/repo', 'GitHub', '123', false, () => gh(item));
  addCurseForge(path, '42', 'CurseForge', '123', filters, () => cf(file(2, [mixed])));
  pair(path, 'owner/repo', '42');
  associate(path, 'owner/repo', '42', '2', () => gh(item), () => cf(file(2, [mixed])), { kind: 'link' });
  assert.equal(associations(path).length, 1);
});

test('corrupt captured evidence is never consumed and cannot be repaired by fixture notes', () => {
  const path = dbPath(), target = announced(2, `<a href="${url('v1')}">source</a>`), single = () => gh(release(3, 'v1'));
  addGithub(path, 'owner/repo', 'GitHub', '123', false, single); addCurseForge(path, '42', 'CurseForge', '123', filters, () => cf());
  pair(path, 'owner/repo', '42'); enqueue(path, '42', () => cf(target));
  const db = new DatabaseSync(path); db.prepare("UPDATE cf_file_evidence SET source_url='https://www.curseforge.com/projects/42/files/999' WHERE project_id='42' AND file_id=2").run(); db.close();
  assert.throws(() => associate(path, 'owner/repo', '42', '2', single, () => cf(target), { kind: 'captured' }), /Stored mock evidence is invalid|Invalid mock file link/);
  assert.equal(associations(path).length, 0);
});

test('duplicate captured matches and failed writes leave captured associations unchanged', () => {
  const path = dbPath(), target = announced(2, `<a href="${url('v1')}">source</a>`);
  const duplicated = () => gh(release(3, 'v1'), release(4, 'v1'));
  addGithub(path, 'owner/repo', 'GitHub', '123', false, duplicated);
  addCurseForge(path, '42', 'CurseForge', '123', filters, () => cf());
  pair(path, 'owner/repo', '42'); enqueue(path, '42', () => cf(target));
  assert.throws(() => associate(path, 'owner/repo', '42', '2', duplicated, () => cf(target), { kind: 'captured' }), /missing or ambiguous/);

  const single = () => gh(release(3, 'v1'));
  const db = new DatabaseSync(path); db.exec("CREATE TRIGGER reject_captured BEFORE INSERT ON release_associations BEGIN SELECT RAISE(ABORT, 'failure'); END"); db.close();
  assert.throws(() => associate(path, 'owner/repo', '42', '2', single, () => cf(target), { kind: 'captured' }));
  assert.equal(associations(path).length, 0);
});

test('mismatched destinations cannot pair and existing Python delivery state is preserved', () => {
  const path = dbPath(); configure(path, false, '999'); assert.throws(() => pair(path, 'owner/repo', '42'), /destination/);
  const legacy = dbPath();
  execFileSync('python', ['-c', `import sqlite3,sys\nfrom unittest.mock import patch\nfrom mcpatchrunner import baseline,announce\np=sys.argv[1]\nwith patch.object(baseline,'fetch_releases',return_value=(9007199254740993,[{'id':9007199254740995}])):\n baseline.create_baseline('owner/repo',p)\nwith sqlite3.connect(p) as d:\n announce.schema(d)\n d.execute('INSERT INTO destinations VALUES (?,?)',('owner/repo','123'))\n for i,s in enumerate(('queued','inflight','ambiguous','sent','failed')):\n  d.execute('INSERT INTO announcements(repository,release_id,published,content,channel,state,message_id,retry_at) VALUES (?,?,?,?,?,?,?,?)',('owner/repo',i+1,'2026-01-01','unchanged','123',s,'987654321098765432',42))`, legacy]);
  addCurseForge(legacy, '42', 'CurseForge', '123', filters, cfData);
  const snapshot = () => { const db = new DatabaseSync(legacy); try { return JSON.stringify(db.prepare('SELECT * FROM announcements ORDER BY release_id').all()); } finally { db.close(); } };
  const before = snapshot(); pair(legacy, 'owner/repo', '42'); associate(legacy, 'owner/repo', '42', '2', ghData, cfData, { kind: 'link' });
  assert.equal(snapshot(), before);
});
