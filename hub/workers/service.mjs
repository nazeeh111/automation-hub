import { randomUUID } from 'node:crypto';
import { api as nativeApi, configuration } from '../n8n/client.mjs';
import { execution, id as nativeId } from '../n8n/projection.mjs';
import {
  decode, drainOutbox, findItem, now, openLedger, publicItem, publicRun, queueEvent, transact, transition,
} from './ledger.mjs';
import { digest, readPolicy, validText } from './policy.mjs';
import { removeSandbox, sandboxAvailable } from './sandbox.mjs';
import { browserInstalled, executeStep, fixtureWorkers } from './steps.mjs';

const prefix = '/api/workers';
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const claims = new Map();
const stepTimeout = 12_000;
const leaseLength = 30_000;
const capacity = 8;
const error = (status, code, message) => Object.assign(new Error(message), { status, code });
const invalid = message => error(400, 'WORKER_INVALID_REQUEST', message);
const conflict = message => error(409, 'WORKER_CONFLICT', message);
const missing = () => error(404, 'WORKER_NOT_FOUND', 'Worker run, item, or route not found.');
const isId = value => typeof value === 'string' && identifier.test(value);
const interruptedStatus = item => item.effect_key ? 'needs_reconciliation' : item.metered ? 'failed' : 'retryable';
const meteredError = {
  code: 'CODEX_MODEL_UNCONFIRMED', message: 'The model call did not produce a committed result. It may have consumed budget.',
};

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
      if (!Object.hasOwn(workers, worker) || !workers[worker].valid(JSON.parse(input))) {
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
      const effectKey = workers[worker].effect ? digest(JSON.stringify([body.runId, id, worker])) : null;
      const metered = workers[worker].kind === 'codex' && !!workers[worker].options;
      insert.run(body.runId, id, worker, input, workers[worker].version ?? 'fixture-v1', effectKey, Number(metered), at);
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

function list(db, query, runId) {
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
      ? { run, items: records.map(publicItem), nextCursor }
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

function changeItem(db, action, runId, itemId, body) {
  mutation(body, action === 'input' ? ['requestId', 'answer'] : []);
  if (action === 'input' && (!isId(body.requestId) || !validText(body.answer))) {
    throw invalid('Supply the exact request ID and nonblank text of no more than 500 characters.');
  }
  const { item } = transact(db, () => {
    const run = getRun(db, runId);
    const item = getItem(db, runId, itemId);
    const current = exactRevision(item, body.revision);
    if (action === 'input') {
      if (item.answered_request === body.requestId && item.answer === body.answer) return { item };
      if (!current || run.canceled || item.status !== 'waiting_input'
          || decode(item.request)?.id !== body.requestId) {
        throw conflict('The exact input request is no longer awaiting this answer.');
      }
      return {
        item: transition(db, item, 'queued', {
          request: decode(item.request), answer: body.answer, answeredRequest: body.requestId,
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
    const details = { error: { code: 'WORKER_RECEIPT_ABSENT', message: 'No matching receipt was written.' } };
    return { item: transition(db, item, run.canceled ? 'canceled' : 'retryable', details) };
  });
  return { item: publicItem(item) };
}

async function step(db, directory, runId, itemId, body, emit, workers) {
  mutation(body);
  const token = randomUUID();
  const { item, claimed } = transact(db, () => {
    const run = getRun(db, runId);
    const item = getItem(db, runId, itemId);
    if (!exactRevision(item, body.revision) || run.canceled || item.status !== 'queued') return { item };
    const worker = workers[item.worker];
    if (!worker || (worker.version ?? 'fixture-v1') !== item.worker_version) {
      throw conflict('This item’s installed worker definition changed. Create a new run.');
    }
    if (worker.setup && worker.setup !== 'ready') {
      throw error(503, 'WORKER_SETUP_REQUIRED', 'The installed worker needs owner setup before it can run.');
    }
    if (db.prepare("SELECT count(*) AS total FROM items WHERE status = 'running'").get().total >= capacity) {
      throw error(429, 'WORKER_CAPACITY', 'All worker slots are occupied. Retry the same revision later.');
    }
    if (worker.kind === 'codex' && worker.options) {
      const day = now().slice(0, 10);
      const budget = db.prepare('SELECT calls FROM model_budget WHERE day = ?').get(day);
      if ((budget?.calls ?? 0) >= worker.options.dailyCalls) {
        throw error(429, 'WORKER_MODEL_BUDGET', 'The installed model has reached its approved UTC daily call limit.');
      }
      db.prepare(`
        INSERT INTO model_budget(day, calls) VALUES (?, 1)
        ON CONFLICT(day) DO UPDATE SET calls = calls + 1
      `).run(day);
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
  if (!claimed) return { item: publicItem(item) };
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(stepTimeout)]);
  claims.set(token, controller);

  const commitReceipt = receipt => transact(db, () => {
    signal.throwIfAborted();
    const current = getItem(db, runId, itemId);
    if (current.claim !== token || current.lease_until <= Date.now()) throw conflict('Worker claim ended.');
    db.prepare('INSERT OR IGNORE INTO receipts VALUES (?, ?)').run(item.effect_key, JSON.stringify(receipt));
    return decode(db.prepare('SELECT result FROM receipts WHERE effect_key = ?').get(item.effect_key).result);
  });
  let outcome;
  let status;
  try {
    await drainOutbox(db, emit);
    const data = await executeStep({
      worker: item.worker, input: decode(item.input), answer: item.answer,
      attempt: item.attempt, effectKey: item.effect_key, checkpoint: decode(item.request),
    }, { signal, directory, claim: token, commitReceipt }, workers[item.worker]);
    signal.throwIfAborted();
    if (data.question) {
      status = 'waiting_input';
      outcome = { request: { id: randomUUID(), ...data.question } };
    } else {
      JSON.stringify(data.result);
      status = 'completed';
      outcome = { result: data.result };
    }
  } catch (failure) {
    status = item.effect_key ? 'needs_reconciliation'
      : !item.metered && (signal.aborted || failure.retryable) ? 'retryable' : 'failed';
    const known = /^(SCRIPT_|BROWSER_|CODEX_|NETWORK_)/.test(failure.code ?? '');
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
      status = interruptedStatus(item);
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
  return { item: publicItem(saved) };
}

// The host can call this at startup to finish delivering events without scheduling work.
export async function startWorkers({ directory, emit }) {
  const policy = readPolicy(directory);
  const { db, folder } = openLedger(directory, policy.fixtures);
  try {
    recoverClaims(db);
    await cleanSandboxes(db, folder);
    await drainOutbox(db, emit);
  } finally {
    db.close();
  }
}

export async function workerRoute({ method, path, body, directory, query, emit, role }) {
  if (path !== prefix && !path.startsWith(`${prefix}/`)) return undefined;
  const parts = path.slice(prefix.length).split('/').slice(1);
  if (parts.length === 1 && parts[0] === '') parts.pop();
  const [runs, runId, items, itemId, action] = parts;
  const root = method === 'GET' && (parts.length === 0 || (parts.length === 1 && runs === 'catalog'));
  const attention = method === 'GET' && parts.length === 1 && runs === 'needs-you';
  const scoped = method === 'GET' && parts.length === 1 && runs === 'scoped';
  const collection = parts.length === 1 && runs === 'runs' && ['GET', 'POST'].includes(method);
  const run = parts.length === 2 && isId(runId) && method === 'GET';
  const resume = parts.length === 3 && isId(runId) && items === 'resume' && method === 'POST';
  const runAction = parts.length === 3 && isId(runId) && ['cancel', 'restart'].includes(items) && method === 'POST';
  const exactItem = parts.length === 4 && items === 'items' && isId(itemId) && method === 'GET';
  const handoff = parts.length === 5 && items === 'items' && isId(itemId) && action === 'handoff' && method === 'GET';
  const itemAction = parts.length === 5 && items === 'items' && isId(itemId)
    && ['step', 'input', 'retry', 'reconcile'].includes(action) && method === 'POST';
  if (!root && !attention && !scoped && (runs !== 'runs' || (!collection && !isId(runId)
       || ![collection, run, resume, runAction, exactItem, handoff, itemAction].some(Boolean)))) throw missing();
  const runtimeOnly = resume || (collection && method === 'POST') || (itemAction && action === 'step');
  const uiOnly = runAction || handoff || (itemAction && action === 'input');
  if (!['ui', 'runtime'].includes(role) || (runtimeOnly && role !== 'runtime') || (uiOnly && role !== 'ui')) {
    throw error(403, 'WORKER_FORBIDDEN', 'This credential cannot perform the requested worker action.');
  }
  const policy = readPolicy(directory);
  const workers = policy.fixtures ? fixtureWorkers : policy.workers;
  const { db, folder } = openLedger(directory, policy.fixtures);
  try {
    recoverClaims(db);
    if (root) {
      const needsSandbox = !policy.fixtures && Object.values(workers).some(worker => worker.kind === 'script');
      const canSandbox = !needsSandbox || await sandboxAvailable(folder);
      const catalog = await Promise.all(Object.entries(workers).map(async ([id, worker]) => {
        let setup = worker.setup ?? 'ready';
        if (worker.kind === 'script' && !canSandbox) setup = 'script_sandbox_required';
        if (worker.kind === 'browser' && !await browserInstalled()) setup = 'chromium_setup_required';
        if (id === 'codex.fixture' && !process.env.HUB_WORKER_CODEX_EXECUTABLE) setup = 'codex_setup_required';
        return { id, kind: worker.kind, description: worker.description, setup };
      }));
      return { mode: policy.fixtures ? 'fixture' : 'production', setup: policy.setup ?? 'ready', workers: catalog };
    }
    if (attention) return needsYou(db, query);
    if (scoped) return await scopedRuns(db, query, role);
    if (collection && method === 'POST') return createRun(db, body, workers);
    if (resume) return resumeRun(db, runId, body);
    if (collection || run) return list(db, query, runId);
    if (runAction) return changeRun(db, items, runId, body);
    if (itemAction && action === 'step') {
      return await step(db, folder, runId, itemId, body, emit, workers);
    }
    if (itemAction) return changeItem(db, action, runId, itemId, body);
    const item = getItem(db, runId, itemId);
    if (!handoff) return { item: publicItem(item) };
    if (item.status !== 'waiting_input') throw conflict('This item is not waiting for human input.');
    return { runId, itemId, revision: item.revision, request: { ...decode(item.request), operationId: `${runId}/${itemId}` } };
  } finally {
    try {
      if (!policy.fixtures) await cleanSandboxes(db, folder);
      await drainOutbox(db, emit);
    } finally { db.close(); }
  }
}
