import { googleConflicts } from './events.mjs';
import { writeSignIn } from './oauth.mjs';
import { production } from './provider.mjs';
import { runSync } from './sync.mjs';

export { googleWriteEvents, newGoogleWriteState, queueGoogleWrite, resolveGoogleConflict } from './events.mjs';

// Provider endpoint and browser injection are server-side only, for repeatable localhost fixtures.
export function createGoogleWrite({ endpoints = production, openBrowser, signInTimeoutMs } = {}) {
  const signIn = writeSignIn({ endpoints, openBrowser, signInTimeoutMs });

  async function googleWriteStatus(directory, state) {
    const auth = await signIn.status(directory, state?.account);
    const conflicts = googleConflicts(state);
    return {
      ...auth,
      ready: auth.configured && Boolean(state?.account),
      syncedAt: state?.syncedAt ?? null,
      pendingCount: Object.keys(state?.outbox ?? {}).length - conflicts.length,
      conflicts,
      error: auth.error ?? state?.error ?? null,
    };
  }

  async function syncGoogleWrite(directory, state, checkpoint, now = Date.now()) {
    await runSync(endpoints, directory, state, checkpoint, now);
    return googleWriteStatus(directory, state);
  }

  return {
    googleWriteStatus,
    beginGoogleWrite: signIn.begin,
    disconnectGoogleWrite: signIn.disconnect,
    syncGoogleWrite,
  };
}

export const { googleWriteStatus, beginGoogleWrite, disconnectGoogleWrite, syncGoogleWrite } = createGoogleWrite();
