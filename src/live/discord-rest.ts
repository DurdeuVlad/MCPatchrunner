import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { transaction, type Message, type Outcome, type Sink } from '../announce.js';
import { ProviderError, redact } from '../health.js';
import { embedPayload } from '../discord-embed.js';

export type DiscordOptions = {
  token: string; fetch?: typeof fetch; timeoutMs?: number; baseUrl?: string;
  allowedChannels?: string[]; allowAnyChannel?: boolean; outboxId?: string;
  sleep?: (seconds: number) => Promise<void>;
  /** 'text' (default) posts the stored text as-is; 'embed' lays the same text out as an embed with link buttons. */
  format?: 'text' | 'embed';
};
type UnknownRecord = Record<string, unknown>;
const snowflakePattern = /^[1-9][0-9]{0,19}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const maxRetrySeconds = 86400, defaultRetrySeconds = 60, maxReasonLength = 180;

function object(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as UnknownRecord : null;
}
function validSnowflake(value: unknown): value is string {
  return typeof value === 'string' && snowflakePattern.test(value);
}
function scrub(text: string, token: string): string {
  return redact(text.split(`Bot ${token}`).join('[redacted]').split(token).join('[redacted]')).slice(0, maxReasonLength);
}
function errorDetail(error: unknown): string {
  const parts: string[] = [], seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (!parts.includes(current.message)) parts.push(current.message);
  }
  return parts.join(' ') || 'unknown error';
}
function invalid(message: Message, allowed: Set<string>, allowAny: boolean): Outcome | null {
  if (!validSnowflake(message.channel)) return { state: 'failed', reason: 'Invalid Discord channel ID' };
  if (typeof message.content !== 'string' || message.content.length < 1 || message.content.length > 2000) return { state: 'failed', reason: 'Discord content must be 1 to 2000 characters' };
  if (!Array.isArray(message.allowedMentions?.parse) || message.allowedMentions.parse.length !== 0) return { state: 'failed', reason: 'Discord mentions must remain disabled' };
  if (!allowAny && !allowed.has(message.channel)) return { state: 'failed', reason: 'Discord channel is not allow-listed' };
  return null;
}
function retryDelay(body: unknown, headers: Headers): number {
  const data = object(body), jsonValue = data?.retry_after;
  let value = typeof jsonValue === 'number' && Number.isFinite(jsonValue) && jsonValue >= 0 ? jsonValue : undefined;
  if (value === undefined) {
    const header = Number(headers.get('retry-after'));
    if (headers.has('retry-after') && Number.isFinite(header) && header >= 0) value = header;
  }
  return Math.min(Math.max(value ?? defaultRetrySeconds, 1), maxRetrySeconds);
}
function rejectionReason(status: number, body: unknown, token: string): string {
  const data = object(body), message = typeof data?.message === 'string' ? data.message : '';
  const code = typeof data?.code === 'number' || typeof data?.code === 'string' ? String(data.code) : '';
  const detail = [code ? `code ${code}` : '', message].filter(Boolean).join(': ');
  return scrub(`Discord rejected the request with status ${status}${detail ? `: ${detail}` : ''}`, token);
}
function normalizeBase(value: string | undefined): string {
  let base: URL;
  try { base = new URL(value ?? 'https://discord.com/api/v10'); }
  catch { throw new ProviderError('Invalid Discord base URL', 'unknown'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new ProviderError('Invalid Discord base URL', 'unknown');
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
}

/** Create a Discord REST sink. Rate limits are returned as queued outcomes; the sink never sleeps or retries hiddenly. */
export function createDiscordSink(options: DiscordOptions): Sink {
  const token = options.token, timeoutMs = options.timeoutMs ?? 15000, fetcher = options.fetch ?? fetch;
  if (typeof token !== 'string' || !token || /\s/.test(token) || /[\x00-\x1f\x7f]/.test(token)) throw new ProviderError('Invalid Discord bot token', 'auth');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new ProviderError('Invalid Discord timeout', 'unknown');
  const outboxId = options.outboxId ?? randomUUID();
  if (!uuidPattern.test(outboxId)) throw new ProviderError('Invalid Discord sink identity', 'unknown');
  const base = normalizeBase(options.baseUrl), allowAny = options.allowAnyChannel === true;
  const format = options.format ?? 'text';
  if (format !== 'text' && format !== 'embed') throw new ProviderError('Invalid Discord message format', 'unknown');
  const allowed = new Set(options.allowedChannels ?? []);
  for (const channel of allowed) if (!validSnowflake(channel)) throw new ProviderError('Invalid Discord channel allow-list', 'unknown');

  async function execute(method: 'POST' | 'PATCH', message: Message, messageId?: string): Promise<Outcome> {
    const local = invalid(message, allowed, allowAny);
    if (local) return local;
    if (method === 'PATCH' && !validSnowflake(messageId)) return { state: 'failed', reason: 'Invalid Discord message ID' };
    const path = `/channels/${message.channel}/messages${method === 'PATCH' ? `/${messageId}` : ''}`;
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bot ${token}`,
          'User-Agent': 'DiscordBot (https://github.com/DurdeuVlad/MCPatchrunner, 0.1.0)',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(format === 'embed' && message.embed !== false ? embedPayload(message.content, message.look) : { content: message.content, allowed_mentions: { parse: [] } }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      return { state: 'ambiguous', reason: scrub(`Discord request outcome is uncertain: ${errorDetail(error)}`, token) };
    }
    let text = '', readError = '';
    try { text = await response.text(); }
    catch (error) { readError = errorDetail(error); }
    let body: unknown, malformed = false;
    if (!readError && text) {
      try { body = JSON.parse(text); } catch { malformed = true; }
    } else if (!readError) malformed = true;
    if (response.status === 200 || response.status === 201) {
      const id = object(body)?.id;
      if (readError || malformed || !validSnowflake(id)) return { state: 'ambiguous', reason: scrub(`Discord returned a malformed success response${readError ? `: ${readError}` : ''}`, token) };
      if (method === 'PATCH' && id !== messageId) return { state: 'ambiguous', reason: 'Discord edit returned a different message ID' };
      return { state: 'sent', messageId: id };
    }
    if (response.status === 429) return { state: 'queued', retryAt: Date.now() / 1000 + retryDelay(body, response.headers) };
    if (response.status >= 400 && response.status < 500) return { state: 'failed', reason: rejectionReason(response.status, body, token) };
    if (response.status >= 500) return { state: 'ambiguous', reason: `Discord server error after the request was sent (${response.status})` };
    return { state: 'ambiguous', reason: `Unexpected Discord response after the request was sent (${response.status})` };
  }

  const sink: Sink = Object.assign(
    async (message: Message): Promise<Outcome> => execute('POST', message),
    { outboxId, edit: async (messageId: string, message: Message): Promise<Outcome> => execute('PATCH', message, messageId) }
  );
  return sink;
}

/** Load or create the stable live sink identity in the application state database. */
export function loadOrCreateSinkId(dbPath: string): string {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS live_sink (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL);`);
    return transaction(db, () => {
      db.prepare('INSERT OR IGNORE INTO live_sink VALUES (1,?)').run(randomUUID());
      const row = db.prepare('SELECT id FROM live_sink WHERE singleton=1').get();
      if (!row || typeof row.id !== 'string' || !uuidPattern.test(row.id)) throw new ProviderError('Invalid live Discord sink identity', 'database');
      return row.id;
    });
  } finally { db.close(); }
}

type Environment = Record<string, string | undefined>;
type EnvironmentOverrides = Partial<Pick<DiscordOptions, 'fetch' | 'timeoutMs' | 'baseUrl' | 'outboxId' | 'sleep'>>;
/** Build an environment-configured sink. Test and alert channels form the default allow-list; any-channel mode is explicit. */
export function discordSinkFromEnv(env: Environment = process.env, options: EnvironmentOverrides = {}): Sink {
  const token = env.DISCORD_BOT_TOKEN;
  if (!token) throw new ProviderError('DISCORD_BOT_TOKEN is required for the live Discord sink', 'auth');
  const ids = [...new Set([env.DISCORD_TEST_CHANNEL_ID, env.DISCORD_ALERT_CHANNEL_ID].map(value => value?.trim()).filter((value): value is string => Boolean(value)))];
  for (const id of ids) if (!validSnowflake(id)) throw new ProviderError('Discord channel environment values must be snowflake IDs', 'unknown');
  const allowAny = env.DISCORD_ALLOW_ANY_CHANNEL === '1';
  if (!allowAny && !ids.length) throw new ProviderError('Discord channel allow-list is empty; set DISCORD_TEST_CHANNEL_ID or DISCORD_ALERT_CHANNEL_ID, or explicitly set DISCORD_ALLOW_ANY_CHANNEL=1', 'unknown');
  const format = env.DISCORD_MESSAGE_FORMAT?.trim() || 'text';
  if (format !== 'text' && format !== 'embed') throw new ProviderError('DISCORD_MESSAGE_FORMAT must be text or embed', 'unknown');
  return createDiscordSink({ ...options, token, allowedChannels: ids, allowAnyChannel: allowAny, format });
}

/** Send one plain operational alert with mentions disabled. */
export async function sendAdminAlert(sink: Sink, channel: string, text: string): Promise<Outcome> {
  return sink({ channel, content: text, allowedMentions: { parse: [] }, embed: false });
}
