import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { add, enqueue, pause, resume } from '../dist/curseforge.js';
import { captureEvidence, inspectEvidence } from '../dist/file-evidence.js';
const base = 'https://github.com/owner/repo/releases/tag/v1';
const source = 'https://www.curseforge.com/projects/42/files/2';
const file = (id, opts = {}) => ({ id: String(id), available: true, type: 'release', name: 'File', url: `https://www.curseforge.com/projects/42/files/${id}`, publishedAt: '2026-12-01T10:00:00Z', notes: '', ...opts });
const fixture = (...files) => ({ projectId: '42', public: true, pages: [{ next: null, files }] });
function init(t) { const dir = mkdtempSync(join(tmpdir(), 'evidence-')); t.after(() => rmSync(dir,{recursive:true,force:true})); const db = join(dir,'state.db'); add(db,'42','Mock','123',{types:['release']},()=>fixture(file(1))); return db; }
const extract = (notes, links) => captureEvidence('42',2n,source,notes,links);

test('extracts quoted, unquoted, entity-encoded anchors and deduplicates', () => {
  const e = extract(`<a href="${base}">one</a><a href='https://github.com/owner/repo/releases/tag/v&#49;'>two</a><a href=${base}>three</a>`);
  assert.equal(e.status,'unique'); assert.deepEqual(e.links,[base]);
});
test('ignores comments, scripts, styles, templates and unsafe URLs', () => {
  const e = extract(`<!-- <a href="${base}"> --><script><a href="${base}"></script><style><a href="${base}"></style><template><a href="${base}"></a></template><a href="javascript:alert(1)">x</a><a href="https://github.com.evil.test/owner/repo/releases/tag/v1">bad</a><a href="https://u@github.com/owner/repo/releases/tag/v1">bad</a><a href="${base}?x=1">bad</a><a href="${base}?">bad</a><a href="${base}#">bad</a><a href="${base}?#">bad</a>`);
  assert.equal(e.status,'none'); assert.deepEqual(e.links,[]);
});
test('conflicts, malformed, oversized and candidate overflow never select a match', () => {
  assert.equal(extract(`<a href="${base}">a</a><a href="${base}2">b</a>`).status,'ambiguous');
  assert.equal(extract(`<a href="${base}">a</a>`,[`${base}2`]).status,'ambiguous');
  assert.equal(extract('<a href="unterminated').status,'invalid');
  assert.equal(extract(String.fromCharCode(0xDC00,0xDC00)).status,'invalid');
  assert.equal(extract('x'.repeat(65537)).status,'invalid');
  assert.equal(extract(Array.from({length:33},(_,i)=>`<a href="${base}${i}">x</a>`).join('')).status,'invalid');
  assert.equal(extract('',[`${base}${'x'.repeat(2048)}`]).status,'invalid');
  assert.equal(extract('',[`${base}${'{'.repeat(1900)}`]).status,'invalid');
  assert.equal(extract('',[,,]).status,'invalid');
  assert.throws(()=>captureEvidence('42',2n,source.replace('/files/2','/files/3'),'',undefined));
  assert.throws(()=>captureEvidence('42',2n,'https://www.curseforge.com/projects/42/files/3/../2','',undefined));
  assert.throws(()=>captureEvidence('42',2n,'HTTPS://WWW.CURSEFORGE.COM/projects/42/files/2','',undefined));
  assert.throws(()=>captureEvidence('abc',-1n,'https://www.curseforge.com/projects/abc/files/-1','',undefined));
});
test('ignored links do not consume candidate budget and repository case is canonicalized', () => {
  const ignored=Array(32).fill('<a href="https://example.invalid/x">x</a>').join('');
  assert.deepEqual(extract(`${ignored}<a href="https://github.com/Owner/Repo/releases/tag/v1">x</a>`).links,[base]);
  assert.deepEqual(extract('<a href="https://github.com/Owner/Repo/releases/tag/V1.Release">x</a>').links,['https://github.com/owner/repo/releases/tag/V1.Release']);
});
test('enqueue and catch-up persist evidence atomically; legacy and skipped are unknown', t => {
  const db=init(t), html=`<p><a href="${base}">changes</a></p>`;
  assert.equal(enqueue(db,'42',()=>fixture(file(2,{notes:html}))),1);
  assert.deepEqual(inspectEvidence(db,'42','2'),{sourceUrl:source, links:[base], status:'unique',provenance:'synthetic-html'});
  assert.equal(inspectEvidence(db,'42','1'),null);
  pause(db,'42');
  assert.equal(resume(db,'42',()=>fixture(file(3,{notes:html,publishedAt:'2026-12-09T00:00:00Z'})),{catchUp:true,now:Date.parse('2026-12-10T00:00:00Z')}),1);
  assert.equal(inspectEvidence(db,'42','3').status,'unique');
  pause(db,'42'); resume(db,'42',()=>fixture(file(4,{notes:html}))); assert.equal(inspectEvidence(db,'42','4'),null);
});
test('pre-migration jobs are preserved and unknown while new evidence lands', t => {
  const dir=mkdtempSync(join(tmpdir(),'evidence-legacy-')); t.after(()=>rmSync(dir,{recursive:true,force:true})); const db=join(dir,'state.db'), conn=new DatabaseSync(db);
  conn.exec(`CREATE TABLE cf_sources (project_id TEXT PRIMARY KEY,display_name TEXT NOT NULL,channel TEXT NOT NULL,filters TEXT NOT NULL,enabled INTEGER NOT NULL,version INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE cf_seen_files (project_id TEXT NOT NULL,file_id INTEGER NOT NULL,PRIMARY KEY(project_id,file_id));
    CREATE TABLE cf_announcements (project_id TEXT NOT NULL,file_id INTEGER NOT NULL,published TEXT NOT NULL,content TEXT NOT NULL,channel TEXT NOT NULL,state TEXT NOT NULL,message_id TEXT,reason TEXT,retry_at REAL NOT NULL DEFAULT 0,PRIMARY KEY(project_id,file_id));
    INSERT INTO cf_sources VALUES ('42','Mock','123','{"types":["release"]}',1,0); INSERT INTO cf_seen_files VALUES ('42',1);
    INSERT INTO cf_announcements(project_id,file_id,published,content,channel,state,message_id) VALUES ('42',1,'2026-12-01T10:00:00Z','legacy','123','sent','55')`); conn.close();
  assert.equal(enqueue(db,'42',()=>fixture(file(2,{notes:`<a href="${base}">x</a>`}))),1);
  const check=new DatabaseSync(db), row=check.prepare('SELECT content,state,channel,message_id FROM cf_announcements WHERE project_id=\'42\' AND file_id=1').get(), foreign=check.prepare('PRAGMA foreign_key_check').all(); check.close();
  assert.equal(row.content,'legacy'); assert.equal(row.state,'sent'); assert.equal(row.channel,'123'); assert.equal(row.message_id,'55'); assert.equal(foreign.length,0);
  assert.equal(inspectEvidence(db,'42','1'),null); assert.equal(inspectEvidence(db,'42','2').status,'unique');
});
test('corrupt stored evidence fails explicit inspection rather than being trusted', t => {
  const db=init(t); enqueue(db,'42',()=>fixture(file(2,{notes:`<a href="${base}">x</a>`})));
  const conn=new DatabaseSync(db); conn.prepare('UPDATE cf_file_evidence SET candidate_links=\'[]\' WHERE project_id=\'42\' AND file_id=2').run(); conn.close();
  assert.throws(()=>inspectEvidence(db,'42','2'),/Stored mock evidence is invalid/);
});
test('failed writes and incomplete scans never leave evidence, jobs or seen records', t => {
  const db=init(t), conn=new DatabaseSync(db);
  conn.exec("CREATE TRIGGER reject_evidence BEFORE INSERT ON cf_file_evidence BEGIN SELECT RAISE(ABORT,'fail'); END"); conn.close();
  assert.throws(()=>enqueue(db,'42',()=>fixture(file(2,{notes:`<a href="${base}">x</a>`}))));
  const check=new DatabaseSync(db);
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM cf_announcements').get().n,0);
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM cf_seen_files').get().n,1);
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM cf_file_evidence').get().n,0);
  check.exec('DROP TRIGGER reject_evidence'); check.close();
  assert.throws(()=>enqueue(db,'42',()=>({projectId:'42',public:true,pages:[{next:2,files:[file(2)]}]})));
  assert.equal(inspectEvidence(db,'42','2'),null);
});

test('catch-up evidence failure rolls back seen IDs, jobs and paused state', t => {
  const db=init(t); pause(db,'42'); const conn=new DatabaseSync(db);
  conn.exec("CREATE TRIGGER reject_evidence BEFORE INSERT ON cf_file_evidence BEGIN SELECT RAISE(ABORT,'fail'); END"); conn.close();
  assert.throws(()=>resume(db,'42',()=>fixture(file(2,{notes:`<a href="${base}">x</a>`,publishedAt:'2026-12-09T00:00:00Z'})),{catchUp:true,now:Date.parse('2026-12-10T00:00:00Z')}));
  const check=new DatabaseSync(db); assert.equal(check.prepare('SELECT enabled FROM cf_sources').get().enabled,0);
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM cf_seen_files').get().n,1);
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM cf_announcements').get().n,0); check.close();
});
test('state changes and paused scans leave no evidence', t => {
  const db=init(t); pause(db,'42');
  assert.throws(()=>enqueue(db,'42',()=>{throw Error('must not scan');}));
  assert.throws(()=>resume(db,'42',()=>{const c=new DatabaseSync(db);c.prepare('UPDATE cf_sources SET version=version+1').run();c.close();return fixture(file(2));}),/state changed/);
  assert.equal(inspectEvidence(db,'42','2'),null);
});
test('oversized hostile HTML is bounded before rendering and evidence becomes invalid', t => {
  const db=init(t);
  assert.equal(enqueue(db,'42',()=>fixture(file(2,{notes:'<script>'.repeat(10000)}))),1);
  const conn=new DatabaseSync(db), row=conn.prepare('SELECT content FROM cf_announcements WHERE project_id=\'42\' AND file_id=2').get(); conn.close();
  assert.match(row.content,/truncated before parsing/); assert.doesNotMatch(row.content,/<script>/); assert.equal(inspectEvidence(db,'42','2').status,'invalid');
});
test('large file identifiers and saved evidence survive another process', t => {
  const db=init(t), id='9007199254740993';
  enqueue(db,'42',()=>fixture(file(id,{notes:`<a href="${base}">x</a>`})));
  const script="import {inspectEvidence} from './dist/file-evidence.js';console.log(JSON.stringify(inspectEvidence(process.argv[1],'42',process.argv[2])));";
  const result=spawnSync(process.execPath,['--input-type=module','-e',script,db,id],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr); assert.equal(JSON.parse(result.stdout).links[0],base);
});
