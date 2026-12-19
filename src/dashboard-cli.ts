import { setupAdmin, hasAdmin } from './dashboard-auth.js';
import { createDashboard, listen } from './dashboard-server.js';
import { createLiveProviders, intervalSeconds } from './worker-cli.js';
import type { SourceRef } from './sources.js';

const usage = 'Usage: dashboard set-password [--replace]|serve   (env: DASHBOARD_DB required; serve also reads DASHBOARD_HOST, DASHBOARD_PORT, DASHBOARD_ACCEPT_REMOTE=1, DASHBOARD_SECURE_COOKIES=1, LIVE_PROVIDERS=1, POLL_INTERVAL_SECONDS; set-password reads the password from the first line of stdin)';
async function stdinLine(): Promise<string> {
  let data = '';
  for await (const chunk of process.stdin) { data += chunk; if (data.includes('\n')) break; }
  return data.split(/\r?\n/)[0] ?? '';
}
try {
  const [command, flag] = process.argv.slice(2), db = process.env.DASHBOARD_DB;
  if (!db || (command !== 'set-password' && command !== 'serve') || (flag !== undefined && !(command === 'set-password' && flag === '--replace'))) throw new Error(usage);
  if (command === 'set-password') { await setupAdmin(db, await stdinLine(), { replace: flag === '--replace' }); console.log(flag ? 'Admin password replaced; all sessions ended.' : 'Admin account created.'); }
  else {
    if (!hasAdmin(db)) throw new Error('No admin account exists; run set-password first');
    const port = process.env.DASHBOARD_PORT === undefined ? undefined : Number(process.env.DASHBOARD_PORT);
    const live = process.env.LIVE_PROVIDERS === '1' ? createLiveProviders(db, process.env) : undefined;
    try {
      const readSource = live ? async (ref: SourceRef) => ref.provider === 'github' ? live.providers.github(ref.source) : live.providers.curseforge(ref.projectId) : undefined;
      const options = { ...(process.env.DASHBOARD_HOST ? { host: process.env.DASHBOARD_HOST } : {}), ...(port === undefined ? {} : { port }), staticDir: process.env.DASHBOARD_STATIC_DIR ?? 'web-dist', acceptRemote: process.env.DASHBOARD_ACCEPT_REMOTE === '1', secureCookies: process.env.DASHBOARD_SECURE_COOKIES === '1', workerIntervalSeconds: intervalSeconds(process.env), ...(readSource ? { readSource } : {}) };
      const server = createDashboard(db, options);
      if (live) server.on('close', () => live.close());
      const bound = await listen(server, options);
      console.log(`Dashboard listening on http://${bound.host}:${bound.port} (plain HTTP; use an HTTPS proxy for remote access)`);
    } catch (error) { live?.close(); throw error; }
  }
} catch (error) { console.error(`Dashboard failed: ${error instanceof Error ? error.message : 'unknown error'}`); process.exitCode = 1; }
