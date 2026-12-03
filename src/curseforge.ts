/** Synthetic local fixtures only; this is not a CurseForge API contract. */
import { DatabaseSync } from 'node:sqlite';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { positiveId, record } from './baseline.js';
import { channelId, ConfigError, displayName } from './config.js';
import { transaction, publicationDate, deliverShared, resolveShared, retryFailedShared, type Sink } from './announce.js';
import { captureEvidence, evidenceSchema, type FileEvidence } from './file-evidence.js';

export type Filters = { types: ('release' | 'beta' | 'alpha')[]; loader?: string; gameVersion?: string };
export type Source = { projectId: string; displayName: string; channel: string; filters: Filters; enabled: boolean };

function projectId(id: string): string { return positiveId(id).toString(); }
function optionalFilter(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[\x00-\x1f\x7f]/.test(value) || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) throw new ConfigError('Invalid mock filter');
  return value.trim();
}
function validateFilters(value: Filters): Filters {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['types', 'loader', 'gameVersion'].includes(k)) || !Array.isArray(value.types) || !value.types.length || value.types.some(t => !['release', 'beta', 'alpha'].includes(t)) || new Set(value.types).size !== value.types.length) throw new ConfigError('Choose valid release types');
  const loader = optionalFilter(value.loader), gameVersion = optionalFilter(value.gameVersion);
  return { types: [...value.types].sort(), ...(loader === undefined ? {} : { loader }), ...(gameVersion === undefined ? {} : { gameVersion }) };
}
function schema(db: DatabaseSync): void {
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS cf_sources (project_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, channel TEXT NOT NULL,
      filters TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), version INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS cf_seen_files (project_id TEXT NOT NULL REFERENCES cf_sources(project_id),
      file_id INTEGER NOT NULL, PRIMARY KEY(project_id,file_id));
    CREATE TABLE IF NOT EXISTS cf_announcements (project_id TEXT NOT NULL REFERENCES cf_sources(project_id), file_id INTEGER NOT NULL,
      published TEXT NOT NULL, content TEXT NOT NULL, channel TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','inflight','sent','ambiguous','failed')),
      message_id TEXT, reason TEXT, retry_at REAL NOT NULL DEFAULT 0, PRIMARY KEY(project_id,file_id));`);
  evidenceSchema(db);
}

/** Contiguous pages and explicit availability are mock conventions, not provider fields. */
export function scan(project: string, value: unknown, filters: Filters): bigint[] {
  const fixture = record(value), f = validateFilters(filters);
  if (typeof fixture.projectId !== 'string' || projectId(fixture.projectId) !== project || fixture.public !== true) throw new ConfigError('Mock project is invalid or not public');
  if (!Array.isArray(fixture.pages) || !fixture.pages.length) throw new ConfigError('Incomplete mock scan');
  const unique = new Map<bigint, string>(), eligible = new Set<bigint>();
  for (let i = 0; i < fixture.pages.length; i++) {
    const page = record(fixture.pages[i]);
    if (page.error !== undefined) throw new ConfigError('Mock page failed');
    if (page.next !== (i + 1 < fixture.pages.length ? i + 2 : null) || !Array.isArray(page.files)) throw new ConfigError('Incomplete mock pagination');
    for (const raw of page.files) {
      const file = record(raw), id = positiveId(file.id);
      if (typeof file.available !== 'boolean' || typeof file.type !== 'string' || !['release', 'beta', 'alpha'].includes(file.type)) throw new ConfigError('Invalid mock file');
      const loader = optionalFilter(file.loader), gameVersion = optionalFilter(file.gameVersion);
      const signature = JSON.stringify([file.available, file.type, loader ?? null, gameVersion ?? null]);
      if (unique.has(id) && unique.get(id) !== signature) throw new ConfigError('Conflicting duplicate mock file');
      unique.set(id, signature);
      if (file.available && f.types.includes(file.type as Filters['types'][number]) && (!f.loader || f.loader === loader) && (!f.gameVersion || f.gameVersion === gameVersion)) eligible.add(id);
    }
  }
  return [...eligible];
}
function snapshot(db: DatabaseSync, id: string): { source: Source; version: bigint } {
  const query = db.prepare('SELECT display_name,channel,filters,enabled,version FROM cf_sources WHERE project_id=?'); query.setReadBigInts(true);
  const row = query.get(id);
  if (!row) throw new ConfigError('Mock project does not exist');
  return { source: { projectId: id, displayName: String(row.display_name), channel: String(row.channel), filters: validateFilters(JSON.parse(String(row.filters)) as Filters), enabled: row.enabled === 1n }, version: row.version as bigint };
}
export function add(path: string, id: string, name: string, channel: string, filters: Filters, readFixture: () => unknown): void {
  const project = projectId(id), label = displayName(name), destination = channelId(channel), validated = validateFilters(filters);
  const files = scan(project, readFixture(), validated), db = new DatabaseSync(path);
  try { schema(db); transaction(db, () => {
    if (db.prepare('SELECT 1 FROM cf_sources WHERE project_id=?').get(project)) throw new ConfigError('Mock project already exists');
    db.prepare('INSERT INTO cf_sources(project_id,display_name,channel,filters,enabled) VALUES (?,?,?,?,1)').run(project, label, destination, JSON.stringify(validated));
    const insert = db.prepare('INSERT INTO cf_seen_files VALUES (?,?)'); for (const file of files) insert.run(project, file);
  }); } finally { db.close(); }
}
export function get(path: string, id: string): Source {
  const project = projectId(id), db = new DatabaseSync(path);
  try { schema(db); return snapshot(db, project).source; } finally { db.close(); }
}
export function pause(path: string, id: string): void {
  const project = projectId(id), db = new DatabaseSync(path);
  try { schema(db); transaction(db, () => {
    if (db.prepare("SELECT 1 FROM cf_announcements WHERE project_id=? AND state='inflight'").get(project)) throw new ConfigError('Cannot pause while a send is in flight');
    const result = db.prepare('UPDATE cf_sources SET enabled=0,version=version+1 WHERE project_id=? AND enabled=1').run(project);
    if (result.changes !== 1) throw new ConfigError('Mock project is missing or already paused');
  }); } finally { db.close(); }
}
function readScan(path: string, id: string, readFixture: () => unknown, wantEnabled: boolean): { files: bigint[]; version: bigint } {
  const project = projectId(id), db = new DatabaseSync(path);
  try { schema(db); const before = snapshot(db, project);
    if (before.source.enabled !== wantEnabled) throw new ConfigError(wantEnabled ? 'Mock project is paused' : 'Mock project must be paused');
    return { files: scan(project, readFixture(), before.source.filters), version: before.version };
  } finally { db.close(); }
}
/** Inspect eligible IDs only while enabled; no IDs are marked or announced. */
export function scanActive(path: string, id: string, readFixture: () => unknown): bigint[] {
  const project = projectId(id), result = readScan(path, project, readFixture, true), db = new DatabaseSync(path);
  try { schema(db); return transaction(db, () => {
    const current = snapshot(db, project);
    if (!current.source.enabled || current.version !== result.version) throw new ConfigError('Mock project state changed during scan; retry');
    const seen = db.prepare('SELECT 1 FROM cf_seen_files WHERE project_id=? AND file_id=?');
    return result.files.filter(file => !seen.get(project, file));
  }); } finally { db.close(); }
}
const MAX_NOTES_CHARACTERS = Math.floor(65536 / 3);
function boundedNotes(html: string): { html: string; truncated: boolean } {
  return html.length <= MAX_NOTES_CHARACTERS ? { html, truncated: false } : { html: html.slice(0, MAX_NOTES_CHARACTERS), truncated: true };
}
/** Convert a bounded fragment once; malformed HTML is inert data and parser failure means no notes. */
function htmlText(input: string): string {
  const { html, truncated } = boundedNotes(input);
  let tree: DefaultTreeAdapterTypes.Node;
  try { tree = parseFragment(html); } catch { return 'Release notes could not be parsed safely; read the full file.'; }
  type Work = { node: DefaultTreeAdapterTypes.Node } | { close: string };
  const pending: Work[] = [{ node: tree }], output: string[] = [];
  while (pending.length) {
    const work = pending.pop()!;
    if ('close' in work) { if (/^(p|li|h[1-6])$/.test(work.close)) output.push('\n'); continue; }
    const node = work.node;
    if ('value' in node) { output.push(node.value); continue; }
    const tag = 'tagName' in node ? node.tagName : '';
    if (['script', 'style', 'template'].includes(tag)) continue;
    if (/^h[1-6]$/.test(tag)) output.push('\n## ');
    else if (tag === 'li') output.push('\n- ');
    else if (tag === 'br') output.push('\n');
    if ('childNodes' in node) {
      if (tag) pending.push({ close: tag });
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push({ node: node.childNodes[i]! });
    }
  }
  const text = output.join('').replace(/\n{3,}/g, '\n\n').trim();
  return truncated ? `${text}\nRelease notes were truncated before parsing; read the full file.` : text;
}
/** Render synthetic fields as inert plain text; never request a source link. */
function render(project: string, file: Record<string, unknown>, source: Source): { published: string; content: string } {
  const id = positiveId(file.id).toString();
  if (typeof file.name !== 'string' || !file.name.trim() || typeof file.url !== 'string' || typeof file.publishedAt !== 'string' || (file.notes != null && typeof file.notes !== 'string')) throw new ConfigError('Invalid mock file details');
  let url: URL; try { url = new URL(file.url); } catch { throw new ConfigError('Invalid mock file link'); }
  if (file.url !== url.href || url.protocol !== 'https:' || url.host !== 'www.curseforge.com' || url.username || url.password || url.search || url.hash || url.pathname !== `/projects/${project}/files/${id}`) throw new ConfigError('Invalid mock file link');
  const date = publicationDate(file.publishedAt);
  const heading = `${source.displayName} — ${file.name.slice(0, 150)}\n`, suffix = `\nFull file: ${file.url}`;
  if (heading.length + suffix.length > 1850) throw new ConfigError('Mock file link or name is too long');
  let notes = typeof file.notes === 'string' ? htmlText(file.notes) : '';
  if (!notes) notes = 'No release notes were provided.';
  const limit = 2000 - heading.length - suffix.length;
  if (notes.length > limit) {
    const warnings: string[] = []; let section = false;
    for (const line of notes.split(/\r?\n/)) {
      const warning = /\b(breaking|upgrade|migration|warning|important)\b/i.test(line);
      if (/^\s*#{1,6}\s+/.test(line)) section = warning;
      if (warning || section) warnings.push(line.trim());
    }
    notes = 'Release notes are too long to display here; see the full file for all changes and warnings.';
    const omission = '\nSome warning text was omitted; read the full file.';
    for (const warning of warnings) {
      const room = limit - notes.length - omission.length - 1;
      if (warning.length > room) { notes += '\n' + warning.slice(0, Math.max(0, room - 1)) + '…' + omission; break; }
      notes += '\n' + warning;
    }
  }
  return { published: date.toISOString(), content: heading + notes + suffix };
}
function items(project: string, fixture: unknown, filters: Filters): Map<bigint, Record<string, unknown>> {
  const eligible = new Set(scan(project, fixture, filters)), items = new Map<bigint, Record<string, unknown>>();
  for (const page of record(fixture).pages as unknown[]) for (const raw of record(page).files as unknown[]) {
    const file = record(raw), id = positiveId(file.id);
    if (!eligible.has(id)) continue;
    const old = items.get(id);
    if (old && JSON.stringify(old) !== JSON.stringify(file)) throw new ConfigError('Conflicting duplicate mock file');
    items.set(id, file);
  }
  return items;
}
function store(db: DatabaseSync, id: string, source: Source, files: Map<bigint, Record<string, unknown>>, cutoff?: number, now?: number, confirm = false): number {
  const pending: { id: bigint; rendered: { published: string; content: string } | null; evidence: FileEvidence | null }[] = [];
  for (const [fileId, file] of files) {
    if (db.prepare('SELECT 1 FROM cf_seen_files WHERE project_id=? AND file_id=?').get(id, fileId)) continue;
    let rendered: { published: string; content: string } | null = null;
    if (cutoff !== undefined) {
      if (typeof file.publishedAt !== 'string') throw new ConfigError('Invalid publication date');
      const date = publicationDate(file.publishedAt).getTime();
      if (now !== undefined && date > now) throw new ConfigError('Mock file publication time is in the future');
      if (date >= cutoff) rendered = render(id, file, source);
    } else rendered = render(id, file, source);
    const evidence = rendered ? captureEvidence(id, fileId, file.url as string, file.notes, file.githubLinks) : null;
    pending.push({ id: fileId, rendered, evidence });
  }
  const queued = Number(db.prepare("SELECT COUNT(*) AS n FROM cf_announcements WHERE project_id=? AND state='queued'").get(id)!.n);
  const count = pending.filter(x => x.rendered !== null).length;
  if (now !== undefined && queued + count > 5 && !confirm) throw new ConfigError(`Resume would release ${queued + count} queued announcements; confirm burst`);
  const seen = db.prepare('INSERT INTO cf_seen_files VALUES (?,?)');
  const job = db.prepare("INSERT INTO cf_announcements(project_id,file_id,published,content,channel,state) VALUES (?,?,?,?,?,'queued')");
  const evidence = db.prepare('INSERT INTO cf_file_evidence VALUES (?,?,?,?,?,?)');
  for (const item of pending) { seen.run(id,item.id); if (item.rendered && item.evidence) {
    job.run(id,item.id,item.rendered.published,item.rendered.content,source.channel);
    evidence.run(id,item.id,item.evidence.sourceUrl,JSON.stringify(item.evidence.links),item.evidence.status,item.evidence.provenance);
  } }
  return count;
}
export function enqueue(path: string, id: string, readFixture: () => unknown): number {
  const project = projectId(id), db = new DatabaseSync(path);
  try { schema(db); const before = snapshot(db, project);
    if (!before.source.enabled) throw new ConfigError('Mock project is paused');
    const files = items(project, readFixture(), before.source.filters);
    return transaction(db, () => { const current = snapshot(db,project);
      if (!current.source.enabled || current.version !== before.version) throw new ConfigError('Mock project state changed during scan; retry');
      return store(db,project,current.source,files);
    });
  } finally { db.close(); }
}
export function deliver(path: string, id: string, sink: Sink, now = Date.now()/1000): string {
  const project = projectId(id), db = new DatabaseSync(path);
  try { schema(db); return deliverShared(db,'curseforge',project,sink,now,() => snapshot(db,project).source.enabled); } finally { db.close(); }
}
export function resolve(path: string, id: string, fileId: string, resolution: { delivered: string } | { retry: true }, workersStopped: boolean, selectedOutboxId?: string): void {
  const db = new DatabaseSync(path); try { schema(db); resolveShared(db,'curseforge',projectId(id),positiveId(fileId),resolution,workersStopped,selectedOutboxId); } finally { db.close(); }
}
export function retryFailed(path: string, id: string): void {
  const db = new DatabaseSync(path); try { schema(db); retryFailedShared(db,'curseforge',projectId(id)); } finally { db.close(); }
}
/** Default skip preserves jobs; catch-up is explicit and bounded. */
export function resume(path: string, id: string, readFixture: () => unknown, options: { catchUp?: boolean; confirmBurst?: boolean; now?: number } = {}): number {
  if ((options.catchUp !== undefined && typeof options.catchUp !== 'boolean') || (options.confirmBurst !== undefined && typeof options.confirmBurst !== 'boolean')) throw new ConfigError('Resume options must be boolean');
  const project = projectId(id), db = new DatabaseSync(path);
  try { schema(db); const before = snapshot(db,project);
    if (before.source.enabled) throw new ConfigError('Mock project must be paused');
    const fixture = readFixture(), files = items(project,fixture,before.source.filters), now = options.now ?? Date.now();
    if (!Number.isFinite(now)) throw new ConfigError('Invalid current time');
    return transaction(db, () => { const current = snapshot(db,project);
      if (current.source.enabled || current.version !== before.version) throw new ConfigError('Mock project state changed during scan; retry');
      let count = 0;
      if (options.catchUp) count = store(db,project,current.source,files,now - 7*86400000,now,options.confirmBurst);
      else {
        const queued = Number(db.prepare("SELECT COUNT(*) AS n FROM cf_announcements WHERE project_id=? AND state='queued'").get(project)!.n);
        if (queued > 5 && !options.confirmBurst) throw new ConfigError(`Resume would release ${queued} queued announcements; confirm burst`);
        const insert = db.prepare('INSERT OR IGNORE INTO cf_seen_files VALUES (?,?)'); for (const file of files.keys()) insert.run(project,file);
      }
      db.prepare('UPDATE cf_sources SET enabled=1,version=version+1 WHERE project_id=?').run(project);
      return count;
    });
  } finally { db.close(); }
}
