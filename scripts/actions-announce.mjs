/** One scheduled announcement pass for a GitHub Actions deployment (no server needed).
 *  1. Looks up which channel each configured Discord webhook posts to.
 *  2. Adds every configured CurseForge source that the state database does not know yet, pointed at its own channel
 *     when a webhook serves that channel, otherwise at the default webhook's channel. Adding baselines it: files that
 *     already exist are recorded as seen and never posted. A source whose channel changed is moved.
 *  3. Applies each source's embed look, then runs exactly one worker cycle, which posts new public files.
 *  3b. When sources.json has an "ai" block, it becomes the AI writing settings (mode, models, house-style instructions). AI writing only runs
 *     when the key variable it names is set and AI_BUDGET_USD and AI_PRICES_JSON allow it; otherwise posts use the plain layout.
 *  4. Once a day, after digest.hourUtc, posts one short digest of the day's posts to the digest channel, pinging only
 *     digest.mentionRole. Posts that already went to the digest channel are not listed again.
 *  Webhook URLs and keys come from the environment only and are never printed. Exit code 1 means something failed. */
import { readFileSync } from 'node:fs';
import { addSource, editSource, listSources } from '../dist/sources.js';
import { setLook } from '../dist/looks.js';
import { setAiSettings } from '../dist/ai-settings.js';
import { postWebhook, webhookInfo } from '../dist/live/discord-rest.js';
import { createLiveProviders, runWorkerOnce } from '../dist/worker-cli.js';
import { digestDue, digestMessage, digestText, lastDigestDay, pendingDigestItems, recordDigest } from '../dist/digest.js';
import { redact } from '../dist/health.js';

const env = process.env, db = env.DASHBOARD_DB, configPath = process.argv[2];
const defaultUrl = env.DISCORD_WEBHOOK_URL?.trim() ?? '';
const urls = [...new Set([...(env.DISCORD_WEBHOOK_URLS ?? '').split(/\s+/), defaultUrl].map(url => url.trim()).filter(Boolean))];
if (!db || !configPath || !urls.length || !env.CURSEFORGE_API_KEY) {
  console.error('Usage: DASHBOARD_DB, CURSEFORGE_API_KEY and DISCORD_WEBHOOK_URL or DISCORD_WEBHOOK_URLS must be set; pass the sources JSON file as the only argument');
  process.exit(2);
}
const config = JSON.parse(readFileSync(configPath, 'utf8'));
if (!Array.isArray(config.sources)) throw new Error('sources.json must contain a "sources" array');
const message = error => redact(error instanceof Error ? error.message : 'unknown error');
try {
  const options = { baseUrl: env.DISCORD_API_BASE };
  const hooks = new Map(); // channel -> url
  let guild, defaultChannel;
  for (const [index, url] of urls.entries()) {
    try {
      const info = await webhookInfo(url, options);
      if (!hooks.has(info.channel)) hooks.set(info.channel, url);
      guild ??= info.guild;
      if (url === defaultUrl || (!defaultUrl && index === 0)) defaultChannel = info.channel;
    } catch (error) { process.exitCode = 1; console.error(`Webhook ${index + 1} could not be read: ${message(error)}`); }
  }
  defaultChannel ??= hooks.keys().next().value;
  if (!defaultChannel) throw new Error('No configured Discord webhook could be read');
  console.log(`${hooks.size} webhook channel(s) ready.`);

  const known = new Map(listSources(db).filter(source => source.provider === 'curseforge').map(source => [source.projectId, source]));
  let setupFailed = false;
  for (const entry of config.sources) {
    const id = String(entry.projectId);
    // One bad entry (wrong ID, CurseForge hiccup) must not stop the other mods from being announced.
    try {
      const wanted = entry.channel && hooks.has(String(entry.channel)) ? String(entry.channel) : defaultChannel;
      if (entry.channel && wanted !== String(entry.channel)) console.log(`${entry.name}: no webhook for its channel yet; posting in the default channel.`);
      const current = known.get(id);
      if (!current) {
        const live = createLiveProviders(db, env, { needChangelog: () => false });
        try {
          const data = await live.providers.curseforge(id);
          addSource(db, { provider: 'curseforge', projectId: id, displayName: entry.name, channel: wanted, filters: { types: entry.types ?? ['release'] } }, () => data);
          console.log(`Added ${entry.name} (${id}); existing files baselined, nothing posted.`);
        } finally { live.close(); }
      } else if (current.channel !== wanted) {
        editSource(db, { provider: 'curseforge', projectId: id }, { channel: wanted });
        console.log(`Moved ${entry.name} to its new channel.`);
      }
      const look = entry.look ?? {};
      if (look.color || look.image || look.thumbnail) setLook(db, 'curseforge', id, { ...(look.color ? { color: look.color } : {}), ...(look.image ? { imageUrl: look.image } : {}), ...(look.thumbnail ? { thumbnailUrl: look.thumbnail } : {}) });
    } catch (error) { setupFailed = true; console.error(`Could not set up ${entry.name} (${id}): ${message(error)}`); }
  }

  if (config.ai) {
    try { setAiSettings(db, config.ai); }
    catch (error) { setupFailed = true; console.error(`AI settings in sources.json are invalid: ${message(error)}`); }
  }

  const workerEnv = { ...env, DISCORD_WEBHOOK_URLS: [...hooks.values()].join(' ') };
  delete workerEnv.DISCORD_WEBHOOK_URL;
  const result = await runWorkerOnce(workerEnv, line => console.error(line));
  console.log(`Cycle ${result.ran ? 'finished' : `did not run (${result.reason ?? 'unknown'})`}: ${result.outcomes.length} source(s), ${result.failed.length} failure(s).`);
  if (setupFailed || !result.ran || result.failed.length) process.exitCode = 1;

  const digest = config.digest;
  if (digest?.channel && hooks.has(String(digest.channel))) {
    const now = new Date(), channel = String(digest.channel);
    const all = pendingDigestItems(db);
    // Posts that already went to the digest channel need no second line there; they still count as digested.
    const listed = all.filter(item => item.channel !== channel);
    if (digestDue(now, Number(digest.hourUtc ?? 17), lastDigestDay(db), listed.length)) {
      const text = digestText(listed, guild, now);
      const id = await postWebhook(hooks.get(channel), digestMessage(text, digest.mentionRole ? String(digest.mentionRole) : undefined), options);
      recordDigest(db, now.toISOString().slice(0, 10), id, all);
      console.log(`Posted the daily digest (${listed.length} post(s)).`);
    }
  } else if (digest?.channel) console.log('Digest skipped: no webhook for the digest channel.');
} catch (error) {
  console.error(`Announcement pass failed: ${message(error)}`);
  process.exitCode = 1;
}
