/** Synthetic local fixtures only; this is not a CurseForge API contract. */
import { DatabaseSync } from 'node:sqlite';
import { positiveId, record } from './baseline.js';
import { channelId, ConfigError, displayName } from './config.js';
import { transaction } from './announce.js';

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
      file_id INTEGER NOT NULL, PRIMARY KEY(project_id,file_id));`);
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
/** Skip all missed eligible files after a complete, validated scan. */
export function resume(path: string, id: string, readFixture: () => unknown): void {
  const project = projectId(id), result = readScan(path, project, readFixture, false), db = new DatabaseSync(path);
  try { schema(db); transaction(db, () => {
    const current = snapshot(db, project);
    if (current.source.enabled || current.version !== result.version) throw new ConfigError('Mock project state changed during scan; retry');
    const insert = db.prepare('INSERT OR IGNORE INTO cf_seen_files VALUES (?,?)'); for (const file of result.files) insert.run(project, file);
    db.prepare('UPDATE cf_sources SET enabled=1,version=version+1 WHERE project_id=?').run(project);
  }); } finally { db.close(); }
}
