/** Minimal dashboard HTTP API (node:http only). It speaks plain HTTP and never terminates TLS: for remote access put it behind an HTTPS reverse proxy or private
 *  access layer and set `secureCookies`. Binds to loopback unless a private address is chosen; any other address needs explicit `acceptRemote`. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { BaselineError } from './baseline.js';
import { healthCheck } from './health.js';
import { heartbeatStale } from './worker-heartbeat.js';
import { csrfValid, login, logout, session } from './dashboard-auth.js';
import { addSource, editSource, listSources, pauseSource, resumeSource, retryAnnouncement, type SourceRef } from './sources.js';
import { describeSettings, setAiSettings, setProjectOverride, type Env } from './ai-settings.js';
import { announcements, overview } from './overview.js';

export type ServerOptions = { host?: string; port?: number; secureCookies?: boolean; acceptRemote?: boolean; now?: () => number; log?: (line: string) => void; readFixture?: (ref: SourceRef) => unknown; readSource?: (ref: SourceRef) => Promise<unknown>; staticDir?: string; env?: Env; workerIntervalSeconds?: number };
const COOKIE = 'mcpr_session', MAX_BODY = 8192;
const ASSETS: Record<string, [string, string]> = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/app.css': ['app.css', 'text/css; charset=utf-8'] };

function refFrom(spec: Record<string, unknown>): SourceRef {
  if (spec?.provider === 'github') return { provider: 'github', source: String(spec.source) };
  if (spec?.provider === 'curseforge') return { provider: 'curseforge', projectId: String(spec.projectId) };
  throw new BaselineError("Source provider must be 'github' or 'curseforge'");
}
export function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost') return true;
  if (isIP(h) === 4) { const [a, b] = h.split('.').map(Number) as [number, number]; return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254); }
  if (isIP(h) === 6) return h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
  return false;
}
/** Resolve the listen address; unspecified (0.0.0.0, ::) and public addresses are refused unless explicitly accepted. */
export function resolveBind(options: Pick<ServerOptions, 'host' | 'port' | 'acceptRemote'>): { host: string; port: number } {
  const host = options.host ?? '127.0.0.1', port = options.port ?? 8080;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid dashboard port');
  if (!isPrivateHost(host) && !options.acceptRemote) throw new Error('Refusing to bind a non-private address; use a private address or set acceptRemote explicitly');
  return { host, port };
}

const cookieOf = (req: IncomingMessage): string | undefined => {
  for (const part of (req.headers.cookie ?? '').split(';')) { const [k, ...v] = part.trim().split('='); if (k === COOKIE) return v.join('='); }
  return undefined;
};
async function body(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(;|$)/i.test(req.headers['content-type'] ?? '')) throw Object.assign(new Error('JSON required'), { status: 415 });
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) { size += (chunk as Buffer).length; if (size > MAX_BODY) throw Object.assign(new Error('Body too large'), { status: 413 }); chunks.push(chunk as Buffer); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}
function send(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', ...headers });
  res.end(JSON.stringify(value));
}

export function createDashboard(dbPath: string, options: ServerOptions = {}): Server {
  const now = options.now ?? (() => Date.now() / 1000), log = options.log ?? (() => {}), secure = options.secureCookies ? '; Secure' : '';
  const fixtureFor = async (ref: SourceRef) => {
    if (options.readSource) { const data = await options.readSource(ref); return () => data; }
    const read = options.readFixture;
    if (!read) throw Object.assign(new Error('Provider connections are not configured; nothing was changed'), { status: 501 });
    return () => read(ref);
  };
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local'), method = req.method ?? 'GET';
    void (async () => {
      try {
        if (url.pathname === '/api/login' && method === 'POST') {
          const input = await body(req) as { password?: unknown } | null;
          const result = await login(dbPath, input && typeof input === 'object' ? input.password : undefined, req.socket.remoteAddress ?? 'unknown', now());
          if (!result.ok) { log(`login ${result.reason}`); return send(res, result.reason === 'throttled' ? 429 : 401, { error: result.reason === 'throttled' ? 'Too many attempts; try later' : 'Invalid credentials' }, result.reason === 'throttled' ? { 'retry-after': String(result.retryAfter ?? 900) } : {}); }
          log('login ok');
          return send(res, 200, { csrfToken: result.csrf }, { 'set-cookie': `${COOKIE}=${result.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(result.expiresAt - now())}${secure}` });
        }
        if (url.pathname === '/healthz' && (method === 'GET' || method === 'HEAD')) { const h = healthCheck(dbPath), ok = h.ok && !heartbeatStale(dbPath, now(), options.workerIntervalSeconds ?? 300); return send(res, ok ? 200 : 503, { ok }); }
        const asset = ASSETS[url.pathname];
        if (asset && options.staticDir && (method === 'GET' || method === 'HEAD')) {
          let file: Buffer;
          try { file = readFileSync(join(options.staticDir, asset[0])); } catch { return send(res, 404, { error: 'Not found' }); }
          res.writeHead(200, { 'content-type': asset[1], 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'" });
          return void res.end(method === 'HEAD' ? undefined : file);
        }
        const active = session(dbPath, cookieOf(req), now());
        if (!active) return send(res, 401, { error: 'Authentication required' });
        if (method !== 'GET' && method !== 'HEAD' && !csrfValid(active.csrf, req.headers['x-csrf-token'])) return send(res, 403, { error: 'Invalid or missing CSRF token' });
        if (url.pathname === '/api/session' && method === 'GET') return send(res, 200, { authenticated: true, csrfToken: active.csrf });
        if (url.pathname === '/api/logout' && method === 'POST') { logout(dbPath, cookieOf(req)); return send(res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}` }); }
        if (url.pathname === '/api/sources' && method === 'GET') return send(res, 200, { sources: listSources(dbPath) });
        if (url.pathname === '/api/sources/pause' && method === 'POST') { pauseSource(dbPath, await body(req)); return send(res, 200, { ok: true }); }
        if (url.pathname === '/api/ai-settings' && method === 'GET') return send(res, 200, describeSettings(dbPath, options.env));
        if (url.pathname === '/api/ai-settings' && method === 'POST') { setAiSettings(dbPath, await body(req)); return send(res, 200, describeSettings(dbPath, options.env)); }
        if (url.pathname === '/api/ai-settings/project' && method === 'POST') { const input = await body(req) as { ref?: unknown; override?: unknown }; setProjectOverride(dbPath, input?.ref as SourceRef, input?.override); return send(res, 200, { ok: true }); }
        if (url.pathname === '/api/overview' && method === 'GET') return send(res, 200, overview(dbPath));
        if (url.pathname === '/api/announcements' && method === 'GET') { const state = url.searchParams.get('state') ?? undefined; return send(res, 200, { announcements: announcements(dbPath, state === undefined ? {} : { state }) }); }
        if (url.pathname === '/api/announcements/retry' && method === 'POST') { const input = await body(req) as { ref?: unknown; itemId?: unknown }; retryAnnouncement(dbPath, input?.ref, input?.itemId); return send(res, 200, { ok: true }); }
        if (url.pathname === '/api/sources' && method === 'POST') {
          const spec = await body(req) as Record<string, unknown>, ref = refFrom(spec);
          addSource(dbPath, spec, await fixtureFor(ref)); return send(res, 201, { ok: true });
        }
        if (url.pathname === '/api/sources/edit' && method === 'POST') { const input = await body(req) as { ref?: unknown; change?: unknown }; return send(res, 200, { source: editSource(dbPath, input?.ref, input?.change) }); }
        if (url.pathname === '/api/sources/resume' && method === 'POST') {
          const input = await body(req) as { ref?: unknown; catchUp?: unknown; confirmBurst?: unknown }, ref = input?.ref as SourceRef;
          const queued = resumeSource(dbPath, ref, await fixtureFor(ref), { catchUp: input?.catchUp as boolean | undefined, confirmBurst: input?.confirmBurst as boolean | undefined });
          return send(res, 200, { ok: true, queued });
        }
        return send(res, 404, { error: 'Not found' });
      } catch (error) {
        const status = (error as { status?: number }).status ?? (error instanceof BaselineError ? 400 : 500);
        log(`request failed ${status}`);
        send(res, status, { error: status === 500 ? 'Request failed' : (error as Error).message });
      }
    })();
  });
}
export function listen(server: Server, options: ServerOptions = {}): Promise<{ host: string; port: number }> {
  const bind = resolveBind(options);
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(bind.port, bind.host, () => resolve({ host: bind.host, port: (server.address() as { port: number }).port })); });
}
