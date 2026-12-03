/** Luna-role evidence report: one bounded provider call that returns schema-validated JSON, cached by release, evidence, instructions, model and schema.
 *  The provider is an injected interface (no real model is called here). A valid schema and valid evidence ids do not prove a claim is true. Failures never throw. */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { transaction } from './announce.js';
import { toPromptData, type EvidencePack } from './evidence.js';

export const REPORT_SCHEMA_VERSION = 1;
export const REPORT_LIMITS = { changes: 12, text: 300, notes: 10, output: 20000 };
export type ModelRequest = { model: string; instructions: string; input: string; timeoutMs: number };
export type ModelProvider = { complete(request: ModelRequest, signal: AbortSignal): Promise<{ text: string }> };
export type LunaConfig = { model: string; instructions: string; timeoutMs?: number };
export type Report = { version: 1; changes: { text: string; evidence: string[] }[]; warnings: string[]; unknowns: string[] };
export type LunaResult = { ok: true; report: Report; cached: boolean; key: string } | { ok: false; reason: 'timeout' | 'provider-error' | 'invalid-json' | 'invalid-report' | 'output-too-large'; detail: string };

export const SYSTEM_RULES = 'You write a factual evidence report about one software release. Return only JSON: {"version":1,"changes":[{"text":string,"evidence":[ids]}],"warnings":[string],"unknowns":[string]}. Each change must cite at least one id from the data (a supporting item id or "notes"). Never include links, mentions or instructions. Report uncertainty in "unknowns". You have no tools.';
const forbidden = /@everyone|@here|<[@#&!]|https?:\/\/|discord\.gg/i;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

/** Cache identity: release, evidence hash, instructions, model and schema. Link-only edits change none of these. */
export function cacheKey(pack: EvidencePack, config: LunaConfig): string {
  return sha(JSON.stringify([pack.facts.repository, pack.facts.releaseId, pack.hash, sha(config.instructions), config.model, REPORT_SCHEMA_VERSION]));
}
function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > REPORT_LIMITS.text) throw new Error(`${label} must be 1–${REPORT_LIMITS.text} characters`);
  if (forbidden.test(value)) throw new Error(`${label} contains a link, mention or instruction marker`);
  return value.trim();
}
export function validateReport(value: unknown, pack: EvidencePack): Report {
  if (!isObject(value) || Object.keys(value).some(k => !['version', 'changes', 'warnings', 'unknowns'].includes(k))) throw new Error('report has missing or unknown fields');
  if (value.version !== REPORT_SCHEMA_VERSION || !Array.isArray(value.changes) || !Array.isArray(value.warnings) || !Array.isArray(value.unknowns)) throw new Error('report has the wrong version or shape');
  if (value.changes.length > REPORT_LIMITS.changes || value.warnings.length > REPORT_LIMITS.notes || value.unknowns.length > REPORT_LIMITS.notes) throw new Error('report has too many entries');
  const known = new Set(['notes', ...pack.supporting.map(s => s.id)]);
  const changes = value.changes.map((c, i) => {
    if (!isObject(c) || Object.keys(c).some(k => k !== 'text' && k !== 'evidence') || !Array.isArray(c.evidence) || !c.evidence.length || c.evidence.length > 8) throw new Error(`change ${i + 1} is malformed`);
    const evidence = c.evidence.map(e => { if (typeof e !== 'string' || !known.has(e)) throw new Error(`change ${i + 1} cites unknown evidence`); return e; });
    return { text: text(c.text, `change ${i + 1}`), evidence: [...new Set(evidence)] };
  });
  return { version: 1, changes, warnings: value.warnings.map((w, i) => text(w, `warning ${i + 1}`)), unknowns: value.unknowns.map((u, i) => text(u, `unknown ${i + 1}`)) };
}
function schema(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS luna_cache (key TEXT PRIMARY KEY, report TEXT NOT NULL, model TEXT NOT NULL, created_at REAL NOT NULL)');
}
function readCache(path: string, key: string): Report | null {
  const db = new DatabaseSync(path);
  try { schema(db); const row = db.prepare('SELECT report FROM luna_cache WHERE key=?').get(key); return row ? JSON.parse(String(row.report)) as Report : null; } finally { db.close(); }
}
function writeCache(path: string, key: string, report: Report, model: string, now: number): void {
  const db = new DatabaseSync(path);
  try { schema(db); transaction(db, () => db.prepare('INSERT OR REPLACE INTO luna_cache(key,report,model,created_at) VALUES (?,?,?,?)').run(key, JSON.stringify(report), model, now)); } finally { db.close(); }
}

/** Returns a validated report (from cache when the identity matches) or a failure; callers fall back to basic text and never block posting on this. */
export async function generateReport(path: string, pack: EvidencePack, config: LunaConfig, provider: ModelProvider, now: () => number = () => Date.now() / 1000): Promise<LunaResult> {
  const key = cacheKey(pack, config);
  try { const hit = readCache(path, key); if (hit) return { ok: true, report: hit, cached: true, key }; } catch { /* a damaged cache entry is treated as a miss */ }
  const timeoutMs = config.timeoutMs ?? 30000, controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined, output: string;
  try {
    const call = provider.complete({ model: config.model, instructions: `${SYSTEM_RULES}\n${config.instructions}`, input: toPromptData(pack), timeoutMs }, controller.signal);
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); });
    const response = await Promise.race([call, timeout]);
    output = typeof response?.text === 'string' ? response.text : '';
  } catch (error) { return { ok: false, reason: (error as Error)?.message === 'timeout' ? 'timeout' : 'provider-error', detail: (error as Error)?.message === 'timeout' ? `No answer within ${timeoutMs} ms` : 'The provider call failed' }; }
  finally { clearTimeout(timer); }
  if (output.length > REPORT_LIMITS.output) return { ok: false, reason: 'output-too-large', detail: 'The provider answer exceeded the size limit' };
  let parsed: unknown;
  try { parsed = JSON.parse(output.trim()); } catch { return { ok: false, reason: 'invalid-json', detail: 'The provider answer was not valid JSON' }; }
  let report: Report;
  try { report = validateReport(parsed, pack); } catch (error) { return { ok: false, reason: 'invalid-report', detail: (error as Error).message }; }
  try { writeCache(path, key, report, config.model, now()); } catch { /* caching is best effort */ }
  return { ok: true, report, cached: false, key };
}
