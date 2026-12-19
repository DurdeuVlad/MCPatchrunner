import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { add as addGithub } from '../dist/config.js';
import { add, enqueue, deliver } from '../dist/curseforge.js';
import { enqueue as enqueueGithub, deliver as deliverGithub } from '../dist/announce.js';
import { pair, associate } from '../dist/associations.js';
import { openOutbox } from '../dist/outbox.js';
import { completeFixture, coreFile, fileUrl } from './cf-core-fixture.mjs';

const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function paths() { const dir = mkdtempSync(join(tmpdir(), 'mcpatch-cfg-')); dirs.push(dir); return { db: join(dir, 'state.db'), out: join(dir, 'outbox.db') }; }
const filters = { types: ['release'] };
const file = (id, more = {}) => coreFile(id, { displayName: `Version ${id}`, fileName: `example-${id}.jar`, changelog: '<p>Shared notes</p>', ...more });
const cf = (...files) => completeFixture('42', [files]);
function create(path, data = cf()) { add(path, '42', 'Example', '123456789012345678', filters, () => data); }
function jobs(path) { const db = new DatabaseSync(path); try { const q = db.prepare('SELECT file_id,published,content,state FROM cf_announcements ORDER BY file_id'); q.setReadBigInts(true); return q.all(); } finally { db.close(); } }
function seen(path) { const db = new DatabaseSync(path); try { const q = db.prepare('SELECT file_id FROM cf_seen_files ORDER BY file_id'); q.setReadBigInts(true); return q.all().map(row => row.file_id); } finally { db.close(); } }
function members(path) { const db = new DatabaseSync(path); try { const q = db.prepare('SELECT file_id,member_file_id FROM cf_announcement_members ORDER BY member_file_id'); q.setReadBigInts(true); return q.all().map(row => [row.file_id, row.member_file_id]); } finally { db.close(); } }
function messages(path) { const db = new DatabaseSync(path); try { return db.prepare('SELECT content FROM messages ORDER BY id').all().map(row => row.content); } finally { db.close(); } }

test('same-type files with identical notes inside fifteen minutes become one durable post', async () => {
  const { db, out } = paths(); create(db);
  const older = file(9668466, { displayName: 'itemgraph 0.4.1 Fabric', fileName: 'itemgraph-0.4.1-fabric.jar', fileDate: '2026-12-01T10:00:00Z', gameVersions: ['1.21.1', 'fabric'] });
  const newer = file(9668467, { displayName: 'itemgraph 0.4.1 NeoForge', fileName: 'itemgraph-0.4.1-neoforge.jar', fileDate: '2026-12-01T10:15:00Z', gameVersions: ['1.21.1', 'neoforge'] });
  assert.equal(enqueue(db, '42', () => cf(newer, older)), 1);
  assert.deepEqual(seen(db), [9668466n, 9668467n]);
  assert.deepEqual(members(db), [[9668466n, 9668466n], [9668466n, 9668467n]]);
  const rows = jobs(db);
  assert.equal(rows.length, 1); assert.equal(rows[0].file_id, 9668466n); assert.equal(rows[0].published, '2026-12-01T10:00:00.000Z');
  assert.match(rows[0].content, /itemgraph-0\.4\.1-fabric\.jar/); assert.match(rows[0].content, /itemgraph-0\.4\.1-neoforge\.jar/);
  assert.ok(rows[0].content.includes(fileUrl(42, 9668466))); assert.ok(rows[0].content.includes(fileUrl(42, 9668467)));
  assert.equal((rows[0].content.match(/Shared notes/g) ?? []).length, 1); assert.ok(rows[0].content.length <= 2000);
  const box = openOutbox(out);
  assert.equal(await deliver(db, '42', box.sink), 'complete'); box.close();
  assert.equal(messages(out).length, 1);
  assert.equal(enqueue(db, '42', () => cf(newer, older)), 0);
  assert.equal(jobs(db).length, 1);
});

test('different notes, different release types or distant times remain separate posts', () => {
  for (const variant of ['notes', 'type', 'time']) {
    const { db } = paths();
    if (variant === 'type') add(db, '42', 'Example', '123456789012345678', { types: ['release', 'beta'] }, () => cf());
    else create(db);
    const a = file(2), b = file(3, variant === 'notes' ? { changelog: '<p>Different notes</p>' } : variant === 'type' ? { releaseType: 2 } : { fileDate: '2026-12-01T10:16:00Z' });
    assert.equal(enqueue(db, '42', () => cf(a, b)), 2);
    assert.equal(jobs(db).length, 2);
  }
});

test('a partially seen group does not resurrect already announced files', () => {
  const { db } = paths(); create(db, cf(file(9668466)));
  const newer = file(9668467, { fileDate: '2026-12-01T10:05:00Z' });
  assert.equal(enqueue(db, '42', () => cf(file(9668466), newer)), 1);
  assert.deepEqual(members(db), [[9668467n, 9668467n]]);
  assert.equal(jobs(db)[0].file_id, 9668467n);
});

const url = tag => `https://github.com/owner/repo/releases/tag/${tag}`;
const release = (id, tag) => ({ id: String(id), draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z', tag_name: tag, html_url: url(tag), body: 'gh notes' });
const gh = (...releases) => ({ repository: 'Owner/Repo', id: '9007199254740993', public: true, pages: [{ next: null, releases }] });
function pairedFiles(linked) {
  const html = `<p>Shared notes</p><a href="${url('v1')}">source</a>`;
  const a = file(2, { changelog: linked ? html : '<p>Shared notes</p>', fileDate: '2026-12-01T10:00:00Z' });
  const b = file(3, { changelog: html, fileDate: '2026-12-01T10:01:00Z' });
  return [a, b];
}
function configurePair(db, data) {
  addGithub(db, 'owner/repo', 'GitHub', '123456789012345678', false, () => gh(release(1, 'v0')));
  add(db, '42', 'Example', '123456789012345678', filters, () => cf());
  pair(db, 'owner/repo', '42');
}

test('captured evidence remains available to every grouped member file', () => {
  const { db } = paths(), [a, b] = pairedFiles(true), data = () => cf(a, b);
  configurePair(db, data);
  assert.equal(enqueue(db, '42', data), 1);
  associate(db, 'owner/repo', '42', '3', () => gh(release(1, 'v0'), release(4, 'v1')), data, { kind: 'captured' });
  const state = new DatabaseSync(db);
  const row = state.prepare('SELECT release_id FROM release_associations WHERE project_id=? AND file_id=3').get('42');
  state.close();
  assert.equal(Number(row.release_id), 4);
});

test('grouped posts keep per-file associations but merge only when every member agrees', async () => {
  for (const complete of [true, false]) {
    const { db, out } = paths(), [a, b] = pairedFiles(true), data = () => cf(a, b);
    configurePair(db, data);
    enqueueGithub(db, 'owner/repo', '123456789012345678', gh(release(1, 'v0'), release(4, 'v1')));
    const box = openOutbox(out);
    assert.equal(await deliverGithub(db, 'owner/repo', box.sink), 'complete');
    associate(db, 'owner/repo', '42', '2', () => gh(release(1, 'v0'), release(4, 'v1')), data, { kind: 'link' });
    if (complete) associate(db, 'owner/repo', '42', '3', () => gh(release(1, 'v0'), release(4, 'v1')), data, { kind: 'link' });
    assert.equal(enqueue(db, '42', data), 1);
    assert.equal(await deliver(db, '42', box.sink), 'complete');
    box.close();
    assert.equal(messages(out).length, complete ? 1 : 2);
  }
});
