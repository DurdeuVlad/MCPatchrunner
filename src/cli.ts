import { readFileSync } from 'node:fs';
import { baseline } from './baseline.js';

function main(args: string[]): void {
  const [repo, ...rest] = args;
  let db = '', fixture = '', prereleases = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--db' && rest[i + 1]) db = rest[++i]!;
    else if (rest[i] === '--fixture' && rest[i + 1]) fixture = rest[++i]!;
    else if (rest[i] === '--include-prereleases') prereleases = true;
    else throw new Error('Usage: baseline OWNER/REPO --db PATH --fixture PATH [--include-prereleases]');
  }
  if (!repo || !db || !fixture) throw new Error('Usage: baseline OWNER/REPO --db PATH --fixture PATH [--include-prereleases]');
  const result = baseline(db, repo, prereleases, () => JSON.parse(readFileSync(fixture, 'utf8')) as unknown);
  console.log(`${result.created ? 'Created' : 'Existing'} baseline: ${result.count} release(s); no announcements sent.`);
}
try { main(process.argv.slice(2)); }
catch (error) { console.error(`Baseline failed: ${error instanceof Error ? error.message : 'unknown error'}`); process.exitCode = 1; }
