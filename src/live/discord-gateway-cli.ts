/** Live Discord Gateway entrypoint. It registers guild commands, then routes interactions through the local command service until a shutdown signal. */
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { createGateway } from './discord-gateway.js';
import { adminUserIdsFromEnv, createInteractionBridge } from './discord-interactions.js';
import { createLiveInteractionDeps } from './discord-gateway-runtime.js';
import { redact } from '../health.js';
import { listSources } from '../sources.js';

type Environment = Record<string, string | undefined>;
const required = ['DASHBOARD_DB', 'DISCORD_BOT_TOKEN', 'DISCORD_APPLICATION_ID', 'DISCORD_GUILD_ID', 'DISCORD_ADMIN_USER_ID', 'DISCORD_TEST_CHANNEL_ID'];

export function validateGatewayEnv(env: Environment): string[] {
  const missing = required.filter(name => !env[name]?.trim());
  const admins = adminUserIdsFromEnv(env);
  if (!missing.includes('DISCORD_ADMIN_USER_ID') && !admins.length) missing.push('DISCORD_ADMIN_USER_ID');
  const dbPath = env.DASHBOARD_DB;
  if (dbPath && existsSync(dbPath) && listSources(dbPath).some(source => source.provider === 'curseforge') && !env.CURSEFORGE_API_KEY) missing.push('CURSEFORGE_API_KEY (required by a configured CurseForge source)');
  return missing;
}

/** Register and run the live gateway until a termination signal. */
export async function serveGateway(env: Environment): Promise<void> {
  const missing = validateGatewayEnv(env);
  if (missing.length) throw new Error(`Missing required environment: ${missing.join(', ')}`);
  const dbPath = env.DASHBOARD_DB as string, token = env.DISCORD_BOT_TOKEN as string;
  const applicationId = env.DISCORD_APPLICATION_ID as string, guildId = env.DISCORD_GUILD_ID as string;
  const composition = createLiveInteractionDeps(env);
  let gateway: ReturnType<typeof createGateway> | undefined;
  try {
    const bridge = createInteractionBridge({
      token, applicationId, guildId, adminUserIds: adminUserIdsFromEnv(env), dbPath, deps: composition.deps,
      baseUrl: env.DISCORD_API_BASE, log: line => console.error(line)
    });
    await bridge.registerCommands();
    gateway = createGateway({
      token, baseUrl: env.DISCORD_API_BASE, onDispatch: (event, data) => bridge.onDispatch(event, data), log: line => console.error(line)
    });
    await gateway.start();
    console.log('Discord gateway running; press Ctrl+C to stop');
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearInterval(monitor);
        process.off('SIGTERM', stop);
        process.off('SIGINT', stop);
        if (error) reject(error);
        else resolve();
      };
      const stop = () => {
        void gateway?.stop().catch(error => console.error(`Gateway shutdown failed: ${redact(error instanceof Error ? error.message : 'unknown error')}`)).then(() => finish());
      };
      const monitor = setInterval(() => {
        const status = gateway?.status();
        if (status?.state === 'fatal') finish(new Error(status.lastError ?? 'Discord gateway stopped fatally'));
      }, 1000);
      process.on('SIGTERM', stop);
      process.on('SIGINT', stop);
    });
  } finally {
    composition.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  serveGateway(process.env).catch(error => {
    console.error(`Discord gateway failed: ${redact(error instanceof Error ? error.message : 'unknown error')}`);
    process.exitCode = 1;
  });
}
