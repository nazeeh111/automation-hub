import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fault } from './client.mjs';

const commandPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const revisionPattern = /^[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const targetOf = (instanceId, action, workflowId, executionId) => digest([instanceId, action, workflowId, executionId]);
const fingerprint = (command, trigger) => digest([command.target, command.revision, command.mode, trigger]);

export function commandIntent(instanceId, action, workflowId, executionId, body) {
  const { commandId, revision } = body;
  if (typeof commandId !== 'string' || !commandPattern.test(commandId) ||
      typeof revision !== 'string' || !revisionPattern.test(revision)) {
    throw fault('N8N_COMMAND', 'Use a stable commandId and the observed n8n revision.', 400);
  }
  let mode = null;
  let trigger = null;
  if (action === 'run') {
    mode = body.executionMode ?? 'manual';
    trigger = body.triggerNodeName ?? null;
    if (!['manual', 'production'].includes(mode) ||
        (trigger !== null && (typeof trigger !== 'string' || !trigger.length || trigger.length > 250))) {
      throw fault('N8N_RUN_INPUT', 'Select a supported execution mode and inputless trigger.', 400);
    }
  }
  const target = targetOf(instanceId, action, workflowId, executionId);
  const command = { commandId, instanceId, action, workflowId, executionId, revision, mode, trigger, target };
  return { ...command, intent: fingerprint(command, trigger) };
}

// Preserve the exact original fingerprint for replay. Omitting the only
// eligible trigger and explicitly selecting it are equivalent dispatches.
export function singleTrigger(command, name) {
  return { ...command, equivalent: fingerprint(command, command.trigger === null ? name : null) };
}

export class CommandBook {
  constructor(directory) {
    this.db = new DatabaseSync(join(directory, 'n8n-commands.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS commands (
        command_id TEXT PRIMARY KEY,
        target TEXT NOT NULL,
        intent TEXT NOT NULL,
        status TEXT NOT NULL,
        execution_id TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS command_targets ON commands(target, status);
      CREATE TABLE IF NOT EXISTS command_context (
        command_id TEXT PRIMARY KEY REFERENCES commands(command_id),
        instance TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        source_id TEXT,
        reviewed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS command_unreviewed ON commands(status) WHERE status = 'needs_reconciliation';
      UPDATE commands SET status = 'needs_reconciliation' WHERE status = 'pending';
    `);
  }

  read(command) {
    const row = this.db.prepare(`SELECT intent, status, execution_id, reviewed_at FROM commands
      LEFT JOIN command_context USING(command_id) WHERE command_id = ?`).get(command.commandId);
    if (!row) return null;
    if (row.intent !== command.intent) throw fault('N8N_COMMAND_CONFLICT', 'This commandId already belongs to another n8n intent.');
    return { ...this.receipt(command, row.status, row.execution_id),
      ...(row.reviewed_at && { reviewedAt: new Date(row.reviewed_at).toISOString() }) };
  }

  receipt(command, status, executionId = null) {
    return { commandId: command.commandId, action: command.action, workflowId: command.workflowId, status, executionId };
  }

  unresolved(instanceId, workflowId, sourceId = null) {
    // The target hash also finds receipts created before command_context existed.
    const target = workflowId && targetOf(instanceId, sourceId ? 'retry' : 'run', workflowId, sourceId);
    const rows = this.db.prepare(`SELECT command_id, workflow_id, source_id, updated_at FROM commands
      LEFT JOIN command_context USING(command_id)
      WHERE status = 'needs_reconciliation' AND reviewed_at IS NULL AND ${target ? 'target' : 'instance'} = ?
      ORDER BY updated_at LIMIT 100`).all(target ?? instanceId);
    return rows.map(row => ({ commandId: row.command_id, workflowId: workflowId ?? row.workflow_id,
      sourceId: sourceId ?? row.source_id, requestedAt: new Date(row.updated_at).toISOString() }));
  }

  review(instanceId, workflowId, sourceId, body) {
    if (!body || body.confirmed !== true || body.instanceId !== instanceId || !commandPattern.test(body.commandId)) {
      throw fault('N8N_CONFIRM', 'Check n8n and the destination before acknowledging this receipt.', 400);
    }
    const target = targetOf(instanceId, sourceId ? 'retry' : 'run', workflowId, sourceId);
    const receipt = this.db.prepare(`SELECT 1 FROM commands WHERE command_id = ? AND target = ?
      AND status = 'needs_reconciliation'`).get(body.commandId, target);
    if (!receipt) throw fault('N8N_COMMAND_CONFLICT', 'No matching uncertain command was found.');
    // Acknowledgement never changes the native outcome or retries the action.
    const row = this.db.prepare(`INSERT INTO command_context VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(command_id) DO UPDATE SET reviewed_at = coalesce(reviewed_at, excluded.reviewed_at)
      RETURNING reviewed_at`).get(body.commandId, instanceId, workflowId, sourceId, Date.now());
    return { commandId: body.commandId, reviewedAt: new Date(row.reviewed_at).toISOString() };
  }

  reserve(command) {
    const previous = this.read(command);
    if (previous) return previous;
    const blocked = this.db.prepare(`
      SELECT status FROM commands LEFT JOIN command_context USING(command_id) WHERE target = ? AND (
        status = 'pending'
        OR (status = 'needs_reconciliation' AND reviewed_at IS NULL)
        OR (status = 'accepted' AND intent IN (?, ?) AND updated_at >= ?)
      ) LIMIT 1
    `).get(command.target, command.intent, command.equivalent ?? command.intent, Date.now() - 5000);
    if (blocked) {
      throw fault('N8N_COMMAND_CONFLICT', blocked.status === 'needs_reconciliation'
        ? 'Check the earlier command in n8n and review its receipt before requesting another run.'
        : 'This n8n intent was just requested. Use its command ID to check the receipt.');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO commands VALUES (?, ?, ?, ?, NULL, ?)').run(command.commandId, command.target, command.intent, 'pending', Date.now());
      this.db.prepare('INSERT INTO command_context VALUES (?, ?, ?, ?, NULL)')
        .run(command.commandId, command.instanceId, command.workflowId, command.executionId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return null;
  }

  finish(command, status, executionId = null) {
    this.db.prepare('UPDATE commands SET status = ?, execution_id = ?, updated_at = ? WHERE command_id = ? AND status = ?')
      .run(status, executionId, Date.now(), command.commandId, 'pending');
    return this.receipt(command, status, executionId);
  }

  close() {
    this.db.close();
  }
}
