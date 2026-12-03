import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { add as addGithub } from '../dist/config.js';
import { add as addCurseForge, enqueue as cfEnqueue, deliver as cfDeliver, resolve as cfResolve } from '../dist/curseforge.js';
import { enqueue as ghEnqueue, deliver as ghDeliver } from '../dist/announce.js';
import { pair, associate } from '../dist/associations.js';
import { openOutbox } from '../dist/outbox.js';

const dirs = [];
function paths() { const dir = mkdtempSync(join(tmpdir(), 'mcpatch-paired-')); dirs.push(dir); return { db: join(dir, 'state.db'), out: join(dir, 'out.db'), dir }; }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const url = tag => `https://github.com/owner/repo/releases/tag/${tag}`;
const release = (id, tag, more = {}) => ({ id: String(id), draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z', tag_name: tag, html_url: url(tag), body: 'gh notes', ...more });
const file = (id, links, more = {}) => ({ id: String(id), available: true, type: 'release', name: `File ${id}`, url: `https://www.curseforge.com/projects/42/files/${id}`, publishedAt: '2026-12-01T00:00:00Z', notes: '<p>cf notes</p>', githubLinks: links, ...more });
const gh = (...releases) => ({ repository: 'Owner/Repo', id: '9007199254740993', public: true, pages: [{ next: null, releases }] });
const cf = (...files) => ({ projectId: '42', public: true, pages: [{ next: null, files }] });
const bigR = '9007199254740995', bigF = '9007199254740996';
const ghBase = () => gh(release(1, 'v0')), cfBase = () => cf(file(1, null));
const ghNew = () => gh(release(1, 'v0'), release(bigR, 'v1'));
const cfNew = () => cf(file(1, null), file(bigF, [url('v1')]));
function configure(db) {
  addGithub(db, 'owner/repo', 'GitHub', '123', false, ghBase);
  addCurseForge(db, '42', 'CurseForge', '123', { types: ['release'] }, cfBase);
  pair(db, 'owner/repo', '42');
}
function messages(out) { const db = new DatabaseSync(out); try { return db.prepare('SELECT id,channel,content FROM messages ORDER BY id').all(); } finally { db.close(); } }
function jobs(db, table) { const d = new DatabaseSync(db); try { const q = d.prepare(`SELECT state,message_id,content FROM ${table}`); q.setReadBigInts(true); return q.all(); } finally { d.close(); } }
function linkOrder(content) {
  const releaseAt = content.indexOf('Full release: https://github.com/owner/repo/releases/tag/v1');
  const fileAt = content.indexOf('Full file: https://www.curseforge.com/projects/42/files/9007199254740996');
  return releaseAt !== -1 && fileAt !== -1 && releaseAt < fileAt;
}
const noEdit = sink => Object.assign(m => sink(m), { outboxId: sink.outboxId });

test('github-first and curseforge-first arrivals consolidate into one message with both links in provider order', () => {
  for (const ghFirst of [true, false]) {
    const { db, out } = paths(); configure(db);
    const enqueueFirst = () => ghFirst ? ghEnqueue(db, 'owner/repo', '123', ghNew()) : cfEnqueue(db, '42', cfNew);
    const deliverFirst = sink => ghFirst ? ghDeliver(db, 'owner/repo', sink) : cfDeliver(db, '42', sink);
    const deliverSecond = sink => ghFirst ? cfDeliver(db, '42', sink) : ghDeliver(db, 'owner/repo', sink);
    enqueueFirst();
    let box = openOutbox(out);
    assert.equal(deliverFirst(box.sink), 'complete');
    associate(db, 'owner/repo', '42', bigF, ghNew, cfNew, { kind: 'link' });
    if (ghFirst) cfEnqueue(db, '42', cfNew); else ghEnqueue(db, 'owner/repo', '123', ghNew());
    assert.equal(deliverSecond(box.sink), 'complete');
    box.close();
    const posts = messages(out);
    assert.equal(posts.length, 1);
    assert.ok(linkOrder(posts[0].content));
    assert.match(posts[0].content, /gh notes/); assert.match(posts[0].content, /cf notes/);
    assert.ok(posts[0].content.length <= 2000);
    assert.equal(jobs(db, 'announcements')[0].message_id, '1');
    assert.equal(jobs(db, 'cf_announcements')[0].message_id, '1');
    // restart durability: reopened outbox keeps the merged message and redelivery sends nothing
    box = openOutbox(out);
    assert.equal(deliverFirst(box.sink), 'complete'); assert.equal(deliverSecond(box.sink), 'complete');
    box.close();
    assert.equal(messages(out).length, 1);
    assert.ok(linkOrder(messages(out)[0].content));
  }
});

test('missing or late associations fall back to separate posts that keep both source links', () => {
  const { db, out } = paths(); configure(db);
  ghEnqueue(db, 'owner/repo', '123', ghNew()); cfEnqueue(db, '42', cfNew);
  const box = openOutbox(out);
  assert.equal(ghDeliver(db, 'owner/repo', box.sink), 'complete');
  assert.equal(cfDeliver(db, '42', box.sink), 'complete');
  box.close();
  assert.equal(messages(out).length, 2);
  // a late association never rewrites already delivered separate posts
  associate(db, 'owner/repo', '42', bigF, ghNew, cfNew, { kind: 'link' });
  const box2 = openOutbox(out);
  assert.equal(ghDeliver(db, 'owner/repo', box2.sink), 'complete'); assert.equal(cfDeliver(db, '42', box2.sink), 'complete');
  box2.close();
  const posts = messages(out);
  assert.equal(posts.length, 2);
  assert.ok(posts.every(post => !post.content.includes('Full release:') || !post.content.includes('Full file:')));
});

test('missing edit capability, mismatched outbox or mismatched channel fall back to separate posts', () => {
  const { db, out, dir } = paths(); configure(db);
  ghEnqueue(db, 'owner/repo', '123', ghNew());
  let box = openOutbox(out);
  assert.equal(ghDeliver(db, 'owner/repo', box.sink), 'complete');
  associate(db, 'owner/repo', '42', bigF, ghNew, cfNew, { kind: 'link' });
  cfEnqueue(db, '42', cfNew);
  // a sink without an edit capability cannot consolidate
  assert.equal(cfDeliver(db, '42', noEdit(box.sink)), 'complete');
  box.close();
  assert.equal(messages(out).length, 2);

  const second = paths(); configure(second.db);
  ghEnqueue(second.db, 'owner/repo', '123', ghNew());
  const a = openOutbox(join(second.dir, 'a.db')), b = openOutbox(join(second.dir, 'b.db'));
  assert.equal(ghDeliver(second.db, 'owner/repo', a.sink), 'complete');
  associate(second.db, 'owner/repo', '42', bigF, ghNew, cfNew, { kind: 'link' });
  cfEnqueue(second.db, '42', cfNew);
  // delivering through a different outbox must not edit the first outbox message
  assert.equal(cfDeliver(second.db, '42', b.sink), 'complete');
  assert.equal(messages(join(second.dir, 'a.db')).length, 1);
  assert.equal(messages(join(second.dir, 'b.db')).length, 1);
  assert.ok(!messages(join(second.dir, 'a.db'))[0].content.includes('Full file:'));
  a.close(); b.close();

  const third = paths(); configure(third.db);
  ghEnqueue(third.db, 'owner/repo', '123', ghNew());
  const box3 = openOutbox(third.out);
  assert.equal(ghDeliver(third.db, 'owner/repo', box3.sink), 'complete');
  associate(third.db, 'owner/repo', '42', bigF, ghNew, cfNew, { kind: 'link' });
  cfEnqueue(third.db, '42', cfNew);
  const tamper = new DatabaseSync(third.db); tamper.prepare("UPDATE cf_announcements SET channel='999'").run(); tamper.close();
  assert.equal(cfDeliver(third.db, '42', box3.sink), 'complete');
  box3.close();
  const posts = messages(third.out);
  assert.equal(posts.length, 2);
  assert.equal(posts[1].channel, '999');
});

test('a legacy sent record without a durable binding is never edited and posts separately', () => {
  const { db, out } = paths(); configure(db);
  // a pre-binding delivery record: sent with a message id but no mock binding row
  const legacy = new DatabaseSync(db);
  legacy.prepare("INSERT INTO announcements(repository,release_id,published,content,channel,state,message_id) VALUES ('owner/repo',?,'2026-01-01','legacy gh post','123','sent','1')").run(BigInt(bigR));
  legacy.close();
  const box = openOutbox(out);
  box.sink({ channel: '123', content: 'legacy gh post', allowedMentions: { parse: [] } });
  associate(db, 'owner/repo', '42', bigF, ghNew, cfNew, { kind: 'link' });
  cfEnqueue(db, '42', cfNew);
  assert.equal(cfDeliver(db, '42', box.sink), 'complete');
  box.close();
  const posts = messages(out);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].content, 'legacy gh post');
  assert.match(posts[1].content, /cf notes/);
  assert.notEqual(jobs(db, 'cf_announcements')[0].message_id, '1');
});

test('definitively failed edits fall back to a separate post without marking the job falsely', () => {
  const { db, out } = paths(); configure(db);
  ghEnqueue(db, 'owner/repo', '123', ghNew());
  const box = openOutbox(out);
  assert.equal(ghDeliver(db, 'owner/repo', box.sink), 'complete');
  associate(db, 'owner/repo', '42', bigF, ghNew, cfNew, { kind: 'link' });
  cfEnqueue(db, '42', cfNew);
  const failEdit = Object.assign(m => box.sink(m), { outboxId: box.id, edit: () => ({ state: 'failed', reason: 'simulated rejection' }) });
  assert.equal(cfDeliver(db, '42', failEdit), 'complete');
  const posts = messages(out);
  assert.equal(posts.length, 2);
  assert.ok(!posts[0].content.includes('Full file:'));
  assert.match(posts[1].content, /cf notes/);
  const job = jobs(db, 'cf_announcements')[0];
  assert.equal(job.state, 'sent');
  assert.notEqual(job.message_id, '1');
  assert.equal(job.message_id, '2');
  box.close();

  // a deleted target message rejects the edit and also falls back
  const second = paths(); configure(second.db);
  ghEnqueue(second.db, 'owner/repo', '123', ghNew());
  const box2 = openOutbox(second.out);
  assert.equal(ghDeliver(second.db, 'owner/repo', box2.sink), 'complete');
  associate(second.db, 'owner/repo', '42', bigF, ghNew, cfNew, { kind: 'link' });
  cfEnqueue(second.db, '42', cfNew);
  const raw = new DatabaseSync(second.out); raw.prepare('DELETE FROM messages').run(); raw.close();
  assert.equal(cfDeliver(second.db, '42', box2.sink), 'complete');
  box2.close();
  const reposts = messages(second.out);
  assert.equal(reposts.length, 1);
  assert.ok(!reposts[0].content.includes('Full release:'));
  assert.equal(jobs(second.db, 'cf_announcements')[0].state, 'sent');
});

test('uncertain edit outcomes stay reviewable and never duplicate or lose content', () => {
  const { db, out } = paths(); configure(db);
  ghEnqueue(db, 'owner/repo', '123', ghNew());
  let box = openOutbox(out);
  assert.equal(ghDeliver(db, 'owner/repo', box.sink), 'complete');
  associate(db, 'owner/repo', '42', bigF, ghNew, cfNew, { kind: 'link' });
  cfEnqueue(db, '42', cfNew);
  // interrupted edit leaves the job inflight and blocks concurrent claims
  const crash = Object.assign(m => box.sink(m), { outboxId: box.id, edit: () => { throw new Error('Simulated interruption'); } });
  assert.equal(cfDeliver(db, '42', crash), 'held: inflight');
  assert.equal(cfDeliver(db, '42', box.sink), 'held: inflight');
  assert.equal(messages(out).length, 1);
  cfResolve(db, '42', bigF, { retry: true }, true, box.id);
  // ambiguous edit outcome is held for review and can be resolved as delivered
  const unsure = Object.assign(m => box.sink(m), { outboxId: box.id, edit: () => ({ state: 'ambiguous', reason: 'simulated uncertain outcome' }) });
  assert.equal(cfDeliver(db, '42', unsure), 'held: ambiguous');
  assert.equal(jobs(db, 'cf_announcements')[0].state, 'ambiguous');
  assert.equal(messages(out).length, 1);
  cfResolve(db, '42', bigF, { retry: true }, true, box.id);
  assert.equal(cfDeliver(db, '42', box.sink), 'complete');
  box.close();
  const posts = messages(out);
  assert.equal(posts.length, 1);
  assert.ok(linkOrder(posts[0].content));
  assert.equal(jobs(db, 'cf_announcements')[0].message_id, '1');
});

test('a rate limited edit is retried as an edit rather than duplicated as a separate post', () => {
  const { db, out } = paths(); configure(db);
  ghEnqueue(db, 'owner/repo', '123', ghNew());
  const box = openOutbox(out);
  assert.equal(ghDeliver(db, 'owner/repo', box.sink), 'complete');
  associate(db, 'owner/repo', '42', bigF, ghNew, cfNew, { kind: 'link' });
  cfEnqueue(db, '42', cfNew);
  let edits = 0;
  const limited = Object.assign(m => box.sink(m), { outboxId: box.id, edit: () => { edits++; return { state: 'queued', retryAt: 200 }; } });
  assert.equal(cfDeliver(db, '42', limited, 100), 'held: queued');
  assert.equal(edits, 1);
  assert.equal(messages(out).length, 1);
  assert.equal(jobs(db, 'cf_announcements')[0].state, 'queued');
  assert.equal(cfDeliver(db, '42', limited, 199), 'held: queued');
  assert.equal(edits, 1);
  assert.equal(cfDeliver(db, '42', box.sink, 200), 'complete');
  box.close();
  const posts = messages(out);
  assert.equal(posts.length, 1);
  assert.ok(linkOrder(posts[0].content));
});

test('a failed state confirmation after a successful edit leaves a reviewable inflight claim', () => {
  const { db, out } = paths(); configure(db);
  ghEnqueue(db, 'owner/repo', '123', ghNew());
  const box = openOutbox(out);
  assert.equal(ghDeliver(db, 'owner/repo', box.sink), 'complete');
  associate(db, 'owner/repo', '42', bigF, ghNew, cfNew, { kind: 'link' });
  cfEnqueue(db, '42', cfNew);
  const tamper = new DatabaseSync(db);
  tamper.exec("CREATE TRIGGER reject_confirm BEFORE UPDATE OF state ON cf_announcements WHEN NEW.state='sent' BEGIN SELECT RAISE(ABORT,'fail'); END");
  tamper.close();
  assert.throws(() => cfDeliver(db, '42', box.sink));
  assert.equal(jobs(db, 'cf_announcements')[0].state, 'inflight');
  assert.equal(messages(out).length, 1);
  assert.ok(linkOrder(messages(out)[0].content));
  assert.equal(cfDeliver(db, '42', box.sink), 'held: inflight');
  box.close();
});

test('a second file of one release never rewrites an already consolidated message', () => {
  const { db, out } = paths(); configure(db);
  const ghBoth = () => gh(release(1, 'v0'), release(bigR, 'v1'));
  const cfBoth = () => cf(file(1, null), file(bigF, [url('v1')]), file(2, [url('v1')], { name: 'File 2', publishedAt: '2026-12-02T00:00:00Z' }));
  ghEnqueue(db, 'owner/repo', '123', ghBoth());
  const box = openOutbox(out);
  assert.equal(ghDeliver(db, 'owner/repo', box.sink), 'complete');
  associate(db, 'owner/repo', '42', bigF, ghBoth, cfBoth, { kind: 'link' });
  associate(db, 'owner/repo', '42', '2', ghBoth, cfBoth, { kind: 'link' });
  cfEnqueue(db, '42', cfBoth);
  assert.equal(cfDeliver(db, '42', box.sink), 'complete');
  box.close();
  const posts = messages(out);
  assert.equal(posts.length, 2);
  // the first file consolidated; the second posted separately rather than dropping the first file's content
  assert.ok(linkOrder(posts[0].content));
  assert.ok(!posts[0].content.includes('projects/42/files/2\n') && !posts[0].content.endsWith('projects/42/files/2'));
  assert.match(posts[1].content, /File 2/);
  assert.ok(posts[1].content.endsWith('Full file: https://www.curseforge.com/projects/42/files/2'));
  const rows = jobs(db, 'cf_announcements');
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].message_id, rows[1].message_id);
});

test('two already posted paired files leave the later release separate instead of guessing a target', () => {
  const { db, out } = paths(); configure(db);
  const ghBoth = () => gh(release(1, 'v0'), release(bigR, 'v1'));
  const cfBoth = () => cf(file(1, null), file(bigF, [url('v1')]), file(2, [url('v1')], { name: 'File 2' }));
  cfEnqueue(db, '42', cfBoth);
  const box = openOutbox(out);
  assert.equal(cfDeliver(db, '42', box.sink), 'complete');
  associate(db, 'owner/repo', '42', bigF, ghBoth, cfBoth, { kind: 'link' });
  associate(db, 'owner/repo', '42', '2', ghBoth, cfBoth, { kind: 'link' });
  ghEnqueue(db, 'owner/repo', '123', ghBoth());
  assert.equal(ghDeliver(db, 'owner/repo', box.sink), 'complete');
  box.close();
  const posts = messages(out);
  assert.equal(posts.length, 3);
  assert.ok(posts.every(post => post.content.includes('Full release:') !== post.content.includes('Full file:')));
});

test('concurrent consolidation of one message across projects degrades to a separate post without loss', () => {
  const { db, out } = paths();
  addGithub(db, 'owner/repo', 'GitHub', '123', false, ghBase);
  addCurseForge(db, '42', 'A', '123', { types: ['release'] }, cfBase);
  addCurseForge(db, '43', 'B', '123', { types: ['release'] }, () => ({ projectId: '43', public: true, pages: [{ next: null, files: [{ id: '1', available: true, type: 'release' }] }] }));
  pair(db, 'owner/repo', '42'); pair(db, 'owner/repo', '43');
  const projectFile = (project, id, links) => ({ id: String(id), available: true, type: 'release', name: `P${project} File ${id}`, url: `https://www.curseforge.com/projects/${project}/files/${id}`, publishedAt: '2026-12-01T00:00:00Z', notes: `<p>notes ${project}</p>`, githubLinks: links });
  const cf42New = () => cf(file(1, null), projectFile(42, 2, [url('v1')]));
  const cf43New = () => ({ projectId: '43', public: true, pages: [{ next: null, files: [{ id: '1', available: true, type: 'release' }, projectFile(43, 3, [url('v1')])] }] });
  ghEnqueue(db, 'owner/repo', '123', ghNew());
  const box = openOutbox(out);
  assert.equal(ghDeliver(db, 'owner/repo', box.sink), 'complete');
  associate(db, 'owner/repo', '42', '2', ghNew, cf42New, { kind: 'link' });
  associate(db, 'owner/repo', '43', '3', ghNew, cf43New, { kind: 'link' });
  cfEnqueue(db, '42', cf42New); cfEnqueue(db, '43', cf43New);
  // a second worker delivering project 43 during the first worker's edit must not rewrite the same message
  const inner = Object.assign(m => box.sink(m), { outboxId: box.id, edit: (id, m) => {
    assert.equal(cfDeliver(db, '43', box.sink), 'complete');
    return box.sink.edit(id, m);
  } });
  assert.equal(cfDeliver(db, '42', inner), 'complete');
  box.close();
  const posts = messages(out);
  assert.equal(posts.length, 2);
  assert.match(posts[0].content, /notes 42/);
  assert.ok(!posts[0].content.includes('notes 43'));
  assert.ok(posts[0].content.includes('projects/42/files/2'));
  assert.match(posts[1].content, /notes 43/);
  assert.ok(posts[1].content.endsWith('Full file: https://www.curseforge.com/projects/43/files/3'));
  const state = new DatabaseSync(db);
  assert.equal(state.prepare("SELECT message_id FROM cf_announcements WHERE project_id='42'").get().message_id, '1');
  assert.notEqual(state.prepare("SELECT message_id FROM cf_announcements WHERE project_id='43'").get().message_id, '1');
  state.close();
});

test('merged content over two thousand characters falls back to separate posts', () => {
  const { db, out } = paths(); configure(db);
  const longGh = () => gh(release(1, 'v0'), release(bigR, 'v1', { body: 'gh '.repeat(600) }));
  const longCf = () => cf(file(1, null), file(bigF, [url('v1')], { notes: `<p>${'cf '.repeat(600)}</p>` }));
  ghEnqueue(db, 'owner/repo', '123', longGh());
  const box = openOutbox(out);
  assert.equal(ghDeliver(db, 'owner/repo', box.sink), 'complete');
  associate(db, 'owner/repo', '42', bigF, longGh, longCf, { kind: 'link' });
  cfEnqueue(db, '42', longCf);
  assert.equal(cfDeliver(db, '42', box.sink), 'complete');
  box.close();
  const posts = messages(out);
  assert.equal(posts.length, 2);
  assert.ok(posts.every(post => post.content.length <= 2000));
  assert.ok(!posts[0].content.includes('Full file:'));
});
