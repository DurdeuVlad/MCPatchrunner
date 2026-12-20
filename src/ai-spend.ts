/** Additive AI spend ledger and fail-closed monthly budget checks. */
import { DatabaseSync } from 'node:sqlite';
import { transaction } from './announce.js';

export type Price = { inputPerMTok: number; outputPerMTok: number };
export type Spend = { role: string; model: string; inputTokens: number; outputTokens: number; costUsd: number | null; at?: number };
function schema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ai_spend (id INTEGER PRIMARY KEY AUTOINCREMENT, at REAL NOT NULL, role TEXT NOT NULL, model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cost_usd REAL)`);
}
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
export function validPrice(value: unknown): value is Price {
  const p = value as Price;
  return !!p && typeof p === 'object' && finite(p.inputPerMTok) && finite(p.outputPerMTok) && p.inputPerMTok >= 0 && p.outputPerMTok >= 0;
}
export function tokenCost(model: string, inputTokens: number, outputTokens: number, prices: Record<string, Price>): number | null {
  const price = prices[model];
  if (!price) return null;
  return inputTokens / 1_000_000 * price.inputPerMTok + outputTokens / 1_000_000 * price.outputPerMTok;
}
export function recordSpend(path: string, spend: Spend, now = () => Date.now() / 1000): void {
  if (!Number.isInteger(spend.inputTokens) || !Number.isInteger(spend.outputTokens) || spend.inputTokens < 0 || spend.outputTokens < 0 || (spend.costUsd !== null && (!finite(spend.costUsd) || spend.costUsd < 0))) throw new Error('Invalid AI spend record');
  const db = new DatabaseSync(path);
  try { schema(db); transaction(db, () => db.prepare('INSERT INTO ai_spend(at,role,model,input_tokens,output_tokens,cost_usd) VALUES (?,?,?,?,?,?)').run(spend.at ?? now(), spend.role, spend.model, spend.inputTokens, spend.outputTokens, spend.costUsd)); } finally { db.close(); }
}
function monthStart(now: number): number { const d = new Date(now * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000; }
function nextMonthStart(now: number): number { const d = new Date(now * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000; }
export function monthSpend(path: string, now: number): number {
  const db = new DatabaseSync(path);
  try { schema(db); return Number(db.prepare('SELECT COALESCE(SUM(cost_usd),0) AS total FROM ai_spend WHERE at>=? AND at<?').get(monthStart(now), nextMonthStart(now))!.total); } finally { db.close(); }
}
export function overBudget(path: string, now: number, capUsd: number | undefined): boolean {
  return capUsd === undefined || !finite(capUsd) || capUsd <= 0 || monthSpend(path, now) >= capUsd;
}
/** Conservative estimate: one token per input byte plus every permitted output token. */
export function estimateCost(inputBytes: number, maxOutputTokens: number, model: string, prices: Record<string, Price>): number | null {
  return tokenCost(model, inputBytes, maxOutputTokens, prices);
}
export function budgetAllows(path: string, now: number, capUsd: number | undefined, model: string, inputBytes: number, maxOutputTokens: number, prices: Record<string, Price>, allowUnpriced: boolean): boolean {
  if (overBudget(path, now, capUsd)) return false;
  const estimate = estimateCost(inputBytes, maxOutputTokens, model, prices);
  if (estimate === null) return allowUnpriced;
  return monthSpend(path, now) + estimate <= (capUsd as number);
}
export function pricesFromEnv(env: Record<string, string | undefined>): Record<string, Price> {
  if (!env.AI_PRICES_JSON) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(env.AI_PRICES_JSON); } catch { throw new Error('AI_PRICES_JSON is malformed'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AI_PRICES_JSON is malformed');
  const out: Record<string, Price> = {};
  for (const [model, price] of Object.entries(parsed)) { if (!validPrice(price)) throw new Error('AI_PRICES_JSON is malformed'); out[model] = price; }
  return out;
}
export function budgetCap(env: Record<string, string | undefined>): number | undefined {
  if (env.AI_BUDGET_USD === undefined || env.AI_BUDGET_USD.trim() === '') return undefined;
  const value = Number(env.AI_BUDGET_USD);
  return Number.isFinite(value) ? value : undefined;
}
