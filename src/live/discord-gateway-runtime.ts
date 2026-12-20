import type { Deps } from '../commands.js';
import { createLiveProviders } from '../worker-cli.js';
import { discordSinkFromEnv, loadOrCreateSinkId } from './discord-rest.js';
import { interactionDepsFromLive } from './interaction-deps.js';

type Environment = Record<string, string | undefined>;
export type LiveInteractionComposition = { deps: Deps; close(): void };

/** Compose live providers and the Discord sink for the gateway CLI; the worker reuses the same lower-level command dependency builder. */
export function createLiveInteractionDeps(env: Environment): LiveInteractionComposition {
  const dbPath = env.DASHBOARD_DB;
  if (!dbPath) throw new Error('DASHBOARD_DB is required');
  const live = createLiveProviders(dbPath, env);
  try {
    const sink = discordSinkFromEnv(env, { outboxId: loadOrCreateSinkId(dbPath), baseUrl: env.DISCORD_API_BASE });
    const deps: Deps = interactionDepsFromLive(live.providers, sink, env.DISCORD_TEST_CHANNEL_ID);
    return { deps, close: live.close };
  } catch (error) {
    live.close();
    throw error;
  }
}
