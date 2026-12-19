import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { add, scan } from '../curseforge.js';
import { createCurseforgeProvider } from './curseforge.js';

try {
  const projects = process.argv.slice(2);
  if (!projects.length) throw new Error('Usage: live-curseforge PROJECT_ID...');
  const dir = mkdtempSync(join(tmpdir(), 'mcpatch-live-cf-')), path = join(dir, 'state.db');
  try {
    const provider = createCurseforgeProvider({ apiKey: process.env.CURSEFORGE_API_KEY });
    for (const project of projects) {
      const scanData = await provider(project), filters = { types: ['release', 'beta', 'alpha'] as const };
      const count = scan(project, scanData, { types: [...filters.types] }).length;
      add(path, project, `Project ${project}`, '123456789012345678', { types: [...filters.types] }, () => scanData);
      console.log(`${project}: ${count} file(s); no announcements sent.`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
} catch (error) { console.error(`Live CurseForge baseline failed: ${error instanceof Error ? error.message : 'unknown error'}`); process.exitCode = 1; }
