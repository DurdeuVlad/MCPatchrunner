import { DatabaseSync } from 'node:sqlite';
import { color, imageUrl, LookError, type Look } from './discord-embed.js';

/** Per-source embed presentation (accent color, banner image, thumbnail). Optional: a source without a row posts a plain embed. */
export type LookProvider = 'github' | 'curseforge';
export type LookInput = { color?: string; imageUrl?: string; thumbnailUrl?: string };

export function lookSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS source_looks (provider TEXT NOT NULL CHECK(provider IN ('github','curseforge')), owner TEXT NOT NULL,
    color INTEGER, image_url TEXT, thumbnail_url TEXT, PRIMARY KEY(provider, owner));`);
}
function ownerKey(provider: LookProvider, owner: string): string {
  if (provider === 'github') {
    if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(owner)) throw new LookError('GitHub sources are OWNER/REPO');
    return owner.toLowerCase();
  }
  if (!/^[1-9][0-9]{0,15}$/.test(owner)) throw new LookError('CurseForge sources are numeric project IDs');
  return owner;
}
/** Read the look for a source; owner is matched the way delivery stores it (lower-case OWNER/REPO, numeric project ID). */
export function readLook(db: DatabaseSync, provider: LookProvider, owner: string): Look {
  lookSchema(db);
  const row = db.prepare('SELECT color,image_url,thumbnail_url FROM source_looks WHERE provider=? AND owner=?').get(provider, owner.toLowerCase());
  if (!row) return {};
  return {
    ...(typeof row.color === 'number' ? { color: row.color } : {}),
    ...(typeof row.image_url === 'string' ? { imageUrl: row.image_url } : {}),
    ...(typeof row.thumbnail_url === 'string' ? { thumbnailUrl: row.thumbnail_url } : {})
  };
}
export function setLook(path: string, provider: LookProvider, owner: string, input: LookInput | null): Look {
  const key = ownerKey(provider, owner);
  const db = new DatabaseSync(path);
  try {
    lookSchema(db);
    if (input === null) { db.prepare('DELETE FROM source_looks WHERE provider=? AND owner=?').run(provider, key); return {}; }
    if (input.color === undefined && input.imageUrl === undefined && input.thumbnailUrl === undefined) throw new LookError('Nothing to change');
    const current = readLook(db, provider, key);
    const next: Look = {
      ...current,
      ...(input.color === undefined ? {} : { color: color(input.color) }),
      ...(input.imageUrl === undefined ? {} : { imageUrl: imageUrl(input.imageUrl) }),
      ...(input.thumbnailUrl === undefined ? {} : { thumbnailUrl: imageUrl(input.thumbnailUrl) })
    };
    db.prepare('INSERT OR REPLACE INTO source_looks VALUES (?,?,?,?,?)').run(provider, key, next.color ?? null, next.imageUrl ?? null, next.thumbnailUrl ?? null);
    return next;
  } finally { db.close(); }
}
export function showLook(path: string, provider: LookProvider, owner: string): Look {
  const key = ownerKey(provider, owner), db = new DatabaseSync(path);
  try { return readLook(db, provider, key); } finally { db.close(); }
}
