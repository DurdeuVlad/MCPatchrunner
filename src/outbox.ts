import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { BaselineError } from './baseline.js';
import { transaction, type Outcome, type Sink } from './announce.js';

/** A local simulated destination. Copying an outbox also copies its identity. */
export function openOutbox(path: string, mode = 'success'): { id: string; sink: Sink; close: () => void } {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS mock_outbox (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, content TEXT NOT NULL, allowed_mentions TEXT NOT NULL);`);
    const id = transaction(db, () => {
      db.prepare('INSERT OR IGNORE INTO mock_outbox VALUES (1,?)').run(randomUUID());
      const row = db.prepare('SELECT id FROM mock_outbox WHERE singleton=1').get();
      if (!row || typeof row.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.id)) throw new BaselineError('Invalid mock outbox identity');
      return row.id;
    });
    const sink: Sink = Object.assign((message: Parameters<Sink>[0]): Outcome => {
      if (mode === 'crash') throw new Error('Simulated interruption');
      if (mode === 'failed') return { state: 'failed', reason: 'Simulated rejection' };
      if (mode === 'rate') return { state: 'queued', retryAt: Date.now() / 1000 + 60 };
      const insert = db.prepare('INSERT INTO messages(channel,content,allowed_mentions) VALUES (?,?,?)');
      insert.setReadBigInts(true);
      const result = insert.run(message.channel, message.content, JSON.stringify(message.allowedMentions));
      return mode === 'unknown' ? { state: 'ambiguous', reason: 'Simulated uncertain outcome' } : { state: 'sent', messageId: String(result.lastInsertRowid) };
    }, { outboxId: id });
    return { id, sink, close: () => db.close() };
  } catch (error) { db.close(); throw error; }
}
