import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { DatabaseSync } from 'node:sqlite';
import { positiveId } from './baseline.js';
import { ConfigError } from './config.js';

export type FileEvidence = { sourceUrl: string; links: string[]; status: 'none' | 'unique' | 'ambiguous' | 'invalid'; provenance: 'synthetic-html' };
const MAX_BYTES = 65536, MAX_LINKS = 32, MAX_URL_BYTES = 2048;

/** Candidates are never fetched; exact release identity is verified by the later association step. */
function candidate(value: string): string | null {
  if (value.includes('?') || value.includes('#') || Buffer.byteLength(value, 'utf8') > MAX_URL_BYTES) return null;
  try {
    const u = new URL(value);
    const match = /^\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]+)\/releases\/tag\/(.+)$/.exec(u.pathname);
    if (u.protocol !== 'https:' || u.host !== 'github.com' || u.username || u.password || u.search || u.hash || !match || ['.', '..'].includes(match[2]!)) return null;
    const canonical = `https://github.com/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}/releases/tag/${match[3]!}`;
    return Buffer.byteLength(canonical, 'utf8') <= MAX_URL_BYTES ? canonical : null;
  } catch { return null; }
}

function canonicalSource(project: string, fileId: bigint, sourceUrl: string): string {
  if (project !== positiveId(project).toString() || typeof fileId !== 'bigint' || fileId < 1n || fileId > 9223372036854775807n) throw new ConfigError('Invalid mock file identity');
  let source: URL;
  try { source = new URL(sourceUrl); } catch { throw new ConfigError('Invalid mock file link'); }
  if (sourceUrl !== source.href || source.protocol !== 'https:' || source.host !== 'www.curseforge.com' || source.username || source.password || source.search || source.hash || source.pathname !== `/projects/${project}/files/${fileId}`) throw new ConfigError('Invalid mock file link');
  return sourceUrl;
}

export function captureEvidence(project: string, fileId: bigint, sourceUrl: string, notes: unknown, supplied: unknown): FileEvidence {
  const invalid = (): FileEvidence => ({ sourceUrl, links: [], status: 'invalid', provenance: 'synthetic-html' });
  canonicalSource(project, fileId, sourceUrl);
  if (notes != null && typeof notes !== 'string') return invalid();
  const html = notes ?? '';
  if (Buffer.byteLength(html, 'utf8') > MAX_BYTES) return invalid();
  let bad = false;
  const links = new Set<string>();
  let tree: DefaultTreeAdapterTypes.Node;
  try { tree = parseFragment(html, { onParseError: () => { bad = true; } }); }
  catch { return invalid(); }
  const pending: DefaultTreeAdapterTypes.Node[] = [tree];
  while (pending.length && !bad) {
    const node = pending.pop()!;
    if ('tagName' in node) {
      if (['script', 'style', 'template'].includes(node.tagName)) continue;
      if (node.tagName === 'a') {
        const href = node.attrs.find(a => a.name === 'href')?.value;
        const link = href === undefined ? null : candidate(href);
        if (link) { links.add(link); if (links.size > MAX_LINKS) { bad = true; break; } }
      }
    }
    if ('childNodes' in node) pending.push(...node.childNodes);
  }
  if (bad) return invalid();
  if (supplied !== undefined) {
    if (!Array.isArray(supplied) || supplied.length > MAX_LINKS) return invalid();
    const given = new Set<string>();
    for (const v of supplied) { if (typeof v !== 'string') return invalid(); const link = candidate(v); if (!link) return invalid(); given.add(link); }
    if (given.size !== links.size || [...given].some(link => !links.has(link))) {
      const all = [...new Set([...links, ...given])].sort();
      return all.length > MAX_LINKS ? invalid() : { sourceUrl, links: all, status: 'ambiguous', provenance: 'synthetic-html' };
    }
  }
  const found = [...links].sort();
  return { sourceUrl, links: found, status: found.length === 0 ? 'none' : found.length === 1 ? 'unique' : 'ambiguous', provenance: 'synthetic-html' };
}

export function evidenceSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS cf_file_evidence (project_id TEXT NOT NULL, file_id INTEGER NOT NULL,
    source_url TEXT NOT NULL, candidate_links TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('none','unique','ambiguous','invalid')),
    provenance TEXT NOT NULL CHECK(provenance='synthetic-html'), PRIMARY KEY(project_id,file_id), FOREIGN KEY(project_id,file_id) REFERENCES cf_announcements(project_id,file_id));`);
}
function storedEvidence(row: Record<string, unknown>, project: string, fileId: bigint): FileEvidence {
  if (typeof row.source_url !== 'string' || row.provenance !== 'synthetic-html' || !['none','unique','ambiguous','invalid'].includes(String(row.status)) || typeof row.candidate_links !== 'string') throw new ConfigError('Stored mock evidence is invalid');
  let parsed: unknown;
  try { parsed = JSON.parse(row.candidate_links); } catch { throw new ConfigError('Stored mock evidence is invalid'); }
  if (!Array.isArray(parsed) || parsed.length > MAX_LINKS) throw new ConfigError('Stored mock evidence is invalid');
  for (const link of parsed) if (typeof link !== 'string' || candidate(link) !== link) throw new ConfigError('Stored mock evidence is invalid');
  const links = parsed as string[], status = row.status as FileEvidence['status'];
  if (new Set(links).size !== links.length || links.some((link, index) => index > 0 && links[index - 1]! >= link) || ((status === 'none' || status === 'invalid') && links.length !== 0) || (status === 'unique' && links.length !== 1) || (status === 'ambiguous' && links.length === 0)) throw new ConfigError('Stored mock evidence is invalid');
  return { sourceUrl: canonicalSource(project, fileId, row.source_url), links, status, provenance: 'synthetic-html' };
}
export function inspectEvidence(path: string, project: string, fileId: string): FileEvidence | null {
  const projectKey = positiveId(project).toString(), fileKey = positiveId(fileId), db = new DatabaseSync(path);
  try {
    evidenceSchema(db);
    const row = db.prepare('SELECT source_url,candidate_links,status,provenance FROM cf_file_evidence WHERE project_id=? AND file_id=?').get(projectKey,fileKey);
    return row ? storedEvidence(row, projectKey, fileKey) : null;
  } finally { db.close(); }
}
