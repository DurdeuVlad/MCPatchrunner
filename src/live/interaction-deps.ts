import type { Outcome, Sink } from '../announce.js';
import type { Deps } from '../commands.js';
import type { Providers } from '../worker.js';

/** Build command-router dependencies over already composed live providers and a Discord sink. */
export function interactionDepsFromLive(providers: Providers, sink: Sink, testChannel: string | undefined): Deps {
  const allowedTestChannel = testChannel?.trim();
  return {
    readFixture: () => { throw new Error('Live gateway commands require live source reads'); },
    readSource: ref => ref.provider === 'github' ? providers.github(ref.source) : providers.curseforge(ref.projectId),
    testChannels: allowedTestChannel ? [allowedTestChannel] : [],
    sendTest: async message => {
      if (!allowedTestChannel || message.channel !== allowedTestChannel) return { state: 'failed', reason: 'Discord test channel is not authorized' } satisfies Outcome;
      return sink(message);
    }
  };
}
