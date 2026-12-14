import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fault } from './client.mjs';

const commandPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const revisionPattern = /^[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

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
  const target = digest([instanceId, action, workflowId, executionId]);
  // No user-supplied display labels, configuration, or provider bodies enter
  // the receipt store. Only the intent fingerprint needs the trigger name.
  return { commandId, instanceId, action, workflowId, executionId, revision, mode, trigger, target,
    intent: digest([target, revision, mode, trigger]) };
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
      UPDATE commands SET status = 'needs_reconciliation' WHERE status = 'pending';
    `);
  }

  read(command) {
    const row = this.db.prepare('SELECT intent, status, execution_id FROM commands WHERE command_id = ?').get(command.commandId);
    if (!row) return null;
    if (row.intent !== command.intent) throw fault('N8N_COMMAND_CONFLICT', 'This commandId already belongs to another n8n intent.');
    return this.receipt(command, row.status, row.execution_id);
  }

  receipt(command, status, executionId = null) {
    return { commandId: command.commandId, action: command.action, workflowId: command.workflowId, status, executionId };
  }

  reserve(command) {
    const previous = this.read(command);
    if (previous) return previous;
    const blocked = this.db.prepare(`
      SELECT status FROM commands WHERE target = ? AND (
        status = 'pending'
        OR (status = 'needs_reconciliation' AND (intent = ? OR ? = 'retry'))
        OR (status = 'accepted' AND intent = ? AND updated_at >= ?)
      ) LIMIT 1
    `).get(command.target, command.intent, command.action, command.intent, Date.now() - 5000);
    if (blocked) {
      throw fault('N8N_COMMAND_CONFLICT', blocked.status === 'needs_reconciliation'
        ? 'Review the earlier command in n8n before requesting another run of this intent.'
        : 'This n8n intent was just requested; reuse its commandId to check the receipt.');
    }
    this.db.prepare('INSERT INTO commands VALUES (?, ?, ?, ?, NULL, ?)').run(command.commandId, command.target, command.intent, 'pending', Date.now());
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
