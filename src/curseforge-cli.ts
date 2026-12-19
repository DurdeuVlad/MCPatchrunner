import { readFileSync } from 'node:fs';
import { openOutbox } from './outbox.js';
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
    const outbox=openOutbox(values['--outbox']);
    let result: string;
    try { result=await deliver(path,project,outbox.sink); } finally { outbox.close(); }
    console.log(`Queued ${added} mock file(s); ${result}.`); if (result!=='complete') process.exitCode=1;
  } else throw new Error(usage);
} catch (error) { console.error(`Mock CurseForge failed: ${error instanceof Error ? error.message : 'unknown error'}`); process.exitCode=1; }
