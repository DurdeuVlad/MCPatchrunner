import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { importVerifiedList } from './enroll.js';
import { describeSettings, setAiSettings, setProjectOverride } from './ai-settings.js';
import type { SourceRef } from './sources.js';
import { addSource, checkSource, exportSources, getSource, listSources, pauseSource, previewSource, resumeSource, retryFailedSource, sourceStatus, type SourceSpec } from './sources.js';
import { createLiveProviders, createLiveReaders } from './worker-cli.js';
import { setLook, showLook } from './looks.js';

const help = `MCPatchrunner admin CLI (offline fixtures by default; --live contacts public provider APIs, secrets are never printed)

Usage: admin COMMAND --db PATH [options]
  list                         Show configured sources.
  export                       Print canonical configuration as JSON.
  status                       Show enabled state and delivery counts per source.
  add     --provider P --id ID --name NAME --channel ID (--fixture FILE | --live)
          [--include-prereleases] (github) | [--types release,beta,alpha] [--loader L] [--game-version V] (curseforge)
          Baselines existing releases/files first; nothing old is announced. Use --live instead of --fixture to read the public provider API.
  pause   --provider P --id ID    Stop posting; checkpoints are kept.
  resume  --provider P --id ID (--fixture FILE | --live) [--catch-up [--confirm-burst]]
          Default SKIPS releases missed while paused (they are baselined, never posted). --live reads the public provider API.
          --catch-up explicitly queues recent (7 day) missed releases; more than 5 queued needs --confirm-burst.
  check   --provider P --id ID (--fixture FILE | --live) [--include-prereleases]  Validate input without writing state.
  preview --provider P --id ID (--fixture FILE | --live)  Print the newest eligible announcement without writing state.
  import  --list FILE --channel ID --fixtures DIR [--dry-run]
          Enrolls only entries with verified ownership, license and evidence; opted-out (enroll: false) entries are skipped; each source is baselined first.
          Fixture files: github_<owner>__<repo>.json, curseforge_<projectId>.json.
  ai-show / ai-set [--mode basic|ai] [--luna-model M --luna-env NAME] [--terra-model M --terra-env NAME] [--instructions TEXT]
          Default is basic. --*-env names the environment variable that holds the key; keys are never stored or printed.
          Hosted AI receives selected release evidence and your instructions.
  ai-override --provider P --id ID [--mode M] [--instructions TEXT] | --clear   Per-project override.
  look    --provider P --id ID [--color #RRGGBB] [--image URL] [--thumbnail URL] | --clear | (no options: show)
          Embed presentation used when the worker runs with DISCORD_MESSAGE_FORMAT=embed: accent color, banner image, small logo.
          Image URLs must be https; Discord fetches them, so use a public link (for example raw.githubusercontent.com).
  retry-failed --provider P --id ID
          Requeues definitively failed jobs only. Ambiguous sends are NOT retried; they are reported for manual review.
P is github (ID is OWNER/REPO) or curseforge (ID is the numeric project ID).
Exit codes: 0 success, 1 failure, 2 usage error.
Example: admin add --db state.db --provider github --id owner/repo --name Repo --channel 123 --fixture fixtures/github.json`;

class Usage extends Error {}
const valued = ['--mode', '--luna-model', '--luna-env', '--terra-model', '--terra-env', '--instructions', '--list', '--fixtures', '--db', '--provider', '--id', '--name', '--channel', '--fixture', '--types', '--loader', '--game-version', '--color', '--image', '--thumbnail'];
const flags = ['--include-prereleases', '--catch-up', '--confirm-burst', '--dry-run', '--clear', '--live'];
function parse(args: string[]): { values: Record<string, string>; on: Set<string> } {
  const values: Record<string, string> = {}, on = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (flags.includes(key)) on.add(key);
    else if (valued.includes(key) && args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) { if (key in values) throw new Usage(`Duplicate ${key}`); values[key] = args[++i]!; }
    else throw new Usage(`Unknown or incomplete option: ${key}`);
  }
  return { values, on };
}
const need = (values: Record<string, string>, ...keys: string[]) => { for (const k of keys) if (!values[k]) throw new Usage(`Missing ${k}`); };
function ref(values: Record<string, string>): SourceRef {
  need(values, '--provider', '--id');
  if (values['--provider'] === 'github') return { provider: 'github', source: values['--id']! };
  if (values['--provider'] === 'curseforge') return { provider: 'curseforge', projectId: values['--id']! };
  throw new Usage('--provider must be github or curseforge');
}
const fixture = (values: Record<string, string>) => { need(values, '--fixture'); const file = values['--fixture']!; return () => JSON.parse(readFileSync(file, 'utf8')) as unknown; };
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function run(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === 'help' || rest.includes('--help')) { console.log(help); return; }
  const { values, on } = parse(rest);
  need(values, '--db');
  const db = values['--db']!;
  const only = (...allowed: string[]) => { for (const f of on) if (!allowed.includes(f)) throw new Usage(`${f} does not apply to ${command}`); };
  const readInput = async (r: SourceRef, changelogs = false): Promise<() => unknown> => {
    if (!on.has('--live')) return fixture(values);
    if (values['--fixture']) throw new Usage('--live cannot be combined with --fixture');
    if (command === 'check' || command === 'preview') {
      const readers = createLiveReaders(process.env, command === 'preview' ? () => true : () => false);
      const data = await (r.provider === 'github' ? readers.github(r.source) : readers.curseforge(r.projectId));
      return () => data;
    }
    const live = createLiveProviders(db, process.env, changelogs ? {} : { needChangelog: () => false });
    try { const data = await (r.provider === 'github' ? live.providers.github(r.source) : live.providers.curseforge(r.projectId)); return () => data; }
    finally { live.close(); }
  };
  switch (command) {
    case 'list': only(); print(listSources(db)); break;
    case 'export': only(); print(exportSources(db)); break;
    case 'status': only(); print(sourceStatus(db)); break;
    case 'add': {
      only('--include-prereleases', '--live'); need(values, '--name', '--channel');
      const r = ref(values), base = { displayName: values['--name']!, channel: values['--channel']! };
      const spec = r.provider === 'github'
        ? { provider: 'github', source: r.source, ...base, filters: { includePrereleases: on.has('--include-prereleases') } }
        : { provider: 'curseforge', projectId: r.projectId, ...base, filters: { types: (values['--types'] ?? 'release').split(','), ...(values['--loader'] ? { loader: values['--loader'] } : {}), ...(values['--game-version'] ? { gameVersion: values['--game-version'] } : {}) } };
      if (r.provider === 'github' && (values['--types'] || values['--loader'] || values['--game-version'])) throw new Usage('--types, --loader and --game-version apply to curseforge only');
      if (r.provider === 'curseforge' && on.has('--include-prereleases')) throw new Usage('--include-prereleases applies to github only');
      addSource(db, spec as SourceSpec, await readInput(r));
      console.log('Source added and baselined; no announcements sent.'); break;
    }
    case 'pause': only(); pauseSource(db, ref(values)); console.log('Source paused; checkpoints kept.'); break;
    case 'resume': {
      only('--catch-up', '--confirm-burst', '--live');
      if (on.has('--confirm-burst') && !on.has('--catch-up')) throw new Usage('--confirm-burst requires --catch-up');
      const r = ref(values), queued = resumeSource(db, r, await readInput(r, on.has('--catch-up')), { catchUp: on.has('--catch-up'), confirmBurst: on.has('--confirm-burst') });
      console.log(on.has('--catch-up') ? `Source resumed; ${queued} missed announcement(s) queued.` : 'Source resumed; missed releases were skipped, not posted.'); break;
    }
    case 'preview': {
      only('--live');
      const r = ref(values);
      console.log(previewSource(db, r, await readInput(r))); break;
    }
    case 'check': {
      only('--include-prereleases', '--live');
      const r = ref(values), current = (() => { try { return getSource(db, r); } catch { return undefined; } })();
      const filters = current?.filters ?? (r.provider === 'github' ? { includePrereleases: on.has('--include-prereleases') } : undefined);
      console.log(`${on.has('--live') ? 'Live provider' : 'Offline fixture'} check passed: ${checkSource(r, await readInput(r), filters)} eligible item(s); ${on.has('--live') ? 'nothing was written' : 'no provider contacted'}.`); break;
    }
    case 'import': {
      only('--dry-run'); need(values, '--list', '--channel', '--fixtures');
      const dir = values['--fixtures']!;
      const results = importVerifiedList(db, JSON.parse(readFileSync(values['--list']!, 'utf8')) as unknown, { channel: values['--channel']!, dryRun: on.has('--dry-run'), readFixture: ref => {
        const id = ref.provider === 'github' ? ref.source.toLowerCase().replace('/', '__') : ref.projectId;
        if (!/^[a-z0-9._-]+$/.test(id) || id.startsWith('.')) throw new Error('Unsafe project identifier for a fixture file');
        return JSON.parse(readFileSync(join(dir, `${ref.provider}_${id}.json`), 'utf8')) as unknown;
      } });
      for (const r of results) console.log(`${r.status}: ${r.name}${r.reasons.length ? ` (${r.reasons.join('; ')})` : ''}`);
      if (results.some(r => r.status === 'failed' || r.status === 'rejected')) process.exitCode = 1;
      break;
    }
    case 'ai-show': only(); print(describeSettings(db)); break;
    case 'ai-set': {
      only(); const patch: Record<string, unknown> = {};
      if (values['--mode']) patch.mode = values['--mode'];
      for (const name of ['luna', 'terra']) { const model = values[`--${name}-model`], env = values[`--${name}-env`]; if (model || env) { if (!model || !env) throw new Usage(`--${name}-model and --${name}-env go together`); patch[name] = { model, credentialEnv: env }; } }
      if (values['--instructions'] !== undefined) patch.instructions = values['--instructions'];
      if (!Object.keys(patch).length) throw new Usage('Nothing to change'); setAiSettings(db, patch); print(describeSettings(db)); break;
    }
    case 'ai-override': {
      only('--clear'); const r = ref(values);
      if (on.has('--clear')) { if (values['--mode'] || values['--instructions'] !== undefined) throw new Usage('--clear cannot be combined with changes'); setProjectOverride(db, r, null); console.log('Override cleared.'); break; }
      setProjectOverride(db, r, { ...(values['--mode'] ? { mode: values['--mode'] } : {}), ...(values['--instructions'] !== undefined ? { instructions: values['--instructions'] } : {}) }); console.log('Override saved.'); break;
    }
    case 'look': {
      only('--clear'); const r = ref(values), provider = r.provider, owner = r.provider === 'github' ? r.source : r.projectId;
      const input = { ...(values['--color'] ? { color: values['--color'] } : {}), ...(values['--image'] ? { imageUrl: values['--image'] } : {}), ...(values['--thumbnail'] ? { thumbnailUrl: values['--thumbnail'] } : {}) };
      if (on.has('--clear')) { if (Object.keys(input).length) throw new Usage('--clear cannot be combined with changes'); setLook(db, provider, owner, null); console.log('Look cleared.'); break; }
      print(Object.keys(input).length ? setLook(db, provider, owner, input) : showLook(db, provider, owner)); break;
    }
    case 'retry-failed': {
      only(); const ambiguous = retryFailedSource(db, ref(values));
      console.log(`Failed jobs requeued.${ambiguous ? ` ${ambiguous} ambiguous send(s) were NOT retried and need manual review.` : ''}`); break;
    }
    default: throw new Usage(`Unknown command: ${command}`);
  }
}
try { await run(process.argv.slice(2)); }
catch (error) {
  console.error(`${error instanceof Usage ? 'Usage error' : 'Failed'}: ${error instanceof Error ? error.message : 'unknown error'}${error instanceof Usage ? '\nRun "admin --help".' : ''}`);
  process.exitCode = error instanceof Usage ? 2 : 1;
}
