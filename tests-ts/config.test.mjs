import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { add, get, pause, resume } from '../dist/config.js';
import { enqueue, deliver as deliverRaw } from '../dist/announce.js';
const deliver=(path,source,sink,...rest)=>deliverRaw(path,source,Object.assign(sink,{outboxId:'00000000-0000-4000-8000-000000000001'}),...rest);

const dirs=[];
function temp(){const dir=mkdtempSync(join(tmpdir(),'mock-config-'));dirs.push(dir);return join(dir,'state.db');}
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
const now=Date.parse('2026-12-03T00:00:00Z');
const release=(id,stamp='2026-12-02T00:00:00Z',extra={})=>({id:String(id),draft:false,prerelease:false,published_at:stamp,tag_name:`v${id}`,html_url:`https://github.com/owner/repo/releases/tag/v${id}`,body:'changes',...extra});
const fixture=(releases=[],extra={})=>({repository:'owner/repo',id:'9007199254740993',public:true,pages:[{releases,next:null}],...extra});
function query(path,sql){const db=new DatabaseSync(path);try{const q=db.prepare(sql);q.setReadBigInts(true);return q.all();}finally{db.close();}}
function configured(){const db=temp();add(db,'Owner/Repo','My project','123',false,()=>fixture([release(1)]));return db;}

test('add validates and baseline is atomic, persistent and secret-free',async ()=>{
 const db=temp();for(const name of ['', 'bad\ud800'])assert.throws(()=>add(db,'owner/repo',name,'123',false,()=>{throw Error('must not scan');}));
 assert.throws(()=>add(db,'owner/repo','name','no',false,()=>fixture()));
 assert.throws(()=>add(db,'owner/repo','name','123','false',()=>fixture()));
 assert.throws(()=>add(db,'owner/repo','name','123',false,()=>fixture([],{public:false})));
 add(db,'owner/repo','Café 🎮','123',false,()=>fixture([release('9007199254740995')]));
 assert.deepEqual(get(db,'OWNER/REPO'),{source:'owner/repo',displayName:'Café 🎮',channel:'123',includePrereleases:false,enabled:true});
 assert.equal(query(db,'SELECT release_id FROM seen_releases')[0].release_id,9007199254740995n);
 assert.equal(JSON.stringify(get(db,'owner/repo')).includes('token'),false);
 assert.throws(()=>add(db,'owner/repo','name','123',false,()=>fixture()));
});

test('legacy Python database configuration migration preserves seen and all delivery rows',async ()=>{
 const db=temp();const script=`import sqlite3,sys
from unittest.mock import patch
from mcpatchrunner import baseline,announce
p=sys.argv[1]
with patch.object(baseline,'fetch_releases',return_value=(9007199254740993,[{'id':9007199254740995}])):
 baseline.create_baseline('owner/repo',p)
with sqlite3.connect(p) as db:
 announce.schema(db)
 db.execute('INSERT INTO destinations VALUES (?,?)',('owner/repo','123456789012345678'))
 for i,state in enumerate(('queued','inflight','ambiguous','sent','failed')):
  db.execute('INSERT INTO announcements(repository,release_id,published,content,channel,state,message_id,retry_at) VALUES (?,?,?,?,?,?,?,?)',('owner/repo',i+1,'2026-01-01','unchanged','123456789012345678',state,'987654321098765432',42))`;
 execFileSync('python',['-c',script,db]);const before=query(db,'SELECT * FROM announcements ORDER BY release_id');
 assert.equal(get(db,'OWNER/REPO').enabled,true);assert.deepEqual(query(db,'SELECT * FROM announcements ORDER BY release_id'),before);
 assert.equal(query(db,'SELECT release_id FROM seen_releases')[0].release_id,9007199254740995n);
 assert.throws(()=>pause(db,'owner/repo'),/in flight/);
});

test('pause blocks scans and delivery claims while retaining jobs',async ()=>{
 const db=configured();enqueue(db,'owner/repo','123',fixture([release(1),release(2)]));pause(db,'owner/repo');
 assert.throws(()=>enqueue(db,'owner/repo','123',fixture([release(3)])),/paused/);
 assert.match(await deliver(db,'owner/repo',()=>{throw Error('must not send');}),/paused/);
 assert.deepEqual(query(db,'SELECT release_id,state FROM announcements').map(x=>[x.release_id,x.state]),[[2n,'queued']]);
 assert.equal(get(db,'owner/repo').enabled,false);
});

test('pause during scan rejects enqueue and successful pause prevents claims',async ()=>{
 const db=configured();let once=false;const data=fixture([release(2)]);
 Object.defineProperty(data,'pages',{get(){if(!once){once=true;pause(db,'owner/repo');}return [{releases:[release(2)],next:null}];}});
 assert.throws(()=>enqueue(db,'owner/repo','123',data),/state changed/);
 assert.equal(query(db,'SELECT * FROM announcements').length,0);
});

test('skip resumes only after complete scan without rendering ignored content',async ()=>{
 const db=configured();pause(db,'owner/repo');
 assert.throws(()=>resume(db,'owner/repo',()=>fixture([],{public:false})),/public/);
 assert.equal(get(db,'owner/repo').enabled,false);
 const bad=release(2,undefined,{body:'bad\ud800',html_url:'https://invalid.example/'});
 assert.equal(resume(db,'owner/repo',()=>fixture([bad])),0);
 assert.equal(get(db,'owner/repo').enabled,true);assert.equal(query(db,'SELECT * FROM announcements').length,0);
 assert.equal(query(db,'SELECT release_id FROM seen_releases').length,2);
});

test('catch-up window, duplicate IDs and burst confirmation preserve pending work',async ()=>{
 const db=configured();enqueue(db,'owner/repo','123',fixture([release(2)]));pause(db,'owner/repo');
 const recent=Array.from({length:5},(_,i)=>release(i+3));const old=release(9,'2026-11-20T00:00:00Z',{html_url:'bad',body:'bad\ud800'});
 const scan=()=>fixture([...recent,{...recent[0]},old]);
 assert.throws(()=>resume(db,'owner/repo',scan,{catchUp:true,now}),/6 queued/);
 assert.equal(get(db,'owner/repo').enabled,false);assert.equal(query(db,'SELECT * FROM announcements').length,1);
 assert.equal(resume(db,'owner/repo',scan,{catchUp:true,confirmBurst:true,now}),5);
 const jobs=query(db,'SELECT release_id,state FROM announcements ORDER BY published,release_id');assert.deepEqual(jobs.map(x=>x.release_id),[2n,3n,4n,5n,6n,7n]);
 assert.ok(query(db,'SELECT release_id FROM seen_releases').some(x=>x.release_id===9n));
});

test('conflicting duplicate and database errors roll back resume',async ()=>{
 const db=configured();pause(db,'owner/repo');const first=release(2);
 assert.throws(()=>resume(db,'owner/repo',()=>fixture([first,{...first,body:'different'}]),{catchUp:true,now}),/Conflicting duplicate/);
 const sql=new DatabaseSync(db);sql.exec("CREATE TRIGGER reject_seen BEFORE INSERT ON seen_releases BEGIN SELECT RAISE(ABORT,'fail'); END");sql.close();
 assert.throws(()=>resume(db,'owner/repo',()=>fixture([first])));
 assert.equal(get(db,'owner/repo').enabled,false);assert.equal(query(db,'SELECT * FROM announcements').length,0);
});

test('pause rejects an in-flight claim and subprocess reads persisted settings',async ()=>{
 const db=configured();enqueue(db,'owner/repo','123',fixture([release(2)]));
 let checked=false;assert.equal(await deliver(db,'owner/repo',()=>{assert.throws(()=>pause(db,'owner/repo'),/in flight/);checked=true;return {state:'sent',messageId:'789'};}),'complete');assert.equal(checked,true);
 pause(db,'owner/repo');const code=`import {get} from './dist/config.js'; console.log(JSON.stringify(get(process.argv[1],'owner/repo')));`;
 const result=spawnSync(process.execPath,['--input-type=module','-e',code,db],{encoding:'utf8'});assert.equal(result.status,0);assert.equal(JSON.parse(result.stdout).enabled,false);
});

test('legacy queued work can migrate on direct delivery without prior configuration read',async ()=>{
 const db=temp();execFileSync('python',['-c',`import sqlite3,sys
from unittest.mock import patch
from mcpatchrunner import baseline,announce
p=sys.argv[1]
with patch.object(baseline,'fetch_releases',return_value=(123,[])): baseline.create_baseline('owner/repo',p)
with sqlite3.connect(p) as d:
 announce.schema(d)
 d.execute('INSERT INTO destinations VALUES (?,?)',('owner/repo','123'))
 d.execute("INSERT INTO announcements(repository,release_id,published,content,channel,state) VALUES ('owner/repo',1,'2026-01-01','test','123','queued')")`,db]);
 assert.equal(await deliver(db,'owner/repo',()=>({state:'sent',messageId:'456'})),'complete');assert.equal(get(db,'owner/repo').enabled,true);
});
test('resume aborts if another worker changes settings during scan',async ()=>{
 const db=configured();pause(db,'owner/repo');
 assert.throws(()=>resume(db,'owner/repo',()=>{const c=new DatabaseSync(db);c.exec('UPDATE source_settings SET version=version+1');c.close();return fixture([release(3)]);}),/state changed/);
 assert.equal(get(db,'owner/repo').enabled,false);assert.equal(query(db,'SELECT * FROM announcements').length,0);
});
