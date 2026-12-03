import { DatabaseSync } from 'node:sqlite';

export class BaselineError extends Error {}

export type RecordValue = Record<string, unknown>;
export function record(value: unknown): RecordValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new BaselineError('Invalid mock fixture');
  return value as RecordValue;
}
export function positiveId(value: unknown): bigint {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || value.length > 19) throw new BaselineError('IDs must be positive decimal strings');
  const id = BigInt(value);
  if (id > 9223372036854775807n) throw new BaselineError('ID exceeds SQLite integer range');
  return id;
}
export function repositoryName(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]+$/.test(value) || ['.', '..'].includes(value.split('/')[1]!)) {
    throw new BaselineError('Repository must be owner/repository');
  }
  return value.toLowerCase();
}

/** Local fixture pages declare a 1-based next page, or null for a complete scan. */
export function scanFixture(repo: string, value: unknown, includePrereleases: boolean): { id: bigint; releases: bigint[] } {
  const fixture = record(value);
  if (typeof fixture.repository !== 'string' || repositoryName(fixture.repository) !== repo || fixture.public !== true) {
    throw new BaselineError('Mock repository is invalid or not public');
  }
  const id = positiveId(fixture.id);
  if (!Array.isArray(fixture.pages) || fixture.pages.length === 0) throw new BaselineError('Incomplete mock scan');
  const seen = new Set<bigint>();
  for (let index = 0; index < fixture.pages.length; index++) {
    const page = record(fixture.pages[index]);
    if (page.error !== undefined) throw new BaselineError('Mock page failed');
    const expected = index + 1 < fixture.pages.length ? index + 2 : null;
    if (page.next !== expected || !Array.isArray(page.releases)) throw new BaselineError('Incomplete mock pagination');
    for (const raw of page.releases) {
      const release = record(raw);
      const releaseId = positiveId(release.id);
      if (typeof release.draft !== 'boolean' || typeof release.prerelease !== 'boolean') throw new BaselineError('Invalid mock release');
      if (!release.draft && (typeof release.published_at !== 'string' || !release.published_at)) throw new BaselineError('Published release is missing a date');
      if (!release.draft && (includePrereleases || !release.prerelease)) seen.add(releaseId);
    }
  }
  return { id, releases: [...seen] };
}

export function setupBaseline(db: DatabaseSync): void {
  db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS sources (repository TEXT PRIMARY KEY, github_id INTEGER NOT NULL UNIQUE, include_prereleases INTEGER NOT NULL CHECK(include_prereleases IN (0,1)));
      CREATE TABLE IF NOT EXISTS seen_releases (repository TEXT NOT NULL REFERENCES sources(repository), release_id INTEGER NOT NULL, PRIMARY KEY(repository, release_id));`);
}

export function baseline(dbPath: string, inputRepo: string, includePrereleases: boolean, readFixture: () => unknown): { created: boolean; count: number } {
  const repo = repositoryName(inputRepo);
  if (typeof includePrereleases !== 'boolean') throw new BaselineError('Prerelease setting must be boolean');
  const db = new DatabaseSync(dbPath);
  try {
    setupBaseline(db);
    const existing = db.prepare('SELECT include_prereleases FROM sources WHERE repository=?').get(repo);
    if (existing) {
      if (Boolean(existing.include_prereleases) !== includePrereleases) throw new BaselineError('Repository already baselined with a different prerelease setting');
      const count = db.prepare('SELECT COUNT(*) AS count FROM seen_releases WHERE repository=?').get(repo)!;
      return { created: false, count: Number(count.count) };
    }
    const scan = scanFixture(repo, readFixture(), includePrereleases);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO sources(repository,github_id,include_prereleases) VALUES (?,?,?)').run(repo, scan.id, Number(includePrereleases));
      const insert = db.prepare('INSERT INTO seen_releases(repository,release_id) VALUES (?,?)');
      for (const id of scan.releases) insert.run(repo, id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { created: true, count: scan.releases.length };
  } finally {
    db.close();
  }
}
