import { DatabaseSync } from 'node:sqlite';
import { BaselineError, positiveId, record, repositoryName, scanFixture, setupBaseline } from './baseline.js';
import { setup, text, transaction, publicationDate, assertDestinationEditable } from './announce.js';

export class ConfigError extends BaselineError {}
const channelPattern = /^[1-9][0-9]{0,19}$/;
export function channelId(channel: string): string {
  if (typeof channel !== 'string' || !channelPattern.test(channel)) throw new ConfigError('Invalid mock channel ID');
  return channel;
}
export function displayName(name: string): string {
  if (typeof name !== 'string' || !name.trim() || name.length > 100 || /[\x00-\x1f\x7f]/.test(name) || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(name)) throw new ConfigError('Display name must be valid printable Unicode, 1–100 characters');
  return name.trim();
}
function schema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS source_settings (
    repository TEXT PRIMARY KEY REFERENCES sources(repository), display_name TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), version INTEGER NOT NULL DEFAULT 0);`);
}
export function ensureSettings(db: DatabaseSync, repo: string, channel: string): void {
  channelId(channel); schema(db);
  if (!db.prepare('SELECT 1 FROM sources WHERE repository=?').get(repo)) throw new ConfigError('Source must be baselined first');
  const existing = db.prepare('SELECT channel FROM destinations WHERE repository=?').get(repo);
  if (existing && existing.channel !== channel) throw new ConfigError('Repository has a different destination');
  db.prepare('INSERT OR IGNORE INTO destinations VALUES (?,?)').run(repo, channel);
  db.prepare('INSERT OR IGNORE INTO source_settings(repository,display_name,enabled) VALUES (?,?,1)').run(repo, repo);
}
export function settingsSnapshot(db: DatabaseSync, repo: string): { enabled: boolean; version: number; displayName: string } {
  const row = db.prepare('SELECT enabled,version,display_name FROM source_settings WHERE repository=?').get(repo);
  if (!row) throw new ConfigError('Source is paused or unconfigured');
  return { enabled: Boolean(row.enabled), version: Number(row.version), displayName: String(row.display_name) };
}
export function add(path: string, source: string, name: string, channel: string, includePrereleases: boolean, readFixture: () => unknown): void {
  const repo = repositoryName(source), label = displayName(name), destination = channelId(channel);
  if (typeof includePrereleases !== 'boolean') throw new ConfigError('Prerelease filter must be boolean');
  const scan = scanFixture(repo, readFixture(), includePrereleases);
  const db = new DatabaseSync(path);
  try { setupBaseline(db); setup(db); schema(db); transaction(db, () => {
    if (db.prepare('SELECT 1 FROM sources WHERE repository=? OR github_id=?').get(repo, scan.id)) throw new ConfigError('Source already exists');
    db.prepare('INSERT INTO sources VALUES (?,?,?)').run(repo, scan.id, Number(includePrereleases));
    const insert = db.prepare('INSERT INTO seen_releases VALUES (?,?)');
    for (const id of scan.releases) insert.run(repo, id);
    db.prepare('INSERT INTO destinations VALUES (?,?)').run(repo, destination);
    db.prepare('INSERT INTO source_settings(repository,display_name,enabled) VALUES (?,?,1)').run(repo, label);
  }); } finally { db.close(); }
}
export function get(path: string, source: string): { source: string; displayName: string; channel: string | null; includePrereleases: boolean; enabled: boolean } {
  const repo = repositoryName(source), db = new DatabaseSync(path);
  try { setupBaseline(db); setup(db); schema(db); return transaction(db, () => {
    const row = db.prepare('SELECT s.include_prereleases,d.channel FROM sources s LEFT JOIN destinations d USING(repository) WHERE s.repository=?').get(repo);
    if (!row) throw new ConfigError('Source does not exist');
    if (typeof row.channel === 'string') ensureSettings(db, repo, row.channel);
    const settings = db.prepare('SELECT enabled,display_name FROM source_settings WHERE repository=?').get(repo);
    return { source: repo, displayName: settings ? String(settings.display_name) : repo, channel: row.channel as string | null, includePrereleases: Boolean(row.include_prereleases), enabled: settings ? Boolean(settings.enabled) : false };
  }); } finally { db.close(); }
}
export function pause(path: string, source: string): void {
  const repo = repositoryName(source), db = new DatabaseSync(path);
  try { setup(db); schema(db); transaction(db, () => {
    const dest = db.prepare('SELECT channel FROM destinations WHERE repository=?').get(repo);
    if (dest && typeof dest.channel === 'string') ensureSettings(db, repo, dest.channel);
    if (db.prepare("SELECT 1 FROM announcements WHERE repository=? AND state='inflight'").get(repo)) throw new ConfigError('Cannot pause while a send is in flight');
    const result = db.prepare('UPDATE source_settings SET enabled=0,version=version+1 WHERE repository=? AND enabled=1').run(repo);
    if (result.changes !== 1) throw new ConfigError('Source is missing, unconfigured, or already paused');
  }); } finally { db.close(); }
}
export function resume(path: string, source: string, readFixture: () => unknown, options: { catchUp?: boolean; confirmBurst?: boolean; now?: number } = {}): number {
  const repo = repositoryName(source), db = new DatabaseSync(path);
  try {
    setup(db); schema(db);
    if ((options.catchUp !== undefined && typeof options.catchUp !== 'boolean') || (options.confirmBurst !== undefined && typeof options.confirmBurst !== 'boolean')) throw new ConfigError('Resume options must be boolean');
    const query = db.prepare('SELECT s.github_id,s.include_prereleases,c.enabled,c.version,d.channel FROM sources s JOIN source_settings c USING(repository) JOIN destinations d USING(repository) WHERE s.repository=?');
    query.setReadBigInts(true); const before = query.get(repo);
    if (!before || before.enabled !== 0n) throw new ConfigError('Source must be configured and paused');
    const fixture = readFixture(), scan = scanFixture(repo, fixture, before.include_prereleases === 1n);
    if (scan.id !== before.github_id) throw new ConfigError('Repository identity changed');
    const now = options.now ?? Date.now();
    if (!Number.isFinite(now)) throw new ConfigError('Invalid current time');
    const eligible = new Set(scan.releases), items = new Map<bigint, Record<string, unknown>>();
    for (const page of record(fixture).pages as unknown[]) for (const raw of record(page).releases as unknown[]) {
      const item = record(raw), id = positiveId(item.id);
      if (!eligible.has(id)) continue;
      const prior = items.get(id);
      if (prior && options.catchUp && JSON.stringify(prior) !== JSON.stringify(item)) throw new ConfigError('Conflicting duplicate release data');
      items.set(id, item);
    }
    return transaction(db, () => {
      const current = settingsSnapshot(db, repo);
      if (current.enabled || BigInt(current.version) !== before.version) throw new ConfigError('Source state changed during scan; retry');
      const unseen: { id: bigint; rendered: { published: string; content: string } | null }[] = [];
      for (const [id, item] of items) {
        if (db.prepare('SELECT 1 FROM seen_releases WHERE repository=? AND release_id=?').get(repo, id)) continue;
        let rendered: { published: string; content: string } | null = null;
        if (options.catchUp) {
          if (typeof item.published_at !== 'string') throw new ConfigError('Invalid publication date');
          const stamp = publicationDate(item.published_at).getTime();
          if (stamp > now) throw new ConfigError('Release publication time is in the future');
          if (stamp >= now - 7 * 86400000) rendered = text(repo, item, current.displayName);
        }
        unseen.push({ id, rendered });
      }
      const queued = Number(db.prepare("SELECT COUNT(*) AS count FROM announcements WHERE repository=? AND state='queued'").get(repo)!.count);
      const candidates = unseen.filter(item => item.rendered !== null);
      if (queued + candidates.length > 5 && !options.confirmBurst) throw new ConfigError(`Resume would release ${queued + candidates.length} queued announcements; confirm burst`);
      const insertSeen = db.prepare('INSERT INTO seen_releases VALUES (?,?)');
      const insertJob = db.prepare("INSERT INTO announcements(repository,release_id,published,content,channel,state) VALUES (?,?,?,?,?,'queued')");
      for (const item of unseen) { insertSeen.run(repo, item.id); if (item.rendered) insertJob.run(repo, item.id, item.rendered.published, item.rendered.content, before.channel as string); }
      db.prepare('UPDATE source_settings SET enabled=1,version=version+1 WHERE repository=?').run(repo);
      return candidates.length;
    });
  } finally { db.close(); }
}
export function list(path: string): string[] {
  const db = new DatabaseSync(path);
  try { setupBaseline(db); setup(db); schema(db); return db.prepare('SELECT repository FROM sources ORDER BY repository').all().map(row => String(row.repository)); } finally { db.close(); }
}
export function edit(path: string, source: string, change: { displayName?: string; channel?: string }): void {
  const repo = repositoryName(source), label = change.displayName === undefined ? undefined : displayName(change.displayName), destination = change.channel === undefined ? undefined : channelId(change.channel);
  const db = new DatabaseSync(path);
  try { setupBaseline(db); setup(db); schema(db); transaction(db, () => {
    const dest = db.prepare('SELECT channel FROM destinations WHERE repository=?').get(repo);
    if (!dest || typeof dest.channel !== 'string') throw new ConfigError('Source does not exist or has no destination');
    ensureSettings(db, repo, dest.channel);
    if (destination !== undefined && destination !== dest.channel) { assertDestinationEditable(db, 'github', repo); db.prepare('UPDATE destinations SET channel=? WHERE repository=?').run(destination, repo); }
    if (label !== undefined) db.prepare('UPDATE source_settings SET display_name=? WHERE repository=?').run(label, repo);
    db.prepare('UPDATE source_settings SET version=version+1 WHERE repository=?').run(repo);
  }); } finally { db.close(); }
}
