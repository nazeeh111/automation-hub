import { fail } from './support.mjs';

export const currentOperation = record => record.operations?.at(-1) ?? null;
export const activeOperation = operation => !!operation && ['queued', 'running', 'canceling'].includes(operation.state);
const maxConcurrent = 2;
const maxOutstanding = 8;
const retryable = new Set(['failed', 'canceled', 'interrupted']);
const now = () => new Date().toISOString();

export function checkId(value, label) {
  if (typeof value !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(value)) {
    fail(400, 'invalid_id', `${label} must be a UUID.`);
  }
  return value;
}

export async function queueBuild(record, body, store, queueLock, bindTarget) {
  const id = checkId(body?.operationId, 'Build operation ID');
  const retryOf = body?.retryOf === undefined ? null : checkId(body.retryOf, 'Original operation ID');
  const bindRevision = body?.bindRevision ?? null;
  if (bindRevision !== null && (typeof bindRevision !== 'string' || retryOf || !bindTarget)) {
    fail(400, 'invalid_build_binding', 'Use a separate build operation to bind the reviewed local draft.');
  }
  const existing = record.operations?.find(candidate => candidate.id === id);
  if (existing) {
    if (existing.retryOf !== retryOf || (existing.bindRevision ?? null) !== bindRevision) {
      fail(409, 'operation_id_conflict', 'This build ID already belongs to a different command.');
    }
    return existing;
  }
  if (record.pending || record.credentialStage || record.publication || record.rollback || activeOperation(currentOperation(record))) {
    fail(409, 'build_unavailable', 'Resolve the current operation or create a repair request before starting a build.');
  }
  const prior = retryOf && record.operations?.find(candidate => candidate.id === retryOf);
  if (retryOf && !retryable.has(prior?.state)) {
    fail(409, 'build_retry_unavailable', 'Choose a failed, canceled, or interrupted build to retry.');
  }
  if (bindRevision !== null) await bindTarget(record, bindRevision);
  return queueLock(async () => {
    if ((await store.list()).filter(entry => activeOperation(currentOperation(entry))).length >= maxOutstanding) {
      fail(429, 'author_build_capacity', 'The build queue is full. Wait for a build to finish or cancel a queued build.');
    }
    const testOnly = bindRevision !== null ||
      (prior?.phase === 'test' && prior.draftRevision && prior.draftRevision === record.draft?.revision);
    const operation = {
      id, retryOf, state: 'queued', phase: testOnly ? 'test' : 'draft',
      ...(bindRevision !== null && { bindRevision }),
      draftRevision: testOnly ? record.draft.revision : null, executionId: null,
      createdAt: now(), startedAt: null, finishedAt: null, error: null,
    };
    (record.operations ??= []).push(operation);
    await store.save(record);
    return operation;
  });
}

export async function cancelBuild(record, body, store) {
  const id = checkId(body?.operationId, 'Build operation ID');
  const operation = record.operations?.find(entry => entry.id === id);
  if (!operation) fail(404, 'build_not_found', 'Build operation was not found.');
  if (operation.state === 'running') {
    operation.state = 'canceling';
    await store.save(record);
  } else if (operation.state === 'queued') {
    finish(operation, 'canceled');
    await store.save(record);
  }
  return operation;
}

function finish(operation, state, error = null) {
  operation.state = state;
  operation.finishedAt = now();
  operation.error = error;
}

function publicError(error) {
  if (Number.isInteger(error.status) && typeof error.code === 'string') {
    return { code: error.code, message: error.message };
  }
  return { code: 'author_build_failed', message: 'Build and test could not finish. Retry using this operation’s receipt.' };
}

export function buildRunner({ draft, test }) {
  const contexts = new Map();
  let active = 0;
  let draining;
  let requested = false;

  function kick() {
    requested = true;
    if (draining) return;
    draining = Promise.resolve().then(async () => {
      try {
        do {
          requested = false;
          while (active < maxConcurrent) {
            // Reserve a slot before awaiting a disk read; diagnostic actions
            // share this same capacity.
            active++;
            let job;
            try { job = await claim(); } catch { /* A failed store stays authoritative on reconnect. */ }
            if (!job) { active--; break; }
            const running = execute(job).catch(() => {}).finally(() => {
              job.context.jobs.delete(running);
              active--;
              kick();
            });
            job.context.jobs.add(running);
          }
        } while (requested && active < maxConcurrent);
      } finally {
        draining = null;
      }
    });
  }

  async function claim() {
    for (const context of contexts.values()) {
      if (!context.ready || !context.dispatch) continue;
      // All admission and queue scans are on short per-directory locks.
      const candidate = await context.queueLock(async () => {
        const queued = (await context.store.list()).filter(record => currentOperation(record)?.state === 'queued');
        return queued.reduce((earliest, record) => !earliest ||
          currentOperation(record).createdAt < currentOperation(earliest).createdAt ? record : earliest, null);
      });
      if (!candidate) continue;
      const job = await context.lock(candidate.id, async () => {
        if (!context.dispatch) return null;
        const record = await context.store.get(candidate.id);
        const operation = currentOperation(record);
        if (operation.id !== currentOperation(candidate).id || operation.state !== 'queued') return null;
        operation.state = 'running';
        operation.startedAt = now();
        await context.store.save(record);
        return { context, record, operation };
      });
      if (job) return job;
    }
    return null;
  }

  async function checkpoint(job, result, error) {
    const { context, record, operation } = job;
    return context.lock(record.id, async () => {
      const current = await context.store.get(record.id);
      const receipt = currentOperation(current);
      if (receipt?.id !== operation.id) return null;
      if (receipt.state === 'canceling') {
        finish(receipt, 'canceled');
      } else if (error) {
        finish(receipt, 'failed', publicError(error));
      } else if (operation.phase === 'draft') {
        for (const key of ['instance', 'base', 'draft', 'diff', 'status', 'test', 'criteria', 'codexCriteriaCount']) current[key] = result[key];
        receipt.phase = 'test';
        receipt.draftRevision = result.draft.revision;
      } else {
        current.test = result.test;
        current.status = result.status;
        receipt.executionId = result.test.executionId ?? null;
        finish(receipt, result.test.passed ? 'succeeded' : 'failed', result.test.passed ? null : {
          code: 'isolated_checks_failed', message: 'The isolated checks did not pass. Review their evidence before retrying.',
        });
      }
      await context.store.save(current);
      return receipt.state === 'running' ? { context, record: current, operation: receipt } : null;
    });
  }

  async function execute(job) {
    try {
      if (job.operation.phase === 'draft') {
        job = await checkpoint(job, await draft(job));
      }
      if (job) await checkpoint(job, await test(job));
    } catch (error) {
      if (job) await checkpoint(job, null, error);
    }
  }

  return {
    async open(key, context, dispatch) {
      if (!contexts.has(key)) {
        const entry = { ...context, ready: false, dispatch: false, jobs: new Set() };
        // The Hub holds a process-level data directory lease. Queued work has
        // not been dispatched; previously running work must never be replayed
        // automatically, since Codex may have accepted the request.
        entry.opened = (async () => {
          for (const record of await entry.store.list()) {
            const operation = currentOperation(record);
            if (operation?.state === 'running') {
              finish(operation, 'interrupted', {
                code: 'author_build_interrupted', message: 'The Hub stopped before this build finished. Review the saved draft and retry this receipt.',
              });
            } else if (operation?.state === 'canceling') {
              finish(operation, 'canceled');
            } else continue;
            await entry.store.save(record);
          }
          entry.ready = true;
        })();
        contexts.set(key, entry);
      }
      const entry = contexts.get(key);
      try { await entry.opened; } catch (error) { contexts.delete(key); throw error; }
      if (dispatch && !entry.dispatch) {
        entry.dispatch = true;
        kick();
      }
    },
    async close(key) {
      const context = contexts.get(key);
      if (!context) return;
      context.dispatch = false;
      await draining;
      await Promise.all(context.jobs);
      contexts.delete(key);
    },
    kick,
    async diagnostic(operation) {
      if (active >= maxConcurrent) fail(429, 'author_build_capacity', 'Both Studio slots are busy. Wait for a build to finish.');
      active++;
      try { return await operation(); } finally { active--; kick(); }
    },
  };
}
