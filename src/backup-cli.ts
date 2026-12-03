import { backup, restore } from './backup.js';

const usage = 'Usage: db-backup backup DEST | restore BACKUP [--force]   (env: DASHBOARD_DB = database path; stop the service before restore)';
try {
  const [command, file, flag, extra] = process.argv.slice(2), db = process.env.DASHBOARD_DB;
  if (!db || !file || extra !== undefined || (flag !== undefined && !(command === 'restore' && flag === '--force'))) throw new Error(usage);
  if (command === 'backup') { backup(db, file); console.log('Backup written and verified.'); }
  else if (command === 'restore') { restore(file, db, { force: flag === '--force' }); console.log('Database restored and verified. Start the service again.'); }
  else throw new Error(usage);
} catch (error) { console.error(`Backup failed: ${error instanceof Error ? error.message : 'unknown error'}`); process.exitCode = 1; }
