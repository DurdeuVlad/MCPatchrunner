import { scanFiles } from '../curseforge.js';
import { ProviderError, redact } from '../health.js';

export type CurseforgeOptions = {
  apiKey?: string; fetch?: typeof fetch; timeoutMs?: number; maxPages?: number; pageSize?: number; baseUrl?: string;
  needChangelog?: (fileId: string) => boolean | Promise<boolean>;
};
type UnknownRecord = Record<string, unknown>;
const maxFileId = 4294967295;

function object(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as UnknownRecord : null;
}
function malformed(message: string): ProviderError { return new ProviderError(message, 'unknown'); }
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}
function projectKey(value: string): string {
  if (!/^[1-9][0-9]{0,9}$/.test(value) || Number(value) > maxFileId) throw malformed('Invalid CurseForge project ID');
  return String(Number(value));
}
function scrubError(text: string, key?: string): string {
  return redact(key ? text.split(key).join('[redacted]') : text);
}
function errorDetail(error: unknown): string {
  const parts: string[] = [], seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (!parts.includes(current.message)) parts.push(current.message);
  }
  return parts.join(' ') || 'unknown error';
}
function retrySeconds(headers: Headers): number | undefined {
  const value = Number(headers.get('retry-after'));
  return headers.has('retry-after') && Number.isFinite(value) && value >= 0 ? Math.max(1, Math.ceil(value)) : undefined;
}
function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new ProviderError('CurseForge returned malformed JSON', 'unknown'); }
}
function validFile(value: unknown): boolean {
  const file = object(value);
  return file !== null && integer(file.id, 1, maxFileId) && integer(file.modId, 1, maxFileId) && integer(file.gameId, 1, maxFileId);
}

/** Create a read-only CurseForge Core provider returning the established offline fixture bundle shape. */
export function createCurseforgeProvider(options: CurseforgeOptions = {}): (projectId: string) => Promise<unknown> {
  const fetcher = options.fetch ?? fetch, timeoutMs = options.timeoutMs ?? 15000, maxPages = options.maxPages ?? 20, pageSize = options.pageSize ?? 50;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isInteger(maxPages) || maxPages < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) throw new ProviderError('Invalid CurseForge client options', 'unknown');
  const base = new URL(options.baseUrl ?? 'https://api.curseforge.com');
  if (base.username || base.password || base.hash) throw new ProviderError('Invalid CurseForge base URL', 'unknown');
  const key = options.apiKey;

  async function request(path: string): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'MCPatchrunner', 'x-api-key': key! };
    let response: Response;
    try { response = await fetcher(`${base.origin}${path}`, { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
    catch (error) {
      const detail = scrubError(errorDetail(error), key);
      throw new ProviderError(`CurseForge request failed: ${detail}`, /redirect/i.test(detail) ? 'unknown' : 'transient');
    }
    if (response.status !== 200) {
      if (response.status === 401 || response.status === 403) throw new ProviderError('CurseForge authentication failed', 'auth', response.status);
      if (response.status === 404) throw new ProviderError('CurseForge project, file, or changelog is inaccessible', 'permission', 404);
      if (response.status === 429) throw new ProviderError('CurseForge rate limit exceeded', 'rate_limit', 429, retrySeconds(response.headers));
      if (response.status >= 500) throw new ProviderError('CurseForge server error', 'transient', response.status);
      throw new ProviderError('Unexpected CurseForge response', 'unknown', response.status);
    }
    let text: string;
    try { text = await response.text(); } catch (error) { throw new ProviderError(`CurseForge response could not be read: ${scrubError(error instanceof Error ? error.message : 'unknown error', key)}`, 'transient'); }
    return parseJson(text);
  }

  return async input => {
    if (!key) throw new ProviderError('CurseForge API key is missing', 'auth');
    const project = projectKey(input), mod = object(await request(`/v1/mods/${project}`)), modData = object(mod?.data);
    if (!modData || !integer(modData.id, 1, maxFileId) || String(modData.id) !== project || !integer(modData.gameId, 1, maxFileId)) throw malformed('Invalid CurseForge mod response');
    const pages: UnknownRecord[] = [], files: UnknownRecord[] = [];
    let index = 0, reportedTotal = -1;
    for (;;) {
      if (pages.length >= maxPages) throw malformed('CurseForge pagination exceeded the safety limit');
      const envelope = object(await request(`/v1/mods/${project}/files?index=${index}&pageSize=${pageSize}`)), data = envelope?.data, pagination = object(envelope?.pagination);
      if (!Array.isArray(data) || !pagination || !integer(pagination.index, 0, 10000) || !integer(pagination.pageSize, 1, 50) || !integer(pagination.resultCount, 0, 50) || !integer(pagination.totalCount, 0, 10000)) throw malformed('Invalid CurseForge files response');
      if (pagination.index !== index || pagination.pageSize !== pageSize || pagination.resultCount !== data.length || data.length > pageSize || data.some(file => !validFile(file))) throw malformed('Invalid CurseForge files response');
      if (data.length === 0) break;
      if (reportedTotal === -1) reportedTotal = pagination.totalCount;
      else if (reportedTotal !== pagination.totalCount) throw malformed('Inconsistent CurseForge pagination');
      for (const file of data) {
        const item = file as UnknownRecord;
        if (String(item.modId) !== project || String(item.gameId) !== String(modData.gameId)) throw malformed('CurseForge file project identity mismatch');
        files.push(item);
      }
      pages.push({ data, pagination: { index: pagination.index, pageSize, resultCount: data.length, totalCount: 0 } });
      index += data.length;
      if (index >= reportedTotal) break;
    }
    const totalCount = files.length;
    for (const page of pages) (page.pagination as UnknownRecord).totalCount = totalCount;
    if (!pages.length) pages.push({ data: [], pagination: { index: 0, pageSize, resultCount: 0, totalCount: 0 } });
    const changelogs: UnknownRecord = {};
    for (const file of files) {
      const fileId = String(file.id);
      if (options.needChangelog && await options.needChangelog(fileId)) {
        const changelog = object(await request(`/v1/mods/${project}/files/${fileId}/changelog`));
        if (!changelog || typeof changelog.data !== 'string') throw malformed('Invalid CurseForge changelog response');
        changelogs[fileId] = changelog;
      }
    }
    const bundle = { mod, filePages: pages, changelogs };
    try { scanFiles(project, bundle, { types: ['release', 'beta', 'alpha'] }); }
    catch { throw malformed('Invalid CurseForge response shape'); }
    return bundle;
  };
}
