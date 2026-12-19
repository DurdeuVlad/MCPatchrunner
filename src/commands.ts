/** Transport-agnostic router for Discord application-command interactions (documented payload shape). No network, token or gateway code lives here;
 *  every response is ephemeral with mentions disabled, and every command is authorized server-side from the interaction's own permission data. */
import { BaselineError } from './baseline.js';
import type { Outcome } from './announce.js';
import { healthCheck, openAlerts } from './health.js';
import { addSource, pauseSource, previewSource, resumeSource, sourceStatus, type SourceRef, type SourceSpec } from './sources.js';

const ADMINISTRATOR = 8n, EPHEMERAL = 64;
export type Option = { name: string; type: number; value?: string | number | boolean; options?: Option[] };
export type Interaction = { type: number; guild_id?: string; channel_id?: string; member?: { permissions?: string; user?: { id?: string } }; data?: { name?: string; options?: Option[] } };
export type Response = { type: 4; data: { content: string; flags: 64; allowed_mentions: { parse: [] } } };
export type TestMessage = { channel: string; content: string; allowedMentions: { parse: [] } };
export type Deps = { readFixture: (ref: SourceRef) => unknown; readSource?: (ref: SourceRef) => Promise<unknown>; allowedUserIds?: string[]; testChannels?: string[]; sendTest?: (message: TestMessage) => Outcome | Promise<Outcome> };
export const TEST_LABEL = '**[TEST ANNOUNCEMENT — not a real release]**\n';
type Args = Record<string, string | number | boolean>;

const SUB_COMMAND = 1, STRING = 3, BOOLEAN = 5;
const provider = { name: 'provider', description: 'github or curseforge', type: STRING, required: true, choices: [{ name: 'github', value: 'github' }, { name: 'curseforge', value: 'curseforge' }] };
const id = { name: 'id', description: 'GitHub OWNER/REPO or numeric CurseForge project ID', type: STRING, required: true };
/** Registration payload for the single `/patchrunner` command. Credentials are deliberately not an option anywhere. */
export const commandDefinition = {
  name: 'patchrunner', description: 'Manage MCPatchrunner sources (administrators only)', type: 1, default_member_permissions: String(ADMINISTRATOR), dm_permission: false,
  options: [
    { name: 'help', description: 'Show usage', type: SUB_COMMAND },
    { name: 'list', description: 'List configured sources', type: SUB_COMMAND },
    { name: 'status', description: 'Show delivery status', type: SUB_COMMAND },
    { name: 'diagnostics', description: 'Show items needing attention', type: SUB_COMMAND },
    { name: 'add', description: 'Add a source and baseline existing releases', type: SUB_COMMAND, options: [provider, id,
      { name: 'name', description: 'Display name', type: STRING, required: true }, { name: 'channel', description: 'Destination channel ID', type: STRING, required: true },
      { name: 'include_prereleases', description: 'GitHub only', type: BOOLEAN }, { name: 'types', description: 'CurseForge only: release,beta,alpha', type: STRING },
      { name: 'loader', description: 'CurseForge only', type: STRING }, { name: 'game_version', description: 'CurseForge only', type: STRING }] },
    { name: 'pause', description: 'Pause a source', type: SUB_COMMAND, options: [provider, id] },
    { name: 'preview', description: 'Privately preview the latest release; changes nothing', type: SUB_COMMAND, options: [provider, id] },
    { name: 'test', description: 'Send a labeled test post to an explicitly authorized channel', type: SUB_COMMAND, options: [provider, id, { name: 'channel', description: 'Authorized test channel ID', type: STRING, required: true }] },
    { name: 'resume', description: 'Resume a source; missed releases are skipped unless catch_up is set', type: SUB_COMMAND, options: [provider, id,
      { name: 'catch_up', description: 'Queue recent missed releases', type: BOOLEAN }, { name: 'confirm_burst', description: 'Allow more than 5 queued posts', type: BOOLEAN }] }
  ]
};

const reply = (content: string): Response => ({ type: 4, data: { content: content.length > 1900 ? `${content.slice(0, 1890)}\n…(truncated)` : content, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
const help = 'Commands: help, list, status, diagnostics, add, pause, resume, preview, test (labeled; only to configured test channels). Administrators only; replies are private. Never send tokens or API keys to the bot; credentials are deployment configuration. Resume skips releases missed while paused unless catch_up is set; bursts of more than 5 need confirm_burst.';
function authorized(i: Interaction, deps: Deps): boolean {
  if (!i.guild_id || !i.member) return false;
  const user = i.member.user?.id;
  if (deps.allowedUserIds && !(user && deps.allowedUserIds.includes(user))) return false;
  const permissions = i.member.permissions;
  return typeof permissions === 'string' && /^[0-9]{1,20}$/.test(permissions) && (BigInt(permissions) & ADMINISTRATOR) === ADMINISTRATOR;
}
function args(sub: Option, allowed: string[]): Args {
  const out: Args = {};
  for (const o of sub.options ?? []) {
    if (!allowed.includes(o.name)) throw new BaselineError(`Unknown option: ${o.name.slice(0, 40)}`);
    if (o.value === undefined || o.options) throw new BaselineError(`Option ${o.name} needs a value`);
    out[o.name] = o.value;
  }
  return out;
}
const str = (a: Args, k: string): string => { if (typeof a[k] !== 'string') throw new BaselineError(`Option ${k} must be text`); return a[k]; };
const flag = (a: Args, k: string): boolean => { if (a[k] !== undefined && typeof a[k] !== 'boolean') throw new BaselineError(`Option ${k} must be true or false`); return a[k] === true; };
function refOf(a: Args): SourceRef {
  const p = str(a, 'provider'), value = str(a, 'id');
  if (p === 'github') return { provider: 'github', source: value };
  if (p === 'curseforge') return { provider: 'curseforge', projectId: value };
  throw new BaselineError('provider must be github or curseforge');
}
const label = (s: { provider: string; displayName: string; enabled: boolean }) => `${s.provider}: ${s.displayName} (${s.enabled ? 'enabled' : 'paused'})`;

function specOf(a: Args, ref: SourceRef): SourceSpec {
  const base = { displayName: str(a, 'name'), channel: str(a, 'channel') };
  if (ref.provider === 'github') {
    if (a.types !== undefined || a.loader !== undefined || a.game_version !== undefined) throw new BaselineError('types, loader and game_version apply to curseforge only');
    return { provider: 'github', source: ref.source, ...base, filters: { includePrereleases: flag(a, 'include_prereleases') } };
  }
  if (a.include_prereleases !== undefined) throw new BaselineError('include_prereleases applies to github only');
  const types = (a.types === undefined ? 'release' : str(a, 'types')).split(',') as ('release' | 'beta' | 'alpha')[];
  return { provider: 'curseforge', projectId: ref.projectId, ...base, filters: { types, ...(a.loader === undefined ? {} : { loader: str(a, 'loader') }), ...(a.game_version === undefined ? {} : { gameVersion: str(a, 'game_version') }) } };
}

async function readerFor(deps: Deps, ref: SourceRef): Promise<() => unknown> {
  if (deps.readSource) { const data = await deps.readSource(ref); return () => data; }
  return () => deps.readFixture(ref);
}

export async function handleInteraction(path: string, interaction: Interaction, deps: Deps): Promise<Response> {
  if (interaction.type !== 2 || interaction.data?.name !== 'patchrunner') return reply('Unsupported interaction.');
  const sub = interaction.data.options?.[0];
  if (!sub || sub.type !== SUB_COMMAND || (interaction.data.options?.length ?? 0) !== 1) return reply(`Choose a subcommand. ${help}`);
  if (sub.name === 'help') return reply(help);
  if (!authorized(interaction, deps)) return reply('You must be a server administrator to use this command here. Nothing was changed.');
  try {
    switch (sub.name) {
      case 'list': { const all = sourceStatus(path); return reply(all.length ? all.slice(0, 20).map(label).join('\n') : 'No sources configured.'); }
      case 'status': { const all = sourceStatus(path); return reply(all.length ? all.slice(0, 20).map(s => `${label(s)} — queued ${s.announcements.queued}, sent ${s.announcements.sent}, failed ${s.announcements.failed}, ambiguous ${s.announcements.ambiguous}`).join('\n') : 'No sources configured.'); }
      case 'diagnostics': {
        const lines = sourceStatus(path).filter(s => s.announcements.failed || s.announcements.ambiguous || s.announcements.inflight || !s.enabled)
          .map(s => `${label(s)} — failed ${s.announcements.failed}, ambiguous ${s.announcements.ambiguous} (needs manual review), in flight ${s.announcements.inflight}`);
        const health = healthCheck(path);
        if (!health.ok) lines.unshift(`Database problem: ${health.reason}. Sending is halted until it recovers.`);
        for (const alert of openAlerts(path).slice(0, 10)) lines.push(`Open ${alert.kind} alert for ${alert.sourceKey}: ${alert.failures} failure(s) — ${alert.message}`);
        return reply(lines.length ? lines.slice(0, 20).join('\n') : 'No issues found.');
      }
      case 'add': {
        const a = args(sub, ['provider', 'id', 'name', 'channel', 'include_prereleases', 'types', 'loader', 'game_version']), ref = refOf(a);
        addSource(path, specOf(a, ref), await readerFor(deps, ref));
        return reply('Source added and baselined; no announcements were sent.');
      }
      case 'preview': { const ref = refOf(args(sub, ['provider', 'id'])); return reply(`Preview only; nothing was posted or recorded.
${previewSource(path, ref, await readerFor(deps, ref))}`); }
      case 'test': {
        const a = args(sub, ['provider', 'id', 'channel']), ref = refOf(a), channel = str(a, 'channel');
        if (!deps.sendTest || !deps.testChannels?.includes(channel)) throw new BaselineError('That channel is not an authorized test channel; nothing was sent');
        const body = previewSource(path, ref, await readerFor(deps, ref)), room = 2000 - TEST_LABEL.length;
        const outcome = await deps.sendTest({ channel, content: TEST_LABEL + (body.length > room ? `${body.slice(0, room - 1)}…` : body), allowedMentions: { parse: [] } });
        if (outcome.state === 'sent') return reply('Labeled test post sent. No release was marked delivered.');
        return reply(outcome.state === 'ambiguous' ? 'Test post outcome is unknown; check the channel. It was not retried and no release state changed.' : 'Test post was not delivered; no release state changed.');
      }
      case 'pause': pauseSource(path, refOf(args(sub, ['provider', 'id']))); return reply('Source paused; checkpoints kept.');
      case 'resume': {
        const a = args(sub, ['provider', 'id', 'catch_up', 'confirm_burst']), ref = refOf(a), catchUp = flag(a, 'catch_up'), confirmBurst = flag(a, 'confirm_burst');
        if (confirmBurst && !catchUp) throw new BaselineError('confirm_burst requires catch_up');
        const queued = resumeSource(path, ref, await readerFor(deps, ref), { catchUp, confirmBurst });
        return reply(catchUp ? `Source resumed; ${queued} missed announcement(s) queued.` : 'Source resumed; missed releases were skipped, not posted.');
      }
      default: return reply(`Unknown subcommand. ${help}`);
    }
  } catch (error) {
    return reply(error instanceof BaselineError ? `Could not complete that: ${error.message}.` : 'The command failed; check the server logs. Nothing further was changed.');
  }
}
