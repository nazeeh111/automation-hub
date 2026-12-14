import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { browserAnswer } from './browser-session/policy.mjs';
import { beginSession, closeBrowserSessions, closeRunBrowserSessions, finishTakeover } from './browser-session/session.mjs';
import { browserSessionCheckpoint, reconcileBrowserReceipt, takeoverIdentity } from './browser-session/worker.mjs';
import { api as nativeApi, configuration } from '../n8n/client.mjs';
import { execution, id as nativeId } from '../n8n/projection.mjs';
import { reserveCodexBudget, startCodexReservation } from './codex-budget.mjs';
import { workerStartRetry } from './start-rate.mjs';
import {
  decode, drainOutbox, findItem, now, openLedger, publicItem, publicRun, queueEvent, transact, transition,
} from './ledger.mjs';
import { digest, readPolicy, readPrivateWorkerFile, validText } from './policy.mjs';
import { isTransfer, runTransfer, transferEffectKey } from '../transfers/worker.mjs';
import { removeSandbox, sandboxAvailable } from './sandbox.mjs';
import { browserInstalled, executeStep, fixtureWorkers } from './steps.mjs';

const prefix = '/api/workers';
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const ledgerIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const claims = new Map();
const transferChecks = new Set();
const stepTimeout = 12_000;
const leaseLength = 30_000;
const capacity = 8;
const error = (status, code, message) => Object.assign(new Error(message), { status, code });
const invalid = message => error(400, 'WORKER_INVALID_REQUEST', message);
const conflict = message => error(409, 'WORKER_CONFLICT', message);
const missing = () => error(404, 'WORKER_NOT_FOUND', 'Worker run, item, or route not found.');
const isId = value => typeof value === 'string' && identifier.test(value);
const effectKey = (runId, itemId, worker) => digest(JSON.stringify([runId, itemId, worker]));
const interruptedStatus = item => item.effect_key ? 'needs_reconciliation' : item.metered ? 'failed' : 'retryable';
const meteredError = {
  code: 'CODEX_MODEL_UNCONFIRMED', message: 'The model call did not produce a committed result. It may have consumed budget.',
};
const localHold = {
  code: 'WORKER_LOCAL_ONLY', message: 'Held for the local Hub. This deployment cannot run the item.',
};

function placementView(item, held) {
  const value = publicItem(item);
  if (item.status === 'queued' && held(item)) value.error = localHold;
  return value;
}

function transferFor(db, item) {
  return db.prepare(`SELECT local_hub_id AS localHubId, local_run_id AS runId
    FROM local_transfers WHERE run_id = ? AND item_id = ?`).get(item.run_id, item.id);
}

function localTransfer(db, method, action, runId, itemId, body, held, viewItem) {
  const record = action === 'local-result';
  if (method === 'POST') {
    mutation(body, record ? ['localHubId', 'localRunId', 'localRevision', 'localAttempt'] : ['localHubId']);
    if (typeof body.localHubId !== 'string' || !ledgerIdPattern.test(body.localHubId)
        || (record && (!isId(body.localRunId) || !Number.isSafeInteger(body.localRevision)
          || !Number.isSafeInteger(body.localAttempt) || body.localAttempt < 1 || body.localRevision <= body.localAttempt))) {
      throw invalid('Supply the exact local ledger and result identity.');
    }
  }
  return transact(db, () => {
    let item = getItem(db, runId, itemId);
    const prior = transferFor(db, item);
    let transfer = prior;
    if (method === 'POST') {
      const current = exactRevision(item, body.revision);
      if (prior && prior.localHubId !== body.localHubId) throw conflict('This hold is already assigned to another local Hub.');
      if (record) {
        if (!prior || prior.runId !== body.localRunId) throw conflict('This result does not match the assigned local run.');
        const result = { localTransfer: {
          ...prior, itemId, revision: body.localRevision, attempt: body.localAttempt,
          evidence: 'operator_relayed_local_ledger',
        } };
        if (item.status === 'completed' && JSON.stringify(decode(item.result)) === JSON.stringify(result)) {
          return { item: viewItem(item) };
        }
        if (!current || !['queued', 'canceled'].includes(item.status) || item.attempt !== 0) {
          throw conflict('Review the current held item before linking the local result.');
        }
        item = transition(db, item, 'completed', { result });
        return { item: viewItem(item) };
      }
      if (!prior) {
        if (!current || item.status !== 'queued' || item.attempt !== 0 || getRun(db, runId).canceled || !held(item)) {
          throw conflict('Only an exact unstarted local-only hold can be assigned.');
        }
        transfer = { localHubId: body.localHubId, runId: `local-${randomUUID()}` };
        db.prepare('INSERT INTO local_transfers VALUES (?, ?, ?, ?)').run(runId, itemId, transfer.localHubId, transfer.runId);
        item = transition(db, item, 'queued');
      }
    }
    if (!transfer) throw missing();
    return { transfer: { ...transfer, itemId, worker: item.worker }, item: viewItem(item) };
  });
}

function fields(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== expected.length
      || !expected.every(key => Object.hasOwn(value, key))) {
    throw invalid(`Expected fields: ${expected.join(', ')}.`);
  }
}

function mutation(body, extra = []) {
  fields(body, ['revision', ...extra]);
  if (!Number.isSafeInteger(body.revision) || body.revision < 0) throw invalid('Invalid revision.');
}

function exactRevision(record, revision) {
  if (revision > record.revision) throw conflict('Revision is newer than the retained record.');
  return revision === record.revision;
}

function getRun(db, id) {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
  if (!run) throw missing();
  return run;
}

function getItem(db, runId, itemId) {
  const item = findItem(db, runId, itemId);
  if (!item) throw missing();
  return item;
}

function ownerAlive(item) {
  if (item.owner_pid === process.pid) return claims.has(item.claim);
  try {
    process.kill(item.owner_pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function recoverClaims(db) {
  const recovered = transact(db, () => {
    const interrupted = db.prepare("SELECT * FROM items WHERE status = 'running'").all()
      .filter(item => item.lease_until <= Date.now() || !ownerAlive(item));
    return interrupted.map(item => {
      transition(db, item, interruptedStatus(item), {
        error: item.metered ? meteredError : { code: 'WORKER_INTERRUPTED', message: 'The previous step did not finish.' },
      });
      return item.claim;
    });
  });
  for (const token of recovered) claims.get(token)?.abort();
}

async function cleanSandboxes(db, directory, claim = null) {
  const rows = db.prepare(`
    SELECT sandbox_cleanup.claim FROM sandbox_cleanup
    WHERE (? IS NULL OR sandbox_cleanup.claim = ?)
      AND NOT EXISTS (SELECT 1 FROM items WHERE items.claim = sandbox_cleanup.claim)
    LIMIT 16
  `).all(claim, claim);
  await Promise.all(rows.map(async ({ claim }) => {
    if (claims.has(claim)) return;
    if (await removeSandbox(directory, claim)) {
      db.prepare('DELETE FROM sandbox_cleanup WHERE claim = ?').run(claim);
    }
  }));
}

function nativeConfig() {
  try { return configuration(process.env); } catch { return null; }
}

function reportedProvider(value) {
  fields(value, ['workflowId', 'executionId']);
  if (!nativeId(value.workflowId) || !nativeId(value.executionId)) throw invalid('Supply exact n8n workflow and execution IDs.');
  const config = nativeConfig();
  if (!config) throw conflict('Configure this Hub’s n8n instance before registering a native run.');
  return { instanceId: config.instanceId, ...value };
}

function createRun(db, body, workers) {
  const linked = body && Object.hasOwn(body, 'provider');
  fields(body, linked ? ['runId', 'items', 'provider'] : ['runId', 'items']);
  if (!isId(body.runId) || !Array.isArray(body.items)
      || body.items.length < 1 || body.items.length > 1000) {
    throw invalid('Supply a valid run ID and 1–1,000 items.');
  }
  const seen = new Set();
  const values = body.items.map(item => {
    fields(item, ['id', 'worker', 'input']);
    if (!isId(item.id) || seen.has(item.id) || typeof item.worker !== 'string'
        || !item.input || typeof item.input !== 'object' || Array.isArray(item.input)) {
      throw invalid('Each item needs a unique ID, a worker ID, and an input object.');
    }
    seen.add(item.id);
    return [item.id, item.worker, JSON.stringify(Object.fromEntries(Object.entries(item.input).sort()))];
  });
  const signature = digest(JSON.stringify(values));
  const provider = linked ? reportedProvider(body.provider) : null;
  return transact(db, () => {
    const prior = db.prepare('SELECT * FROM runs WHERE id = ?').get(body.runId);
    if (prior) {
      if (prior.digest !== signature) throw conflict('Run ID already belongs to different work.');
      const run = publicRun(db, prior);
      if (Boolean(run.provider) !== linked || provider && ['instanceId', 'workflowId', 'executionId']
        .some(key => run.provider[key] !== provider[key])) {
        throw conflict('Run ID already has a different native origin.');
      }
      return { run };
    }
    for (const [id, worker, input] of values) {
      if (!Object.hasOwn(workers, worker) || !workers[worker].valid(JSON.parse(input), body.runId, id)) {
        throw invalid(`Item ${id} needs an installed worker and valid input.`);
      }
    }
    const at = now();
    db.prepare('INSERT INTO runs (id, digest, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(body.runId, signature, at, at);
    if (provider) {
      db.prepare("INSERT INTO native_runs VALUES (?, ?, ?, ?, 'origin')")
        .run(body.runId, provider.instanceId, provider.workflowId, provider.executionId);
    }
    const insert = db.prepare(`
      INSERT INTO items (run_id, id, worker, input, worker_version, effect_key, metered, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const [id, worker, input] of values) {
      const key = workers[worker].kind === 'resumable-transfer'
        ? transferEffectKey(db.prepare("SELECT value FROM metadata WHERE key = 'outbox_id'").get().value, body.runId, id)
        : workers[worker].effect ? effectKey(body.runId, id, worker) : null;
      const metered = workers[worker].kind === 'codex' && !!workers[worker].options;
      insert.run(body.runId, id, worker, input, workers[worker].version ?? 'fixture-v1', key, Number(metered), at);
    }
    queueEvent(db, body.runId, 'active', 0);
    return { run: publicRun(db, getRun(db, body.runId)) };
  });
}

function resumeRun(db, runId, body) {
  fields(body, ['provider']);
  fields(body.provider, ['workflowId', 'executionId']);
  if (!nativeId(body.provider.workflowId) || !nativeId(body.provider.executionId)) {
    throw invalid('Supply exact n8n workflow and execution IDs.');
  }
  return transact(db, () => {
    const run = publicRun(db, getRun(db, runId));
    if (!run.provider) return { run };
    const provider = reportedProvider(body.provider);
    if (provider.instanceId !== run.provider.instanceId) throw conflict('Run belongs to a different n8n instance.');
    db.prepare("INSERT OR IGNORE INTO native_runs VALUES (?, ?, ?, ?, 'resume')")
      .run(runId, provider.instanceId, provider.workflowId, provider.executionId);
    return { run };
  });
}

function page(query, validCursor = isId) {
  const after = query?.get('after') ?? '';
  const rawLimit = query?.get('limit') ?? '50';
  if ((after && !validCursor(after)) || !/^[1-9][0-9]{0,2}$/.test(rawLimit) || Number(rawLimit) > 100) {
    throw invalid('Use a valid cursor and a limit from 1 to 100.');
  }
  return { after, limit: Number(rawLimit) };
}

async function verifyExecution(config, scope) {
  const unknown = state => ({ state, workflowId: null, executionId: null, versionId: null });
  try {
    const run = execution(await nativeApi(config, `/executions/${scope.executionId}?includeData=false`));
    return {
      state: run.id === scope.executionId && (!scope.workflowId || run.workflowId === scope.workflowId) ? 'verified' : 'mismatch',
      workflowId: run.workflowId, executionId: run.id, versionId: run.versionId,
    };
  } catch (error) {
    return unknown(error.code === 'N8N_NOT_FOUND' ? 'not_found' : 'unavailable');
  }
}

async function scopedRuns(db, query, role) {
  const config = nativeConfig();
  const instanceId = query?.get('instanceId');
  const workflowId = query?.get('workflowId') ?? null;
  const executionId = query?.get('executionId') ?? null;
  const verify = query?.get('verify') ?? null;
  if (!nativeId(instanceId) || !(workflowId || executionId) ||
      (workflowId !== null && !nativeId(workflowId)) || (executionId !== null && !nativeId(executionId)) ||
      (verify !== null && (verify !== '1' || !executionId))) {
    throw invalid('Supply an instance ID and at least one exact n8n workflow or execution ID.');
  }
  if (verify && role !== 'ui') throw error(403, 'WORKER_FORBIDDEN', 'Only the private UI can verify a native execution.');
  const scope = { instanceId, workflowId, executionId };
  const { after, limit } = page(query);
  const empty = { scope, runs: [], counts: {}, attention: [], attentionMore: false, nextCursor: null, nativeExecution: null };
  if (config?.instanceId !== instanceId) return empty;
  const value = transact(db, () => {
    const matching = `SELECT run_id, kind FROM native_runs WHERE instance_id = ?
      ${workflowId ? 'AND workflow_id = ?' : ''} ${executionId ? 'AND execution_id = ?' : ''}`;
    const args = [instanceId, ...[workflowId, executionId].filter(Boolean)];
    const matchingRuns = `SELECT DISTINCT run_id FROM (${matching})`;
    const rows = db.prepare(`SELECT * FROM runs WHERE id IN (${matchingRuns}) AND id > ? ORDER BY id LIMIT ?`)
      .all(...args, after, limit + 1);
    const kinds = db.prepare(`SELECT DISTINCT kind FROM (${matching}) WHERE run_id = ? ORDER BY kind`);
    const runs = rows.slice(0, limit).map(run => ({
      ...publicRun(db, run), runPath: `${prefix}/runs/${run.id}`,
      participation: kinds.all(...args, run.id).map(row => row.kind),
    }));
    const countRows = db.prepare(`SELECT status, count(*) AS count
      FROM items WHERE run_id IN (${matchingRuns}) GROUP BY status`).all(...args);
    const attentionRows = db.prepare(`SELECT * FROM items WHERE run_id IN (${matchingRuns})
      AND status IN ('waiting_input', 'needs_reconciliation') ORDER BY run_id, id LIMIT 21`).all(...args);
    return {
      ...empty, runs, counts: Object.fromEntries(countRows.map(({ status, count }) => [status, count])),
      attention: attentionRows.slice(0, 20).map(row => {
        const item = publicItem(row);
        return {
          runId: item.runId, itemId: item.id, operationId: `${item.runId}/${item.id}`, status: item.status,
          request: item.request, itemPath: `${prefix}/runs/${item.runId}/items/${item.id}`,
        };
      }),
      attentionMore: attentionRows.length > 20,
      nextCursor: rows.length > limit ? runs.at(-1).id : null,
    };
  });
  if (verify && value.runs.length) value.nativeExecution = await verifyExecution(config, scope);
  return value;
}

function needsYou(db, query) {
  const { after, limit } = page(query, cursor => {
    const parts = cursor.split('.');
    return parts.length === 2 && parts.every(isId);
  });
  const [runId = '', itemId = ''] = after.split('.');
  const rows = db.prepare(`
    SELECT * FROM items
    WHERE status IN ('waiting_input', 'needs_reconciliation') AND (run_id, id) > (?, ?)
    ORDER BY run_id, id LIMIT ?
  `).all(runId, itemId, limit + 1);
  const items = rows.slice(0, limit).map(publicItem);
  const last = items.at(-1);
  return { items, nextCursor: rows.length > limit ? `${last.runId}.${last.id}` : null };
}

function list(db, query, runId, viewItem) {
  const { after, limit } = page(query);
  return transact(db, () => {
    const run = runId ? publicRun(db, getRun(db, runId)) : null;
    const rows = run
      ? db.prepare('SELECT * FROM items WHERE run_id = ? AND id > ? ORDER BY id LIMIT ?')
        .all(runId, after, limit + 1)
      : db.prepare('SELECT * FROM runs WHERE id > ? ORDER BY id LIMIT ?').all(after, limit + 1);
    const records = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? records.at(-1).id : null;
    return run
      ? { run, items: records.map(viewItem), nextCursor }
      : { runs: records.map(row => publicRun(db, row)), nextCursor };
  });
}

function changeRun(db, action, runId, body) {
  mutation(body);
  const { run, aborted } = transact(db, () => {
    const current = getRun(db, runId);
    const view = publicRun(db, current);
    if (!exactRevision(current, body.revision)
        || (action === 'cancel' ? view.status !== 'active' : view.status !== 'canceled')) {
      return { run: view, aborted: [] };
    }
    const cancel = action === 'cancel';
    const rows = db.prepare('SELECT * FROM items WHERE run_id = ?').all(runId);
    const aborted = [];
    for (const item of rows) {
      if (cancel && ['queued', 'waiting_input', 'retryable', 'running'].includes(item.status)) {
        if (item.claim) aborted.push(item.claim);
        const uncertain = item.status === 'running' && item.effect_key;
        const metered = item.status === 'running' && item.metered;
        if (uncertain) {
          transition(db, item, 'needs_reconciliation', {
            error: { code: 'WORKER_CANCELED_DURING_WRITE', message: 'Reconcile the pending receipt.' },
          });
        } else if (metered) {
          transition(db, item, 'failed', { error: meteredError });
        } else {
          transition(db, item, 'canceled');
        }
      }
      if (!cancel && item.status === 'canceled') transition(db, item, 'queued');
    }
    db.prepare('UPDATE runs SET canceled = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
      .run(Number(cancel), now(), runId);
    const run = publicRun(db, getRun(db, runId));
    queueEvent(db, runId, run.status, run.revision);
    return { run, aborted };
  });
  for (const token of aborted) claims.get(token)?.abort();
  return { run };
}

function changeItem(db, action, runId, itemId, body, viewItem, browserResume = false) {
  mutation(body, action === 'input' ? ['requestId', 'answer'] : []);
  if (action === 'input' && (!isId(body.requestId) || !validText(body.answer))) {
    throw invalid('Supply the exact request ID and nonblank text of no more than 500 characters.');
  }
  const { item } = transact(db, () => {
    const run = getRun(db, runId);
    const item = getItem(db, runId, itemId);
    const current = exactRevision(item, body.revision);
    if (action === 'input') {
      const request = decode(item.request);
      if (request?.browserSession && !browserResume) throw conflict('Resume this checkpoint through its local browser.');
      if (item.answered_request === body.requestId && item.answer === body.answer) return { item };
      if (!current || run.canceled || item.status !== 'waiting_input' || request?.id !== body.requestId) {
        throw conflict('The exact input request is no longer awaiting this answer.');
      }
      if (request.expectedAnswer !== undefined && request.expectedAnswer !== body.answer) {
        throw invalid('Enter the exact approval phrase displayed on this checkpoint.');
      }
      return {
        item: transition(db, item, 'queued', {
          request, answer: body.answer, answeredRequest: body.requestId,
          effectKey: request.authorizeEffect ? effectKey(runId, itemId, item.worker) : item.effect_key,
        }),
      };
    }
    if (!current) return { item };
    if (action === 'retry') {
      if (run.canceled || item.status !== 'retryable') throw conflict('This item cannot be retried.');
      return { item: transition(db, item, 'queued') };
    }
    if (item.status !== 'needs_reconciliation') throw conflict('This item does not need reconciliation.');
    const receipt = db.prepare('SELECT result FROM receipts WHERE effect_key = ?').get(item.effect_key);
    if (receipt) {
      return { item: transition(db, item, 'completed', { result: decode(receipt.result) }) };
    }
    if (decode(item.request)?.browserSession) return { item };
    const details = { error: { code: 'WORKER_RECEIPT_ABSENT', message: 'No matching receipt was written.' } };
    return { item: transition(db, item, run.canceled ? 'canceled' : 'retryable', details) };
  });
  return { item: viewItem(item) };
}

function browserOperationKey(db, options, runId, itemId) {
  const ledger = db.prepare("SELECT value FROM metadata WHERE key = 'outbox_id'").get().value;
  return digest(JSON.stringify([ledger, options.origin, options.account, runId, itemId]));
}

async function browserAction(db, folder, workers, action, runId, itemId, body, viewItem) {
  mutation(body, ['requestId']);
  const run = getRun(db, runId);
  const item = getItem(db, runId, itemId);
  const request = decode(item.request);
  const worker = workers[item.worker];
  const reconciling = item.status === 'needs_reconciliation';
  const current = exactRevision(item, body.revision);
  if (request?.id !== body.requestId || !request?.browserSession
      || worker?.kind !== 'browser-session' || worker.version !== item.worker_version
      || (reconciling && request.browserSession.receiptFromResponse)) {
    throw conflict('The exact local browser checkpoint is no longer active.');
  }
  if (!current && !reconciling && action === 'browser-resume'
      && item.answered_request === body.requestId && item.answer === browserAnswer) return { item: viewItem(item) };
  if (!current
      || (!reconciling && (item.status !== 'waiting_input' || run.canceled))) {
    throw conflict('The exact local browser checkpoint is no longer active.');
  }
  const identity = takeoverIdentity({ ...item, requestId: request.id });
  if (action === 'takeover') {
    try {
      const retained = await beginSession(folder, worker.options, identity, 'takeover');
      const saved = getItem(db, runId, itemId);
      if (saved.revision !== item.revision) {
        await retained.close();
        throw conflict('The exact local browser checkpoint changed.');
      }
      return { item: viewItem(saved) };
    } catch (failure) {
      if (failure.status) throw failure;
      if (failure.code?.startsWith('BROWSER_')) throw error(409, failure.code, failure.message);
      throw error(409, 'BROWSER_SESSION_UNAVAILABLE', 'The local browser could not open this checkpoint.');
    }
  }
  if (!await finishTakeover(folder, worker.options, identity)) {
    throw conflict('Finish sign-in as the configured account in the local Chromium window first.');
  }
  if (reconciling) return { item: viewItem(getItem(db, runId, itemId)) };
  return changeItem(db, 'input', runId, itemId, { ...body, answer: browserAnswer }, viewItem, true);
}

async function checkBrowserReceipt(db, folder, workers, runId, itemId, body, viewItem, remote) {
  mutation(body);
  const item = getItem(db, runId, itemId);
  if (!exactRevision(item, body.revision)) return { item: viewItem(item) };
  if (item.status !== 'needs_reconciliation') throw conflict('This item does not need reconciliation.');
  const worker = workers[item.worker];
  const recorded = db.prepare('SELECT result FROM receipts WHERE effect_key = ?').get(item.effect_key);
  const available = !remote && worker?.kind === 'browser-session' && worker.version === item.worker_version;
  const receipt = recorded ? decode(recorded.result) : available
    ? await reconcileBrowserReceipt(worker.options, folder,
      browserOperationKey(db, worker.options, runId, itemId), AbortSignal.timeout(stepTimeout)) : null;
  if (!receipt) return { item: viewItem(getItem(db, runId, itemId)) };
  return transact(db, () => {
    const current = getItem(db, runId, itemId);
    if (current.revision !== item.revision) return { item: viewItem(current) };
    db.prepare('INSERT OR IGNORE INTO receipts VALUES (?, ?)').run(current.effect_key, JSON.stringify(receipt));
    return { item: viewItem(transition(db, current, 'completed', { result: receipt })) };
  });
}

function verifyTransferWorker(item, worker) {
  if (worker?.kind !== 'resumable-transfer' || worker.setup !== 'ready' || worker.version !== item.worker_version) {
    throw error(409, 'TRANSFER_POLICY_CHANGED', 'The exact approved transfer configuration or staged file changed.');
  }
}

async function checkTransfer(db, currentWorker, action, runId, itemId, body, viewItem) {
  mutation(body);
  const item = getItem(db, runId, itemId);
  if (!exactRevision(item, body.revision)) return { item: viewItem(item) };
  if (!isTransfer(item) || item.status !== 'needs_reconciliation') throw conflict('This transfer does not need reconciliation.');
  const resume = action === 'transfer-resume';
  const signal = AbortSignal.timeout(stepTimeout);
  const guard = () => {
    signal.throwIfAborted();
    const current = getItem(db, runId, itemId);
    if (current.revision !== item.revision || (resume && getRun(db, runId).canceled)) {
      throw conflict('The exact transfer is no longer ready for this action.');
    }
    const worker = currentWorker(item.worker);
    verifyTransferWorker(item, worker);
    return worker;
  };
  const worker = guard();
  let receipt;
  try {
    receipt = await runTransfer(item, worker, {
      signal, guard, readPrivate: readPrivateWorkerFile, writable: false,
    });
  } catch (failure) {
    if (failure.status) throw failure;
    throw failure.code?.startsWith('TRANSFER_') ? error(409, failure.code, failure.message)
      : error(409, 'TRANSFER_CHECK_UNCONFIRMED', 'The exact transfer checkpoint could not be verified.');
  }
  return transact(db, () => {
    guard();
    if (receipt.status === 'verified') {
      db.prepare('INSERT OR IGNORE INTO receipts VALUES (?, ?)').run(item.effect_key, JSON.stringify(receipt));
      return { item: viewItem(transition(db, item, 'completed', { result: receipt })) };
    }
    if (!resume) return { item: viewItem(item) };
    return { item: viewItem(transition(db, item, 'queued')) };
  });
}

async function step(db, directory, runId, itemId, body, emit, workers, held, viewItem, currentWorker) {
  mutation(body);
  const token = randomUUID();
  const { item, claimed } = transact(db, () => {
    const run = getRun(db, runId);
    const item = getItem(db, runId, itemId);
    if (!exactRevision(item, body.revision) || run.canceled || item.status !== 'queued') return { item };
    const worker = workers[item.worker];
    if (held(item)) return { item };
    if (isTransfer(item)) verifyTransferWorker(item, worker);
    if (!worker || (worker.version ?? 'fixture-v1') !== item.worker_version) {
      throw conflict('This item’s installed worker definition changed. Create a new run.');
    }
    if (worker.setup && worker.setup !== 'ready') {
      throw error(503, 'WORKER_SETUP_REQUIRED', 'The installed worker needs owner setup before it can run.');
    }
    if (db.prepare("SELECT count(*) AS total FROM items WHERE status = 'running'").get().total >= capacity) {
      throw error(429, 'WORKER_CAPACITY', 'All worker slots are occupied. Retry the same revision later.');
    }
    if (worker.maxStartsPerMinute !== undefined) {
      const installed = currentWorker(item.worker);
      if (isTransfer(item)) verifyTransferWorker(item, installed);
      if (installed?.version !== worker.version) {
        throw conflict('This item’s installed worker definition changed. Create a new run.');
      }
      if (installed.setup !== 'ready') {
        throw error(503, 'WORKER_SETUP_REQUIRED', 'The installed worker needs owner setup before it can run.');
      }
      const retry = workerStartRetry(db, item.worker, installed.maxStartsPerMinute);
      if (retry) {
        throw Object.assign(error(429, 'WORKER_START_RATE',
          `${item.worker} reached its limit of ${installed.maxStartsPerMinute} starts per minute. Retry the same revision at or after ${retry.retryAt}.`), retry);
      }
    }
    if (worker.kind === 'codex' && worker.options) {
      const refusal = reserveCodexBudget(db, item, token, worker.options);
      if (refusal) throw error(429, 'WORKER_MODEL_BUDGET', refusal);
    }
    if (worker.kind === 'script' && worker.options) {
      db.prepare('INSERT INTO sandbox_cleanup VALUES (?)').run(token);
    }
    return {
      item: transition(db, item, 'running', {
        attempt: item.attempt + 1, claim: token, leaseUntil: Date.now() + leaseLength, ownerPid: process.pid,
      }),
      claimed: true,
    };
  });
  if (!claimed) return { item: viewItem(item) };
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(stepTimeout)]);
  claims.set(token, controller);
  const installedWorker = workers[item.worker];
  const operationKey = installedWorker.kind === 'browser-session'
    ? browserOperationKey(db, installedWorker.options, runId, itemId) : null;
  const beginEffect = () => transact(db, () => {
    signal.throwIfAborted();
    const current = getItem(db, runId, itemId);
    const installed = currentWorker(item.worker);
    if (!operationKey || current.claim !== token || current.effect_key || current.lease_until <= Date.now()
        || installed?.version !== item.worker_version || installed.options?.operation?.type !== 'upload') {
      throw conflict('The exact browser claim no longer authorizes this write.');
    }
    const request = decode(current.request) ?? { id: randomUUID(), ...browserSessionCheckpoint(installed.options, current.attempt) };
    db.prepare('UPDATE items SET effect_key = ?, request = ? WHERE run_id = ? AND id = ?')
      .run(operationKey, JSON.stringify(request), runId, itemId);
  });

  const commitReceipt = receipt => transact(db, () => {
    signal.throwIfAborted();
    const current = getItem(db, runId, itemId);
    if (!current.effect_key || current.claim !== token || current.lease_until <= Date.now()) {
      throw conflict('Worker write is not authorized by an active claim.');
    }
    db.prepare('INSERT OR IGNORE INTO receipts VALUES (?, ?)').run(current.effect_key, JSON.stringify(receipt));
    return decode(db.prepare('SELECT result FROM receipts WHERE effect_key = ?').get(current.effect_key).result);
  });
  const authorizeModel = () => transact(db, () => {
    signal.throwIfAborted();
    const installed = currentWorker(item.worker);
    if (installed?.version !== item.worker_version || installed.setup !== 'ready'
        || !startCodexReservation(db, token, installed.options.budget.validThroughUtc)) {
      throw error(409, 'CODEX_RESERVATION_INACTIVE', 'The live model reservation no longer authorizes this request.');
    }
  });
  const guardTransfer = () => {
    signal.throwIfAborted();
    const current = getItem(db, runId, itemId);
    if (current.claim !== token || current.lease_until <= Date.now() || getRun(db, runId).canceled) {
      throw conflict('The exact transfer claim no longer authorizes this request.');
    }
    verifyTransferWorker(item, currentWorker(item.worker));
  };
  let outcome;
  let status;
  try {
    await drainOutbox(db, emit);
    const data = isTransfer(item) ? {
      result: commitReceipt(await runTransfer(item, installedWorker, {
        signal, guard: guardTransfer, readPrivate: readPrivateWorkerFile, writable: true,
      })),
    } : await executeStep({
      worker: item.worker, input: decode(item.input), answer: item.answer,
      attempt: item.attempt, effectKey: item.effect_key, checkpoint: decode(item.request),
      operationId: `${runId}/${itemId}`,
    }, { signal, directory, browserDirectory: dirname(directory), claim: token, commitReceipt, authorizeModel, beginEffect, operationKey }, installedWorker);
    signal.throwIfAborted();
    if (data.question) {
      status = 'waiting_input';
      outcome = {
        request: { id: randomUUID(), ...data.question },
        ...(data.clearAnswer ? { answer: null, answeredRequest: null } : {}),
      };
    } else {
      JSON.stringify(data.result);
      status = 'completed';
      outcome = { result: data.result };
    }
  } catch (failure) {
    status = getItem(db, runId, itemId).effect_key ? 'needs_reconciliation'
      : !item.metered && (signal.aborted || failure.retryable) ? 'retryable' : 'failed';
    const known = /^(SCRIPT_|BROWSER_|CODEX_|NETWORK_|TRANSFER_)/.test(failure.code ?? '');
    const details = item.metered && (signal.aborted || failure.retryable) ? meteredError : signal.aborted
      ? { code: 'WORKER_STEP_STOPPED', message: 'The bounded worker step was stopped.' }
      : known ? { code: failure.code, message: failure.message }
        : { code: 'WORKER_STEP_FAILED', message: 'The bounded worker step could not be confirmed.' };
    outcome = { error: details };
  } finally {
    claims.delete(token);
  }
  const saved = transact(db, () => {
    const current = getItem(db, runId, itemId);
    if (current.claim !== token) return current;
    if (current.lease_until <= Date.now()) {
      status = interruptedStatus(current);
      outcome = {
        error: item.metered ? meteredError
          : { code: 'WORKER_INTERRUPTED', message: 'The previous step did not finish in time.' },
      };
    }
    return transition(db, current, status, outcome);
  });
  if (workers[item.worker].kind === 'script' && workers[item.worker].options) {
    await cleanSandboxes(db, directory, token);
  }
  return { item: viewItem(saved) };
}

export const stopWorkers = ({ directory }) => closeBrowserSessions(directory);

// The host can call this at startup to finish delivering events without scheduling work.
export async function startWorkers({ directory, emit, remote = false }) {
  const policy = readPolicy(directory, { remote });
  const { db, folder } = openLedger(directory, policy.fixtures);
  try {
    recoverClaims(db);
    await cleanSandboxes(db, folder);
    await drainOutbox(db, emit);
  } finally {
    db.close();
  }
}

export async function workerRoute({ method, path, body, directory, query, emit, role, remote = false }) {
  if (path !== prefix && !path.startsWith(`${prefix}/`)) return undefined;
  const parts = path.slice(prefix.length).split('/').slice(1);
  if (parts.length === 1 && parts[0] === '') parts.pop();
  const [runs, runId, items, itemId, action] = parts;
  const root = method === 'GET' && (parts.length === 0 || (parts.length === 1 && runs === 'catalog'));
  const localIdentity = !remote && method === 'GET' && parts.length === 1 && runs === 'local-identity';
  const attention = method === 'GET' && parts.length === 1 && runs === 'needs-you';
  const scoped = method === 'GET' && parts.length === 1 && runs === 'scoped';
  const collection = parts.length === 1 && runs === 'runs' && ['GET', 'POST'].includes(method);
  const run = parts.length === 2 && isId(runId) && method === 'GET';
  const resume = parts.length === 3 && isId(runId) && items === 'resume' && method === 'POST';
  const runAction = parts.length === 3 && isId(runId) && ['cancel', 'restart'].includes(items) && method === 'POST';
  const exactItem = parts.length === 4 && items === 'items' && isId(itemId) && method === 'GET';
  const handoff = parts.length === 5 && items === 'items' && isId(itemId) && action === 'handoff' && method === 'GET';
  const localAction = remote && parts.length === 5 && items === 'items' && isId(itemId)
    && (action === 'local-transfer' && ['GET', 'POST'].includes(method) || action === 'local-result' && method === 'POST');
  const itemAction = parts.length === 5 && items === 'items' && isId(itemId)
    && ['step', 'input', 'retry', 'reconcile', 'takeover', 'browser-resume', 'transfer-resume'].includes(action) && method === 'POST';
  if (!root && !localIdentity && !attention && !scoped && (runs !== 'runs' || (!collection && !isId(runId)
       || ![collection, run, resume, runAction, exactItem, handoff, localAction, itemAction].some(Boolean)))) throw missing();
  const runtimeOnly = resume || (collection && method === 'POST') || (itemAction && action === 'step');
  const uiOnly = runAction || handoff || localIdentity || localAction
    || (itemAction && ['input', 'takeover', 'browser-resume', 'transfer-resume'].includes(action));
  if (!['ui', 'runtime'].includes(role) || (runtimeOnly && role !== 'runtime') || (uiOnly && role !== 'ui')) {
    throw error(403, 'WORKER_FORBIDDEN', 'This credential cannot perform the requested worker action.');
  }
  const policy = readPolicy(directory, { remote });
  const workers = policy.fixtures ? fixtureWorkers : policy.workers;
  const currentWorker = id => readPolicy(directory, { remote }).workers?.[id];
  const { db, folder } = openLedger(directory, policy.fixtures);
  const held = item => remote && (workers[item.worker]?.placement === 'local-only' || Boolean(transferFor(db, item)));
  const viewItem = item => {
    const reconciling = !remote && item.status === 'needs_reconciliation';
    const browser = reconciling && role === 'ui' ? decode(item.request)?.browserSession : null;
    return {
      ...placementView(item, held),
      ...(reconciling && isTransfer(item) ? { transferHold: true } : {}),
      ...(browser && !browser.receiptFromResponse ? { browserSession: true } : {}),
    };
  };
  try {
    recoverClaims(db);
    if (localIdentity) return { id: db.prepare("SELECT value FROM metadata WHERE key = 'outbox_id'").get().value };
    if (root) {
      const needsSandbox = !policy.fixtures && Object.values(workers)
        .some(worker => worker.kind === 'script' && (!remote || worker.placement === 'remote'));
      const canSandbox = !needsSandbox || await sandboxAvailable(folder);
      const catalog = await Promise.all(Object.entries(workers).map(async ([id, worker]) => {
        const held = remote && worker.placement === 'local-only';
        let setup = worker.setup ?? 'ready';
        if (held) setup = 'local_only';
        else if (worker.kind === 'script' && !canSandbox) setup = 'script_sandbox_required';
        else if (['browser', 'browser-session'].includes(worker.kind) && !await browserInstalled()) setup = 'chromium_setup_required';
        else if (id === 'codex.fixture' && !process.env.HUB_WORKER_CODEX_EXECUTABLE) setup = 'codex_setup_required';
        return { id, kind: worker.kind, description: worker.description, setup,
          ...(worker.maxStartsPerMinute === undefined ? {} : { maxStartsPerMinute: worker.maxStartsPerMinute }),
          ...(remote ? { placement: worker.placement ?? 'remote' } : {}) };
      }));
      return { mode: policy.fixtures ? 'fixture' : 'production', setup: policy.setup ?? 'ready', workers: catalog };
    }
    if (attention) return needsYou(db, query);
    if (scoped) return await scopedRuns(db, query, role);
    if (collection && method === 'POST') return createRun(db, body, workers);
    if (resume) return resumeRun(db, runId, body);
    if (collection || run) return list(db, query, runId, viewItem);
    if (runAction) {
      const result = changeRun(db, items, runId, body);
      if (result.run.status === 'canceled') await closeRunBrowserSessions(directory, runId);
      return result;
    }
    if (localAction) return localTransfer(db, method, action, runId, itemId, body, held, viewItem);
    if (itemAction && action === 'step') {
      return await step(db, folder, runId, itemId, body, emit, workers, held, viewItem, currentWorker);
    }
    if (itemAction && (action === 'transfer-resume' ||
        (action === 'reconcile' && isTransfer(getItem(db, runId, itemId))))) {
      if (remote) throw missing();
      if (role !== 'ui') throw error(403, 'WORKER_FORBIDDEN', 'Only the local operator can review a pending transfer.');
      if (transferChecks.has(folder)) throw error(429, 'TRANSFER_CHECK_CAPACITY', 'A local transfer check is already running.');
      transferChecks.add(folder);
      try {
        return await checkTransfer(db, currentWorker, action, runId, itemId, body, viewItem);
      } finally {
        transferChecks.delete(folder);
      }
    }
    if (itemAction && ['takeover', 'browser-resume'].includes(action)) {
      if (remote) throw missing();
      return await browserAction(db, directory, workers, action, runId, itemId, body, viewItem);
    }
    if (itemAction && action === 'reconcile' && decode(getItem(db, runId, itemId).request)?.browserSession) {
      return await checkBrowserReceipt(db, directory, workers, runId, itemId, body, viewItem, remote);
    }
    if (itemAction) return changeItem(db, action, runId, itemId, body, viewItem);
    const item = getItem(db, runId, itemId);
    if (!handoff) return { item: viewItem(item) };
    const { id, kind, prompt, screen, browserSession } = decode(item.request) ?? {};
    const reconciliation = !remote && browserSession && !browserSession.receiptFromResponse && item.status === 'needs_reconciliation';
    if (item.status !== 'waiting_input' && !reconciliation) throw conflict('This item is not waiting for human input.');
    return {
      runId, itemId, revision: item.revision,
      request: { id, kind, prompt, ...(screen && { screen }), operationId: `${runId}/${itemId}`,
        ...(!remote && browserSession ? { browserSession: { ...browserSession, reconciliation: !!reconciliation } } : {}) },
    };
  } finally {
    try {
      if (!policy.fixtures) await cleanSandboxes(db, folder);
      await drainOutbox(db, emit);
    } finally { db.close(); }
  }
}
