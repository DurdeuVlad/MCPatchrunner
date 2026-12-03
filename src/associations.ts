/** Persist explicit associations for synthetic source fixtures, without editing posts. */
import { DatabaseSync } from 'node:sqlite';
import { BaselineError, positiveId, record, repositoryName, scanFixture } from './baseline.js';
import { scan, type Filters } from './curseforge.js';
import { transaction } from './announce.js';
import { canonicalGithubReleaseLink } from './github-link.js';
import { evidenceSchema, readEvidence } from './file-evidence.js';

export type Evidence = { kind: 'link' } | { kind: 'captured' } | { kind: 'owner'; releaseId: string };
type Sources = { githubId: bigint; prereleases: boolean; filters: Filters; channel: string };

function schema(db: DatabaseSync): void {
  evidenceSchema(db);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS source_pairs (
      project_id TEXT PRIMARY KEY REFERENCES cf_sources(project_id), repository TEXT NOT NULL REFERENCES sources(repository));
    CREATE TABLE IF NOT EXISTS release_associations (
      project_id TEXT NOT NULL REFERENCES source_pairs(project_id), file_id INTEGER NOT NULL,
      repository TEXT NOT NULL REFERENCES sources(repository), release_id INTEGER NOT NULL,
      evidence_kind TEXT NOT NULL CHECK(evidence_kind IN ('link','owner')), evidence_url TEXT NOT NULL,
      PRIMARY KEY(project_id,file_id));`);
}
function sources(db: DatabaseSync, repo: string, project: string): Sources {
  const q = db.prepare(`SELECT s.github_id,s.include_prereleases,d.channel AS github_channel,
    c.channel AS cf_channel,c.filters FROM sources s JOIN destinations d USING(repository)
    CROSS JOIN cf_sources c WHERE s.repository=? AND c.project_id=?`);
  q.setReadBigInts(true);
  const row = q.get(repo, project);
  if (!row || typeof row.github_channel !== 'string' || row.github_channel !== row.cf_channel) throw new BaselineError('Configured sources must share a destination');
  let filters: Filters;
  try { filters = JSON.parse(String(row.filters)) as Filters; } catch { throw new BaselineError('Invalid source filters'); }
  return { githubId: row.github_id as bigint, prereleases: row.include_prereleases === 1n, filters, channel: row.github_channel };
}

/** Pair one synthetic project to one configured repository. Existing pairs cannot be silently changed. */
export function pair(path: string, repository: string, projectId: string): void {
  const repo = repositoryName(repository), project = positiveId(projectId).toString(), db = new DatabaseSync(path);
  try { schema(db); transaction(db, () => {
    sources(db, repo, project);
    const existing = db.prepare('SELECT repository FROM source_pairs WHERE project_id=?').get(project);
    if (existing && existing.repository !== repo) throw new BaselineError('Mock project is already paired with another repository');
    db.prepare('INSERT OR IGNORE INTO source_pairs(project_id,repository) VALUES (?,?)').run(project, repo);
  }); } finally { db.close(); }
}

function releaseUrl(repo: string, item: Record<string, unknown>): string {
  if (typeof item.tag_name !== 'string' || !item.tag_name || typeof item.html_url !== 'string') throw new BaselineError('Release lacks a valid source URL');
  let url: URL, tag: string;
  try { url = new URL(item.html_url); tag = decodeURIComponent(url.pathname.slice(`/${repo}/releases/tag/`.length)); }
  catch { throw new BaselineError('Invalid source URL'); }
  const canonical = canonicalGithubReleaseLink(item.html_url);
  if (!canonical || !url.pathname.toLowerCase().startsWith(`/${repo}/releases/tag/`) || tag !== item.tag_name) throw new BaselineError('Invalid source URL');
  return canonical;
}

function capturedRelease(db: DatabaseSync, repo: string, project: string, file: bigint, byId: Map<bigint, Record<string, unknown>>): [bigint, string] {
  const stored = readEvidence(db, project, file);
  if (!stored || stored.status !== 'unique' || stored.links.length !== 1) throw new BaselineError('Captured file evidence is missing or not unique');
  const wanted = stored.links[0]!, matches = new Map<bigint, string>();
  for (const [id, item] of byId) {
    const candidateUrl = releaseUrl(repo, item);
    if (candidateUrl === wanted) matches.set(id, candidateUrl);
  }
  if (matches.size !== 1) throw new BaselineError('Captured file evidence is missing or ambiguous');
  return [...matches][0]!;
}

/** Inputs are complete local fixtures. `githubLinks` is a synthetic array, not a provider API field. */
export function associate(path: string, repository: string, projectId: string, fileId: string,
  readGithub: () => unknown, readCurseForge: () => unknown, evidence: Evidence): void {
  const repo = repositoryName(repository), project = positiveId(projectId).toString(), file = positiveId(fileId), db = new DatabaseSync(path);
  try {
    schema(db);
    const before = sources(db, repo, project);
    const pairing = db.prepare('SELECT repository FROM source_pairs WHERE project_id=?').get(project);
    if (!pairing || pairing.repository !== repo) throw new BaselineError('Sources must be explicitly paired first');
    const gh = readGithub(), cf = readCurseForge();
    const releases = scanFixture(repo, gh, before.prereleases);
    if (releases.id !== before.githubId) throw new BaselineError('Repository identity changed');
    const files = scan(project, cf, before.filters);
    if (!files.includes(file)) throw new BaselineError('Mock file is not eligible');
    let selectedFile: Record<string, unknown> | undefined;
    for (const page of record(cf).pages as unknown[]) for (const raw of record(page).files as unknown[]) {
      const item = record(raw);
      if (positiveId(item.id) !== file) continue;
      if (selectedFile && JSON.stringify(selectedFile) !== JSON.stringify(item)) throw new BaselineError('Conflicting duplicate mock file');
      selectedFile = item;
    }
    if (!selectedFile) throw new BaselineError('Mock file is missing');
    const eligible = new Set(releases.releases), byId = new Map<bigint, Record<string, unknown>>();
    for (const page of record(gh).pages as unknown[]) for (const raw of record(page).releases as unknown[]) {
      const item = record(raw), id = positiveId(item.id);
      if (!eligible.has(id)) continue;
      const previous = byId.get(id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(item)) throw new BaselineError('Conflicting duplicate release');
      byId.set(id, item);
    }
    let releaseId: bigint | undefined, url: string | undefined;
    if (evidence.kind === 'owner') {
      releaseId = positiveId(evidence.releaseId);
      const target = byId.get(releaseId);
      if (!target) throw new BaselineError('Owner mapping is not an eligible mock release');
      url = releaseUrl(repo, target);
    } else if (evidence.kind === 'link') {
      const rawLinks = selectedFile.githubLinks;
      if (!Array.isArray(rawLinks) || rawLinks.length === 0 || rawLinks.some(link => typeof link !== 'string')) throw new BaselineError('Mock file has no exact release link');
      const links = new Set<string>();
      for (const raw of rawLinks) {
        const canonical = canonicalGithubReleaseLink(raw as string);
        if (!canonical) throw new BaselineError('Mock file has no exact release link');
        links.add(canonical);
      }
      const matches = new Map<bigint, string>();
      for (const [id, item] of byId) {
        const candidateUrl = releaseUrl(repo, item);
        if (links.has(candidateUrl)) matches.set(id, candidateUrl);
      }
      if (matches.size !== 1 || links.size !== 1) throw new BaselineError('Release link is missing or ambiguous');
      [releaseId, url] = [...matches][0]!;
    } else if (evidence.kind !== 'captured') throw new BaselineError('Unsupported evidence');
    const storedKind = evidence.kind === 'captured' ? 'link' : evidence.kind;
    transaction(db, () => {
      const current = sources(db, repo, project);
      const currentPair = db.prepare('SELECT repository FROM source_pairs WHERE project_id=?').get(project);
      if (currentPair?.repository !== repo || current.githubId !== before.githubId || current.prereleases !== before.prereleases || current.channel !== before.channel || JSON.stringify(current.filters) !== JSON.stringify(before.filters)) throw new BaselineError('Source configuration changed; retry');
      if (evidence.kind === 'captured') [releaseId, url] = capturedRelease(db, repo, project, file, byId);
      if (releaseId === undefined || url === undefined) throw new BaselineError('Unsupported evidence');
      const existing = db.prepare('SELECT repository,release_id,evidence_kind,evidence_url FROM release_associations WHERE project_id=? AND file_id=?');
      existing.setReadBigInts(true); const row = existing.get(project, file);
      const existingUrl = typeof row?.evidence_url === 'string' ? canonicalGithubReleaseLink(row.evidence_url) ?? row.evidence_url : row?.evidence_url;
      if (row && (row.repository !== repo || row.release_id !== releaseId || row.evidence_kind !== storedKind || existingUrl !== url)) throw new BaselineError('Mock file already has a conflicting association');
      db.prepare('INSERT OR IGNORE INTO release_associations VALUES (?,?,?,?,?,?)').run(project, file, repo, releaseId, storedKind, url);
    });
  } finally { db.close(); }
}
