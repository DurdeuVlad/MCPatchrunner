import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { deliver, enqueue, resolve, retryFailed, type Outcome } from './announce.js';
const usage = 'Usage: announce OWNER/REPO --db PATH --fixture PATH --channel ID --outbox PATH [--result success|failed|rate|unknown|crash] [--retry-failed] [--resolve ID --delivered MESSAGE_ID|--retry-uncertain --workers-stopped --confirm-not-delivered]';
try {
  const [repo, ...args] = process.argv.slice(2); const values: Record<string, string> = {}; const flags = new Set<string>();
  for (let i=0;i<args.length;i++) {
    const key=args[i]!;
    if (['--retry-failed','--retry-uncertain','--workers-stopped','--confirm-not-delivered'].includes(key)) flags.add(key);
    else if (['--db','--fixture','--channel','--outbox','--result','--resolve','--delivered'].includes(key) && args[i+1]) values[key]=args[++i]!;
    else throw new Error(usage);
  }
  if (!repo || !values['--db'] || !values['--fixture'] || !values['--channel'] || !values['--outbox']) throw new Error(usage);
  const path=values['--db'], mode=values['--result'] ?? 'success';
  if (!['success','failed','rate','unknown','crash'].includes(mode)) throw new Error(usage);
  const fixture: unknown=JSON.parse(readFileSync(values['--fixture'],'utf8'));
  const added=enqueue(path,repo,values['--channel'],fixture);
  if (values['--resolve']) {
    if (!flags.has('--workers-stopped')) throw new Error('Stop other workers and confirm before resolving');
    if (values['--delivered'] && !flags.has('--retry-uncertain')) resolve(path,repo,values['--resolve'],{delivered:values['--delivered']},true);
    else if (flags.has('--retry-uncertain') && flags.has('--confirm-not-delivered') && !values['--delivered']) resolve(path,repo,values['--resolve'],{retry:true},true);
    else throw new Error('Confirm delivery or explicitly confirm no delivery before retry');
  } else if (flags.has('--retry-uncertain') || values['--delivered'] || flags.has('--workers-stopped') || flags.has('--confirm-not-delivered')) throw new Error(usage);
  if (flags.has('--retry-failed')) retryFailed(path,repo);
  const result=deliver(path,repo,message => {
    if (mode==='crash') throw new Error('Simulated interruption');
    if (mode==='failed') return {state:'failed',reason:'Simulated rejection'};
    if (mode==='rate') return {state:'queued',retryAt:Date.now()/1000+60};
    const outbox=new DatabaseSync(values['--outbox']!);
    try { outbox.exec('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, content TEXT NOT NULL, allowed_mentions TEXT NOT NULL)');
      const result=outbox.prepare('INSERT INTO messages(channel,content,allowed_mentions) VALUES (?,?,?)').run(message.channel,message.content,JSON.stringify(message.allowedMentions));
      return mode==='unknown' ? {state:'ambiguous',reason:'Simulated uncertain outcome'} : {state:'sent',messageId:String(result.lastInsertRowid)} as Outcome;
    } finally { outbox.close(); }
  });
  console.log(`Queued ${added} release(s); ${result}.`); if (result!=='complete') process.exitCode=1;
} catch (e) { console.error(`Mock announcement failed: ${e instanceof Error ? e.message : 'unknown error'}`); process.exitCode=1; }
