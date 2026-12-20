import { commandDefinition, handleInteraction, type Deps, type Interaction, type Response as CommandResponse } from '../commands.js';
import { redact } from '../health.js';

type UnknownRecord = Record<string, unknown>;
type Environment = Record<string, string | undefined>;
export type InteractionBridgeOptions = {
  token: string;
  applicationId: string;
  guildId: string;
  adminUserIds: string[];
  dbPath: string;
  deps: Deps;
  fetch?: typeof fetch;
  baseUrl?: string;
  log?: (line: string) => void;
};

const snowflakePattern = /^[1-9][0-9]{0,19}$/;
const maxSeenInteractions = 1000, requestTimeoutMs = 15000;
const genericFailure = 'The command failed; check the server logs. Nothing further was changed.';

function object(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as UnknownRecord : null;
}
function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? 'unknown error');
}
function normalizeBase(value: string | undefined): string {
  let base: URL;
  try { base = new URL(value ?? 'https://discord.com/api/v10'); }
  catch { throw new Error('Invalid Discord base URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('Invalid Discord base URL');
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
}
function validSnowflake(value: unknown): value is string {
  return typeof value === 'string' && snowflakePattern.test(value);
}

/** Bridge gateway INTERACTION_CREATE dispatches to the transport-agnostic command router using defer-then-edit responses. */
export function createInteractionBridge(options: InteractionBridgeOptions): {
  onDispatch(event: string, data: unknown): Promise<void>;
  registerCommands(): Promise<void>;
} {
  const token = options.token, fetcher = options.fetch ?? fetch, base = normalizeBase(options.baseUrl);
  if (typeof token !== 'string' || !token || /\s/.test(token) || /[\x00-\x1f\x7f]/.test(token)) throw new Error('Invalid Discord bot token');
  if (!validSnowflake(options.applicationId)) throw new Error('Invalid Discord application ID');
  if (!validSnowflake(options.guildId)) throw new Error('Invalid Discord guild ID');
  const adminUserIds = [...new Set(options.adminUserIds)];
  if (!adminUserIds.length || adminUserIds.some(id => !validSnowflake(id))) throw new Error('Invalid Discord administrator user allow-list');
  const seen = new Map<string, true>();

  function scrub(text: string, interactionToken?: string): string {
    let clean = text.split(`Bot ${token}`).join('[redacted]').split(token).join('[redacted]');
    if (interactionToken) clean = clean.split(interactionToken).join('[redacted]').split(encodeURIComponent(interactionToken)).join('[redacted]');
    return redact(clean).slice(0, 240);
  }
  function log(line: string, interactionToken?: string): void {
    options.log?.(scrub(line, interactionToken));
  }
  async function request(method: 'POST' | 'PATCH' | 'PUT', path: string, body: unknown, interactionToken?: string): Promise<void> {
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, {
        method,
        headers: { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (https://github.com/DurdeuVlad/MCPatchrunner, 0.1.0)', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal
      });
    } catch (error) {
      throw new Error(scrub(`Discord interaction request failed: ${detail(error)}`, interactionToken));
    } finally { clearTimeout(timeout); }
    if (!response.ok) {
      let detailText = '';
      try {
        const data = object(await response.json());
        detailText = typeof data?.message === 'string' ? `: ${data.message}` : '';
      } catch { detailText = ''; }
      throw new Error(scrub(`Discord interaction request failed with status ${response.status}${detailText}`, interactionToken));
    }
  }
  function markSeen(id: string): boolean {
    if (seen.has(id)) return false;
    seen.delete(id);
    seen.set(id, true);
    if (seen.size > maxSeenInteractions) seen.delete(seen.keys().next().value as string);
    return true;
  }
  async function patchOriginal(interactionToken: string, content: string): Promise<void> {
    const bounded = content.length > 2000 ? `${content.slice(0, 1999)}…` : content;
    await request('PATCH', `/webhooks/${options.applicationId}/${encodeURIComponent(interactionToken)}/messages/@original`, { content: bounded, allowed_mentions: { parse: [] } }, interactionToken);
  }
  async function defer(id: string, interactionToken: string): Promise<boolean> {
    try {
      await request('POST', `/interactions/${id}/${encodeURIComponent(interactionToken)}/callback`, { type: 5, data: { flags: 64 } }, interactionToken);
      return true;
    } catch (error) {
      log(`Discord deferred interaction response failed: ${detail(error)}`, interactionToken);
      return false;
    }
  }
  async function patchReported(interactionToken: string, content: string): Promise<void> {
    try { await patchOriginal(interactionToken, content); }
    catch (error) { log(`Discord interaction follow-up failed: ${detail(error)}`, interactionToken); }
  }

  return {
    async registerCommands() {
      await request('PUT', `/applications/${options.applicationId}/guilds/${options.guildId}/commands`, [commandDefinition]);
    },
    async onDispatch(event: string, data: unknown) {
      if (event !== 'INTERACTION_CREATE') return;
      const interaction = object(data) as Interaction & UnknownRecord | null;
      const id = interaction?.id, interactionToken = interaction?.token;
      if (!interaction || interaction.type !== 2 || !validSnowflake(id) || typeof interactionToken !== 'string' || !interactionToken) return;
      if (interaction.guild_id !== options.guildId) return;
      if (!markSeen(id)) return;
      const userId = interaction.member?.user?.id;
      const allowed = typeof userId === 'string' && adminUserIds.includes(userId);
      if (!(await defer(id, interactionToken))) return;
      if (!allowed) {
        await patchReported(interactionToken, 'Not authorized');
        return;
      }
      let response: CommandResponse;
      try {
        response = await handleInteraction(options.dbPath, interaction, { ...options.deps, allowedUserIds: adminUserIds });
      } catch (error) {
        log(`Discord interaction handler failed: ${detail(error)}`, interactionToken);
        await patchReported(interactionToken, genericFailure);
        return;
      }
      await patchReported(interactionToken, response.data.content);
    }
  };
}

/** Parse the comma-separated Discord administrator user allow-list. */
export function adminUserIdsFromEnv(env: Environment): string[] {
  return [...new Set((env.DISCORD_ADMIN_USER_ID ?? '').split(',').map(value => value.trim()).filter(Boolean))];
}
