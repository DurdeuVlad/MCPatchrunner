import { DatabaseSync } from 'node:sqlite';
import { BaselineError, positiveId, record, repositoryName, scanFixture } from './baseline.js';
import { ensureSettings, settingsSnapshot } from './config.js';

type Job = { release_id: bigint; channel: string; content: string; state: string; retry_at: number };
export type Outcome = { state: 'sent'; messageId: string } | { state: 'queued'; retryAt: number } | { state: 'failed' | 'ambiguous'; reason: string };
export type Message = { channel: string; content: string; allowedMentions: { parse: never[] } };
export type Sink = ((message: Message) => Outcome) & { outboxId: string; edit?: (messageId: string, message: Message) => Outcome };
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const idPattern = /^[1-9][0-9]{0,19}$/;
export function setup(db: DatabaseSync) {
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS destinations (repository TEXT PRIMARY KEY REFERENCES sources(repository), channel TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS announcements (repository TEXT NOT NULL REFERENCES sources(repository), release_id INTEGER NOT NULL,
      published TEXT NOT NULL, content TEXT NOT NULL, channel TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','inflight','sent','ambiguous','failed')),
      message_id TEXT, reason TEXT, retry_at REAL NOT NULL DEFAULT 0, PRIMARY KEY(repository,release_id));`);
}
export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const result = run(); db.exec('COMMIT'); return result; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
export function publicationDate(stamp: string): Date {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(stamp);
  if (!parts) throw new BaselineError('Invalid publication date');
  const [, y, mo, d, h, mi, sec, zone] = parts;
  const year = Number(y), month = Number(mo), day = Number(d);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]! || Number(h) > 23 || Number(mi) > 59 || Number(sec) > 59 || (zone !== 'Z' && (Number(zone!.slice(1, 3)) > 23 || Number(zone!.slice(4, 6)) > 59))) throw new BaselineError('Invalid publication date');
  const date = new Date(stamp);
  if (Number.isNaN(date.valueOf())) throw new BaselineError('Invalid publication date');
  return date;
}
export function text(repo: string, raw: Record<string, unknown>, displayName = repo): { published: string; content: string } {
  const { tag_name: tag, html_url: link, published_at: stamp, body } = raw;
  if (typeof tag !== 'string' || !tag.trim() || typeof link !== 'string' || typeof stamp !== 'string' || (body != null && typeof body !== 'string')) throw new BaselineError('Invalid release details');
  let parsed: URL;
  try { parsed = new URL(link); } catch { throw new BaselineError('Invalid release link'); }
  const prefix = `/${repo}/releases/tag/`;
  let decoded: string;
  try { decoded = decodeURIComponent(parsed.pathname.slice(prefix.length)); } catch { throw new BaselineError('Invalid release link'); }
  if (parsed.protocol !== 'https:' || parsed.host !== 'github.com' || parsed.username || parsed.password || !parsed.pathname.toLowerCase().startsWith(prefix) || decoded !== tag || parsed.search || parsed.hash) throw new BaselineError('Invalid release link');
  const date = publicationDate(stamp);
  const title = raw.name == null || raw.name === '' ? tag : raw.name;
  if (typeof title !== 'string') throw new BaselineError('Invalid release title');
  const heading = `${displayName} — ${title.slice(0, 150)} (${tag.slice(0, 150)})\n`, suffix = `\nFull release: ${link}`;
  if (heading.length + suffix.length > 1850) throw new BaselineError('Release link or title is too long');
  let notes = typeof body === 'string' && body.trim() ? body.trim() : 'No release notes were provided.';
  const limit = 2000 - heading.length - suffix.length;
  if (notes.length > limit) {
    const warnings: string[] = []; let section = false;
    for (const line of notes.split(/\r?\n/)) {
      const warning = /\b(breaking|upgrade|migration|warning|important)\b/i.test(line);
      if (/^\s*#{1,6}\s+/.test(line)) section = warning;
      if (warning || section) warnings.push(line.trim());
    }
    notes = 'Release notes are too long to display here; see the full release for all changes and warnings.';
    const omission = '\nSome warning text was omitted; read the full release.';
    for (const warning of warnings) {
      const remaining = limit - notes.length - omission.length - 1;
      if (warning.length > remaining) { notes += '\n' + warning.slice(0, Math.max(0, remaining - 1)) + '…' + omission; break; }
      notes += '\n' + warning;
    }
  }
  return { published: date.toISOString(), content: heading + notes + suffix };
}
export function enqueue(path: string, inputRepo: string, channel: string, fixture: unknown): number {
  const repo = repositoryName(inputRepo);
  if (!idPattern.test(channel)) throw new BaselineError('Invalid mock channel ID');
  const db = new DatabaseSync(path);
  try {
    setup(db);
    const sourceQuery = db.prepare('SELECT github_id,include_prereleases FROM sources WHERE repository=?'); sourceQuery.setReadBigInts(true);
    const source = sourceQuery.get(repo);
    if (!source) throw new BaselineError('Repository must be baselined first');
    const initial = transaction(db, () => { ensureSettings(db, repo, channel); return settingsSnapshot(db, repo); });
    if (!initial.enabled) throw new BaselineError('Source is paused');
    const scan = scanFixture(repo, fixture, source.include_prereleases === 1n);
    if (scan.id !== source.github_id) throw new BaselineError('Repository identity changed');
    const eligible = new Set(scan.releases), items = new Map<bigint, Record<string, unknown>>();
    for (const page of record(fixture).pages as unknown[]) for (const raw of record(page).releases as unknown[]) {
      const item = record(raw), id = positiveId(item.id);
      if (!eligible.has(id)) continue;
      const prior = items.get(id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(item)) throw new BaselineError('Conflicting duplicate releases');
      items.set(id, item);
    }
    return transaction(db, () => {
      const current = settingsSnapshot(db, repo);
      if (!current.enabled || current.version !== initial.version) throw new BaselineError('Source state changed during scan; retry');
      const destination = db.prepare('SELECT channel FROM destinations WHERE repository=?').get(repo);
      if (destination && destination.channel !== channel) throw new BaselineError('Repository has a different destination');
      db.prepare('INSERT OR IGNORE INTO destinations VALUES (?,?)').run(repo, channel);
      let added = 0;
      for (const [id, item] of items) {
        if (db.prepare('SELECT 1 FROM seen_releases WHERE repository=? AND release_id=?').get(repo, id)) continue;
        const rendered = text(repo, item, current.displayName);
        db.prepare('INSERT INTO seen_releases VALUES (?,?)').run(repo, id);
        db.prepare("INSERT INTO announcements(repository,release_id,published,content,channel,state) VALUES (?,?,?,?,?,'queued')").run(repo, id, rendered.published, rendered.content, channel); added++;
      }
      return added;
    });
  } finally { db.close(); }
}
export type Provider = 'github' | 'curseforge';
function bindingSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS mock_bindings (provider TEXT NOT NULL, owner TEXT NOT NULL, item_id INTEGER NOT NULL, outbox_id TEXT NOT NULL, channel TEXT NOT NULL, PRIMARY KEY(provider, owner, item_id));`);
}
export function inspectBinding(path: string, provider: Provider, owner: string, itemId: string): { outboxId: string; channel: string } | null {
  const db = new DatabaseSync(path);
  try { bindingSchema(db); const row = db.prepare('SELECT outbox_id,channel FROM mock_bindings WHERE provider=? AND owner=? AND item_id=?').get(provider, provider === 'github' ? repositoryName(owner) : positiveId(owner).toString(), positiveId(itemId));
    return row ? { outboxId: String(row.outbox_id), channel: String(row.channel) } : null;
  } finally { db.close(); }
}
const tables = { github: { jobs: 'announcements', owner: 'repository', id: 'release_id' }, curseforge: { jobs: 'cf_announcements', owner: 'project_id', id: 'file_id' } } as const;
/** Internal fixed-table policy shared by both mocked providers. */
export function deliverShared(db: DatabaseSync, provider: Provider, owner: string, sink: Sink, now: number, isEnabled: () => boolean): string {
  const t = tables[provider];
  bindingSchema(db);
  if (sink.outboxId !== undefined && !uuidPattern.test(sink.outboxId)) throw new BaselineError('Invalid mock outbox identity');
  while (true) {
    const job = transaction(db, () => {
      if (!isEnabled()) return { state: 'paused' };
      const query = db.prepare(`SELECT ${t.id} AS release_id,channel,content,state,retry_at FROM ${t.jobs} WHERE ${t.owner}=? AND state != 'sent' ORDER BY published,${t.id} LIMIT 1`);
      query.setReadBigInts(true); const row = query.get(owner) as Job | undefined;
      if (!row || row.state !== 'queued' || row.retry_at > now) return row;
      if (!sink.outboxId) throw new BaselineError('Mock sink must provide a durable outbox identity');
      const binding = db.prepare('SELECT outbox_id,channel FROM mock_bindings WHERE provider=? AND owner=? AND item_id=?').get(provider, owner, row.release_id);
      if (binding && (binding.outbox_id !== sink.outboxId || binding.channel !== row.channel)) return { ...row, state: 'destination mismatch' };
      if (!binding && sink.outboxId) db.prepare('INSERT INTO mock_bindings VALUES (?,?,?,?,?)').run(provider, owner, row.release_id, sink.outboxId, row.channel);
      db.prepare(`UPDATE ${t.jobs} SET state='inflight',reason=NULL WHERE ${t.owner}=? AND ${t.id}=? AND state='queued'`).run(owner,row.release_id);
      return { ...row, state: 'claimed' };
    });
    if (!job) return 'complete';
    if (job.state !== 'claimed' || !('release_id' in job)) return `held: ${job.state}`;
    let outcome: Outcome;
    try { outcome = sink({ channel: job.channel, content: job.content, allowedMentions: { parse: [] } }); }
    catch { return 'held: inflight'; }
    if (outcome.state === 'sent' && !idPattern.test(outcome.messageId)) outcome = { state: 'ambiguous', reason: 'Invalid mock receipt' };
    if (outcome.state === 'queued' && (!Number.isFinite(outcome.retryAt) || outcome.retryAt <= now)) outcome = { state: 'failed', reason: 'Invalid retry time' };
    transaction(db, () => db.prepare(`UPDATE ${t.jobs} SET state=?,message_id=?,reason=?,retry_at=? WHERE ${t.owner}=? AND ${t.id}=? AND state='inflight'`).run(outcome.state, outcome.state === 'sent' ? outcome.messageId : null, 'reason' in outcome ? outcome.reason : null, outcome.state === 'queued' ? outcome.retryAt : 0, owner, job.release_id));
    if (outcome.state !== 'sent') return `held: ${outcome.state}`;
  }
}
export function resolveShared(db: DatabaseSync, provider: Provider, owner: string, id: bigint, resolution: { delivered: string } | { retry: true }, workersStopped: boolean, selectedOutboxId?: string): void {
  if (!workersStopped) throw new BaselineError('Stop other workers before resolving');
  if ('delivered' in resolution && !idPattern.test(resolution.delivered)) throw new BaselineError('Invalid message ID');
  const t = tables[provider];
  bindingSchema(db);
  transaction(db, () => {
    const binding = db.prepare('SELECT outbox_id,channel FROM mock_bindings WHERE provider=? AND owner=? AND item_id=?').get(provider, owner, id);
    const job = db.prepare(`SELECT channel FROM ${t.jobs} WHERE ${t.owner}=? AND ${t.id}=?`).get(owner, id);
    if (binding && (binding.outbox_id !== selectedOutboxId || binding.channel !== job?.channel)) throw new BaselineError('Mock outbox or channel does not match the recorded claim');
    const updated = db.prepare(`UPDATE ${t.jobs} SET state=?,message_id=?,reason=?,retry_at=0 WHERE ${t.owner}=? AND ${t.id}=? AND state IN ('inflight','ambiguous')`).run('retry' in resolution ? 'queued' : 'sent', 'delivered' in resolution ? resolution.delivered : null, 'Operator reviewed uncertain delivery', owner, id);
    if (updated.changes !== 1) throw new BaselineError('No uncertain delivery to resolve');
  });
}
export function retryFailedShared(db: DatabaseSync, provider: Provider, owner: string): void {
  const t = tables[provider];
  transaction(db, () => db.prepare(`UPDATE ${t.jobs} SET state='queued',reason=NULL,retry_at=0 WHERE ${t.owner}=? AND state='failed'`).run(owner));
}
export function deliver(path: string, inputRepo: string, sink: Sink, now = Date.now() / 1000): string {
  const repo = repositoryName(inputRepo), db = new DatabaseSync(path);
  try { setup(db); return deliverShared(db, 'github', repo, sink, now, () => {
    const destination = db.prepare('SELECT channel FROM destinations WHERE repository=?').get(repo);
    if (typeof destination?.channel !== 'string') throw new BaselineError('Source is unconfigured');
    ensureSettings(db, repo, destination.channel);
    return settingsSnapshot(db, repo).enabled;
  }); } finally { db.close(); }
}
export function resolve(path: string, inputRepo: string, releaseId: string, resolution: { delivered: string } | { retry: true }, workersStopped: boolean, selectedOutboxId?: string): void {
  const db = new DatabaseSync(path); try { setup(db); resolveShared(db, 'github', repositoryName(inputRepo), positiveId(releaseId), resolution, workersStopped, selectedOutboxId); } finally { db.close(); }
}
export function retryFailed(path: string, inputRepo: string): void {
  const db = new DatabaseSync(path); try { setup(db); retryFailedShared(db, 'github', repositoryName(inputRepo)); } finally { db.close(); }
}
