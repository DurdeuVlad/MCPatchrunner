/** Persisted AI writing settings. Default is basic. Credentials are never stored or returned: a role names the environment variable that carries its key, and reads only
 *  report whether that variable is set. Instructions are shown to admins and sent to a hosted provider, so credential-like text is rejected. */
import { DatabaseSync } from 'node:sqlite';
import { BaselineError } from './baseline.js';
import { transaction } from './announce.js';
import { scrub } from './health.js';
import { getSource, type SourceRef } from './sources.js';

/** fallbackModel: optional second model, same provider and key, tried once when the first model's call fails or its answer is rejected. */
export type Role = { model: string; credentialEnv: string; timeoutMs: number; fallbackModel?: string };
export type AiSettings = { mode: 'basic' | 'ai'; luna: Role | null; terra: Role | null; instructions: string };
export type Override = { mode?: 'basic' | 'ai'; instructions?: string };
export type Env = Record<string, string | undefined>;
export const DISCLOSURE = 'When AI mode is on, the selected release evidence (release notes, and supporting pull request or commit titles when a verified range exists) and these instructions are sent to the configured hosted model provider. Nothing else is sent, and credentials are never included.';
export const DEFAULTS: AiSettings = { mode: 'basic', luna: null, terra: null, instructions: '' };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function only(value: unknown, keys: string[], label: string): Record<string, unknown> {
  if (!isObject(value)) throw new BaselineError(`${label} must be an object`);
  const extra = Object.keys(value).find(k => !keys.includes(k));
  if (extra) throw new BaselineError(`Unknown ${label} field: ${extra.slice(0, 40)}`);
  return value;
}
function instructions(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new BaselineError('Instructions must be text of at most 2000 characters');
  if (scrub(value) !== value) throw new BaselineError('Instructions look like they contain a credential; credentials belong in deployment configuration');
  return value.trim();
}
function role(value: unknown, label: string): Role | null {
  if (value === null) return null;
  const v = only(value, ['model', 'credentialEnv', 'timeoutMs', 'fallbackModel'], label);
  const modelName = (m: unknown) => typeof m === 'string' && /^[\w.:\/-]{1,100}$/.test(m);
  if (!modelName(v.model)) throw new BaselineError(`${label} model must be 1–100 characters of letters, digits and . : / _ -`);
  if (v.fallbackModel !== undefined && (!modelName(v.fallbackModel) || v.fallbackModel === v.model)) throw new BaselineError(`${label} fallbackModel must be a different model name of 1–100 characters of letters, digits and . : / _ -`);
  if (typeof v.credentialEnv !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(v.credentialEnv)) throw new BaselineError(`${label} credentialEnv must be the NAME of an environment variable (uppercase letters, digits, underscores), not the key itself`);
  const timeoutMs = v.timeoutMs === undefined ? 30000 : v.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) throw new BaselineError(`${label} timeoutMs must be 1000–120000`);
  return { model: v.model as string, credentialEnv: v.credentialEnv, timeoutMs, ...(v.fallbackModel === undefined ? {} : { fallbackModel: v.fallbackModel as string }) };
}
const mode = (v: unknown): 'basic' | 'ai' => { if (v !== 'basic' && v !== 'ai') throw new BaselineError("mode must be 'basic' or 'ai'"); return v; };
function requireRoles(s: AiSettings): void { if (s.mode === 'ai' && (!s.luna || !s.terra)) throw new BaselineError('AI mode needs both the luna and terra roles configured'); }

function schema(db: DatabaseSync): void { db.exec('CREATE TABLE IF NOT EXISTS ai_settings (scope TEXT PRIMARY KEY, json TEXT NOT NULL)'); }
function read(db: DatabaseSync, scope: string): unknown { const row = db.prepare('SELECT json FROM ai_settings WHERE scope=?').get(scope); return row ? JSON.parse(String(row.json)) : undefined; }
const projectScope = (ref: SourceRef) => ref.provider === 'github' ? `project:github:${ref.source.toLowerCase()}` : `project:curseforge:${ref.projectId}`;

export function getAiSettings(path: string): AiSettings {
  const db = new DatabaseSync(path);
  try { schema(db); return { ...DEFAULTS, ...(read(db, 'global') as Partial<AiSettings> | undefined) }; } finally { db.close(); }
}
/** Validate and persist a partial update to the global settings; pass `null` for a role to remove it. */
export function setAiSettings(path: string, patch: unknown): AiSettings {
  const p = only(patch, ['mode', 'luna', 'terra', 'instructions'], 'AI settings'), db = new DatabaseSync(path);
  try { schema(db); return transaction(db, () => {
    const next: AiSettings = { ...DEFAULTS, ...(read(db, 'global') as Partial<AiSettings> | undefined) };
    if (p.mode !== undefined) next.mode = mode(p.mode);
    if (p.luna !== undefined) next.luna = role(p.luna, 'luna');
    if (p.terra !== undefined) next.terra = role(p.terra, 'terra');
    if (p.instructions !== undefined) next.instructions = instructions(p.instructions);
    requireRoles(next);
    db.prepare('INSERT OR REPLACE INTO ai_settings(scope,json) VALUES (?,?)').run('global', JSON.stringify(next));
    return next;
  }); } finally { db.close(); }
}
/** Per-project override of mode and instructions only (models and credentials stay global). `null` removes the override. */
export function setProjectOverride(path: string, ref: SourceRef, override: unknown): void {
  getSource(path, ref);
  const o = override === null ? null : only(override, ['mode', 'instructions'], 'override'), db = new DatabaseSync(path);
  try { schema(db); transaction(db, () => {
    if (o === null) { db.prepare('DELETE FROM ai_settings WHERE scope=?').run(projectScope(ref)); return; }
    const clean: Override = { ...(o.mode === undefined ? {} : { mode: mode(o.mode) }), ...(o.instructions === undefined ? {} : { instructions: instructions(o.instructions) }) };
    if (!Object.keys(clean).length) throw new BaselineError('Provide mode or instructions for the override');
    const merged: AiSettings = { ...DEFAULTS, ...(read(db, 'global') as Partial<AiSettings> | undefined), ...clean };
    requireRoles(merged);
    db.prepare('INSERT OR REPLACE INTO ai_settings(scope,json) VALUES (?,?)').run(projectScope(ref), JSON.stringify(clean));
  }); } finally { db.close(); }
}
export function effectiveSettings(path: string, ref: SourceRef): AiSettings {
  const base = getAiSettings(path), db = new DatabaseSync(path);
  try { schema(db); return { ...base, ...(read(db, projectScope(ref)) as Override | undefined) }; } finally { db.close(); }
}
/** Mode actually usable now: AI only when selected, both roles are set and both credentials are present in the environment; otherwise basic with a reason. */
export function resolveMode(settings: AiSettings, env: Env = process.env): { mode: 'basic' | 'ai'; reason?: string } {
  if (settings.mode !== 'ai') return { mode: 'basic' };
  for (const name of ['luna', 'terra'] as const) {
    const r = settings[name];
    if (!r) return { mode: 'basic', reason: `The ${name} role is not configured` };
    if (!env[r.credentialEnv]) return { mode: 'basic', reason: `The ${name} provider is disconnected: environment variable ${r.credentialEnv} is not set` };
  }
  return { mode: 'ai' };
}
/** Non-secret view for admin interfaces. */
export function describeSettings(path: string, env: Env = process.env): { settings: AiSettings; credentialConfigured: { luna: boolean; terra: boolean }; effectiveMode: 'basic' | 'ai'; reason?: string; disclosure: string } {
  const settings = getAiSettings(path), resolved = resolveMode(settings, env);
  return { settings, credentialConfigured: { luna: !!(settings.luna && env[settings.luna.credentialEnv]), terra: !!(settings.terra && env[settings.terra.credentialEnv]) }, effectiveMode: resolved.mode, ...(resolved.reason ? { reason: resolved.reason } : {}), disclosure: DISCLOSURE };
}
