/** Import an explicitly verified project list. Nothing is discovered or guessed: an entry is enrolled only when it carries ownership and license verification plus
 *  evidence links, and every enrolled source is baselined first. Entries marked `enroll: false` are an opt-out. Provider data comes from an injected offline reader. */
import { pair } from './associations.js';
import { addSource, checkSource, getSource, type SourceRef } from './sources.js';
import { BaselineError } from './baseline.js';

export type VerifiedEntry = {
  name: string; enroll?: boolean; fork: boolean; unknown?: string[];
  github?: { repository: string }; curseforge?: { projectId: string };
  verified?: { ownership?: boolean; license?: string; forkAuthorized?: boolean; evidence?: string[] };
};
export type VerifiedList = { version: 1; entries: VerifiedEntry[] };
export type EntryResult = { name: string; status: 'enrolled' | 'already-enrolled' | 'opted-out' | 'rejected' | 'failed' | 'would-enroll'; reasons: string[] };
export type EnrollOptions = { channel: string; readFixture: (ref: SourceRef) => unknown; dryRun?: boolean };

const entryKeys = ['name', 'enroll', 'fork', 'unknown', 'github', 'curseforge', 'verified'], verifiedKeys = ['ownership', 'license', 'forkAuthorized', 'evidence'];
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function problems(entry: unknown): string[] {
  if (!isObject(entry)) return ['entry must be an object'];
  const out: string[] = [], extra = Object.keys(entry).filter(k => !entryKeys.includes(k));
  if (extra.length) out.push(`unknown field: ${extra[0]}`);
  if (typeof entry.name !== 'string' || !entry.name.trim()) out.push('name is required');
  if (typeof entry.fork !== 'boolean') out.push('fork must be stated as true or false');
  if (!isObject(entry.github) && !isObject(entry.curseforge)) out.push('at least one verified source (github or curseforge) is required');
  if (entry.github !== undefined && !(isObject(entry.github) && typeof entry.github.repository === 'string')) out.push('github.repository must be text');
  if (entry.curseforge !== undefined && !(isObject(entry.curseforge) && typeof entry.curseforge.projectId === 'string')) out.push('curseforge.projectId must be text');
  const v = entry.verified;
  if (!isObject(v)) { out.push('verification record is missing'); return out; }
  if (Object.keys(v).some(k => !verifiedKeys.includes(k))) out.push('unknown verification field');
  if (v.ownership !== true) out.push('ownership is not verified');
  if (typeof v.license !== 'string' || !v.license.trim() || /^(unknown|none|noassertion|unverified)$/i.test(v.license.trim())) out.push('open-source license is not verified');
  if (!Array.isArray(v.evidence) || !v.evidence.length || v.evidence.length > 10 || v.evidence.some(e => typeof e !== 'string' || !/^https:\/\/[^\s]+$/.test(e))) out.push('evidence must be 1–10 https links');
  if (entry.fork === true && v.forkAuthorized !== true) out.push('fork is not authorized for publishing');
  return out;
}
const github = (e: VerifiedEntry): SourceRef | undefined => e.github ? { provider: 'github', source: e.github.repository } : undefined;
const forge = (e: VerifiedEntry): SourceRef | undefined => e.curseforge ? { provider: 'curseforge', projectId: e.curseforge.projectId } : undefined;
const exists = (path: string, ref: SourceRef) => { try { getSource(path, ref); return true; } catch { return false; } };

/** Enroll verified entries one by one; a failing entry never blocks the others. */
export function importVerifiedList(path: string, list: unknown, options: EnrollOptions): EntryResult[] {
  if (!isObject(list) || list.version !== 1 || !Array.isArray(list.entries)) throw new BaselineError('Verified list must be {version: 1, entries: [...]}');
  const names = new Set<string>(), repos = new Set<string>(), projects = new Set<string>();
  return (list.entries as unknown[]).map((raw, index): EntryResult => {
    const name = isObject(raw) && typeof raw.name === 'string' ? raw.name : `entry ${index + 1}`;
    if (isObject(raw) && raw.enroll === false) return { name, status: 'opted-out', reasons: Array.isArray(raw.unknown) ? raw.unknown.map(String) : [] };
    const reasons = problems(raw);
    const entry = raw as VerifiedEntry;
    const key = (v: string | undefined, seen: Set<string>, label: string) => { if (v === undefined) return; const k = v.toLowerCase(); if (seen.has(k)) reasons.push(`duplicate ${label}`); seen.add(k); };
    if (!reasons.length) { key(entry.name, names, 'name'); key(entry.github?.repository, repos, 'repository'); key(entry.curseforge?.projectId, projects, 'project ID'); }
    if (reasons.length) return { name, status: 'rejected', reasons };
    const refs = [github(entry), forge(entry)].filter((r): r is SourceRef => r !== undefined);
    const present = refs.filter(r => exists(path, r));
    if (present.length === refs.length) return { name, status: 'already-enrolled', reasons: [] };
    const spec = (ref: SourceRef): { provider: string; source?: string; projectId?: string; displayName: string; channel: string; filters: Record<string, unknown> } => ref.provider === 'github'
      ? { provider: 'github', source: ref.source, displayName: entry.name, channel: options.channel, filters: { includePrereleases: false } }
      : { provider: 'curseforge', projectId: ref.projectId, displayName: entry.name, channel: options.channel, filters: { types: ['release'] } };
    const todo = refs.filter(r => !present.includes(r));
    try {
      const planned = todo.map(ref => ({ spec: spec(ref), fixture: options.readFixture(ref) }));
      for (const { spec: sp, fixture } of planned) checkSource(sp.provider === 'github' ? { provider: 'github', source: sp.source } : { provider: 'curseforge', projectId: sp.projectId }, () => fixture, sp.filters);
      if (!options.dryRun) {
        for (const { spec: sp, fixture } of planned) addSource(path, sp, () => fixture);
        if (refs.length === 2) pair(path, entry.github!.repository, entry.curseforge!.projectId);
      }
    } catch (error) { return { name, status: 'failed', reasons: [error instanceof Error ? error.message : 'unknown error'] }; }
    return { name, status: options.dryRun ? 'would-enroll' : 'enrolled', reasons: [] };
  });
}
