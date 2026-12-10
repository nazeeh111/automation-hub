import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { privateRead } from './client.mjs';

export const configurationFile = 'reporting.json';

export async function readManagedReporting(directory) {
  try {
    const config = JSON.parse(await privateRead(directory, configurationFile, 8 * 1024));
    if (!config || typeof config.enabled !== 'boolean' || typeof config.url !== 'string' ||
        typeof config.token !== 'string' || typeof config.revision !== 'string' ||
        typeof config.stateId !== 'string' || !/^[a-f0-9-]{36}$/.test(config.stateId) ||
        (config.enabled && (!config.start || typeof config.start.feed !== 'string' ||
          !Number.isSafeInteger(config.start.cursor) || config.start.cursor < 0))) {
      throw new Error('Invalid reporting configuration.');
    }
    return config;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Independent of any destination or checkpoint so a separate CLI state directory
// cannot run another bridge against the same Hub feed.
export function acquireReportingLease(directory) {
  const db = new DatabaseSync(join(directory, 'reporting-lock.sqlite'));
  try {
    db.exec('BEGIN EXCLUSIVE');
    return () => db.close();
  } catch (error) {
    db.close();
    if (/locked|busy/i.test(error.message)) return null;
    throw error;
  }
}
