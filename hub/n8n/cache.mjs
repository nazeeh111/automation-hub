import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redact, safeCachedExecution } from './projection.mjs';

const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const INVENTORY_LIMIT = 500;
const executionKey = key => key.startsWith('execution:');

function upgradeExecutionRecords(db) {
  if (db.prepare('PRAGMA user_version').get().user_version >= 1) return;
  const records = db.prepare("SELECT rowid, key, value FROM observations WHERE key GLOB 'execution:*'");
  const update = db.prepare('UPDATE observations SET value = ? WHERE rowid = ?');
  const remove = db.prepare('DELETE FROM observations WHERE rowid = ?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of records.all()) {
      let safe;
      try { safe = safeCachedExecution(row.key, JSON.parse(row.value), { legacy: true }); } catch { /* Discard invalid records. */ }
      if (safe) update.run(JSON.stringify(safe), row.rowid);
      else remove.run(row.rowid);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  // Remove remnants from execution rows the pre-upgrade cache may have evicted.
  db.exec('VACUUM; PRAGMA user_version = 1');
}

export function openObservationCache(directory, config) {
  if (!config) return null;
  let db;
  try {
    db = new DatabaseSync(join(directory, 'n8n-observations.sqlite'));
    db.exec(`
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS observations (
        instance TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (instance, key)
      )
    `);
    upgradeExecutionRecords(db);
  } catch {
    db?.close();
    return null;
  }
  const read = db.prepare('SELECT value FROM observations WHERE instance = ? AND key = ?');
  const remove = db.prepare('DELETE FROM observations WHERE instance = ? AND key = ?');
  const save = db.prepare('INSERT OR REPLACE INTO observations VALUES (?, ?, ?, ?)');
  const trim = db.prepare(`
    DELETE FROM observations WHERE rowid IN (
      SELECT rowid FROM observations WHERE (key = 'inventory') = ?
      ORDER BY recorded_at DESC, rowid DESC LIMIT -1 OFFSET ?
    )
  `);
  return {
    get(key) {
      try {
        const row = read.get(config.instanceId, key);
        if (!row) return null;
        const value = JSON.parse(row.value);
        return executionKey(key) ? safeCachedExecution(key, value) : value;
      } catch { return null; }
    },
    set(key, value) {
      const validated = executionKey(key) ? safeCachedExecution(key, value) : value;
      if (validated == null) return;
      let safe = redact(validated, config);
      if (key === 'inventory' && safe.workflows.length > INVENTORY_LIMIT) {
        safe = { ...safe, workflows: safe.workflows.slice(0, INVENTORY_LIMIT), coverage: { ...safe.coverage, workflows: 'partial' } };
      }
      let payload = JSON.stringify(safe);
      while (key === 'inventory' && Buffer.byteLength(payload) > MAX_RECORD_BYTES && safe.workflows.length > 1) {
        safe = { ...safe, workflows: safe.workflows.slice(0, Math.floor(safe.workflows.length / 2)), coverage: { ...safe.coverage, workflows: 'partial' } };
        payload = JSON.stringify(safe);
      }
      if (Buffer.byteLength(payload) > MAX_RECORD_BYTES) return;
      try {
        save.run(config.instanceId, key, payload, Date.now());
        trim.run(key === 'inventory' ? 1 : 0, key === 'inventory' ? 5 : 64);
      } catch { /* The provider connection remains usable if the cache is unwritable. */ }
    },
    remove(key) {
      try { remove.run(config.instanceId, key); } catch { /* Cache storage is optional. */ }
    },
    close: () => db.close(),
  };
}
