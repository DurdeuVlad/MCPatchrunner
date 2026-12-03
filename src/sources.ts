/** One validated, provider-discriminated configuration service over the GitHub and CurseForge mock sources. Reads never contain credentials. */
import * as github from './config.js';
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
