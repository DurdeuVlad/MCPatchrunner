import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { add, enqueue, deliver, get, type Filters } from './curseforge.js';
const usage = 'Usage: mock-cf baseline|announce PROJECT --db PATH --fixture PATH --channel ID [--outbox PATH]';
try {
  const [command, project, ...args] = process.argv.slice(2), values: Record<string,string> = {};
  for (let i=0;i<args.length;i++) {
    const key=args[i]!;
    if (!['--db','--fixture','--channel','--outbox'].includes(key) || !args[i+1]) throw new Error(usage);
    values[key]=args[++i]!;
  }
  if (!project || !values['--db'] || !values['--fixture'] || !values['--channel']) throw new Error(usage);
  const data: unknown=JSON.parse(readFileSync(values['--fixture'],'utf8')), path=values['--db'];
  if (command==='baseline') {
    add(path,project,`Project ${project}`,values['--channel'],{types:['release']} as Filters,()=>data);
    console.log('Mock baseline created; no announcements sent.');
  } else if (command==='announce' && values['--outbox']) {
    if (get(path,project).channel !== values['--channel']) throw new Error('Mock project has a different destination');
    const added=enqueue(path,project,()=>data);
    const result=deliver(path,project,message=>{
      const outbox=new DatabaseSync(values['--outbox']!);
      try { outbox.exec('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, content TEXT NOT NULL, allowed_mentions TEXT NOT NULL)');
        const row=outbox.prepare('INSERT INTO messages(channel,content,allowed_mentions) VALUES (?,?,?)').run(message.channel,message.content,JSON.stringify(message.allowedMentions));
        return {state:'sent',messageId:String(row.lastInsertRowid)};
      } finally {outbox.close();}
    });
    console.log(`Queued ${added} mock file(s); ${result}.`); if (result!=='complete') process.exitCode=1;
  } else throw new Error(usage);
} catch (error) { console.error(`Mock CurseForge failed: ${error instanceof Error ? error.message : 'unknown error'}`); process.exitCode=1; }
