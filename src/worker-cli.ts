/** Live polling-worker entrypoint. Network access is confined to the provider/sink clients; operator secrets come only from the environment and are never printed. */
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createGithubProvider, createSqliteEtagStore } from './live/github.js';
import { createCurseforgeProvider } from './live/curseforge.js';
import { discordSinkFromEnv, loadOrCreateSinkId, sendAdminAlert } from './live/discord-rest.js';
import { listSources } from './sources.js';
import { runCycle, runLoop, type CycleDeps, type CycleResult, type Providers } from './worker.js';
import { redact, type Notification } from './health.js';
import { readHeartbeat, writeHeartbeat } from './worker-heartbeat.js';
import { createGateway, type GatewayOptions } from './live/discord-gateway.js';
import { adminUserIdsFromEnv, createInteractionBridge } from './live/discord-interactions.js';
import { interactionDepsFromLive } from './live/interaction-deps.js';
import { createWorkerAi } from './worker-ai.js';

type Env = Record<string, string | undefined>;
const usage = 'Usage: worker serve|once|health  (env: DASHBOARD_DB plus DISCORD_BOT_TOKEN with an allowed Discord channel, or DISCORD_WEBHOOK_URL, are required; POLL_INTERVAL_SECONDS defaults to 300)';
export function intervalSeconds(env: Env): number {
  const raw = env.POLL_INTERVAL_SECONDS;
  if (raw === undefined || raw === '') return 300;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 60) throw new Error('POLL_INTERVAL_SECONDS must be a number of at least 60');
  return Math.floor(value);
}

function unseenCurseforgeFile(dbPath: string): { needChangelog(projectId: string, fileId: string): boolean; close(): void } {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout=5000');
  let statement: ReturnType<DatabaseSync['prepare']> | undefined, closed = false;
  return {
    needChangelog(projectId, fileId) {
      const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cf_seen_files'").get();
      if (!table) return true;
      statement ??= db.prepare('SELECT 1 FROM cf_seen_files WHERE project_id=? AND file_id=? LIMIT 1');
      return statement.get(projectId, BigInt(fileId)) === undefined;
    },
    close() { if (!closed) { closed = true; db.close(); } }
  };
}
/** Compose stateless live readers for one-off validation. They use the GitHub client's memory ETag cache and write nothing to the state database. */
export function createLiveReaders(env: Env, needChangelog: (fileId: string) => boolean | Promise<boolean> = () => false): Providers {
  return {
    github: createGithubProvider({ token: env.GITHUB_TOKEN, baseUrl: env.GITHUB_API_BASE }),
    curseforge: createCurseforgeProvider({ apiKey: env.CURSEFORGE_API_KEY, baseUrl: env.CURSEFORGE_API_BASE, needChangelog })
  };
}
/** Compose the live GitHub/CurseForge readers. Base-URL environment overrides exist only for local integration tests. */
export function createLiveProviders(dbPath: string, env: Env, options: { needChangelog?: (fileId: string) => boolean | Promise<boolean> } = {}): { providers: Providers; close(): void } {
  const etags = createSqliteEtagStore(dbPath), cfState = unseenCurseforgeFile(dbPath);
  let closed = false;
  const close = () => { if (!closed) { closed = true; etags.close(); cfState.close(); } };
  try {
    const providers = {
      github: createGithubProvider({ token: env.GITHUB_TOKEN, baseUrl: env.GITHUB_API_BASE, etagStore: etags }),
      curseforge: (projectId: string) => createCurseforgeProvider({
        apiKey: env.CURSEFORGE_API_KEY, baseUrl: env.CURSEFORGE_API_BASE,
        needChangelog: options.needChangelog ?? (fileId => cfState.needChangelog(projectId, fileId))
      })(projectId)
    };
    return { providers, close };
  } catch (error) { close(); throw error; }
}
export type Runtime = { dbPath: string; deps: CycleDeps; interval: number; alertChannel?: string; close(): void };
/** Validate required environment, persist the sink identity and compose one process-unique worker runtime. */
export function createRuntime(env: Env, log: (line: string) => void = () => {}): Runtime {
  const dbPath = env.DASHBOARD_DB;
  if (!dbPath) throw new Error('DASHBOARD_DB is required');
  const needsCurseforge = listSources(dbPath).some(source => source.provider === 'curseforge');
  if (needsCurseforge && !env.CURSEFORGE_API_KEY) throw new Error('CURSEFORGE_API_KEY is required because a CurseForge source is configured');
  const live = createLiveProviders(dbPath, env), interval = intervalSeconds(env);
  try {
    const sink = discordSinkFromEnv(env, { outboxId: loadOrCreateSinkId(dbPath), baseUrl: env.DISCORD_API_BASE });
    const deps: CycleDeps = { providers: live.providers, sink, owner: `${hostname()}-${process.pid}-${randomUUID()}`, leaseSeconds: Math.max(120, interval * 2), ai: createWorkerAi(env, log) };
    return { dbPath, deps, interval, alertChannel: env.DISCORD_ALERT_CHANNEL_ID, close: live.close };
  } catch (error) { live.close(); throw error; }
}
async function postNotifications(runtime: Runtime, notifications: Notification[], log: (line: string) => void): Promise<void> {
  if (!runtime.alertChannel) { for (const notification of notifications) log(`Worker alert (no alert channel configured): ${redact(notification.content)}`); return; }
  for (const notification of notifications) {
    try {
      const outcome = await sendAdminAlert(runtime.deps.sink, runtime.alertChannel, notification.content);
      if (outcome.state !== 'sent') log(`Worker alert not delivered (${outcome.state})${'reason' in outcome ? `: ${redact(outcome.reason)}` : ''}`);
    } catch (error) { log(`Worker alert failed: ${redact(error instanceof Error ? error.message : 'unknown error')}`); }
  }
}
async function afterCycle(runtime: Runtime, result: CycleResult, log: (line: string) => void): Promise<void> {
  writeHeartbeat(runtime.dbPath, result.failed.length ? `${result.failed.length} source(s) failed` : result.ran ? undefined : (result.reason ?? 'cycle did not run'));
  await postNotifications(runtime, result.notifications, log);
}
/** Run exactly one live cycle; the result tells the caller whether any source failed. */
export async function runWorkerOnce(env: Env, log: (line: string) => void = () => {}): Promise<CycleResult> {
  const runtime = createRuntime(env, log);
  try {
    try {
      const result = await runCycle(runtime.dbPath, { ...runtime.deps, log });
      await afterCycle(runtime, result, log);
      return result;
    } catch (error) { writeHeartbeat(runtime.dbPath, error); throw error; }
  } finally { runtime.close(); }
}
function interruptibleSleep(): { sleep(seconds: number): Promise<void>; wake(): void } {
  const wakeups = new Set<() => void>();
  return {
    sleep(seconds) {
      return new Promise(resolve => {
        const finish = () => { clearTimeout(timer); wakeups.delete(finish); resolve(); };
        const timer = setTimeout(finish, seconds * 1000);
        wakeups.add(finish);
      });
    },
    wake() { for (const finish of [...wakeups]) finish(); }
  };
}

type GatewayFactory = (options: GatewayOptions) => ReturnType<typeof createGateway>;
function gatewayConfigured(env: Env): boolean {
  return Boolean(env.DISCORD_APPLICATION_ID && env.DISCORD_GUILD_ID && env.DISCORD_ADMIN_USER_ID);
}
function createWorkerGateway(env: Env, runtime: Runtime, log: (line: string) => void, factory: GatewayFactory): { gateway: ReturnType<typeof createGateway>; register(): Promise<void> } {
  const deps = interactionDepsFromLive(runtime.deps.providers, runtime.deps.sink, env.DISCORD_TEST_CHANNEL_ID);
  const bridge = createInteractionBridge({
    token: env.DISCORD_BOT_TOKEN as string,
    applicationId: env.DISCORD_APPLICATION_ID as string,
    guildId: env.DISCORD_GUILD_ID as string,
    adminUserIds: adminUserIdsFromEnv(env),
    dbPath: runtime.dbPath,
    deps,
    baseUrl: env.DISCORD_API_BASE,
    log
  });
  return {
    register: () => bridge.registerCommands(),
    gateway: factory({ token: env.DISCORD_BOT_TOKEN as string, baseUrl: env.DISCORD_API_BASE, onDispatch: (event, data) => bridge.onDispatch(event, data), log })
  };
}

/** Serve until SIGTERM/SIGINT. The signal stops scheduling and wakes interval/backoff sleeps; an in-flight cycle is awaited, bounded to 30 seconds. */
export async function serveWorker(env: Env, log: (line: string) => void = line => console.log(line), options: { gatewayFactory?: GatewayFactory } = {}): Promise<void> {
  const runtime = createRuntime(env, log), timing = interruptibleSleep();
  let gateway: ReturnType<typeof createGateway> | undefined, gatewayStop: Promise<void> | undefined;
  let stopping = false, forceTimer: NodeJS.Timeout | undefined, forced: (() => void) | undefined;
  const forcedShutdown = new Promise<boolean>(resolve => {
    forced = () => {
      forceTimer = setTimeout(() => resolve(true), 30000);
      forceTimer.unref?.();
    };
  });
  const stop = () => {
    if (!stopping) {
      stopping = true;
      log('Worker shutdown requested; finishing the current cycle');
      forced?.();
      timing.wake();
      if (gateway) {
        gatewayStop ??= gateway.stop();
        void gatewayStop.catch(error => console.error(`Gateway shutdown failed: ${redact(error instanceof Error ? error.message : 'unknown error')}`));
      }
    }
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    if (gatewayConfigured(env)) {
      const interactionGateway = createWorkerGateway(env, runtime, log, options.gatewayFactory ?? createGateway);
      await interactionGateway.register();
      gateway = interactionGateway.gateway;
      await gateway.start();
      log('Discord interaction gateway started');
    }
    const finished = runLoop(runtime.dbPath, { ...runtime.deps, log }, {
      intervalSeconds: runtime.interval,
      sleep: timing.sleep,
      shouldStop: () => stopping,
      onCycle: result => afterCycle(runtime, result, line => console.error(line))
    }).then(() => true as const);
    const completed = await Promise.race([finished, forcedShutdown.then(() => false as const)]);
    if (!completed) throw Object.assign(new Error('Worker cycle did not finish within 30 seconds of shutdown'), { forcedShutdown: true });
    log('Worker stopped cleanly');
  } catch (error) {
    writeHeartbeat(runtime.dbPath, error);
    throw error;
  } finally {
    if (forceTimer) clearTimeout(forceTimer);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    if (gateway) {
      try { await (gatewayStop ?? gateway.stop()); }
      catch (error) { console.error(`Gateway shutdown failed: ${redact(error instanceof Error ? error.message : 'unknown error')}`); }
    }
    runtime.close();
  }
}
/** Container health command: fail when no fresh worker heartbeat exists. */
export function workerHealth(env: Env): { ok: boolean; reason: string } {
  const dbPath = env.DASHBOARD_DB;
  if (!dbPath) return { ok: false, reason: 'DASHBOARD_DB is required' };
  const row = readHeartbeat(dbPath);
  if (!row) return { ok: false, reason: 'worker heartbeat is missing' };
  const age = Date.now() / 1000 - row.updatedAt, limit = intervalSeconds(env) * 3;
  return age <= limit ? { ok: true, reason: `worker heartbeat is fresh (${Math.floor(age)}s old)` } : { ok: false, reason: `worker heartbeat is stale (${Math.floor(age)}s old)` };
}
async function main(argv: string[], env: Env): Promise<void> {
  const [command] = argv;
  if (!command || argv.length !== 1 || !['serve', 'once', 'health'].includes(command)) throw new Error(usage);
  if (command === 'health') {
    const result = workerHealth(env);
    console.log(result.reason);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'once') {
    const result = await runWorkerOnce(env, line => console.error(line));
    console.log(`Worker cycle ${result.ran ? 'finished' : 'did not run'}: ${result.outcomes.length} source(s), ${result.failed.length} failure(s), ${result.notifications.length} notification(s).`);
    if (!result.ran || result.failed.length) process.exitCode = 1;
    return;
  }
  console.log(`Worker starting; poll interval ${intervalSeconds(env)} seconds`);
  await serveWorker(env);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).catch(error => {
    console.error(`Worker failed: ${redact(error instanceof Error ? error.message : 'unknown error')}`);
    if ((error as { forcedShutdown?: unknown }).forcedShutdown === true) process.exit(1);
    process.exitCode = 1;
  });
}
