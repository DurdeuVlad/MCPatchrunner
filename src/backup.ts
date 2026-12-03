/** Consistent SQLite backup and guarded restore. Backups use VACUUM INTO (safe while the service runs) and never overwrite; restore verifies integrity first. */
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class BackupError extends Error {}
function check(path: string): void {
  if (!existsSync(path)) throw new BackupError('Database file does not exist');
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new BackupError('Database failed its integrity check');
  } catch (error) { throw error instanceof BackupError ? error : new BackupError('File is not a readable SQLite database'); } finally { db?.close(); }
}
const same = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

/** Write a consistent copy of `source` to a new file `destination`. Refuses to overwrite and verifies the copy. */
export function backup(source: string, destination: string): void {
  if (same(source, destination)) throw new BackupError('Backup destination must differ from the database');
  if (existsSync(destination)) throw new BackupError('Backup destination already exists; refusing to overwrite');
  check(source);
  mkdirSync(dirname(resolve(destination)), { recursive: true });
  const db = new DatabaseSync(source, { readOnly: true });
  try { db.exec(`VACUUM INTO '${destination.replace(/'/g, "''")}'`); } finally { db.close(); }
  try { check(destination); } catch (error) { rmSync(destination, { force: true }); throw error; }
}
/** Replace `target` with a verified backup. An existing target needs `force`, and the previous file is kept as `<target>.pre-restore`. Stop the service first. */
export function restore(backupFile: string, target: string, options: { force?: boolean } = {}): void {
  if (same(backupFile, target)) throw new BackupError('Backup and target must differ');
  check(backupFile);
  const staged = `${target}.restoring`;
  rmSync(staged, { force: true });
  if (existsSync(target) && !options.force) throw new BackupError('Target database exists; pass force to replace it (the old file is kept as .pre-restore)');
  mkdirSync(dirname(resolve(target)), { recursive: true });
  const db = new DatabaseSync(backupFile, { readOnly: true });
  try { db.exec(`VACUUM INTO '${staged.replace(/'/g, "''")}'`); } finally { db.close(); }
  try { check(staged); } catch (error) { rmSync(staged, { force: true }); throw error; }
  if (existsSync(target)) { rmSync(`${target}.pre-restore`, { force: true }); renameSync(target, `${target}.pre-restore`); }
  for (const suffix of ['-wal', '-shm']) rmSync(`${target}${suffix}`, { force: true });
  renameSync(staged, target);
}
