import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { add, pause, resume, enqueue, deliver as deliverRaw, resolve as resolveRaw, retryFailed, get } from '../dist/curseforge.js';
import { completeFixture, coreFile, coreFixture, corePage, fileUrl } from './cf-core-fixture.mjs';

const TEST_OUTBOX='00000000-0000-4000-8000-000000000001';
const deliver=(path,source,sink,...rest)=>deliverRaw(path,source,Object.assign(sink,{outboxId:TEST_OUTBOX}),...rest);
const resolve=(path,source,id,resolution,stopped)=>resolveRaw(path,source,id,resolution,stopped,TEST_OUTBOX);
const dirs=[];
function path() { const d=mkdtempSync(join(tmpdir(),'mcpatch-cfd-')); dirs.push(d); return join(d,'state.db'); }
afterEach(()=>{ for(const d of dirs.splice(0)) rmSync(d,{recursive:true,force:true}); });
const file=(id,more={})=>coreFile(id,more);
const fixture=(...files)=>completeFixture('42',[files]);
function create(p) { add(p,'42','Example','123456789012345678',{types:['release']},()=>fixture(file(1))); }
function jobs(p) { const db=new DatabaseSync(p); try { const q=db.prepare('SELECT file_id,state,message_id,content FROM cf_announcements ORDER BY file_id'); q.setReadBigInts(true); return q.all(); } finally {db.close();} }
const delivered=()=>({state:'sent',messageId:'987654321098765432'});

test('enqueue and mock delivery preserve identity, order, mentions, and restart',async ()=>{
 const p=path(); create(p);
 assert.equal(enqueue(p,'42',()=>fixture(file(1),file('4294967295',{fileDate:'2026-12-02T00:00:00Z'}),file(2))),2);
 const calls=[]; assert.equal(await deliver(p,'42',m=>{calls.push(m);return delivered();}),'complete');
 assert.match(calls[0].content,/Version 2/); assert.match(calls[1].content,/Version 4294967295/);
 assert.deepEqual(calls[0].allowedMentions,{parse:[]}); assert.equal(calls[0].channel,'123456789012345678');
 assert.match(calls[0].content,/File: example-2\.jar/); assert.match(calls[0].content,/Compatibility: 1\.21\.1, fabric/);
 assert.match(calls[0].content,/Download: https:\/\/edge\.forgecdn\.net\/files\/42\/2\/example-2\.jar/); assert.ok(calls[0].content.includes(fileUrl(42,2)));
 assert.deepEqual(jobs(p).map(x=>[x.file_id,x.state,x.message_id]),[[2n,'sent','987654321098765432'],[4294967295n,'sent','987654321098765432']]);
 assert.equal(await deliver(p,'42',()=>{throw Error('duplicate');}),'complete');
});

test('failed complete scan, unsafe link, invalid date, and duplicates roll back',async ()=>{
 const p=path();create(p);
 const bad=[{...fixture(file(2)),mod:{}}, completeFixture('43',[[file(2,{modId:43})]]), coreFixture('42',[corePage([file(2)],{totalCount:2})]), coreFixture('42',[corePage([file(2)])],{mod:{links:{websiteUrl:'https://evil.example/minecraft/mc-mods/project-42'}}}), fixture(file(2),file(3,{fileDate:'2026-02-31T00:00:00Z'})), fixture(file(2),file(2,{displayName:'different'})), fixture(file(2,{changelog:null})), coreFixture('42',[corePage([file(2)])],{changelogs:{2:{data:7}}})];
 for(const value of bad) assert.throws(()=>enqueue(p,'42',()=>value));
 assert.deepEqual(jobs(p),[]); const db=new DatabaseSync(p);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cf_seen_files').get().n,1);db.close();
});

test('notes are inert plain text, mentions disabled, warning overflow explicit',async ()=>{
 const p=path();create(p);
 enqueue(p,'42',()=>fixture(file(2,{changelog:'<script>bad()</script><p>Safe @everyone</p><style>secret</style>'}),file(3,{changelog:'x'.repeat(2100)+'<h2>BREAKING changes</h2><p>Back up your data</p>'}),file(4,{changelog:'WARNING '+ 'y'.repeat(2200)})));
 const calls=[];await deliver(p,'42',m=>{calls.push(m);return delivered();});
 assert.match(calls[0].content,/Safe @everyone/);assert.doesNotMatch(calls[0].content,/bad\(\)|secret|<p>/);assert.deepEqual(calls[0].allowedMentions,{parse:[]});
 assert.match(calls[1].content,/BREAKING/);assert.match(calls[1].content,/Back up your data/);assert.match(calls[2].content,/warning text was omitted/);assert.ok(calls.every(m=>m.content.length<=2000));
});

test('failed, delayed and uncertain sends are durable and explicitly recoverable',async ()=>{
 const p=path();create(p);enqueue(p,'42',()=>fixture(file(2)));
 assert.equal(await deliver(p,'42',()=>({state:'failed',reason:'simulated'}),100),'held: failed');
 retryFailed(p,'42');assert.equal(await deliver(p,'42',()=>({state:'queued',retryAt:200}),100),'held: queued');
 assert.equal(await deliver(p,'42',()=>{throw Error('too early');},199),'held: queued');
 assert.equal(await deliver(p,'42',()=>({state:'ambiguous',reason:'unknown'}),201),'held: ambiguous');
 assert.throws(()=>resolve(p,'42','2',{retry:true},false));resolve(p,'42','2',{delivered:'55'},true);
 assert.equal(await deliver(p,'42',()=>{throw Error('duplicate');}),'complete'); assert.equal(jobs(p)[0].message_id,'55');
});

test('rejected send is reviewable and blocks pause or another claim',async ()=>{
 const p=path();create(p);enqueue(p,'42',()=>fixture(file(2),file(3)));
 assert.equal(await deliver(p,'42',async()=>{assert.throws(()=>pause(p,'42'),/in flight/); assert.equal(await deliver(p,'42',()=>{throw Error('duplicate');}),'held: inflight');throw Error('crash');}),'held: ambiguous');
 assert.equal(await deliver(p,'42',()=>{throw Error('duplicate');}),'held: ambiguous');
 resolve(p,'42','2',{retry:true},true);assert.equal(await deliver(p,'42',delivered),'complete');pause(p,'42'); assert.equal(await deliver(p,'42',()=>{throw Error('paused');}),'held: paused');
});

test('catch-up is bounded, deduplicated and atomic with burst confirmation',async ()=>{
 const p=path(), now=Date.parse('2026-12-10T00:00:00Z');create(p);pause(p,'42');
 const recent=Array.from({length:6},(_,i)=>file(i+2,{fileDate:'2026-12-09T00:00:00Z',changelog:`<p>Changes ${i}</p>`})), old=file(8,{fileDate:'2026-12-02T00:00:00Z'});
 assert.throws(()=>resume(p,'42',()=>fixture(...recent,old,recent[0]),{catchUp:true,now}),/confirm burst/);
 assert.equal(get(p,'42').enabled,false);assert.deepEqual(jobs(p),[]);
 assert.equal(resume(p,'42',()=>fixture(...recent,old,recent[0]),{catchUp:true,confirmBurst:true,now}),6);
 assert.equal(jobs(p).length,6);const db=new DatabaseSync(p);assert.ok(db.prepare('SELECT 1 FROM cf_seen_files WHERE project_id=? AND file_id=?').get('42',8));db.close();
});

test('skip retains pending jobs and scan changes/transaction failures leave source paused',async ()=>{
 const p=path();create(p);enqueue(p,'42',()=>fixture(file(2)));pause(p,'42');
 assert.throws(()=>resume(p,'42',()=>{const db=new DatabaseSync(p);db.prepare('UPDATE cf_sources SET version=version+1').run();db.close();return fixture(file(3));}),/state changed/);
 const db=new DatabaseSync(p);db.exec("CREATE TRIGGER reject_cf BEFORE INSERT ON cf_seen_files BEGIN SELECT RAISE(ABORT, 'fail'); END");db.close();
 assert.throws(()=>resume(p,'42',()=>fixture(file(3)))); assert.equal(get(p,'42').enabled,false);assert.equal(jobs(p)[0].state,'queued');
 const clean=new DatabaseSync(p);clean.exec('DROP TRIGGER reject_cf');clean.close();resume(p,'42',()=>fixture(file(3)));assert.equal(jobs(p)[0].state,'queued');
});

test('subprocess mock delivery survives restart',async ()=>{
 const p=path();create(p);enqueue(p,'42',()=>fixture(file(2)));
 const script=`import {deliver} from './dist/curseforge.js'; console.log(await deliver(process.argv[1],'42',Object.assign(()=>({state:'sent',messageId:'55'}),{outboxId:'00000000-0000-4000-8000-000000000001'})));`;
 const result=spawnSync(process.execPath,['--input-type=module','-e',script,p],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/complete/);assert.equal(jobs(p)[0].state,'sent');
});


test('failed confirmation leaves inflight and legacy GitHub data unchanged',async ()=>{
 const p=path(), db=new DatabaseSync(p);
 db.exec(`CREATE TABLE sources (repository TEXT PRIMARY KEY,github_id INTEGER NOT NULL UNIQUE,include_prereleases INTEGER NOT NULL);
 CREATE TABLE seen_releases (repository TEXT NOT NULL, release_id INTEGER NOT NULL, PRIMARY KEY(repository,release_id));
 CREATE TABLE destinations (repository TEXT PRIMARY KEY, channel TEXT NOT NULL);
 CREATE TABLE announcements (repository TEXT NOT NULL,release_id INTEGER NOT NULL,published TEXT NOT NULL,content TEXT NOT NULL,channel TEXT NOT NULL,state TEXT NOT NULL,message_id TEXT,reason TEXT,retry_at REAL NOT NULL DEFAULT 0,PRIMARY KEY(repository,release_id));
 INSERT INTO sources VALUES ('owner/repo',42,0); INSERT INTO seen_releases VALUES ('owner/repo',2);
 INSERT INTO destinations VALUES ('owner/repo','123'); INSERT INTO announcements VALUES ('owner/repo',2,'2026-01-01','unchanged','123','ambiguous',NULL,'unknown',0);`);
 const original=JSON.stringify(db.prepare('SELECT * FROM announcements').all());db.close();create(p);enqueue(p,'42',()=>fixture(file(2)));
 const trigger=new DatabaseSync(p);trigger.exec("CREATE TRIGGER reject_confirmation BEFORE UPDATE OF state ON cf_announcements WHEN NEW.state='sent' BEGIN SELECT RAISE(ABORT,'fail'); END");trigger.close();
 await assert.rejects(deliver(p,'42',delivered));assert.equal(jobs(p)[0].state,'inflight');
 const check=new DatabaseSync(p);assert.equal(JSON.stringify(check.prepare('SELECT * FROM announcements').all()),original);check.close();
});

test('CLI baseline and announcement use local fixtures and persistent mock outbox',async ()=>{
 const p=path(),dir=join(p,'..'), outbox=join(dir,'outbox.db');
 const run=(command,fixturePath)=>spawnSync(process.execPath,['dist/curseforge-cli.js',command,'42','--db',p,'--fixture',fixturePath,'--channel','123','--outbox',outbox],{encoding:'utf8'});
 const first=run('baseline','fixtures/curseforge-example.json');assert.equal(first.status,0,first.stderr);
 const second=run('announce','fixtures/curseforge-new-example.json');assert.equal(second.status,0,second.stderr);assert.match(second.stdout,/Queued 1 mock file/);
 const repeat=run('announce','fixtures/curseforge-new-example.json');assert.equal(repeat.status,0,repeat.stderr);assert.match(repeat.stdout,/Queued 0 mock file/);
 const db=new DatabaseSync(outbox);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n,1);db.close();
});


test('Python-created legacy database and same provider numeric identities survive mock delivery',async ()=>{
 const p=path();
 const script=`import sqlite3,sys\nfrom unittest.mock import patch\nfrom mcpatchrunner import baseline,announce\nwith patch.object(baseline,'fetch_releases',return_value=(42,[{'id':2}])): baseline.create_baseline('owner/repo',sys.argv[1])\nwith sqlite3.connect(sys.argv[1]) as db:\n announce.schema(db)\n db.execute("INSERT INTO destinations VALUES ('owner/repo','123')")\n db.execute("INSERT INTO announcements(repository,release_id,published,content,channel,state) VALUES ('owner/repo',2,'2026-01-01','unchanged','123','ambiguous')")`;
 execFileSync('python',['-c',script,p]);const before=new DatabaseSync(p);const saved=JSON.stringify(before.prepare('SELECT * FROM announcements').all());before.close();
 create(p);enqueue(p,'42',()=>fixture(file(2)));await deliver(p,'42',delivered);
 const after=new DatabaseSync(p);assert.equal(JSON.stringify(after.prepare('SELECT * FROM announcements').all()),saved);after.close();assert.equal(jobs(p)[0].state,'sent');
});
