import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { activeOperation, currentOperation } from '../hub/author/builds.mjs';

// A build may be queued after the HTTP request returns. Inspect the full
// private queue at the stop boundary, including entries outside the UI page.
export function requireIdle(directory) {
  const root = join(directory, 'author');
  if (existsSync(root)) {
    if (!lstatSync(root).isDirectory()) throw Error('Check the Studio data directory.');
    for (const file of readdirSync(root)) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/.test(file)) continue;
      const path = join(root, file);
      if (!lstatSync(path).isFile()) throw Error('Check the Studio request file.');
      const record = JSON.parse(readFileSync(path, 'utf8'));
      if (record.pending || activeOperation(currentOperation(record))) {
        throw Error('Finish or reconcile pending Studio work before replacing the Hub.');
      }
    }
  }
  const ledger = join(directory, 'worker-runtime', 'ledger.sqlite');
  if (existsSync(ledger)) {
    if (!lstatSync(join(directory, 'worker-runtime')).isDirectory() || !lstatSync(ledger).isFile())
      throw Error('Check the worker ledger.');
    const db = new DatabaseSync(ledger, {readOnly:true, allowExtension:false, timeout:1000});
    try {
      if (db.prepare("SELECT 1 FROM items WHERE status IN ('queued','running') LIMIT 1").get())
        throw Error('Wait for queued or running workers to finish.');
    } finally { db.close(); }
  }
}

// The service can be online while its worker ledger is unavailable.
export function serviceReady(health, { beforeStop = false } = {}) {
  if (health?.status !== 'online' || health.workerRecovery !== 'ready') return false;
  if (beforeStop && health.activeWrites !== undefined && health.activeWrites !== 0) {
    throw Object.assign(new Error('Wait for the current Hub operation to finish.'), { code: 'HUB_BUSY' });
  }
  return true;
}

// Keep recovery state from the instant launchd accepts the unload. A timeout
// after acceptance can otherwise strand the original service offline.
export async function replaceService({ running, beforeStop, stop, finishStop, snapshot, publishBundle, publishAgent,
  start, verify, verifyPrevious, preserve }) {
  let stopped = false;
  let unloaded = false;
  let undoBundle;
  let undoAgent;
  try {
    if (running) {
      await beforeStop();
      await stop(() => { stopped = true; });
      unloaded = true;
    }
    await snapshot();
    undoBundle = publishBundle();
    undoAgent = publishAgent();
    await start();
    await verify();
  } catch (error) {
    if (!stopped && !undoBundle && !undoAgent) throw error;
    try {
      if (stopped && !unloaded) await finishStop();
      if (undoAgent) await stop(null, true);
      undoAgent?.();
      undoBundle?.();
      if (stopped) {
        await start();
        await verifyPrevious();
      }
    } catch (rollbackError) {
      const paths = preserve();
      throw Error(error.message + '\nRollback unconfirmed. ' + rollbackError.message + '\nStaged files: ' + paths);
    }
    if (stopped) throw Error(error.message + '\nPrevious Hub service restored and verified.');
    throw error;
  }
}
