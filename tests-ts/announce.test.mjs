import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { baseline } from '../dist/baseline.js';
import { enqueue, deliver as deliverRaw, resolve as resolveRaw, retryFailed } from '../dist/announce.js';
const TEST_OUTBOX='00000000-0000-4000-8000-000000000001';
const deliver=(path,source,sink,...rest)=>deliverRaw(path,source,Object.assign(sink,{outboxId:TEST_OUTBOX}),...rest);
const resolve=(path,source,id,resolution,stopped)=>resolveRaw(path,source,id,resolution,stopped,TEST_OUTBOX);
const dirs=[]; function temp(){const dir=mkdtempSync(join(tmpdir(),'mcp-ann-'));dirs.push(dir);return dir;}
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
const release=(id, extra={})=>({id:String(id),draft:false,prerelease:false,published_at:`2026-01-0${id}T00:00:00Z`,tag_name:`v${id}`,html_url:`https://github.com/owner/repo/releases/tag/v${id}`,name:`Version ${id}`,body:'Details',...extra});
const fixture=(releases,next=null)=>({repository:'owner/repo',id:'9007199254740993',public:true,pages:[{releases,next}]});
function start(){const db=join(temp(),'state.db');baseline(db,'owner/repo',false,()=>fixture([release(1)]));return db;}
function rows(path){const db=new DatabaseSync(path);try{const q=db.prepare('SELECT release_id,state,message_id,content FROM announcements ORDER BY published,release_id');q.setReadBigInts(true);return q.all();}finally{db.close();}}
const success=()=>({state:'sent',messageId:'123456789012345678'});

test('enqueues only unseen eligible releases atomically and sends oldest first without mentions',async ()=>{
 const db=start(); const f=fixture([release(3),release(1),release(2),release(4,{draft:true}),release(5,{prerelease:true})]);
 assert.equal(enqueue(db,'OWNER/REPO','123456789012345678',f),2); const messages=[];
 assert.equal(await deliver(db,'owner/repo',m=>{messages.push(m);return success();}), 'complete');
 assert.equal(messages.length,2);assert.match(messages[0].content,/Version 2/);assert.match(messages[1].content,/Version 3/);
 assert.deepEqual(messages[0].allowedMentions,{parse:[]});assert.equal(enqueue(db,'owner/repo','123456789012345678',f),0);
 assert.equal(await deliver(db,'owner/repo',()=>{throw Error('repost');}),'complete');assert.deepEqual(rows(db).map(x=>x.state),['sent','sent']);
});
test('private, mismatched, incomplete and malformed batches never add jobs',async ()=>{
 const db=start(); const cases=[{...fixture([release(2)]),public:false},{...fixture([release(2)]),id:'999'},fixture([release(2)],2),fixture([release(2),release(3,{html_url:'https://evil.example/x'})])];
 for(const f of cases)assert.throws(()=>enqueue(db,'owner/repo','123',f));
 assert.equal(enqueue(db,'owner/repo','123',fixture([release(2)])),1);assert.equal(rows(db).length,1);
});
test('duplicate and bigint identities preserve existing Python database delivery states',async ()=>{
 const dir=temp(),db=join(dir,'legacy.db');
 const py=`import sqlite3,sys\nfrom unittest.mock import patch\nfrom mcpatchrunner import baseline,announce\np=sys.argv[1]\nwith patch.object(baseline,'fetch_releases',return_value=(9007199254740993,[{'id':9007199254740995}])):\n baseline.create_baseline('owner/repo',p)\nwith sqlite3.connect(p) as d:\n announce.schema(d)\n d.execute('INSERT INTO destinations VALUES (?,?)',('owner/repo','123456789012345678'))\n for i,s in enumerate(('queued','inflight','ambiguous','sent','failed')):\n  d.execute('INSERT INTO announcements(repository,release_id,published,content,channel,state,message_id,retry_at) VALUES (?,?,?,?,?,?,?,?)',('owner/repo',i+10,'2026-01-01','unchanged','123456789012345678',s,'987654321098765432',42))`;
 execFileSync('python',['-c',py,db]);const before=rows(db); const item=release(2,{id:'9007199254740997'});
 assert.equal(enqueue(db,'owner/repo','123456789012345678',fixture([item,{...item}])),1);
 const after=rows(db); assert.deepEqual(after.slice(0,5),before);assert.equal(after[5].release_id,9007199254740997n);
 assert.throws(()=>enqueue(db,'owner/repo','123456789012345678',fixture([release(3),release(3,{body:'different'})])));
});
test('rejections, rate delay, uncertain results and operator recovery survive restarts',async ()=>{
 const db=start();enqueue(db,'owner/repo','123',fixture([release(2)]));
 assert.equal(await deliver(db,'owner/repo',()=>({state:'queued',retryAt:200}),100),'held: queued');
 assert.equal(await deliver(db,'owner/repo',()=>{throw Error('early');},199),'held: queued');
 assert.equal(await deliver(db,'owner/repo',()=>({state:'failed',reason:'rejected'}),201),'held: failed');
 retryFailed(db,'owner/repo');assert.equal(await deliver(db,'owner/repo',()=>({state:'ambiguous',reason:'timeout'}),201),'held: ambiguous');
 assert.equal(await deliver(db,'owner/repo',()=>{throw Error('blind retry');},202),'held: ambiguous');
 assert.throws(()=>resolve(db,'owner/repo','2',{retry:true},false));resolve(db,'owner/repo','2',{retry:true},true);
 assert.equal(await deliver(db,'owner/repo',success,202),'complete');assert.equal(rows(db)[0].message_id,'123456789012345678');
});
test('a late-resolving sink completes the claimed delivery without duplication',async()=>{
 const db=start();enqueue(db,'owner/repo','123',fixture([release(2)]));
 let unblock,calls=0;const gate=new Promise(resolve=>unblock=resolve);
 const slow=async()=>{calls++;await gate;return success()};
 const pending=deliver(db,'owner/repo',slow);
 assert.equal(calls,1);assert.equal(rows(db)[0].state,'inflight');
 unblock();assert.equal(await pending,'complete');assert.equal(rows(db)[0].state,'sent');
 assert.equal(await deliver(db,'owner/repo',()=>{throw Error('duplicate');}),'complete');assert.equal(calls,1);
});
test('crash after claim leaves inflight and a restart does not resend',async()=>{
 const db=start();enqueue(db,'owner/repo','123',fixture([release(2)]));
 const script=`import {deliver} from './dist/announce.js';const sink=Object.assign(()=>process.exit(0),{outboxId:'00000000-0000-4000-8000-000000000001'});await deliver(process.argv[1],'owner/repo',sink);`;
 const crashed=spawnSync(process.execPath,['--input-type=module','-e',script,db],{encoding:'utf8'});
 assert.equal(crashed.status,0,crashed.stderr);assert.equal(rows(db)[0].state,'inflight');
 let restarted=0;assert.equal(await deliver(db,'owner/repo',()=>{restarted++;return success()}),'held: inflight');assert.equal(restarted,0);
});
test('rejection after a concurrent claim is reviewable and can be marked delivered',async ()=>{
 const db=start();enqueue(db,'owner/repo','123',fixture([release(2)]));
 assert.equal(await deliver(db,'owner/repo',async()=>{assert.equal(await deliver(db,'owner/repo',()=>{throw Error('duplicate');}),'held: inflight');throw Error('crash');}),'held: ambiguous');
 resolve(db,'owner/repo','2',{delivered:'123456789012345678'},true);assert.equal(await deliver(db,'owner/repo',success),'complete');
});
test('empty, long and hostile release text handled safely',async ()=>{
 const db=start(), notes='x'.repeat(2100)+'\n## Breaking changes\n- Back up the database\n## Other\nOther changes';
 enqueue(db,'owner/repo','123',fixture([release(2,{body:null}),release(3,{body:notes})]));
 const content=rows(db).map(x=>x.content);assert.match(content[0],/No release notes/);assert.match(content[1],/Back up the database/);assert.ok(content[1].length<=2000);assert.match(content[1],/Full release/);
});
test('local CLI fixture and persistent outbox smoke',async ()=>{
 const dir=temp(),db=join(dir,'db'),fp=join(dir,'fixture.json'),out=join(dir,'outbox');
 baseline(db,'owner/repo',false,()=>fixture([release(1)]));writeFileSync(fp,JSON.stringify(fixture([release(1),release(2)])));
 const run=()=>spawnSync(process.execPath,['dist/announce-cli.js','owner/repo','--db',db,'--fixture',fp,'--channel','123','--outbox',out],{encoding:'utf8'});
 assert.equal(run().status,0);assert.equal(run().status,0);const d=new DatabaseSync(out);assert.equal(d.prepare('SELECT count(*) n FROM messages').get().n,1);d.close();
});

test('database failure after mock send leaves a durable uncertain claim',async ()=>{
 const db=start();enqueue(db,'owner/repo','123',fixture([release(2)]));
 const d=new DatabaseSync(db);d.exec("CREATE TRIGGER reject_sent BEFORE UPDATE OF state ON announcements WHEN NEW.state='sent' BEGIN SELECT RAISE(ABORT, 'failure'); END");d.close();
 await assert.rejects(deliver(db,'owner/repo',success));assert.equal(rows(db)[0].state,'inflight');
 assert.equal(await deliver(db,'owner/repo',()=>{throw Error('must not resend');}),'held: inflight');
});

test('impossible calendar dates reject and roll back the entire batch',async ()=>{
 const db=start();
 for(const stamp of ['2026-02-31T12:00:00Z','2025-02-29T12:00:00Z','2026-01-01T25:00:00Z','2026-01-01T12:00:00+25:00']) {
  assert.throws(()=>enqueue(db,'owner/repo','123',fixture([release(2),release(3,{published_at:stamp})])), /Invalid publication date/);
 }
 assert.equal(enqueue(db,'owner/repo','123',fixture([release(2),release(3,{published_at:'2024-02-29T12:00:00+02:00'})])),2);
 assert.equal(rows(db).length,2);
});
