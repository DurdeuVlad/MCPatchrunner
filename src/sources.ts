/** One validated, provider-discriminated configuration service over the GitHub and CurseForge mock sources. Reads never contain credentials. */
import { DatabaseSync } from 'node:sqlite';
import * as github from './config.js';
import * as githubAnnounce from './announce.js';
import { positiveId, record, repositoryName, scanFixture, BaselineError } from './baseline.js';
import * as curseforge from './curseforge.js';
import { ConfigError } from './config.js';

export type SourceRef = { provider: 'github'; source: string } | { provider: 'curseforge'; projectId: string };
export type GithubSpec = { provider: 'github'; source: string; displayName: string; channel: string; filters: { includePrereleases: boolean } };
export type CurseForgeSpec = { provider: 'curseforge'; projectId: string; displayName: string; channel: string; filters: curseforge.Filters };
export type SourceSpec = GithubSpec | CurseForgeSpec;
export type SourceConfig = SourceSpec & { enabled: boolean };
export type ResumeOptions = { catchUp?: boolean; confirmBurst?: boolean; now?: number };

function exact(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConfigError('Source configuration must be an object');
  const extra = Object.keys(value).filter(key => !keys.includes(key));
  if (extra.length) throw new ConfigError(`Unknown source configuration field: ${extra[0]}`);
  return value as Record<string, unknown>;
}
function refOf(value: unknown): SourceRef {
  const provider = (value as { provider?: unknown } | null)?.provider;
  if (provider === 'github') return { provider, source: String(exact(value, ['provider', 'source']).source) };
  if (provider === 'curseforge') return { provider, projectId: String(exact(value, ['provider', 'projectId']).projectId) };
  throw new ConfigError("Source provider must be 'github' or 'curseforge'");
}
function specOf(value: unknown): SourceSpec {
  const provider = (value as { provider?: unknown } | null)?.provider;
  if (provider === 'github') {
    const v = exact(value, ['provider', 'source', 'displayName', 'channel', 'filters']), f = exact(v.filters, ['includePrereleases']);
    return { provider, source: v.source as string, displayName: v.displayName as string, channel: v.channel as string, filters: { includePrereleases: f.includePrereleases as boolean } };
  }
  if (provider === 'curseforge') {
    const v = exact(value, ['provider', 'projectId', 'displayName', 'channel', 'filters']);
    return { provider, projectId: v.projectId as string, displayName: v.displayName as string, channel: v.channel as string, filters: v.filters as curseforge.Filters };
  }
  throw new ConfigError("Source provider must be 'github' or 'curseforge'");
}

export function addSource(path: string, spec: unknown, readFixture: () => unknown): void {
  const s = specOf(spec);
  if (s.provider === 'github') github.add(path, s.source, s.displayName, s.channel, s.filters.includePrereleases, readFixture);
  else curseforge.add(path, s.projectId, s.displayName, s.channel, s.filters, readFixture);
}
export function getSource(path: string, ref: unknown): SourceConfig {
  const r = refOf(ref);
  if (r.provider === 'github') {
    const g = github.get(path, r.source);
    if (g.channel === null) throw new ConfigError('Source has no destination channel');
    return { provider: 'github', source: g.source, displayName: g.displayName, channel: g.channel, filters: { includePrereleases: g.includePrereleases }, enabled: g.enabled };
  }
  const c = curseforge.get(path, r.projectId);
  return { provider: 'curseforge', projectId: c.projectId, displayName: c.displayName, channel: c.channel, filters: c.filters, enabled: c.enabled };
}
/** Sources that are not fully configured (for example a legacy GitHub source without a destination) are skipped rather than guessed. */
export function listSources(path: string): SourceConfig[] {
  const result: SourceConfig[] = [];
  for (const source of github.list(path)) { try { result.push(getSource(path, { provider: 'github', source })); } catch (error) { if (!(error instanceof ConfigError)) throw error; } }
  for (const projectId of curseforge.list(path)) result.push(getSource(path, { provider: 'curseforge', projectId }));
  return result;
}
export function pauseSource(path: string, ref: unknown): void {
  const r = refOf(ref);
  if (r.provider === 'github') github.pause(path, r.source); else curseforge.pause(path, r.projectId);
}
/** Default is skip: missed releases are baselined, never posted. Catch-up must be explicit and bursts need confirmation. */
export function resumeSource(path: string, ref: unknown, readFixture: () => unknown, options: ResumeOptions = {}): number {
  const r = refOf(ref);
  return r.provider === 'github' ? github.resume(path, r.source, readFixture, options) : curseforge.resume(path, r.projectId, readFixture, options);
}
/** Portable export of canonical configuration; contains no credentials, state, checkpoints or messages. */
export function exportSources(path: string): { version: 1; sources: SourceConfig[] } {
  return { version: 1, sources: listSources(path) };
}

export type Counts = { queued: number; inflight: number; sent: number; ambiguous: number; failed: number };
export type SourceStatus = SourceConfig & { announcements: Counts };
function countsFor(db: DatabaseSync, source: SourceConfig): Counts {
  const [table, column, owner] = source.provider === 'github' ? ['announcements', 'repository', source.source] : ['cf_announcements', 'project_id', source.projectId];
  const counts: Counts = { queued: 0, inflight: 0, sent: 0, ambiguous: 0, failed: 0 };
  for (const row of db.prepare(`SELECT state, COUNT(*) AS n FROM ${table} WHERE ${column}=? GROUP BY state`).all(owner)) counts[row.state as keyof Counts] = Number(row.n);
  return counts;
}
/** Per-source delivery counts; `ambiguous` sends need manual resolution and are never retried automatically. */
export function sourceStatus(path: string): SourceStatus[] {
  const sources = listSources(path), db = new DatabaseSync(path);
  try { return sources.map(source => ({ ...source, announcements: countsFor(db, source) })); } finally { db.close(); }
}
/** Requeue only definitively failed jobs. Ambiguous and in-flight sends are untouched; returns the ambiguous count left for review. */
export function retryFailedSource(path: string, ref: unknown): number {
  const r = refOf(ref);
  if (r.provider === 'github') githubAnnounce.retryFailed(path, r.source); else curseforge.retryFailed(path, r.projectId);
  const source = getSource(path, r), db = new DatabaseSync(path);
  try { return countsFor(db, source).ambiguous; } finally { db.close(); }
}
/** Offline fixture validation only; no provider is contacted and nothing is written. */
export function checkSource(ref: unknown, readFixture: () => unknown, filters?: unknown): number {
  const r = refOf(ref);
  if (r.provider === 'github') return scanFixture(repositoryName(r.source), readFixture(), (filters as { includePrereleases?: boolean } | undefined)?.includePrereleases === true).releases.length;
  return curseforge.scan(r.projectId, readFixture(), (filters ?? { types: ['release', 'beta', 'alpha'] }) as curseforge.Filters).length;
}
/** Render the most recently published eligible item of a configured source from an offline fixture. Read-only: no checkpoint, job or setting is written. */
export function previewSource(path: string, ref: unknown, readFixture: () => unknown): string {
  const r = refOf(ref), source = getSource(path, r), fixture = readFixture();
  if (source.provider === 'github') {
    const scan = scanFixture(repositoryName(source.source), fixture, source.filters.includePrereleases), eligible = new Set(scan.releases);
    let best: { item: Record<string, unknown>; time: number } | undefined;
    for (const page of record(fixture).pages as unknown[]) for (const raw of record(page).releases as unknown[]) {
      const item = record(raw);
      if (!eligible.has(positiveId(item.id))) continue;
      const time = githubAnnounce.publicationDate(String(item.published_at)).getTime();
      if (!best || time > best.time) best = { item, time };
    }
    if (!best) throw new BaselineError('Source has no eligible release to preview');
    return githubAnnounce.text(source.source, best.item, source.displayName).content;
  }
  const files = [...curseforge.scanFiles(source.projectId, fixture, source.filters).values()];
  if (!files.length) throw new BaselineError('Source has no eligible file to preview');
  const latest = files.reduce((a, b) => githubAnnounce.publicationDate(b.fileDate).getTime() > githubAnnounce.publicationDate(a.fileDate).getTime() ? b : a);
  if (latest.notes === undefined) throw new BaselineError('Latest file has no changelog to preview');
  return curseforge.render(latest, { projectId: source.projectId, displayName: source.displayName, channel: source.channel, filters: source.filters, enabled: source.enabled }, latest.notes).content;
}
/** Edit only the display name and destination. Filters are not editable: changing them could surface historic items, so remove and re-add (with a fresh baseline) instead. */
export function editSource(path: string, ref: unknown, change: unknown): SourceConfig {
  const r = refOf(ref), c = exact(change, ['displayName', 'channel']) as { displayName?: string; channel?: string };
  if (c.displayName === undefined && c.channel === undefined) throw new ConfigError('Provide displayName or channel to change');
  if (r.provider === 'github') github.edit(path, r.source, c); else curseforge.edit(path, r.projectId, c);
  return getSource(path, r);
}
/** Retry one failed announcement of a configured source (not ambiguous ones, which may already be posted). */
export function retryAnnouncement(path: string, ref: unknown, itemId: unknown): void {
  const r = refOf(ref), id = typeof itemId === 'string' && /^[1-9][0-9]{0,18}$/.test(itemId) ? BigInt(itemId) : undefined;
  if (id === undefined) throw new ConfigError('Invalid announcement ID');
  const source = getSource(path, r), db = new DatabaseSync(path);
  try { githubAnnounce.retryJob(db, source.provider, source.provider === 'github' ? source.source : source.projectId, id); } finally { db.close(); }
}
