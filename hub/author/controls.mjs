// This is an additional operator grant on an already published workflow. It
// grants neither publishing a draft nor access to credentials or run payloads.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { canStop, runTriggers, withProductionRun, withWorkflowControl } from '../n8n/service.mjs';
import { execution, id } from '../n8n/projection.mjs';
import { inactive } from './cutover.mjs';
import { requireProviderFields } from './providers.mjs';
import { fail, fingerprint, nativeDefinitionRevision, nativeRevision } from './support.mjs';

const changed = () => fail(409, 'provider_control_stale', 'Refresh live controls and review the current workflow and run.');
const allowed = new Set(['start', 'stop', 'pause', 'resume']);
const published = item => item.active === true && item.versionId && item.activeVersionId === item.versionId;
function verifyEngine(item, native, observer) {
  // Exclusive replacement needs synchronous cutover. These actions target
  // one workflow and confirm settled state on either supported scheduler.
  if (!observer?.controls || !native.identity || !native.idempotencyVerified) {
    fail(409, 'provider_controls_unavailable', 'Live controls require the verified, enabled Hub engine.');
  }
  if (item.isArchived !== false || ['failed', 'partial', 'in_progress'].includes(item.publicationStatus?.status)) changed();
}

export function approvedDefinition(item, native, observer) {
  verifyEngine(item, native, observer);
  if (!published(item)) fail(409, 'provider_not_published', 'Only the published current version can receive live controls.');
  return nativeDefinitionRevision(item);
}

function command(body) {
  requireProviderFields(body, ['commandId','revision','action','executionId','triggerNodeName']);
  const { commandId, revision, action, executionId, triggerNodeName } = body;
  if (!allowed.has(action) || typeof commandId !== 'string' ||
      !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(commandId) ||
      typeof revision !== 'string' || !/^[\da-f]{64}$/.test(revision) ||
      (action === 'stop' ? !id(executionId) : executionId !== undefined) ||
      (triggerNodeName !== undefined && (action !== 'start' || typeof triggerNodeName !== 'string' ||
        !triggerNodeName.length || triggerNodeName.length > 250))) {
    fail(400, 'provider_control_invalid', 'Use one allowed action, a fresh command UUID and the inspected revision.');
  }
}

// An execution list alone does not prove which version ran. Never read its input or output.
async function inspectExecution(native, workflowId, versionId, executionId) {
  const row = await native.executionSummary(executionId);
  if (String(row.id) !== executionId || row.workflowId !== workflowId || row.workflowVersionId !== versionId ||
      (row.workflowData?.id != null && row.workflowData.id !== workflowId) ||
      [row.versionId, row.workflowData?.versionId].some(value => value != null && value !== versionId)) return null;
  const run = execution(row);
  return { id: run.id, status: run.status, startedAt: run.startedAt, stoppedAt: run.stoppedAt,
    stoppable: Boolean(native.stop && canStop(run.status) && ['trigger','webhook'].includes(run.mode)) };
}

const reply = (workflowId, row) => ({ workflowId, action: row.action, commandId: row.commandId,
  executionId: row.executionId, status: row.status });

// n8n can return the identical version, timestamp and counter after a manual
// publish/unpublish cycle. A separate publication event invalidates Resume.
async function history(native, item) {
  if (!native.publicationEvents) return null;
  const rows = await native.publicationEvents(item.id).catch(() => null);
  const head = rows?.[0];
  if (!Number.isSafeInteger(head?.id) || head.id < 1 || !head.createdAt || head.versionId !== item.versionId ||
      head.event !== (published(item) ? 'activated' : 'deactivated')) return null;
  return { current: fingerprint(head), prior: rows[1] ? fingerprint(rows[1]) : null };
}

// Use the same durable database as the service's event feed. The first write
// records an uncertain outcome. A crash or timeout never replays an effect.
function journal(directory) {
  const db = new DatabaseSync(join(directory, 'hub.sqlite'));
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS provider_commands (
      commandId TEXT PRIMARY KEY, grantId TEXT NOT NULL, intent TEXT NOT NULL, action TEXT NOT NULL,
      status TEXT NOT NULL, executionId TEXT, pausedRevision TEXT, workflowId TEXT NOT NULL,
      reported INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS provider_commands_grant ON provider_commands(grantId);`);
  return db;
}

// Ledger.emit is idempotent by event key. Persist the receipt before delivery
// and replay only that notification after a crash, never the native action.
async function deliver(db, row, emit) {
  if (row.reported) return;
  await emit({ key: 'provider-control:' + row.commandId, type: 'control', status: row.status,
    workflowId: row.workflowId, executionId: row.executionId, requestId: row.commandId });
  db.prepare('UPDATE provider_commands SET reported=1 WHERE commandId=?').run(row.commandId);
}

export async function recoverControlEvents(directory, emit) {
  const db = journal(directory);
  try {
    for (const row of db.prepare('SELECT * FROM provider_commands WHERE reported=0 ORDER BY rowid').all()) {
      await deliver(db, row, emit);
    }
  } finally { db.close(); }
}

export async function controlRoute(args) {
  const { body, directory, workflowId } = args;
  if (body !== undefined) command(body);
  const run = async () => {
    const db = journal(directory);
    try { return await control(db, args); } finally { db.close(); }
  };
  return body === undefined ? run() : withWorkflowControl(directory, workflowId, run, body.executionId);
}

async function control(db, { workflowId, native, observer, access, binding, emit, body, lookup }) {
  const { versionId, control: { id: grantId, definition } } = binding;
  const check = async () => {
    const item = await native.get(workflowId);
    verifyEngine(item, native, observer);
    if (item.id !== workflowId || item.versionId !== versionId || nativeDefinitionRevision(item) !== definition ||
        !(inactive(item) || published(item))) changed();
    await access();
    return item;
  };
  const item = await check();
  const last = db.prepare('SELECT * FROM provider_commands WHERE grantId=? ORDER BY rowid DESC LIMIT 1').get(grantId);
  const current = nativeRevision(item);
  const events = await history(native, item);
  const revision = fingerprint([grantId, current, events?.current, last?.commandId, last?.status]);
  const previous = db.prepare(`SELECT pausedRevision FROM provider_commands WHERE grantId=?
    AND action IN ('pause','resume') ORDER BY rowid DESC LIMIT 1`).get(grantId);
  const paused = inactive(item) && events && previous?.pausedRevision === events.current;
  const state = published(item) ? 'active' : paused ? 'paused' : 'inactive';
  const uncertain = last?.status === 'needs_reconciliation';
  const triggers = published(item) ? runTriggers(item, item).production : [];
  const inspect = executionId => inspectExecution(native, workflowId, versionId, executionId);

  if (!body) {
    const runs = lookup ? [{ id: lookup }] : (await native.executions(workflowId)).slice(0, 5);
    const executions = (await Promise.all(runs.map(run => inspect(String(run.id))))).filter(Boolean);
    if (lookup && !executions.length) changed();
    const actions = [];
    const startReady = observer.mcpToken && triggers.length &&
      await withProductionRun(observer, item, triggers[0], () => true).catch(() => false);
    if (!uncertain) {
      if (startReady) actions.push('start');
      if (executions.some(run => run.stoppable)) actions.push('stop');
      if (published(item) && events) actions.push('pause');
      if (paused) actions.push('resume');
    }
    await access();
    return { workflowId, versionId, revision, state, actions, executions, triggers,
      stopConfigured: Boolean(native.stop), lastCommand: last ? reply(workflowId, last) : null };
  }

  const { commandId, action, executionId, triggerNodeName } = body;
  const intent = fingerprint([grantId, workflowId, body]);
  const saved = db.prepare('SELECT * FROM provider_commands WHERE commandId=?').get(commandId);
  if (saved) {
    if (saved.intent !== intent) changed();
    await deliver(db, saved, emit);
    return reply(workflowId, saved);
  }
  if (uncertain) fail(409, 'provider_reconcile', 'Have the operator reconcile the previous effect before granting controls again.');
  if (revision !== body.revision) changed();
  if (action === 'resume' && !paused) changed();
  if ((action === 'start' || action === 'pause') && !published(item)) changed();
  if (action === 'stop' && (!native.stop || !(await inspect(executionId))?.stoppable)) changed();

  const perform = async send => {
    const exact = await check();
    if (nativeRevision(exact) !== current) changed();
    if (action !== 'stop' && events?.current !== (await history(native, exact))?.current) changed();
    if ((action === 'pause' || action === 'resume') && !events) changed();
    await access();
    db.prepare(`INSERT INTO provider_commands VALUES (?,?,?,?,'needs_reconciliation',?,NULL,?,0)`)
      .run(commandId, grantId, intent, action, executionId ?? null, workflowId);
    let resultId = executionId ?? null;
    let pausedRevision = null;
    let status = 'needs_reconciliation';
    try {
      if (action === 'start') resultId = await send();
      if (action === 'stop') await native.stop(executionId);
      if (action === 'start' || action === 'stop') {
        for (const delay of [0, 150, 350, 700, 1200]) {
          if (delay) await wait(delay);
          const run = await inspect(resultId).catch(() => null);
          if (run && (action === 'start' || run.status === 'canceled')) { status = 'accepted'; break; }
        }
      } else {
        if (action === 'pause') await native.unpublish(workflowId, commandId);
        else await native.publish(workflowId, versionId, commandId);
        const observed = await check();
        if (action === 'pause' ? !inactive(observed) : !published(observed)) changed();
        const next = await history(native, observed);
        if (!next || next.prior !== events.current) changed();
        if (action === 'pause') pausedRevision = next.current;
        status = 'accepted';
      }
    } catch { /* Keep the reservation until the operator inspects the outcome. */ }
    db.prepare('UPDATE provider_commands SET status=?, executionId=?, pausedRevision=? WHERE commandId=?')
      .run(status, resultId, pausedRevision, commandId);
    await deliver(db, { workflowId, commandId, status, executionId: resultId }, emit);
    await access();
    return { workflowId, commandId, action, executionId: resultId, status };
  };
  if (action !== 'start') return perform();
  return withProductionRun(observer, item, triggerNodeName ?? null, (_name, _count, send) => perform(send));
}
