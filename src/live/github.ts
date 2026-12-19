import { DatabaseSync } from 'node:sqlite';
import { repositoryName } from '../baseline.js';
import { ProviderError, redact } from '../health.js';

export type EtagEntry = { etag: string; body: string; link?: string | null };
export type EtagStore = {
  get(url: string): EtagEntry | undefined | Promise<EtagEntry | undefined>;
  set(url: string, entry: EtagEntry): void | Promise<void>;
};
export function createMemoryEtagStore(): EtagStore {
  const entries = new Map<string, EtagEntry>();
  return { get: url => entries.get(url), set: (url, entry) => { entries.set(url, entry); } };
}
export function createSqliteEtagStore(path: string): EtagStore & { close(): void } {
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS github_etag_cache (url TEXT PRIMARY KEY, etag TEXT NOT NULL, body TEXT NOT NULL, link TEXT)');
    return {
      get: url => {
        const row = db.prepare('SELECT etag,body,link FROM github_etag_cache WHERE url=?').get(url) as { etag: string; body: string; link: string | null } | undefined;
        return row ? { etag: row.etag, body: row.body, link: row.link } : undefined;
      },
      set: (url, entry) => { db.prepare('INSERT INTO github_etag_cache VALUES (?,?,?,?) ON CONFLICT(url) DO UPDATE SET etag=excluded.etag,body=excluded.body,link=excluded.link').run(url, entry.etag, entry.body, entry.link ?? null); },
      close: () => db.close()
    };
  } catch (error) { db.close(); throw error; }
}

export type GithubOptions = { token?: string; fetch?: typeof fetch; etagStore?: EtagStore; timeoutMs?: number; maxPages?: number; baseUrl?: string };
type ResponseData = { value: unknown; link: string | null };
const idPattern = /^[1-9][0-9]*$/;

function validId(value: unknown): value is string {
  if (typeof value !== 'string' || !idPattern.test(value) || value.length > 19) return false;
  return BigInt(value) <= 9223372036854775807n;
}
function parseJson(text: string): unknown {
  try {
    const reviver = (key: string, value: unknown, context?: { source?: string }) => {
      if (key === 'id' && typeof value === 'number' && typeof context?.source === 'string' && /^-?[0-9]+$/.test(context.source)) return context.source;
      return value;
    };
    return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
  } catch { throw new ProviderError('GitHub returned malformed JSON', 'unknown'); }
}
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function scrubError(text: string, token?: string): string {
  return redact(token ? text.split(token).join('[redacted]') : text);
}
function errorDetail(error: unknown): string {
  const parts: string[] = [], seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (!parts.includes(current.message)) parts.push(current.message);
  }
  return parts.join(' ') || 'unknown error';
}
function rateLimitExhausted(headers: Headers): boolean {
  const remaining = headers.get('x-ratelimit-remaining');
  return remaining !== null && remaining.trim() !== '' && Number(remaining) === 0;
}
function retrySeconds(headers: Headers): number | undefined {
  const retryAfter = Number(headers.get('retry-after'));
  if (headers.has('retry-after') && Number.isFinite(retryAfter) && retryAfter >= 0) return Math.max(1, Math.ceil(retryAfter));
  const reset = Number(headers.get('x-ratelimit-reset'));
  if (rateLimitExhausted(headers) && headers.has('x-ratelimit-reset') && Number.isFinite(reset)) return Math.max(1, Math.ceil(reset - Date.now() / 1000));
  return undefined;
}
function malformed(message: string): ProviderError { return new ProviderError(message, 'unknown'); }

function nextPage(link: string | null, repo: string, repoId: string, expectedPage: number, base: URL): string | null {
  if (link === null) return null;
  if (!link.trim()) throw malformed('Invalid GitHub pagination header');
  const matches: string[] = [];
  for (const item of link.split(',')) {
    const part = /^\s*<([^<>]+)>\s*;\s*rel="([^"]+)"\s*$/.exec(item);
    if (!part) throw malformed('Invalid GitHub pagination header');
    if (part[2]!.split(/\s+/).includes('next')) matches.push(part[1]!);
  }
  if (matches.length > 1) throw malformed('Multiple GitHub next pages');
  if (matches.length === 0) return null;
  let parsed: URL;
  try { parsed = new URL(matches[0]!); } catch { throw malformed('Invalid GitHub pagination URL'); }
  const allowed = [`/repos/${repo}/releases`, `/repositories/${repoId}/releases`];
  const pairs = [...parsed.searchParams.entries()], keys = new Set(pairs.map(([key]) => key));
  const positive = (name: string) => {
    const value = parsed.searchParams.get(name);
    return value !== null && /^[1-9][0-9]*$/.test(value) ? Number(value) : null;
  };
  if (parsed.origin !== base.origin || parsed.username || parsed.password || !allowed.includes(parsed.pathname.toLowerCase()) || parsed.hash || pairs.length !== keys.size || keys.size !== 2 || !keys.has('page') || !keys.has('per_page')
    || positive('page') !== expectedPage || positive('per_page') !== 100) throw malformed('Unsafe or invalid GitHub pagination URL');
  return parsed.toString();
}

/** Create a read-only GitHub releases provider returning the established fixture shape. */
export function createGithubProvider(options: GithubOptions = {}): (repository: string) => Promise<unknown> {
  const fetcher = options.fetch ?? fetch, store = options.etagStore ?? createMemoryEtagStore();
  const timeoutMs = options.timeoutMs ?? 15000, maxPages = options.maxPages ?? 20;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isInteger(maxPages) || maxPages < 1) throw new ProviderError('Invalid GitHub client options', 'unknown');
  const base = new URL(options.baseUrl ?? 'https://api.github.com');
  if (base.username || base.password || base.hash) throw new ProviderError('Invalid GitHub base URL', 'unknown');
  const token = options.token;

  async function request(url: string): Promise<ResponseData> {
    const cached = await store.get(url);
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'MCPatchrunner' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (cached?.etag) headers['If-None-Match'] = cached.etag;
    let response: Response;
    try { response = await fetcher(url, { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
    catch (error) {
      const detail = scrubError(errorDetail(error), token);
      throw new ProviderError(`GitHub request failed: ${detail}`, /redirect/i.test(detail) ? 'unknown' : 'transient');
    }
    if (response.status === 304) {
      if (!cached) throw new ProviderError('GitHub returned not modified without a cache entry', 'unknown', 304);
      return { value: parseJson(cached.body), link: response.headers.get('Link') ?? cached.link ?? null };
    }
    if (response.status !== 200) {
      const retryAfter = retrySeconds(response.headers), limited = response.status === 429 || (response.status === 403 && (response.headers.has('retry-after') || rateLimitExhausted(response.headers)));
      if (response.status === 404) throw new ProviderError('GitHub repository or releases endpoint is inaccessible', 'permission', 404);
      if (response.status === 401) throw new ProviderError('GitHub authentication failed', 'auth', 401);
      if (limited) throw new ProviderError('GitHub rate limit exceeded', 'rate_limit', response.status, retryAfter);
      if (response.status === 403) throw new ProviderError('GitHub access was forbidden', 'permission', 403);
      if (response.status >= 500) throw new ProviderError('GitHub server error', 'transient', response.status);
      throw new ProviderError('Unexpected GitHub response', 'unknown', response.status);
    }
    let text: string;
    try { text = await response.text(); } catch (error) { throw new ProviderError(`GitHub response could not be read: ${scrubError(error instanceof Error ? error.message : 'unknown error', token)}`, 'transient'); }
    const value = parseJson(text), etag = response.headers.get('ETag'), link = response.headers.get('Link');
    if (etag) await store.set(url, { etag, body: text, link });
    return { value, link };
  }

  return async repository => {
    const repo = repositoryName(repository), path = `/repos/${repo}`;
    const metadata = object((await request(`${base.origin}${path}`)).value);
    if (!metadata || !validId(metadata.id) || typeof metadata.full_name !== 'string' || typeof metadata.private !== 'boolean') throw malformed('Invalid GitHub repository metadata');
    if (metadata.private || metadata.full_name.toLowerCase() !== repo) throw new ProviderError('GitHub repository is inaccessible, non-public, or has invalid metadata', 'permission');
    const repoId = metadata.id;
    let url: string | null = `${base.origin}${path}/releases?per_page=100`;
    const visited = new Set<string>(), pages: { releases: unknown[]; next: number | null }[] = [];
    for (let page = 1; url; page++) {
      if (pages.length >= maxPages) throw malformed('GitHub pagination exceeded the safety limit');
      if (visited.has(url)) throw malformed('Cyclic GitHub pagination');
      visited.add(url);
      const response = await request(url);
      if (!Array.isArray(response.value)) throw malformed('Invalid GitHub releases response');
      for (const raw of response.value) {
        const release = object(raw);
        if (!release || !validId(release.id) || typeof release.draft !== 'boolean' || typeof release.prerelease !== 'boolean') throw malformed('Invalid GitHub release record');
        if (!release.draft && (typeof release.published_at !== 'string' || !release.published_at)) throw malformed('Published GitHub release is missing a publication date');
      }
      const next = nextPage(response.link, repo, repoId, page + 1, base);
      pages.push({ releases: response.value, next: next ? page + 1 : null });
      url = next;
    }
    return { repository: repo, id: repoId, public: true, pages };
  };
}
