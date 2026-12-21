/** One scheduled announcement pass for a GitHub Actions deployment (no server needed).
 *  1. Adds every configured CurseForge source that the state database does not know yet. Adding baselines it:
 *     files that already exist are recorded as seen and never posted.
 *  2. Applies each source's embed look.
 *  3. Runs exactly one worker cycle, which posts new public files through the Discord webhook.
 *  Secrets come from the environment only and are never printed. Exit code 1 means a source or the cycle failed. */
import { readFileSync } from 'node:fs';
import { addSource, listSources } from '../dist/sources.js';
import { setLook } from '../dist/looks.js';
import { webhookChannel } from '../dist/live/discord-rest.js';
import { createLiveProviders, runWorkerOnce } from '../dist/worker-cli.js';
import { redact } from '../dist/health.js';

const env = process.env, db = env.DASHBOARD_DB, configPath = process.argv[2];
if (!db || !configPath || !env.DISCORD_WEBHOOK_URL || !env.CURSEFORGE_API_KEY) {
  console.error('Usage: DASHBOARD_DB, DISCORD_WEBHOOK_URL and CURSEFORGE_API_KEY must be set; pass the sources JSON file as the only argument');
  process.exit(2);
}
const config = JSON.parse(readFileSync(configPath, 'utf8'));
if (!Array.isArray(config.sources)) throw new Error('sources.json must contain a "sources" array');
try {
  const channel = await webhookChannel(env.DISCORD_WEBHOOK_URL, { baseUrl: env.DISCORD_API_BASE });
  const known = new Set(listSources(db).filter(source => source.provider === 'curseforge').map(source => source.projectId));
  let setupFailed = false;
  for (const entry of config.sources) {
    const id = String(entry.projectId);
    // One bad entry (wrong ID, CurseForge hiccup) must not stop the other mods from being announced.
    try {
    if (!known.has(id)) {
      const live = createLiveProviders(db, env, { needChangelog: () => false });
      try {
        const data = await live.providers.curseforge(id);
        addSource(db, { provider: 'curseforge', projectId: id, displayName: entry.name, channel, filters: { types: entry.types ?? ['release'] } }, () => data);
        console.log(`Added ${entry.name} (${id}); existing files baselined, nothing posted.`);
      } finally { live.close(); }
    }
    const look = entry.look ?? {};
    if (known.has(id) || listSources(db).some(source => source.provider === 'curseforge' && source.projectId === id)) {
      if (look.color || look.image || look.thumbnail) setLook(db, 'curseforge', id, { ...(look.color ? { color: look.color } : {}), ...(look.image ? { imageUrl: look.image } : {}), ...(look.thumbnail ? { thumbnailUrl: look.thumbnail } : {}) });
    }
    } catch (error) { setupFailed = true; console.error(`Could not set up ${entry.name} (${id}): ${redact(error instanceof Error ? error.message : 'unknown error')}`); }
  }
  const result = await runWorkerOnce(env, line => console.error(line));
  console.log(`Cycle ${result.ran ? 'finished' : `did not run (${result.reason ?? 'unknown'})`}: ${result.outcomes.length} source(s), ${result.failed.length} failure(s).`);
  if (setupFailed || !result.ran || result.failed.length) process.exitCode = 1;
} catch (error) {
  console.error(`Announcement pass failed: ${redact(error instanceof Error ? error.message : 'unknown error')}`);
  process.exitCode = 1;
}
