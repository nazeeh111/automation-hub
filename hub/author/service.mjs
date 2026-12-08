import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { configuration as observerConfig } from '../n8n/client.mjs';
import { cutoverOriginal, inactive, matchesOriginal, pauseOriginal, readOriginal, restoreOriginal } from './cutover.mjs';
import { authorConfig, isolatedN8n } from './n8n.mjs';
import { canonical, fail, fingerprint, nativeDefinitionRevision, nativeRevision, workflowBody } from './support.mjs';
import { activeOperation, buildRunner, cancelBuild, checkId, currentOperation, queueBuild } from './builds.mjs';

const collection = '/api/author';
const actions = new Set(['build', 'cancel', 'draft', 'test', 'publish', 'rollback', 'reconcile', 'monitor', 'repair']);
const replayWindow = 11 * 60 * 60 * 1000;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const locks = new Map();
const now = () => new Date().toISOString();
const same = (left, right) => canonical(left) === canonical(right);

async function serial(key, operation) {
  const preceding = locks.get(key) ?? Promise.resolve();
  const next = preceding.catch(() => {}).then(operation);
  locks.set(key, next);
  try { return await next; } finally {
    if (locks.get(key) === next) locks.delete(key);
  }
}

function persistence(directory, emit) {
  const path = id => join(directory, `${id}.json`);
  const get = async id => {
    try { return JSON.parse(await readFile(path(id), 'utf8')); } catch (error) {
      if (error.code === 'ENOENT') fail(404, 'request_not_found', 'Authoring request was not found.');
      throw error;
    }
  };
  return {
    get,
    async find(id) {
      try { return await get(id); } catch (error) {
        if (error.code === 'request_not_found') return null;
        throw error;
      }
    },
    async list() {
      const names = await readdir(directory);
      const requests = await Promise.all(names.filter(name => name.endsWith('.json') && uuid.test(name.slice(0, -5)))
        .map(name => get(name.slice(0, -5))));
      return requests.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    },
    async save(record) {
      record.updatedAt = now();
      const temporary = join(directory, `${record.id}.${randomUUID()}.tmp`);
      await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
      await rename(temporary, path(record.id));
      const operation = currentOperation(record);
      const operationStatus = { queued: 'queued', running: 'running', canceling: 'running',
        succeeded: 'tested', failed: 'failed', canceled: 'canceled', interrupted: 'uncertain' }[operation?.state];
      const status = operationStatus || { requested: 'created', drafted: 'draft', tested: 'tested', test_failed: 'failed',
        published: 'published', rolled_back: 'restored' }[record.status];
      const key = [record.id, record.status, record.draft?.revision, record.test?.testedAt,
        record.publication?.revision, record.rollback?.revision, record.monitor?.checkedAt, operation?.id,
        operation?.state, operation?.phase].join(':');
      if (status && !record.pending) {
        try { emit?.({ key, status: record.rollback ? 'restored' : record.publication ? 'published' : status }); } catch {
          // A detached build can finish while the Hub is closing its event feed.
        }
      }
    },
  };
}

function detail(record, operation = currentOperation(record)) {
  const { instance, base, pending, operations, monitorEvidence, ...result } = record;
  result.operation = operation;
  result.buildReceipts = operations ?? [];
  if (pending) {
    const deadline = Date.parse(pending.startedAt) + replayWindow;
    result.status = 'recovery_required';
    result.recovery = {
      action: pending.action,
      operationId: pending.operationId,
      workflowId: pending.workflowId ?? null,
      workflowName: pending.workflowName,
      nativeVersionId: pending.nativeVersionId ?? null,
      revision: pending.approvalRevision,
      strategy: pending.strategy,
      ...(pending.original && {
        original: { workflowId: pending.original.workflowId, name: pending.original.name, versionId: pending.original.versionId },
        phase: pending.phase,
        canRestoreOriginal: pending.action === 'publish' &&
          (pending.phase === 'pause-original' || (pending.phase === 'publish' && pending.publishAcknowledged === true)),
      }),
      retryUntil: Number.isFinite(deadline) ? new Date(deadline).toISOString() : null,
      message: 'A native authoring write is pending or could not be verified. Inspect the n8n publication engine before making further changes.',
    };
  }
  return result;
}

async function detailWithPublicationLink(record, config, nativeFor) {
  const result = detail(record);
  if (!result.publication) return result;

  let instanceId = null;
  if (config && record.instance) {
    try {
      const observer = observerConfig(process.env);
      if (observer?.apiKey && observer.baseUrl === config.origin) {
        // An endpoint match alone cannot distinguish a replacement database on
        // the same port. nativeFor checks against the receipt's data binding.
        await nativeFor(record);
        instanceId = observer.instanceId;
      }
    } catch {
      // Keep the saved evidence readable even when a link cannot be verified.
    }
  }
  return { ...result, publication: { ...result.publication, instanceId } };
}

async function library(store, query) {
  const limitText = query.get('limit') ?? '30';
  const limit = Number(limitText);
  const search = (query.get('q') ?? '').trim().toLowerCase();
  if (!/^\d{1,3}$/.test(limitText) || limit < 1 || limit > 100 || search.length > 200) {
    fail(400, 'invalid_library_query', 'Use a page size from 1 to 100 and a search under 201 characters.');
  }
  const cursorText = query.get('cursor');
  let cursor;
  if (cursorText) {
    try {
      if (!/^[A-Za-z0-9_-]{1,1024}$/.test(cursorText)) throw new Error();
      cursor = JSON.parse(Buffer.from(cursorText, 'base64url').toString());
      if (!Array.isArray(cursor) || cursor.length !== 3 || typeof cursor[0] !== 'string' ||
        new Date(cursor[0]).toISOString() !== cursor[0] || typeof cursor[1] !== 'string' ||
        !uuid.test(cursor[1]) || cursor[2] !== search) throw new Error();
    } catch { fail(400, 'invalid_library_cursor', 'Use the cursor from the same library search.'); }
  }
  const matching = (await store.list()).filter(record => {
    if (cursor && (record.createdAt > cursor[0] || (record.createdAt === cursor[0] && record.id >= cursor[1]))) return false;
    const title = record.draft?.workflow.name ?? '';
    return !search || title.toLowerCase().includes(search) || record.request.toLowerCase().includes(search);
  }).slice(0, limit + 1);
  const page = matching.slice(0, limit);
  const last = page.at(-1);
  const requests = page.map(record => {
    const operation = currentOperation(record);
    return {
      id: record.id, request: record.request, title: record.draft?.workflow.name ?? null,
      status: record.pending ? 'recovery_required' : record.status, createdAt: record.createdAt,
      checkedAt: record.monitor?.checkedAt ?? record.test?.testedAt ?? null,
      publishedWorkflowId: record.publication?.workflowId ?? null,
      operation: operation ? { id: operation.id, state: operation.state, phase: operation.phase } : null,
    };
  });
  const nextCursor = matching.length > limit
    ? Buffer.from(JSON.stringify([last.createdAt, last.id, search])).toString('base64url') : null;
  return { requests, nextCursor };
}

function text(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    fail(400, 'invalid_request', `${name} must contain 1–${max} characters.`);
  }
  return value.trim();
}

function requestRecord(body, parentId = null) {
  const request = text(body?.request, 'Request', 4_000);
  if (!Array.isArray(body.criteria) || !body.criteria.length || body.criteria.length > 12) {
    fail(400, 'invalid_request', 'Provide between one and twelve acceptance criteria.');
  }
  const criteria = body.criteria.map(value => text(value, 'Each criterion', 600));
  const workflowId = body.workflowId ?? null;
  if (workflowId !== null && (typeof workflowId !== 'string' || !/^[A-Za-z0-9_-]{1,36}$/.test(workflowId))) {
    fail(400, 'invalid_request', 'Workflow ID is invalid.');
  }
  return {
    id: body.id === undefined ? randomUUID() : checkId(body.id, 'Request ID'),
    request, criteria, workflowId, parentId, status: 'requested',
    createdAt: now(), draft: null, diff: null, test: null, publication: null, rollback: null, monitor: null,
  };
}

function workflowDiff(before, after) {
  const diff = { added: [], removed: [], changed: [] };
  const rows = workflow => new Map(workflow ? [
    ['name', workflow.name], ['settings', workflow.settings],
    ...workflow.nodes.map(node => [`nodes/${node.name}`, node]),
    ...Object.entries(workflow.connections).map(([name, connection]) => [`connections/${name}`, connection]),
  ] : []);
  const left = rows(before);
  const right = rows(after);
  for (const [path, after] of right) {
    if (!left.has(path)) diff.added.push({ path, after });
    else if (!same(left.get(path), after)) diff.changed.push({ path, before: left.get(path), after });
  }
  for (const [path, before] of left) {
    if (!right.has(path)) diff.removed.push({ path, before });
  }
  return diff;
}

function conflict(message) {
  fail(409, 'authoring_conflict', message);
}

function revision(actual, expected) {
  if (!expected || actual !== expected) conflict('The requested revision is stale or missing. Refresh and review the current revision.');
}

function approval(body) {
  if (body?.approved !== true) fail(400, 'approval_required', 'Explicit approval is required for this n8n change.');
}

function requireCutoverEngine(native) {
  if (!native.cutoverReady) {
    fail(409, 'cutover_engine_required', 'Cutover needs the pinned single-main n8n engine configured for synchronous trigger teardown.');
  }
}

async function generate(record, native, directory, studio, evidence) {
  if (record.publication) conflict('Create a repair request to revise a published workflow.');
  if (record.rollback) conflict('Create a fresh request after rolling back cutover.');
  const target = record.workflowId ? await native.get(record.workflowId) : null;
  if (target?.isArchived) fail(422, 'archived_workflow', 'An archived workflow cannot be the basis of a new publication.');
  const previous = target ? workflowBody(target) : null;
  const proposal = await studio.createStudioDraft({
    directory, request: record.request, criteria: record.criteria,
    currentWorkflow: previous, monitorEvidence: evidence ?? null,
  });
  for (const node of proposal.workflow.nodes) {
    if (['n8n-nodes-base.webhook', 'n8n-nodes-base.formTrigger'].includes(node.type)) {
      node.webhookId ??= randomUUID();
    }
  }
  const baseRevision = target ? nativeRevision(target) : null;
  const original = cutoverOriginal(target);
  if (target) proposal.workflow.name = `${proposal.workflow.name.slice(0, 104)} [Hub ${record.id.slice(0, 8)}]`;
  record.instance = native.identity;
  record.base = target ? { revision: baseRevision, ...(original && { original }) } : null;
  const publicationMode = target ? 'sibling' : 'new';
  const baselineActive = target?.active === true;
  record.draft = {
    ...proposal, publicationMode, baselineActive,
    ...(original && { cutover: { workflowId: original.workflowId, name: original.name, versionId: original.versionId } }),
    revision: fingerprint({ request: record.id, instance: native.identity, baseRevision, proposal, publicationMode, baselineActive }),
    createdAt: now(),
  };
  record.diff = workflowDiff(previous, proposal.workflow);
  record.status = 'drafted';
  record.test = null;
  return record;
}

async function test(record, body, publication, studio) {
       if (record.publication || record.rollback) conflict('Create a new request to test another revision.');
  revision(body?.revision, record.draft?.revision);
  const evidence = await studio.testStudioDraft(record.draft);
  if (evidence.passed && !separateEvidence(evidence, publication.instance)) {
    conflict('The test did not attest to an n8n instance separate from publication.');
  }
  record.test = {
    ...evidence, revision: record.draft.revision, testedAt: now(),
  };
  record.status = evidence.passed ? 'tested' : 'test_failed';
  return record;
}

function separateEvidence(evidence, publicationInstanceId) {
  const caseIds = evidence.cases?.map(fixture => fixture.instanceId) ?? [];
  return caseIds.length > 0 && caseIds[0] === evidence.instanceId &&
    new Set(caseIds).size === caseIds.length &&
    caseIds.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) && id !== publicationInstanceId);
}

async function publish(record, body, native, store) {
  approval(body);
  revision(body.revision, record.draft?.revision);
  if (record.publication) {
    if (record.rollback) conflict('This publication was rolled back. Create a fresh request to publish again.');
    return record;
  }
  if (record.rollback) conflict('This cutover was rolled back. Create a fresh request to publish again.');
  if (!record.test?.passed || record.test.revision !== record.draft.revision) {
    conflict('Run a passing isolated test of the reviewed draft before publishing.');
  }
  if (!separateEvidence(record.test, native.instance)) {
    conflict('Publication requires evidence from a different isolated n8n instance.');
  }
  const targetId = record.workflowId;
  const cutover = record.draft.baselineActive && body.strategy === 'cutover';
  const strategy = cutover ? 'cutover' : record.draft.baselineActive ? 'dual-run-sibling' : record.draft.publicationMode;
  if (targetId && body.strategy !== strategy) {
    if (record.draft.baselineActive) {
      fail(400, 'dual_run_approval_required', 'Explicitly approve cutover or dual-run sibling publication.');
    }
    fail(400, 'sibling_approval_required', 'Approve the versioned sibling strategy explicitly. The original workflow will remain inactive.');
  }
  if (cutover && !record.base?.original) {
    conflict('Cutover needs a fresh review of an original whose current and published versions match.');
  }
  if (cutover) requireCutoverEngine(native);
  if (targetId) {
    const competing = (await store.list()).some(other => {
      if (other.id === record.id || other.instance !== record.instance) return false;
      if (other.pending?.original && other.pending.workflowId === targetId) return true;
      if (other.workflowId !== targetId || other.rollback) return false;
      const existing = other.pending ?? other.publication;
      return existing && (cutover || existing.strategy === 'cutover');
    });
    if (competing) conflict('Resolve the other publication for this original before cutting over.');
  }
  await checkBase(record, native);
  record.pending = {
    ...intent('publish', record.draft.revision, native),
    strategy, workflowId: null, workflowName: record.draft.workflow.name, phase: 'create',
    ...(cutover && { original: record.base.original }),
  };
  await store.save(record);
  return completePublication(record, native, store);
}

function intent(action, approvalRevision, native) {
  return { action, approvalRevision, operationId: randomUUID(), startedAt: now(),
    credentialFingerprint: native.credentialFingerprint, idempotencyVerified: native.idempotencyVerified };
}

function checkReplay(pending, native) {
  const age = Date.now() - Date.parse(pending.startedAt);
  if (!pending.idempotencyVerified || !native.idempotencyVerified ||
    pending.credentialFingerprint !== native.credentialFingerprint ||
    !Number.isFinite(age) || age < 0 || age >= replayWindow) {
    conflict('This operation cannot be retried within its verified idempotency window. Inspect it in n8n.');
  }
}

async function checkBase(record, native) {
  if (!record.workflowId) return;
  const current = await native.getOrNull(record.workflowId);
  if (!current || nativeRevision(current) !== record.base?.revision) {
    conflict('The original n8n workflow changed after drafting. Review its current version before publishing a sibling.');
  }
}

async function completePublication(record, native, store, recovering = false) {
  const operation = record.pending;
  const definition = record.draft.workflow;
  if (operation.original) requireCutoverEngine(native);
  const verifyReplay = () => { if (recovering) checkReplay(operation, native); };
  if (!operation.workflowId) {
    if (recovering) checkReplay(operation, native);
    try { await checkBase(record, native); } catch (error) {
      if (!recovering) {
        record.pending = null;
        await store.save(record);
      }
      throw error;
    }
    const saved = await native.create(definition, `${operation.operationId}:create`);
    operation.workflowId = saved.id;
    operation.nativeVersionId = saved.versionId;
    await store.save(record);
  }
  let current = await native.assertDefinition(operation.workflowId, definition);
  if (current.versionId !== operation.nativeVersionId) conflict('The n8n draft changed after it was created.');
  if (operation.original) {
    if (operation.phase === 'create') {
      if (!inactive(current)) conflict('The new workflow must be inactive before cutover.');
      await checkBase(record, native);
      operation.replacementDefinitionRevision = nativeDefinitionRevision(current);
      operation.phase = 'pause-original';
      await store.save(record);
    }
    current = await readReplacement(record, native, operation);
    if (operation.phase === 'pause-original') {
      if (!inactive(current)) conflict('The replacement became active before cutover. Inspect both workflows in n8n.');
      await pauseOriginal(native, operation, record.base.revision, verifyReplay, recovering);
    }
    if (!inactive(await readOriginal(native, operation.original))) {
      conflict('The original is active. Restore it or inspect both workflows in n8n before continuing.');
    }
  }
  // Even a matching active read cannot acknowledge the exact in-flight request.
  const settlingPublish = operation.original && operation.phase === 'publish' && operation.publishAcknowledged !== true;
  if (settlingPublish || !(operation.phase === 'publish' && current.active && current.activeVersionId === current.versionId)) {
    if (!settlingPublish && (current.active || current.activeVersionId)) {
      conflict('The new workflow became active outside this approved publication.');
    }
    if (recovering) checkReplay(operation, native);
    if (!operation.original) await checkBase(record, native);
    operation.phase = 'publish';
    operation.publishStartedAt ??= now();
    await store.save(record);
    if (operation.original) {
      const replacement = await readReplacement(record, native, operation);
      if ((!settlingPublish && !inactive(replacement)) ||
          !inactive(await readOriginal(native, operation.original))) {
        conflict('The original or replacement is no longer inactive. Activation was withheld.');
      }
    }
    await native.publish(current.id, current.versionId, `${operation.operationId}:publish`);
    if (operation.original) {
      operation.publishAcknowledged = true;
      await store.save(record);
    }
    current = operation.original ? await readReplacement(record, native, operation) : await native.assertDefinition(current.id, definition);
    if (!current.active || current.activeVersionId !== operation.nativeVersionId || current.versionId !== operation.nativeVersionId) {
      conflict('n8n did not report the reviewed version as published.');
    }
  }
  if (operation.original && !inactive(await readOriginal(native, operation.original))) {
    conflict('The original is active again. Inspect both workflows before confirming cutover.');
  }
  record.publication = {
    revision: nativeRevision(current), workflowId: current.id, nativeVersionId: current.activeVersionId,
    draftRevision: record.draft.revision, publishedAt: operation.publishStartedAt,
    strategy: operation.strategy, previousWorkflowId: record.workflowId, operationId: operation.operationId,
    ...(operation.original && { original: { workflowId: operation.original.workflowId, name: operation.original.name, versionId: operation.original.versionId } }),
  };
  record.pending = null;
  record.status = 'published';
  await store.save(record);
  return record;
}

async function rollback(record, body, native, store) {
  approval(body);
  revision(body.revision, record.publication?.revision);
  if (record.rollback) return record;
  const { workflowId, revision: publishedRevision } = record.publication;
  const current = await native.getOrNull(workflowId);
  if (!current || nativeRevision(current) !== publishedRevision) {
    conflict('The n8n workflow changed since publication. Review the current workflow before rolling back.');
  }
  if (record.publication.strategy === 'cutover') {
    requireCutoverEngine(native);
    await readOriginal(native, record.base.original);
  }
  record.pending = {
    ...intent('rollback', publishedRevision, native), workflowId, workflowName: current.name, nativeVersionId: current.versionId,
    ...(record.publication.strategy === 'cutover' && {
      strategy: 'cutover', original: record.base.original, phase: 'stop-replacement',
      replacementDefinitionRevision: nativeDefinitionRevision(current),
    }),
  };
  await store.save(record);
  return completeRollback(record, native, store);
}

async function completeRollback(record, native, store, recovering = false) {
  if (record.pending.original) return completeCutoverRollback(record, native, store, recovering);
  const { workflowId, nativeVersionId, operationId } = record.pending;
  let current = await native.assertDefinition(workflowId, record.draft.workflow);
  if (!recovering || current.active || current.activeVersionId) {
    if (nativeRevision(current) !== record.publication.revision) {
      if (!recovering) {
        record.pending = null;
        await store.save(record);
      }
      conflict('The n8n workflow changed before rollback.');
    }
    if (recovering) checkReplay(record.pending, native);
    await native.unpublish(workflowId, `${operationId}:unpublish`);
    current = await native.assertDefinition(workflowId, record.draft.workflow);
  }
  if (current.active || current.activeVersionId || current.versionId !== nativeVersionId) {
    conflict('n8n did not report the expected unpublication state after rollback.');
  }
  record.rollback = { revision: nativeRevision(current), workflowId, rolledBackAt: now(), operationId };
  record.status = 'rolled_back';
  record.pending = null;
  await store.save(record);
  return record;
}

async function readReplacement(record, native, operation) {
  const workflow = await native.assertDefinition(operation.workflowId, record.draft.workflow);
  if (workflow.versionId !== operation.nativeVersionId ||
      nativeDefinitionRevision(workflow) !== operation.replacementDefinitionRevision ||
      !(inactive(workflow) || (workflow.active === true && workflow.activeVersionId === operation.nativeVersionId))) {
    conflict('The reviewed replacement workflow or its active version changed. Inspect both workflows in n8n before proceeding.');
  }
  return workflow;
}

async function completeCutoverRollback(record, native, store, recovering) {
  requireCutoverEngine(native);
  const operation = record.pending;
  const { original, workflowId, operationId, approvalRevision, supersededOperationId } = operation;
  if (supersededOperationId && operation.forwardSettled !== true) {
    fail(409, 'cutover_publish_unsettled', 'This older recovery receipt did not settle the forward native write. Inspect both workflows and the native request before restoring the original.');
  }
  const verifyReplay = () => { if (recovering) checkReplay(operation, native); };
  await readOriginal(native, original);
  let replacement = await readReplacement(record, native, operation);
  if (operation.phase === 'stop-replacement') {
    if (!inactive(replacement)) {
      if (record.publication && nativeRevision(replacement) !== record.publication.revision) {
        conflict('The replacement changed before rollback.');
      }
      verifyReplay();
      await native.unpublish(workflowId, `${operationId}:stop-replacement`);
      replacement = await readReplacement(record, native, operation);
    }
    if (!inactive(replacement)) conflict('n8n did not confirm that the replacement was inactive.');
    operation.phase = 'restore-original';
    await store.save(record);
  }
  if (!inactive(await readReplacement(record, native, operation))) {
    conflict('The replacement is active. Original activation was withheld.');
  }
  const restored = await restoreOriginal(native, operation, verifyReplay);
  if (!inactive(await readReplacement(record, native, operation))) {
    conflict('The replacement is active again. Inspect both workflows before confirming rollback.');
  }
  record.rollback = {
    revision: nativeRevision(replacement), workflowId, rolledBackAt: now(), operationId,
    originalWorkflowId: restored.id, restoredVersionId: restored.activeVersionId,
    ...(supersededOperationId && { supersededOperationId, approvalRevision }),
  };
  record.status = 'rolled_back';
  record.pending = null;
  await store.save(record);
  return record;
}

async function reconcile(record, body, native, store) {
  approval(body);
  if (!record.pending) {
    const { publication, rollback } = record;
    const published = publication?.operationId === body.operationId && publication?.draftRevision === body.revision;
    const rolledBack = rollback?.operationId === body.operationId && publication?.revision === body.revision;
    const abandoned = rollback?.approvalRevision === body.revision &&
      (rollback?.operationId === body.operationId || (body.restoreOriginal === true && rollback?.supersededOperationId === body.operationId));
    if (body.operationId && (abandoned || (body.restoreOriginal !== true && (published || rolledBack)))) return record;
    conflict('No matching recorded n8n operation needs reconciliation.');
  }
  const pending = record.pending;
  const repeatedRestore = body.restoreOriginal === true && pending.action === 'rollback' &&
    pending.supersededOperationId === body.operationId;
  revision(body.operationId, repeatedRestore ? pending.supersededOperationId : pending.operationId);
  revision(body.revision, pending.approvalRevision);
  if (repeatedRestore) return completeRollback(record, native, store, true);
  if (body.restoreOriginal === true) {
    const operation = pending;
    if (operation.action !== 'publish' || !operation.original || !['pause-original', 'publish'].includes(operation.phase)) {
      conflict('This operation cannot be redirected to restoring the original.');
    }
    if (operation.phase === 'publish' && operation.publishAcknowledged !== true) {
      fail(409, 'cutover_publish_unsettled', 'Reconcile the pending replacement activation before restoring the original. An inactive read does not settle that native request.');
    }
    requireCutoverEngine(native);
    await readOriginal(native, operation.original);
    await readReplacement(record, native, operation);
    if (operation.phase === 'pause-original') {
      await pauseOriginal(native, operation, record.base.revision, () => checkReplay(operation, native), true);
    }
    record.pending = {
      ...operation, ...intent('rollback', operation.approvalRevision, native),
      phase: 'stop-replacement', supersededOperationId: operation.operationId, forwardSettled: true,
    };
    await store.save(record);
    return completeRollback(record, native, store);
  }
  if (record.pending.action === 'publish') return completePublication(record, native, store, true);
  return completeRollback(record, native, store, true);
}

const failedExecution = execution => ['error', 'crashed', 'canceled'].includes(execution.status);

async function monitor(record, native, store) {
  if (!record.publication || record.rollback) conflict('Monitor is available for a current publication.');
  const { workflowId, revision } = record.publication;
  const current = await native.getOrNull(workflowId);
  const executions = current ? (await native.executions(workflowId))
    .filter(run => run.startedAt && Date.parse(run.startedAt) >= Date.parse(record.publication.publishedAt) - 1000) : [];
  let originalState;
  if (record.publication.strategy === 'cutover') {
    const original = record.base?.original;
    const workflow = original && await native.getOrNull(original.workflowId);
    originalState = !workflow ? 'missing' : !matchesOriginal(workflow, original) ? 'changed'
      : inactive(workflow) ? 'inactive' : 'active';
  }
  const drifted = !current || nativeRevision(current) !== revision || (originalState !== undefined && originalState !== 'inactive');
  const lastFinished = executions.find(run => failedExecution(run) || run.status === 'success');
  const health = drifted ? 'drifted' : !lastFinished ? 'no_executions' :
    failedExecution(lastFinished) ? 'failing' : 'healthy';
  record.monitor = { checkedAt: now(), health, drifted, executions, ...(originalState && { originalState }) };
  await store.save(record);
  return record;
}

async function repair(record, body, nativeFor, store, lock, queueLock) {
  if (!record.publication) conflict('Create a repair from a published workflow.');
  const request = body?.request === undefined
    ? `Repair this workflow while preserving the original requirements: ${record.request}`.slice(0, 4_000)
    : body.request;
  if (body?.criteria !== undefined && !Array.isArray(body.criteria)) {
    fail(400, 'invalid_request', 'Additional repair criteria must be a list.');
  }
  const criteria = [...record.criteria, ...(body?.criteria ?? [])];
  const id = checkId(body?.id, 'Repair request ID');
  const operationId = checkId(body?.build?.operationId, 'Build operation ID');
  const child = requestRecord({ id, request, criteria, workflowId: record.publication.workflowId }, record.id);
  const existing = await store.find(child.id);
  if (existing && existing.parentId !== record.id) {
    conflict('This repair ID already belongs to another request.');
  }
  return lock(child.id, async () => {
    const existing = await store.find(child.id);
    if (existing) {
      if (!same([existing.parentId, existing.request, existing.criteria, existing.workflowId, existing.operations?.[0]?.id],
        [child.parentId, child.request, child.criteria, child.workflowId, operationId])) {
        fail(409, 'request_id_conflict', 'This request ID already belongs to different authoring requirements.');
      }
      return detail(existing);
    }
    const native = await nativeFor(record);
    await monitor(record, native, store);
    child.monitorEvidence = record.monitor;
    const failed = record.monitor.executions.find(failedExecution);
    if (failed) {
      try {
        const execution = await native.execution(failed.id);
        const lastNode = execution.data?.resultData?.lastNodeExecuted;
        child.monitorEvidence = { ...record.monitor, failure: {
          executionId: failed.id, node: typeof lastNode === 'string' ? lastNode.slice(0, 100) : null,
        } };
      } catch (error) {
        // n8n may prune an execution between the list and detail reads.
        if (error.code !== 'native_not_found') throw error;
      }
    }
    child.instance = native.identity;
    return detail(child, await queueLock(() => queueBuild(child, { operationId }, store)));
  });
}

export function createAuthor(injectedStudio, getNative = isolatedN8n) {
  const loadStudio = () => injectedStudio ?? import('../studio/service.mjs');
  const nativeFor = async record => {
    const native = await getNative(authorConfig());
    if (record.instance && native.identity !== record.instance) {
      conflict('This request belongs to a different n8n publication data binding.');
    }
    return native;
  };
  const runner = buildRunner({
    async draft({ context, record }) {
      return generate(record, await nativeFor(record), context.root, await loadStudio(), record.monitorEvidence);
    },
    async test({ record, operation }) {
      return test(record, { revision: operation.draftRevision }, await nativeFor(record), await loadStudio());
    },
  });
  return {
    startAuthor: async ({ directory, emit }) => {
      const context = await authorContext(directory, emit);
      await runner.open(context.root, context, true);
      return () => runner.close(context.root);
    },
    authorRoute: args => route(args, { runner, loadStudio, nativeFor }),
  };
}

export const createAuthorRoute = (...args) => createAuthor(...args).authorRoute;
export const { authorRoute, startAuthor } = createAuthor();

async function authorContext(directory, emit) {
  const root = resolve(directory, 'author');
  await mkdir(root, { recursive: true, mode: 0o700 });
  return { root, store: persistence(root, emit), queueLock: operation => serial(root, operation),
    lock: (id, operation) => serial(join(root, id), operation) };
}

async function route({ method, path, body, directory, query = new URLSearchParams(), emit, role }, { runner, loadStudio, nativeFor }) {
  if (path !== collection && !path.startsWith(`${collection}/`)) return undefined;
  if (role && role !== 'ui') fail(403, 'authoring_forbidden', 'Authoring requires a private Hub session.');
  const suffix = path.slice(collection.length);
  const match = /^\/([^/]+)(?:\/([^/]+))?$/.exec(suffix);
  const [, id, action] = match ?? [];
  if (suffix && (!uuid.test(id ?? '') || (action && !actions.has(action)))) {
    fail(404, 'author_route_not_found', 'Authoring route was not found.');
  }
  if (!(method === 'GET' && !action) && !(method === 'POST' && (!id || action))) {
    fail(405, 'method_not_allowed', 'Method is unavailable for this authoring route.');
  }
  const context = await authorContext(directory, emit);
  const { root, store, queueLock, lock } = context;
  const view = method === 'GET' && !id ? query.get('view') : null;
  if (view && !['library', 'capabilities'].includes(view)) fail(400, 'invalid_author_view', 'Unknown authoring view.');
  await runner.open(root, context, view !== 'library' && view !== 'capabilities');
  if (view === 'library') return library(store, query);
  const config = authorConfig();
  if (method === 'GET') {
    if (id) return detailWithPublicationLink(await store.get(id), config, nativeFor);
    const capabilities = { configured: false, publicationReady: false, cutoverReady: false, isolated: true, publicationTarget: config?.target ?? null };
    try {
      if (!config) fail(503, 'authoring_unconfigured', 'Configure the dedicated loopback n8n publication engine.');
      const native = await nativeFor({});
      capabilities.publicationReady = true;
      capabilities.cutoverReady = native.cutoverReady === true;
      const { configured, reason, engineVersion } = await (await loadStudio()).studioCapabilities();
      Object.assign(capabilities, { configured, reason, engineVersion });
    } catch (error) {
      capabilities.reason = error.status ? error.message : 'Could not verify the Author runtime.';
    }
    return view === 'capabilities' ? { capabilities } :
      { requests: (await store.list()).map(record => detail(record)), capabilities };
  }
  if (!id) {
    const proposed = requestRecord(body);
    const result = await lock(proposed.id, () => queueLock(async () => {
      const current = await store.find(proposed.id);
      if (current && (current.parentId !== null || !same(
        [current.request, current.criteria, current.workflowId], [proposed.request, proposed.criteria, proposed.workflowId],
      ))) {
        fail(409, 'request_id_conflict', 'This request ID already belongs to different authoring requirements.');
      }
      const record = current ?? proposed;
      if (body.build !== undefined) return detail(record, await queueBuild(record, body.build, store));
      if (!current) await store.save(record);
      return detail(record);
    }));
    if (body.build !== undefined) runner.kick();
    return result;
  }
  if (action === 'build') {
    const result = await lock(id, () => queueLock(async () => {
      const record = await store.get(id);
      return detail(record, await queueBuild(record, body, store));
    }));
    runner.kick();
    return result;
  }
  return lock(id, async () => {
    const record = await store.get(id);
    if (action === 'cancel') return detail(record, await cancelBuild(record, body, store));
    if (activeOperation(currentOperation(record))) {
      conflict('Build and test is still active for this request.');
    }
     if (record.pending && action !== 'reconcile') {
       conflict('A prior n8n operation requires verification in the publication engine.');
     }
     if (action === 'repair') {
       const result = await repair(record, body, nativeFor, store, lock, queueLock);
       runner.kick();
       return result;
     }
    const native = await nativeFor(record);
     if (['publish', 'rollback', 'reconcile'].includes(action)) {
       const mutate = { publish, rollback, reconcile }[action];
       return serial(`publication:${native.identity}`, async () => detail(await mutate(record, body, native, store)));
     }
    if (action === 'monitor') return detail(await monitor(record, native, store));
    return runner.diagnostic(async () => {
      const studio = await loadStudio();
      if (action === 'draft') await generate(record, native, root, studio, record.monitorEvidence);
      if (action === 'test') {
        if (record.publication) conflict('Create a new request to test a change to a published workflow.');
        revision(body?.revision, record.draft?.revision);
        record.test = null;
        record.status = 'drafted';
        await store.save(record);
        await test(record, body, native, studio);
      }
      await store.save(record);
      return detail(record);
    });
  });
}
