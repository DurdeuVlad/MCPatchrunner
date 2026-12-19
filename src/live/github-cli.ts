import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseline } from '../baseline.js';
import { createGithubProvider, createSqliteEtagStore } from './github.js';

const usage = 'Usage: live-github OWNER/REPO';
try {
  const [repo, ...rest] = process.argv.slice(2);
  if (!repo || rest.length) throw new Error(usage);
  const dir = mkdtempSync(join(tmpdir(), 'mcpatch-live-github-')), path = join(dir, 'state.db');
  let store: ReturnType<typeof createSqliteEtagStore> | undefined;
  try {
    store = createSqliteEtagStore(path);
    const provider = createGithubProvider({ token: process.env.GITHUB_TOKEN, etagStore: store });
    const scan = await provider(repo);
    const result = baseline(path, repo, false, () => scan);
    console.log(`${result.created ? 'Created' : 'Existing'} baseline: ${result.count} release(s); no announcements sent.`);
  } finally { store?.close(); rmSync(dir, { recursive: true, force: true }); }
} catch (error) { console.error(`Live GitHub baseline failed: ${error instanceof Error ? error.message : 'unknown error'}`); process.exitCode = 1; }
