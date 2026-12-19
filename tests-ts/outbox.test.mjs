import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { baseline } from '../dist/baseline.js';
import { enqueue as ghEnqueue, deliver as ghDeliver, inspectBinding, resolve as ghResolve } from '../dist/announce.js';
import { add as cfAdd, enqueue as cfEnqueue, deliver as cfDeliver } from '../dist/curseforge.js';
import { openOutbox } from '../dist/outbox.js';
import { completeFixture, coreFile } from './cf-core-fixture.mjs';
const ghRelease=(id)=>({id:String(id),draft:false,prerelease:false,published_at:'2026-01-01T00:00:00Z',tag_name:`v${id}`,html_url:`https://github.com/owner/repo/releases/tag/v${id}`,body:'notes'});
const gh=(...releases)=>({repository:'owner/repo',id:'9007199254740993',public:true,pages:[{releases,next:null}]});
const cfFile=(id)=>coreFile(id,{displayName:'file',changelog:'notes',fileDate:'2026-01-01T00:00:00Z'});
const cf=(...files)=>completeFixture('42',[files]);
function fixture(t) { const dir=mkdtempSync(join(tmpdir(),'mock-outbox-')); t.after(()=>rmSync(dir,{recursive:true,force:true})); return {dir,db:join(dir,'state.db')}; }

test('both providers bind to one durable identity and survive outbox rename',async t=>{
 const {dir,db}=fixture(t), first=join(dir,'first.db'), renamed=join(dir,'renamed.db');
 baseline(db,'owner/repo',false,()=>gh(ghRelease(1))); ghEnqueue(db,'owner/repo','123',gh(ghRelease('9007199254740995')));
 cfAdd(db,'42','Project','123',{types:['release']},()=>cf(cfFile(1))); cfEnqueue(db,'42',()=>cf(cfFile(2)));
 let box=openOutbox(first); const id=box.id; assert.equal(await ghDeliver(db,'owner/repo',box.sink),'complete'); box.close(); renameSync(first,renamed);
 box=openOutbox(renamed); assert.equal(box.id,id); assert.equal(await cfDeliver(db,'42',box.sink),'complete'); box.close();
 assert.deepEqual(inspectBinding(db,'github','owner/repo','9007199254740995'),{outboxId:id,channel:'123'});
 assert.deepEqual(inspectBinding(db,'curseforge','42','2'),{outboxId:id,channel:'123'});
});
test('same numeric message IDs in different outboxes cannot be confused or resolved against wrong destination',async t=>{
 const {dir,db}=fixture(t), a=openOutbox(join(dir,'a.db')), b=openOutbox(join(dir,'b.db'));
 baseline(db,'owner/repo',false,()=>gh(ghRelease(1))); ghEnqueue(db,'owner/repo','123',gh(ghRelease(2)));
 const unknown=Object.assign(m=>{a.sink(m);return {state:'ambiguous',reason:'unknown'};},{outboxId:a.id});
 assert.equal(await ghDeliver(db,'owner/repo',unknown),'held: ambiguous'); assert.notEqual(a.id,b.id);
 assert.equal(b.sink({channel:'123',content:'other',allowedMentions:{parse:[]}}).messageId,'1');
 assert.throws(()=>ghResolve(db,'owner/repo','2',{delivered:'1'},true,b.id),/does not match/);
 assert.throws(()=>ghResolve(db,'owner/repo','2',{retry:true},true),/does not match/);
 ghResolve(db,'owner/repo','2',{delivered:'1'},true,a.id);
 assert.deepEqual(inspectBinding(db,'github','owner/repo','2'),{outboxId:a.id,channel:'123'}); a.close(); b.close();
});
test('claim binds before mock write, concurrent claimant is held and rejection stays reviewable',async t=>{
 const {dir,db}=fixture(t),box=openOutbox(join(dir,'out.db'));
 baseline(db,'owner/repo',false,()=>gh(ghRelease(1)));ghEnqueue(db,'owner/repo','123',gh(ghRelease(2)));
 const crash=Object.assign(async m=>{assert.deepEqual(inspectBinding(db,'github','owner/repo','2'),{outboxId:box.id,channel:'123'});assert.equal(await ghDeliver(db,'owner/repo',box.sink),'held: inflight');box.sink(m);throw Error('interrupted');},{outboxId:box.id});
 assert.equal(await ghDeliver(db,'owner/repo',crash),'held: ambiguous');assert.equal(await ghDeliver(db,'owner/repo',box.sink),'held: ambiguous');
 ghResolve(db,'owner/repo','2',{delivered:'1'},true,box.id);assert.equal(await ghDeliver(db,'owner/repo',box.sink),'complete');box.close();
});
test('legacy confirmed and uncertain records remain unbound and unchanged',async t=>{
 const {dir,db}=fixture(t);baseline(db,'owner/repo',false,()=>gh(ghRelease(1)));ghEnqueue(db,'owner/repo','123',gh(ghRelease(2),ghRelease(3)));
 const d=new DatabaseSync(db);d.exec("UPDATE announcements SET state=CASE release_id WHEN 2 THEN 'sent' ELSE 'ambiguous' END, message_id='1'");d.close();
 const box=openOutbox(join(dir,'out.db'));assert.equal(await ghDeliver(db,'owner/repo',box.sink),'held: ambiguous');
 assert.equal(inspectBinding(db,'github','owner/repo','2'),null);assert.equal(inspectBinding(db,'github','owner/repo','3'),null);
 const check=new DatabaseSync(db);assert.equal(check.prepare("SELECT COUNT(*) AS n FROM announcements WHERE message_id='1'").get().n,2);check.close();box.close();
});
test('outbox initialization is idempotent and failed claim transaction sends nothing',async t=>{
 const {dir,db}=fixture(t),p=join(dir,'out.db'),a=openOutbox(p),b=openOutbox(p);assert.equal(a.id,b.id);
 baseline(db,'owner/repo',false,()=>gh(ghRelease(1)));ghEnqueue(db,'owner/repo','123',gh(ghRelease(2)));
 const d=new DatabaseSync(db);d.exec("CREATE TABLE mock_bindings(provider TEXT,owner TEXT,item_id INTEGER,outbox_id TEXT,channel TEXT,PRIMARY KEY(provider,owner,item_id)); CREATE TRIGGER reject_binding BEFORE INSERT ON mock_bindings BEGIN SELECT RAISE(ABORT,'no binding'); END");d.close();
 await assert.rejects(ghDeliver(db,'owner/repo',a.sink));assert.equal(inspectBinding(db,'github','owner/repo','2'),null);
 const check=new DatabaseSync(p);assert.equal(check.prepare('SELECT COUNT(*) AS n FROM messages').get().n,0);check.close();a.close();b.close();
});

test('both CLI processes persist the same outbox identity with their claims',async t=>{
 const {dir,db}=fixture(t), out=join(dir,'out.db'), gf=join(dir,'gh.json'), c0=join(dir,'cf0.json'), c1=join(dir,'cf1.json');
 baseline(db,'owner/repo',false,()=>gh(ghRelease(1))); writeFileSync(gf,JSON.stringify(gh(ghRelease(2)))); writeFileSync(c0,JSON.stringify(cf(cfFile(1)))); writeFileSync(c1,JSON.stringify(cf(cfFile(2))));
 const run=(script,args)=>{const r=spawnSync(process.execPath,[script,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);};
 run('dist/curseforge-cli.js',['baseline','42','--db',db,'--fixture',c0,'--channel','123']);
 run('dist/announce-cli.js',['owner/repo','--db',db,'--fixture',gf,'--channel','123','--outbox',out]);
 run('dist/curseforge-cli.js',['announce','42','--db',db,'--fixture',c1,'--channel','123','--outbox',out]);
 const a=inspectBinding(db,'github','owner/repo','2'),b=inspectBinding(db,'curseforge','42','2');assert.ok(a);assert.deepEqual(a,b);
});

test('large outbox message IDs remain exact in the receipt and delivery record',async t=>{
 const {dir,db}=fixture(t),path=join(dir,'out.db');
 let box=openOutbox(path);box.close();const raw=new DatabaseSync(path);
 raw.prepare("INSERT INTO messages(id,channel,content,allowed_mentions) VALUES (?,?,?,?)").run(9007199254740993n,'123','old','{}');raw.close();
 baseline(db,'owner/repo',false,()=>gh(ghRelease(1)));ghEnqueue(db,'owner/repo','123',gh(ghRelease(2)));
 box=openOutbox(path);assert.equal(await ghDeliver(db,'owner/repo',box.sink),'complete');box.close();
 const state=new DatabaseSync(db);assert.equal(state.prepare('SELECT message_id FROM announcements WHERE release_id=2').get().message_id,'9007199254740994');state.close();
 const out=new DatabaseSync(path),q=out.prepare('SELECT id FROM messages ORDER BY id DESC LIMIT 1');q.setReadBigInts(true);assert.equal(q.get().id,9007199254740994n);out.close();
});

test('identityless sink is rejected before claim or send',async t=>{
 const {db}=fixture(t);baseline(db,'owner/repo',false,()=>gh(ghRelease(1)));ghEnqueue(db,'owner/repo','123',gh(ghRelease(2)));
 let called=false;await assert.rejects(ghDeliver(db,'owner/repo',()=>{called=true;return {state:'sent',messageId:'1'};}),/durable outbox identity/);
 assert.equal(called,false);assert.equal(inspectBinding(db,'github','owner/repo','2'),null);const d=new DatabaseSync(db);assert.equal(d.prepare('SELECT state FROM announcements WHERE release_id=2').get().state,'queued');d.close();
});

test('mock edits preserve identity across restart and invalid or failed edits write nothing',async t=>{
 const {dir}=fixture(t),path=join(dir,'edit.db');let box=openOutbox(path);
 const msg={channel:'123',content:'before',allowedMentions:{parse:[]}};const sent=box.sink(msg);assert.equal(sent.state,'sent');
 const edited={...msg,content:'after'};assert.deepEqual(box.sink.edit(sent.messageId,edited),{state:'sent',messageId:sent.messageId});
 assert.throws(()=>box.sink.edit('0',edited),/Invalid mock message ID/);assert.throws(()=>box.sink.edit(sent.messageId,{...edited,channel:'124'}),/missing or ambiguous/);
 assert.throws(()=>box.sink.edit(sent.messageId,{...edited,content:''}),/Invalid mock message/);box.close();
 box=openOutbox(path);const read=new DatabaseSync(path);assert.equal(read.prepare('SELECT COUNT(*) AS n FROM messages').get().n,1);assert.equal(read.prepare('SELECT content FROM messages WHERE id=?').get(sent.messageId).content,'after');read.close();
 assert.deepEqual(box.sink.edit(sent.messageId,{...edited,content:'restart'}),{state:'sent',messageId:sent.messageId});box.close();
 const failed=openOutbox(join(dir,'failed.db'),'failed');const first=failed.sink(msg);assert.equal(first.state,'failed');const empty=new DatabaseSync(join(dir,'failed.db'));assert.equal(empty.prepare('SELECT COUNT(*) AS n FROM messages').get().n,0);empty.close();failed.close();
});
