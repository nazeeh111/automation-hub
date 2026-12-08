import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initCodexBudget } from './codex-budget.mjs';

export const now = () => new Date().toISOString();
export const decode = value => value === null ? null : JSON.parse(value);
const encode = value => value === null ? null : JSON.stringify(value);
const owned = info => !info.isSymbolicLink()
  && (typeof process.getuid !== 'function' || info.uid === process.getuid());

export function openLedger(directory, fixtures = false) {
  const folder = join(directory, fixtures ? 'worker-fixtures' : 'worker-runtime');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const info = lstatSync(folder);
  if (!owned(info) || !info.isDirectory()) throw new Error('Invalid private worker directory');
  chmodSync(folder, 0o700);
  const file = join(folder, 'ledger.sqlite');
  for (const path of [file, `${file}-journal`, `${file}-wal`, `${file}-shm`]) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && (!owned(info) || !info.isFile() || info.nlink !== 1)) {
      throw new Error('Invalid private worker ledger');
    }
  }
  const db = new DatabaseSync(file, { timeout: 2500 });
  try {
    chmodSync(file, 0o600);
    db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, canceled INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS items (
        run_id TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, worker TEXT NOT NULL,
        input TEXT NOT NULL, worker_version TEXT NOT NULL, effect_key TEXT UNIQUE,
        metered INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'queued',
        revision INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0,
        request TEXT, answer TEXT, answered_request TEXT, result TEXT, error TEXT,
        owner_pid INTEGER, claim TEXT, lease_until INTEGER, updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, id)
      );
      CREATE INDEX IF NOT EXISTS items_by_status ON items(status);
      CREATE INDEX IF NOT EXISTS items_by_claim ON items(claim) WHERE claim IS NOT NULL;
      CREATE INDEX IF NOT EXISTS attention_by_item ON items(run_id, id)
        WHERE status IN ('waiting_input', 'needs_reconciliation');
      CREATE TABLE IF NOT EXISTS native_runs (
        run_id TEXT NOT NULL REFERENCES runs(id), instance_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL, execution_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('origin', 'resume')),
        PRIMARY KEY(run_id, instance_id, workflow_id, execution_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS native_run_origin ON native_runs(run_id) WHERE kind = 'origin';
      CREATE INDEX IF NOT EXISTS native_runs_by_scope ON native_runs(instance_id, workflow_id, execution_id);
      CREATE INDEX IF NOT EXISTS native_runs_by_execution ON native_runs(instance_id, execution_id);
      CREATE TABLE IF NOT EXISTS receipts (
        effect_key TEXT PRIMARY KEY REFERENCES items(effect_key), result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS local_transfers (
        run_id TEXT NOT NULL, item_id TEXT NOT NULL,
        local_hub_id TEXT NOT NULL, local_run_id TEXT NOT NULL UNIQUE,
        PRIMARY KEY (run_id, item_id),
        FOREIGN KEY (run_id, item_id) REFERENCES items(run_id, id)
      );
      CREATE TABLE IF NOT EXISTS transitions (
        run_id TEXT NOT NULL, item_id TEXT NOT NULL, revision INTEGER NOT NULL,
        status TEXT NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY (run_id, item_id, revision)
      );
      CREATE INDEX IF NOT EXISTS transitions_by_start ON transitions(at DESC, run_id, item_id)
        WHERE status = 'running';
      CREATE TABLE IF NOT EXISTS outbox (
        sequence INTEGER PRIMARY KEY, key TEXT UNIQUE NOT NULL, event TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_budget (day TEXT PRIMARY KEY, calls INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sandbox_cleanup (claim TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    transact(db, () => {
      initCodexBudget(db);
      const columns = db.prepare('PRAGMA table_info(items)').all().map(column => column.name);
      if (!columns.includes('worker_version')) {
        db.exec("ALTER TABLE items ADD COLUMN worker_version TEXT NOT NULL DEFAULT 'unversioned'");
      }
      if (!columns.includes('metered')) db.exec('ALTER TABLE items ADD COLUMN metered INTEGER NOT NULL DEFAULT 0');
      db.prepare("INSERT OR IGNORE INTO metadata VALUES ('outbox_id', ?)").run(randomUUID());
    });
    return { db, folder };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transact(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function findItem(db, runId, itemId) {
  return db.prepare('SELECT * FROM items WHERE run_id = ? AND id = ?').get(runId, itemId);
}

export function publicItem(item) {
  const request = item.status === 'waiting_input' ? decode(item.request) : null;
  return {
    runId: item.run_id,
    id: item.id,
    worker: item.worker,
    status: item.status,
    revision: item.revision,
    attempt: item.attempt,
    request: request ? { id: request.id, operationId: `${item.run_id}/${item.id}`, kind: request.kind, prompt: request.prompt } : null,
    result: decode(item.result),
    error: decode(item.error),
    updatedAt: item.updated_at,
  };
}

function countItems(db, runId) {
  const rows = db.prepare('SELECT status, count(*) AS count FROM items WHERE run_id = ? GROUP BY status').all(runId);
  return Object.fromEntries(rows.map(({ status, count }) => [status, count]));
}

function runOrigin(db, runId) {
  return db.prepare(`
    SELECT instance_id AS instanceId, workflow_id AS workflowId, execution_id AS executionId
    FROM native_runs WHERE run_id = ? AND kind = 'origin'
  `).get(runId);
}

export function publicRun(db, run) {
  const counts = countItems(db, run.id);
  const done = Object.keys(counts).every(status => status === 'completed' || status === 'failed');
  const origin = runOrigin(db, run.id);
  return {
    id: run.id,
    status: run.canceled ? 'canceled' : done ? 'finished' : 'active',
    revision: run.revision,
    counts,
    createdAt: run.created_at,
    updatedAt: run.updated_at,
    provider: origin ? { ...origin, evidence: 'runtime_reported' } : null,
  };
}

export function transition(db, item, status, changes = {}) {
  const updatedAt = now();
  const request = decode(item.request);
  const next = {
    attempt: item.attempt, request: item.answered_request || (item.effect_key && request?.browserSession) ? request : null,
    answer: item.answer,
    answeredRequest: item.answered_request, effectKey: item.effect_key, result: null, error: null,
    ownerPid: null, claim: null, leaseUntil: null,
    ...changes,
  };
  const updated = db.prepare(`
    UPDATE items SET status = ?, revision = revision + 1, attempt = ?, request = ?,
      answer = ?, answered_request = ?, effect_key = ?, result = ?, error = ?, owner_pid = ?, claim = ?,
      lease_until = ?, updated_at = ?
    WHERE run_id = ? AND id = ?
    RETURNING *
  `).get(status, next.attempt, encode(next.request), next.answer, next.answeredRequest,
    next.effectKey, encode(next.result), encode(next.error), next.ownerPid, next.claim, next.leaseUntil,
    updatedAt, item.run_id, item.id);
  db.prepare('INSERT INTO transitions VALUES (?, ?, ?, ?, ?)')
    .run(item.run_id, item.id, updated.revision, status, updatedAt);
  db.prepare('UPDATE runs SET updated_at = ? WHERE id = ?').run(updatedAt, item.run_id);
  queueEvent(db, item.run_id, status, updated.revision, updated);
  return updated;
}

export function queueEvent(db, runId, status, revision, item) {
  const id = db.prepare("SELECT value FROM metadata WHERE key = 'outbox_id'").get().value;
  const itemId = item?.id;
  const key = JSON.stringify([id, runId, itemId ?? null, revision]);
  const receiptRecorded = status === 'completed' && item?.effect_key != null &&
    Boolean(db.prepare('SELECT 1 AS present FROM receipts WHERE effect_key = ?').get(item.effect_key));
  const event = {
    key, type: 'workers.changed', runId, ...(itemId ? { itemId } : {}), status, revision,
    counts: countItems(db, runId), provider: runOrigin(db, runId) ?? null, receiptRecorded,
  };
  db.prepare('INSERT INTO outbox (key, event) VALUES (?, ?)').run(key, JSON.stringify(event));
}

export async function drainOutbox(db, emit) {
  if (!emit) return;
  const rows = db.prepare('SELECT key, event FROM outbox ORDER BY sequence LIMIT 1024').all();
  const remove = db.prepare('DELETE FROM outbox WHERE key = ?');
  for (const { key, event } of rows) {
    try {
      const delivery = emit(JSON.parse(event));
      if (delivery && typeof delivery.then === 'function') {
        let timeout;
        try {
          await Promise.race([delivery, new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Delivery timeout')), 1_000);
          })]);
        } finally {
          clearTimeout(timeout);
        }
      }
      remove.run(key);
    } catch {
      // A crash or lost acknowledgement replays the same stable key on a later route/start.
      return;
    }
  }
}
import { randomUUID } from 'node:crypto';
