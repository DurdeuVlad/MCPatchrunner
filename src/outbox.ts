import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { BaselineError, positiveId } from './baseline.js';
import { transaction, type Outcome, type Sink, type Message } from './announce.js';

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
    const valid = (message: Message): boolean => /^[1-9][0-9]{0,19}$/.test(message.channel) && typeof message.content === 'string' && message.content.length > 0 && message.content.length <= 2000 && Array.isArray(message.allowedMentions?.parse) && message.allowedMentions.parse.length === 0;
    const outcome = (): Outcome => {
      if (mode === 'crash') throw new Error('Simulated interruption');
      if (mode === 'failed') return { state: 'failed', reason: 'Simulated rejection' };
      if (mode === 'rate') return { state: 'queued', retryAt: Date.now() / 1000 + 60 };
      return mode === 'unknown' ? { state: 'ambiguous', reason: 'Simulated uncertain outcome' } : { state: 'sent', messageId: '' };
    };
    const sink: Sink = Object.assign((message: Message): Outcome => {
      if (!valid(message)) throw new BaselineError('Invalid mock message');
      if (mode === 'crash' || mode === 'failed' || mode === 'rate') return outcome();
      const result = transaction(db, () => {
        const insert = db.prepare('INSERT INTO messages(channel,content,allowed_mentions) VALUES (?,?,?)');
        insert.setReadBigInts(true);
        return insert.run(message.channel, message.content, JSON.stringify(message.allowedMentions));
      });
      const out = outcome();
      return out.state === 'sent' ? { state: 'sent', messageId: String(result.lastInsertRowid) } : out;
    }, { outboxId: id, edit: (messageId: string, message: Message): Outcome => {
      if (!valid(message)) throw new BaselineError('Invalid mock message');
      let idValue: bigint;
      try { idValue = positiveId(messageId); } catch { throw new BaselineError('Invalid mock message ID'); }
      if (mode === 'crash' || mode === 'failed' || mode === 'rate') return outcome();
      const changed = transaction(db, () => db.prepare('UPDATE messages SET content=?,allowed_mentions=? WHERE id=? AND channel=?').run(message.content, JSON.stringify(message.allowedMentions), idValue, message.channel).changes);
      if (changed !== 1) throw new BaselineError('Mock message edit target is missing or ambiguous');
      const out = outcome();
      return out.state === 'sent' ? { state: 'sent', messageId } : out;
    } });
    return { id, sink, close: () => db.close() };
  } catch (error) { db.close(); throw error; }
}
