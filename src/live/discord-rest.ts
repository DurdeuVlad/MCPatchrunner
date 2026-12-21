import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { transaction, type Message, type Outcome, type Sink } from '../announce.js';
import { ProviderError, redact } from '../health.js';
import { embedPayload } from '../discord-embed.js';

export type DiscordOptions = {
  /** Exactly one of token (bot) or webhookUrl (channel webhook, no bot application needed). */
  token?: string; webhookUrl?: string; fetch?: typeof fetch; timeoutMs?: number; baseUrl?: string;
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

const webhookPattern = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/([1-9][0-9]{16,19})\/([A-Za-z0-9_-]{30,120})$/;
/** Split a Discord channel webhook URL into its ID and secret token; nothing else is accepted. */
export function parseWebhookUrl(value: string): { id: string; secret: string } {
  const match = webhookPattern.exec(value.trim());
  if (!match) throw new ProviderError('DISCORD_WEBHOOK_URL must be a https://discord.com/api/webhooks/ID/TOKEN URL', 'auth');
  return { id: match[1]!, secret: match[2]! };
}
/** Read which channel a webhook posts to. The webhook URL is its own credential; it is never logged. */
export async function webhookChannel(url: string, options: { fetch?: typeof fetch; baseUrl?: string; timeoutMs?: number } = {}): Promise<string> {
  return (await webhookInfo(url, options)).channel;
}
/** Read a webhook's channel and server (guild) IDs. */
export async function webhookInfo(url: string, options: { fetch?: typeof fetch; baseUrl?: string; timeoutMs?: number } = {}): Promise<{ channel: string; guild?: string }> {
  const { id, secret } = parseWebhookUrl(url), base = normalizeBase(options.baseUrl);
  let response: Response;
  try { response = await (options.fetch ?? fetch)(`${base}/webhooks/${id}/${secret}`, { redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs ?? 15000) }); }
  catch (error) { throw new ProviderError(scrub(`Discord webhook lookup failed: ${errorDetail(error)}`, secret), 'unknown'); }
  let body: unknown;
  try { body = JSON.parse(await response.text()); } catch { body = undefined; }
  if (response.status !== 200) throw new ProviderError(rejectionReason(response.status, body, secret), response.status === 401 || response.status === 404 ? 'auth' : 'unknown');
  const channel = object(body)?.channel_id;
  if (!validSnowflake(channel)) throw new ProviderError('Discord webhook lookup returned no channel', 'unknown');
  const guild = object(body)?.guild_id;
  return validSnowflake(guild) ? { channel, guild } : { channel };
}

/** Post one prepared message through a webhook and return its message ID. Used for the daily digest, whose single
 *  role mention is chosen by configuration; release posts keep going through the sink, where mentions stay off. */
export async function postWebhook(url: string, payload: { content: string; allowed_mentions: { parse: []; roles?: string[] } }, options: { fetch?: typeof fetch; baseUrl?: string; timeoutMs?: number } = {}): Promise<string> {
  const { id, secret } = parseWebhookUrl(url), base = normalizeBase(options.baseUrl);
  if (typeof payload.content !== 'string' || payload.content.length < 1 || payload.content.length > 2000) throw new ProviderError('Discord content must be 1 to 2000 characters', 'unknown');
  if (payload.allowed_mentions.parse.length !== 0 || (payload.allowed_mentions.roles ?? []).some(role => !validSnowflake(role))) throw new ProviderError('Only explicit role mentions are allowed', 'unknown');
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(`${base}/webhooks/${id}/${secret}?wait=true`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs ?? 15000),
      headers: { 'User-Agent': 'DiscordBot (https://github.com/DurdeuVlad/MCPatchrunner, 0.1.0)', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (error) { throw new ProviderError(scrub(`Discord webhook request failed: ${errorDetail(error)}`, secret), 'unknown'); }
  let body: unknown;
  try { body = await response.json(); } catch { body = undefined; }
  if (response.status !== 200) throw new ProviderError(rejectionReason(response.status, body, secret), response.status === 401 || response.status === 404 ? 'auth' : 'unknown');
  const messageId = object(body)?.id;
  if (!validSnowflake(messageId)) throw new ProviderError('Discord returned a malformed success response', 'unknown');
  return messageId;
}

/** Create a Discord REST sink. Rate limits are returned as queued outcomes; the sink never sleeps or retries hiddenly. */
export function createDiscordSink(options: DiscordOptions): Sink {
  const timeoutMs = options.timeoutMs ?? 15000, fetcher = options.fetch ?? fetch;
  if ((options.token === undefined) === (options.webhookUrl === undefined)) throw new ProviderError('Configure exactly one of a Discord bot token or a webhook URL', 'auth');
  const hook = options.webhookUrl === undefined ? undefined : parseWebhookUrl(options.webhookUrl);
  const token = hook ? hook.secret : options.token!;
  if (typeof token !== 'string' || !token || /\s/.test(token) || /[\x00-\x1f\x7f]/.test(token)) throw new ProviderError('Invalid Discord bot token', 'auth');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new ProviderError('Invalid Discord timeout', 'unknown');
  const outboxId = options.outboxId ?? randomUUID();
  if (!uuidPattern.test(outboxId)) throw new ProviderError('Invalid Discord sink identity', 'unknown');
  const base = normalizeBase(options.baseUrl), allowAny = options.allowAnyChannel === true;
  const format = options.format ?? 'text';
  if (format !== 'text' && format !== 'embed') throw new ProviderError('Invalid Discord message format', 'unknown');
  const allowed = new Set(options.allowedChannels ?? []);
  for (const channel of allowed) if (!validSnowflake(channel)) throw new ProviderError('Invalid Discord channel allow-list', 'unknown');

  // A webhook serves exactly one channel; learn it once so a wrong destination fails instead of posting elsewhere.
  let hookChannel: Promise<string> | undefined;
  async function execute(method: 'POST' | 'PATCH', message: Message, messageId?: string): Promise<Outcome> {
    let local: Outcome | null;
    if (hook) {
      local = invalid(message, new Set([message.channel]), true);
      if (!local) {
        try { hookChannel ??= webhookChannel(options.webhookUrl!, { fetch: fetcher, baseUrl: options.baseUrl, timeoutMs }); local = (await hookChannel) === message.channel ? null : { state: 'failed', reason: 'Discord channel is not the webhook channel' }; }
        catch (error) { hookChannel = undefined; local = error instanceof ProviderError && error.kind === 'auth' ? { state: 'failed', reason: scrub(error.message, token) } : { state: 'queued', retryAt: Date.now() / 1000 + defaultRetrySeconds }; }
      }
    } else local = invalid(message, allowed, allowAny);
    if (local) return local;
    if (method === 'PATCH' && !validSnowflake(messageId)) return { state: 'failed', reason: 'Invalid Discord message ID' };
    const path = hook
      ? `/webhooks/${hook.id}/${hook.secret}${method === 'PATCH' ? `/messages/${messageId}?with_components=true` : '?wait=true&with_components=true'}`
      : `/channels/${message.channel}/messages${method === 'PATCH' ? `/${messageId}` : ''}`;
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, {
        method,
        headers: {
          ...(hook ? {} : { Authorization: `Bot ${token}` }),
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

/** Route each message to the webhook that serves its channel, so every mod can post in its own channel.
 *  Webhook channels are looked up once; a lookup that fails for a transient reason is retried on the next send. */
export function createWebhookRouter(options: Omit<DiscordOptions, 'token' | 'webhookUrl'> & { webhookUrls: string[] }): Sink {
  const urls = [...new Set(options.webhookUrls.map(url => url.trim()).filter(Boolean))];
  if (!urls.length) throw new ProviderError('At least one Discord webhook URL is required', 'auth');
  const outboxId = options.outboxId ?? randomUUID();
  const sinks = urls.map(webhookUrl => ({ webhookUrl, sink: createDiscordSink({ ...options, webhookUrl, outboxId }), channel: undefined as string | undefined }));
  async function route(message: Message): Promise<Sink | Outcome> {
    let transient = false;
    for (const entry of sinks) {
      if (entry.channel === undefined) {
        try { entry.channel = await webhookChannel(entry.webhookUrl, { fetch: options.fetch, baseUrl: options.baseUrl, timeoutMs: options.timeoutMs }); }
        catch (error) { if (!(error instanceof ProviderError && error.kind === 'auth')) transient = true; continue; }
      }
      if (entry.channel === message.channel) return entry.sink;
    }
    return transient ? { state: 'queued', retryAt: Date.now() / 1000 + defaultRetrySeconds } : { state: 'failed', reason: 'No configured Discord webhook posts to this channel' };
  }
  const isSink = (value: Sink | Outcome): value is Sink => typeof value === 'function';
  return Object.assign(
    async (message: Message): Promise<Outcome> => { const target = await route(message); return isSink(target) ? target(message) : target; },
    { outboxId, edit: async (messageId: string, message: Message): Promise<Outcome> => { const target = await route(message); return isSink(target) ? target.edit!(messageId, message) : target; } }
  );
}

type Environment = Record<string, string | undefined>;
type EnvironmentOverrides = Partial<Pick<DiscordOptions, 'fetch' | 'timeoutMs' | 'baseUrl' | 'outboxId' | 'sleep'>>;
/** Build an environment-configured sink. Test and alert channels form the default allow-list; any-channel mode is explicit. */
export function discordSinkFromEnv(env: Environment = process.env, options: EnvironmentOverrides = {}): Sink {
  const token = env.DISCORD_BOT_TOKEN, webhookUrl = env.DISCORD_WEBHOOK_URL?.trim();
  const webhookUrls = [...(env.DISCORD_WEBHOOK_URLS ?? '').split(/\s+/), ...(webhookUrl ? [webhookUrl] : [])].filter(Boolean);
  if (token && webhookUrls.length) throw new ProviderError('Set DISCORD_BOT_TOKEN or Discord webhook URLs, not both', 'auth');
  const format = env.DISCORD_MESSAGE_FORMAT?.trim() || 'text';
  if (format !== 'text' && format !== 'embed') throw new ProviderError('DISCORD_MESSAGE_FORMAT must be text or embed', 'unknown');
  if (webhookUrls.length > 1) return createWebhookRouter({ ...options, webhookUrls, format });
  if (webhookUrl || webhookUrls.length) return createDiscordSink({ ...options, webhookUrl: webhookUrls[0]!, format });
  if (!token) throw new ProviderError('DISCORD_BOT_TOKEN or DISCORD_WEBHOOK_URL is required for the live Discord sink', 'auth');
  const ids = [...new Set([env.DISCORD_TEST_CHANNEL_ID, env.DISCORD_ALERT_CHANNEL_ID].map(value => value?.trim()).filter((value): value is string => Boolean(value)))];
  for (const id of ids) if (!validSnowflake(id)) throw new ProviderError('Discord channel environment values must be snowflake IDs', 'unknown');
  const allowAny = env.DISCORD_ALLOW_ANY_CHANNEL === '1';
  if (!allowAny && !ids.length) throw new ProviderError('Discord channel allow-list is empty; set DISCORD_TEST_CHANNEL_ID or DISCORD_ALERT_CHANNEL_ID, or explicitly set DISCORD_ALLOW_ANY_CHANNEL=1', 'unknown');
  return createDiscordSink({ ...options, token, allowedChannels: ids, allowAnyChannel: allowAny, format });
}

/** Send one plain operational alert with mentions disabled. */
export async function sendAdminAlert(sink: Sink, channel: string, text: string): Promise<Outcome> {
  return sink({ channel, content: text, allowedMentions: { parse: [] }, embed: false });
}
