/** Offline adapter for fixture bundles whose nested responses mirror documented CurseForge Core envelopes. No HTTP is performed. */
import { DatabaseSync } from 'node:sqlite';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { positiveId, record, type RecordValue } from './baseline.js';
import { channelId, ConfigError, displayName } from './config.js';
import { transaction, publicationDate, assertDestinationEditable, deliverShared, resolveShared, retryFailedShared, type Sink } from './announce.js';
import { captureEvidence, evidenceSchema, type FileEvidence } from './file-evidence.js';

export type Filters = { types: ('release' | 'beta' | 'alpha')[]; loader?: string; gameVersion?: string };
export type Source = { projectId: string; displayName: string; channel: string; filters: Filters; enabled: boolean };
export type CoreFile = {
  id: bigint; displayName: string; fileName: string; releaseType: Filters['types'][number]; fileStatus: number;
  fileDate: string; gameVersions: string[]; downloadUrl: string; sourceUrl: string; isAvailable: boolean; notes?: string;
};

function projectId(id: string): string {
  const parsed = positiveId(id);
  if (parsed > 4294967295n) throw new ConfigError('Invalid mock project ID');
  return parsed.toString();
}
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
      message_id TEXT, reason TEXT, retry_at REAL NOT NULL DEFAULT 0, PRIMARY KEY(project_id,file_id));
    CREATE TABLE IF NOT EXISTS cf_announcement_members (project_id TEXT NOT NULL, file_id INTEGER NOT NULL, member_file_id INTEGER NOT NULL,
      PRIMARY KEY(project_id,file_id,member_file_id), UNIQUE(project_id,member_file_id), FOREIGN KEY(project_id,file_id) REFERENCES cf_announcements(project_id,file_id));`);
  evidenceSchema(db);
}

function uint32(value: unknown, label: string): bigint {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 4294967295) throw new ConfigError(`Invalid mock ${label}`);
  return BigInt(value);
}
function integer(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new ConfigError(`Invalid mock ${label}`);
  return value;
}
function printable(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value) || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) throw new ConfigError(`Invalid mock ${label}`);
  return value;
}
function websiteUrl(value: unknown): string {
  const input = printable(value, 'mod website URL', 1024), text = input.endsWith('/') ? input.slice(0, -1) : input;
  let url: URL;
  try { url = new URL(text); } catch { throw new ConfigError('Invalid mock mod website URL'); }
  const segments = url.pathname.slice(1).split('/');
  if (text !== url.href || url.protocol !== 'https:' || url.host !== 'www.curseforge.com' || url.username || url.password || url.search || url.hash || segments.length < 3 || segments.some(part => !part || part === '.' || part === '..')) throw new ConfigError('Invalid mock mod website URL');
  return text;
}
function downloadUrl(value: unknown): string {
  if (value === '') return '';
  const text = printable(value, 'file download URL', 1024);
  let url: URL;
  try { url = new URL(text); } catch { throw new ConfigError('Invalid mock file download URL'); }
  if (text !== url.href || url.protocol !== 'https:' || url.username || url.password || url.hash) throw new ConfigError('Invalid mock file download URL');
  return text;
}
function gameVersions(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 32) throw new ConfigError('Invalid mock game versions');
  const versions = value.map(item => printable(item, 'game version', 100));
  if (new Set(versions).size !== versions.length || versions.join(', ').length > 300) throw new ConfigError('Invalid mock game versions');
  return versions;
}
function changelogs(fixture: RecordValue): Map<bigint, string> {
  const result = new Map<bigint, string>();
  if (fixture.changelogs === undefined) return result;
  const all = record(fixture.changelogs);
  for (const [key, raw] of Object.entries(all)) {
    if (!/^[1-9][0-9]{0,9}$/.test(key)) throw new ConfigError('Invalid mock changelog identity');
    const envelope = record(raw);
    if (typeof envelope.data !== 'string') throw new ConfigError('Mock changelog failed');
    result.set(uint32(Number(key), 'changelog file ID'), envelope.data);
  }
  return result;
}
const releaseTypes = new Map<number, Filters['types'][number]>([[1, 'release'], [2, 'beta'], [3, 'alpha']]);
const fileStatuses = new Set(Array.from({ length: 23 }, (_, index) => index + 1));
function coreFile(raw: RecordValue, project: string, gameId: bigint, website: string, notes: Map<bigint, string>): CoreFile {
  const id = uint32(raw.id, 'file ID');
  if (uint32(raw.modId, 'file mod ID') !== BigInt(project) || uint32(raw.gameId, 'file game ID') !== gameId) throw new ConfigError('Mock project identity mismatch');
  const releaseType = typeof raw.releaseType === 'number' ? releaseTypes.get(raw.releaseType) : undefined;
  if (!releaseType || typeof raw.fileStatus !== 'number' || !fileStatuses.has(raw.fileStatus)) throw new ConfigError('Invalid mock file type or status');
  const fileDate = printable(raw.fileDate, 'file date', 100);
  publicationDate(fileDate);
  const fileName = printable(raw.fileName, 'file name', 255);
  if (/[\\/]/.test(fileName)) throw new ConfigError('Invalid mock file name');
  if (typeof raw.isAvailable !== 'boolean') throw new ConfigError('Invalid mock file availability');
  return {
    id,
    displayName: printable(raw.displayName, 'file display name', 200),
    fileName,
    releaseType,
    fileStatus: raw.fileStatus,
    fileDate,
    gameVersions: gameVersions(raw.gameVersions),
    downloadUrl: downloadUrl(raw.downloadUrl),
    sourceUrl: `${website}/files/${id}`,
    isAvailable: raw.isAvailable,
    ...(notes.has(id) ? { notes: notes.get(id)! } : {})
  };
}
/** Validate one offline bundle of Core-shaped mod, paginated-file and per-file changelog envelopes.
 *  `fileStatus` is validated as documented data but never treated as proof of public visibility. */
function normalize(project: string, value: unknown): Map<bigint, CoreFile> {
  const fixture = record(value), modEnvelope = record(fixture.mod), mod = record(modEnvelope.data);
  if (uint32(mod.id, 'mod ID') !== BigInt(project)) throw new ConfigError('Mock project identity mismatch');
  const gameId = uint32(mod.gameId, 'mod game ID'), website = websiteUrl(record(mod.links).websiteUrl), notes = changelogs(fixture);
  if (!Array.isArray(fixture.filePages) || !fixture.filePages.length) throw new ConfigError('Incomplete Core mock pagination');
  const files = new Map<bigint, CoreFile>(), signatures = new Map<bigint, string>();
  let expectedIndex = 0, expectedTotal = -1, expectedSize = -1;
  for (let pageNumber = 0; pageNumber < fixture.filePages.length; pageNumber++) {
    const envelope = record(fixture.filePages[pageNumber]);
    if (!Array.isArray(envelope.data)) throw new ConfigError('Malformed Core mock envelope');
    const pagination = record(envelope.pagination);
    const index = integer(pagination.index, 'pagination index', 0, 10000), pageSize = integer(pagination.pageSize, 'pagination page size', 1, 50);
    const resultCount = integer(pagination.resultCount, 'pagination result count', 0, 50), totalCount = integer(pagination.totalCount, 'pagination total count', 0, 10000);
    if (index + pageSize > 10000 || resultCount !== envelope.data.length || resultCount > pageSize) throw new ConfigError('Malformed Core mock pagination');
    if (expectedTotal === -1) expectedTotal = totalCount; else if (expectedTotal !== totalCount) throw new ConfigError('Inconsistent Core mock pagination');
    if (expectedSize === -1) expectedSize = pageSize; else if (expectedSize !== pageSize) throw new ConfigError('Inconsistent Core mock pagination');
    if (index !== expectedIndex) throw new ConfigError('Incomplete Core mock pagination');
    if (resultCount === 0 && pageNumber + 1 < fixture.filePages.length) throw new ConfigError('Incomplete Core mock pagination');
    expectedIndex += resultCount;
    if (expectedIndex > expectedTotal || (expectedIndex === expectedTotal && pageNumber + 1 < fixture.filePages.length)) throw new ConfigError('Inconsistent Core mock pagination');
    for (const raw of envelope.data) {
      const file = coreFile(record(raw), project, gameId, website, notes);
      const signature = JSON.stringify([file.isAvailable, file.displayName, file.fileName, file.releaseType, file.fileStatus, file.fileDate, [...file.gameVersions].sort(), file.downloadUrl, file.sourceUrl]);
      if (files.has(file.id) && signatures.get(file.id) !== signature) throw new ConfigError('Conflicting duplicate mock file');
      signatures.set(file.id, signature); files.set(file.id, file);
    }
  }
  if (expectedIndex !== expectedTotal) throw new ConfigError('Incomplete Core mock pagination');
  return files;
}
/** Return eligible files after validating the complete offline Core response bundle. */
export function scanFiles(project: string, value: unknown, filters: Filters): Map<bigint, CoreFile> {
  const f = validateFilters(filters), eligible = new Map<bigint, CoreFile>();
  for (const [id, file] of normalize(project, value)) {
    if (file.isAvailable && f.types.includes(file.releaseType) && (!f.loader || file.gameVersions.includes(f.loader)) && (!f.gameVersion || file.gameVersions.includes(f.gameVersion))) eligible.set(id, file);
  }
  return eligible;
}
export function scan(project: string, value: unknown, filters: Filters): bigint[] {
  return [...scanFiles(project, value, filters).keys()];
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
function contentWithNotes(heading: string, suffix: string, notesHtml: string): string {
  if (heading.length + suffix.length > 1850) throw new ConfigError('Mock file link or name is too long');
  let notes = htmlText(notesHtml);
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
  return heading + notes + suffix;
}
/** Render validated Core fields as inert plain text; links are never requested. */
export function render(file: CoreFile, source: Source, notesHtml: string): { published: string; content: string } {
  const date = publicationDate(file.fileDate);
  const heading = `${source.displayName} — ${file.displayName.slice(0, 150)}\n`;
  const type = file.releaseType === 'release' ? '' : `Release type: ${file.releaseType}\n`;
  const compatibility = file.gameVersions.length ? `Compatibility: ${file.gameVersions.join(', ')}\n` : '';
  const download = file.downloadUrl ? `Download: ${file.downloadUrl}\n` : '';
  const suffix = `\nFile: ${file.fileName.slice(0, 150)}\n${type}${compatibility}${download}Full file: ${file.sourceUrl}`;
  return { published: date.toISOString(), content: contentWithNotes(heading, suffix, notesHtml) };
}
function renderGroup(files: CoreFile[], source: Source, notesHtml: string): { published: string; content: string } {
  const first = files[0]!, heading = `${source.displayName} — ${first.displayName.slice(0, 150)}\n`;
  const type = first.releaseType === 'release' ? '' : `Release type: ${first.releaseType}\n`;
  const versions = [...new Set(files.flatMap(file => file.gameVersions))];
  const compatibility = versions.length ? `Compatibility: ${versions.join(', ')}\n` : '';
  const suffix = `\nFiles:\n${files.map(file => `- ${file.fileName.slice(0, 150)}: ${file.sourceUrl}`).join('\n')}\n${type}${compatibility}`;
  return { published: publicationDate(first.fileDate).toISOString(), content: contentWithNotes(heading, suffix, notesHtml) };
}
const groupWindowMs = 15 * 60 * 1000;
function fileTime(file: CoreFile): number { return publicationDate(file.fileDate).getTime(); }
function compareFiles(a: CoreFile, b: CoreFile): number { return fileTime(a) - fileTime(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); }
/** Pairwise time-window grouping; transitive chains do not merge files more than fifteen minutes apart. */
function groupedFiles(files: CoreFile[]): CoreFile[][] {
  const buckets = new Map<string, Map<string, CoreFile[]>>();
  for (const file of files) {
    let byNotes = buckets.get(file.releaseType);
    if (!byNotes) buckets.set(file.releaseType, byNotes = new Map());
    const group = byNotes.get(file.notes!) ?? [];
    if (!group.length) byNotes.set(file.notes!, group);
    group.push(file);
  }
  const groups: CoreFile[][] = [];
  for (const byNotes of buckets.values()) for (const bucket of byNotes.values()) {
    let current: CoreFile[] = [];
    for (const file of [...bucket].sort(compareFiles)) {
      if (!current.length || fileTime(file) - fileTime(current[0]!) <= groupWindowMs) current.push(file);
      else { groups.push(current); current = [file]; }
    }
    groups.push(current);
  }
  return groups.sort((a, b) => compareFiles(a[0]!, b[0]!));
}
function store(db: DatabaseSync, id: string, source: Source, files: Map<bigint, CoreFile>, cutoff?: number, now?: number, confirm = false): number {
  const skipped: bigint[] = [], renderable: CoreFile[] = [];
  for (const [fileId, file] of files) {
    if (db.prepare('SELECT 1 FROM cf_seen_files WHERE project_id=? AND file_id=?').get(id, fileId)) continue;
    let wanted = cutoff === undefined;
    if (cutoff !== undefined) {
      const date = fileTime(file);
      if (now !== undefined && date > now) throw new ConfigError('Mock file publication time is in the future');
      wanted = date >= cutoff;
    }
    if (!wanted) { skipped.push(fileId); continue; }
    if (file.notes === undefined) throw new ConfigError('Mock changelog failed');
    renderable.push(file);
  }
  const pending: { ids: bigint[]; jobId: bigint; rendered: { published: string; content: string } | null; evidence: FileEvidence | null }[] = skipped.map(fileId => ({ ids: [fileId], jobId: fileId, rendered: null, evidence: null }));
  for (const group of groupedFiles(renderable)) {
    const ordered = [...group].sort(compareFiles), jobFile = ordered.reduce((lowest, file) => file.id < lowest.id ? file : lowest), notes = ordered[0]!.notes!;
    const rendered = ordered.length === 1 ? render(ordered[0]!, source, notes) : renderGroup(ordered, source, notes);
    pending.push({ ids: ordered.map(file => file.id), jobId: jobFile.id, rendered, evidence: captureEvidence(id, jobFile.id, jobFile.sourceUrl, notes) });
  }
  const queued = Number(db.prepare("SELECT COUNT(*) AS n FROM cf_announcements WHERE project_id=? AND state='queued'").get(id)!.n);
  const count = pending.filter(x => x.rendered !== null).length;
  if (now !== undefined && queued + count > 5 && !confirm) throw new ConfigError(`Resume would release ${queued + count} queued announcements; confirm burst`);
  const seen = db.prepare('INSERT INTO cf_seen_files VALUES (?,?)');
  const job = db.prepare("INSERT INTO cf_announcements(project_id,file_id,published,content,channel,state) VALUES (?,?,?,?,?,'queued')");
  const evidence = db.prepare('INSERT INTO cf_file_evidence VALUES (?,?,?,?,?,?)');
  const member = db.prepare('INSERT INTO cf_announcement_members VALUES (?,?,?)');
  for (const item of pending) {
    for (const fileId of item.ids) seen.run(id,fileId);
    if (item.rendered && item.evidence) {
      job.run(id,item.jobId,item.rendered.published,item.rendered.content,source.channel);
      evidence.run(id,item.jobId,item.evidence.sourceUrl,JSON.stringify(item.evidence.links),item.evidence.status,item.evidence.provenance);
      for (const fileId of item.ids) member.run(id,item.jobId,fileId);
    }
  }
  return count;
}
export function enqueue(path: string, id: string, readFixture: () => unknown): number {
  const project = projectId(id), db = new DatabaseSync(path);
  try { schema(db); const before = snapshot(db, project);
    if (!before.source.enabled) throw new ConfigError('Mock project is paused');
    const files = scanFiles(project, readFixture(), before.source.filters);
    return transaction(db, () => { const current = snapshot(db,project);
      if (!current.source.enabled || current.version !== before.version) throw new ConfigError('Mock project state changed during scan; retry');
      return store(db,project,current.source,files);
    });
  } finally { db.close(); }
}
export async function deliver(path: string, id: string, sink: Sink, now = Date.now()/1000): Promise<string> {
  const project = projectId(id), db = new DatabaseSync(path);
  try { schema(db); return await deliverShared(db,'curseforge',project,sink,now,() => snapshot(db,project).source.enabled); } finally { db.close(); }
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
    const fixture = readFixture(), files = scanFiles(project,fixture,before.source.filters), now = options.now ?? Date.now();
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
export function list(path: string): string[] {
  const db = new DatabaseSync(path);
  try { schema(db); return db.prepare('SELECT project_id FROM cf_sources ORDER BY CAST(project_id AS INTEGER)').all().map(row => String(row.project_id)); } finally { db.close(); }
}
export function edit(path: string, id: string, change: { displayName?: string; channel?: string }): void {
  const project = projectId(id), label = change.displayName === undefined ? undefined : displayName(change.displayName), destination = change.channel === undefined ? undefined : channelId(change.channel);
  const db = new DatabaseSync(path);
  try { schema(db); transaction(db, () => {
    const current = snapshot(db, project).source;
    if (destination !== undefined && destination !== current.channel) { assertDestinationEditable(db, 'curseforge', project); db.prepare('UPDATE cf_sources SET channel=? WHERE project_id=?').run(destination, project); }
    if (label !== undefined) db.prepare('UPDATE cf_sources SET display_name=? WHERE project_id=?').run(label, project);
    db.prepare('UPDATE cf_sources SET version=version+1 WHERE project_id=?').run(project);
  }); } finally { db.close(); }
}
