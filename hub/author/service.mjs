import { randomUUID } from 'node:crypto';
import { controlRoute, approvedDefinition, recoverControlEvents } from './controls.mjs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { configuration as observerConfig } from '../n8n/client.mjs';
import { boundNativeRevision, credentialPlan, sourceCredentials,
  unboundNativeRevision, verifyCredentialBindings, withoutCredentials } from './credentials.mjs';
import { fixtureUrlQuery, httpRequestEvidenceVersion } from '../studio/http.mjs';
import { projectStudioSource } from '../studio/source-context.mjs';
import { enrolledProviders, providerDetail, providerIdPattern, requireProviderFields,
  updateWorkflowGrant, workflowGrants, workflowIdPattern } from './providers.mjs';
import { hasInvocationSensitiveChecks, needsInvocationRetest } from '../studio/invocations.mjs';
import { cutoverOriginal, inactive, matchesOriginal, pauseOriginal, readOriginal, restoreOriginal } from './cutover.mjs';
import { authorConfig, isolatedN8n } from './n8n.mjs';
import { canonical, fail, fingerprint, nativeDefinitionRevision, nativeRevision, workflowBody } from './support.mjs';
import { activeOperation, buildRunner, cancelBuild, checkId, currentOperation, queueBuild } from './builds.mjs';

const collection = '/api/author';
const actions = new Set(['build', 'cancel', 'draft', 'test', 'stage', 'verify-bindings', 'publish', 'rollback', 'reconcile', 'monitor', 'repair']);
const replayWindow = 11 * 60 * 60 * 1000;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const locks = new Map();
const operatorViews = new Map();
function discardViews(root) {
  const views = operatorViews.get(root);
  if (views?.managed) views.read = null;
  else operatorViews.delete(root);
}
// These synchronous-to-the-client operations never enter the build queue.
// Observe them separately so a second click cannot enqueue a duplicate test.
const diagnostics = new Map();
async function runRequest(root, id, action, run) {
  const key = join(root, id);
  if (!['draft', 'test'].includes(action)) return serial(key, run);
  if (diagnostics.has(key)) conflict('A draft or test is already in progress. Refresh its evidence before retrying.');
  diagnostics.set(key, action);
  discardViews(root);
  try { return await serial(key, run); }
  finally { diagnostics.delete(key); discardViews(root); }
}
const now = () => new Date().toISOString();
const same = (left, right) => canonical(left) === canonical(right);
const publicationSetupIncomplete = () =>
  !process.env.HUB_AUTHOR_N8N_URL || !process.env.HUB_AUTHOR_N8N_CONTAINER || !process.env.HUB_AUTHOR_N8N_API_KEY;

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
    async library() {
      if (!operatorViews.get(directory)?.managed) return (await this.list()).map(libraryRow);
      return (await readOperatorViews(directory)).library;
    },
    async save(record) {
      record.updatedAt = now();
      const temporary = join(directory, `${record.id}.${randomUUID()}.tmp`);
      await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
      await rename(temporary, path(record.id));
      discardViews(directory);
      const operation = currentOperation(record);
      const operationStatus = { queued: 'queued', running: 'running', canceling: 'running',
        succeeded: 'tested', failed: 'failed', canceled: 'canceled', interrupted: 'uncertain' }[operation?.state];
      const status = operationStatus || { requested: 'created', drafted: 'draft', tested: 'tested', test_failed: 'failed',
        published: 'published', rolled_back: 'restored' }[record.status];
      const key = [record.id, record.status, record.draft?.revision, record.test?.testedAt,
        record.publication?.revision, record.rollback?.revision, record.monitor?.checkedAt, operation?.id,
        operation?.state, operation?.phase].join(':');
      if (status && !record.pending) {
        try { emit?.({ key, requestId: record.id, status: record.rollback ? 'restored' : record.publication ? 'published' : status }); } catch {
          // A detached build can finish while the Hub is closing its event feed.
        }
      }
    },
  };
}

// The running Hub owns the directory lease. Share only the operator projections
// until a save, diagnostic change or shutdown. Standalone library reads stay fresh.
async function readOperatorViews(root) {
  const views = operatorViews.get(root) ?? {};
  if (!views.read) {
    const read = persistence(root).list().then(records => {
      const rows = [];
      for (const record of records) {
        const operation = currentOperation(record);
        let status;
        const diagnostic = diagnostics.get(join(root, record.id));
        if (record.pending) status = 'recovery_required';
        else if (diagnostic) status = diagnostic === 'test' ? 'testing' : 'building';
        else if (activeOperation(operation)) status = operation.phase === 'test' ? 'testing' : 'building';
        else if (record.publication || record.rollback) continue;
        else if (record.status === 'test_failed') status = 'test_failed';
        else if (['failed', 'interrupted'].includes(operation?.state)) status = operation.state;
        else if (record.credentialStage && !record.bindingReviews?.length) status = 'credentials';
        else if (record.status === 'tested') status = 'tested';
        else continue;
        rows.push({ id: record.id, title: (record.draft?.workflow?.name || record.request.split('\n', 1)[0]).slice(0, 140),
          status, updatedAt: record.updatedAt ?? record.createdAt });
      }
      rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return {
        activity: { requests: rows.slice(0, 100), truncated: rows.length > 100 },
        library: views.managed ? records.map(libraryRow) : null,
      };
    });
    views.read = read;
    operatorViews.set(root, views);
    read.catch(() => { if (operatorViews.get(root)?.read === read) discardViews(root); });
  }
  const read = views.read;
  const result = await read;
  // A save may have committed while the directory was being read.
  if (operatorViews.get(root) === views && views.read !== read) return readOperatorViews(root);
  return result;
}

export async function studioActivity(directory) {
  return (await readOperatorViews(resolve(directory, 'author'))).activity;
}

function detail(record, operation = currentOperation(record)) {
  const { instance, base, pending, operations, monitorEvidence, credentialSource, credentialStage, bindingReviews, ...result } = record;
  if (record.draft) result.draft = { ...record.draft, publicationBound: instance !== null };
  const plan = credentialPlan(record);
  if (plan) {
    const { definitionRevision, ...stage } = credentialStage ?? {};
    const reviews = (bindingReviews ?? []).map(({ definitionRevision, ...review }) => review);
    result.credentialReadiness = { ...plan, stage: credentialStage ? stage : null, reviews };
    if (!credentialSource && result.diff) {
      // Old drafts can carry the source references in their stored diff.
      result.diff = Object.fromEntries(Object.entries(result.diff).map(([kind, rows]) => [kind,
        rows.map(row => row.path.startsWith('nodes/') && row.before ? { ...row, before: withoutCredentials(row.before) } : row)]));
    }
  }
  result.operation = operation;
  result.buildReceipts = operations ?? [];
  const retest = evidenceRetest(record);
  if (retest) result.evidenceRetest = retest;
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
      ...(pending.phase && { phase: pending.phase }),
      ...(canRetestPendingPublication(record) && { canRetest: true }),
      ...(pending.original && {
        original: { workflowId: pending.original.workflowId, name: pending.original.name, versionId: pending.original.versionId },
        canRestoreOriginal: pending.action === 'publish' &&
          (pending.phase === 'pause-original' || (pending.phase === 'publish' && pending.publishAcknowledged === true)),
      }),
      retryUntil: Number.isFinite(deadline) ? new Date(deadline).toISOString() : null,
      message: 'A native authoring write is pending or could not be verified. Inspect the n8n publication engine before making further changes.',
    };
  }
  delete result.providerSource;
  delete result.providerEnrollmentId;
  if (record.providerSource) result.sourceNativeVersionId = record.providerSource.versionId;
  return result;
}

function publicationObserver(config) {
  const observer = observerConfig(process.env);
  return observer?.apiKey && observer.baseUrl === config?.origin ? observer : null;
}

async function detailWithPublicationLink(record, config, nativeFor) {
  const result = detail(record);
  let attestation;
  const attest = () => attestation ??= nativeFor(record);
  if (config && record.instance && record.workflowId && (record.draft?.sourceReview || record.draft?.cutover)) {
    try {
      await attest();
      result.sourceEditorUrl = `${config.origin}/workflow/${encodeURIComponent(record.workflowId)}`;
    } catch {
      // Do not link to an unattested replacement engine.
    }
  }
  if (config && record.credentialStage && result.credentialReadiness) {
    try {
      await attest();
      result.credentialReadiness.editorUrl = `${config.origin}/workflow/${encodeURIComponent(record.credentialStage.workflowId)}`;
    } catch {
      // Leave the saved stage identity readable if the engine is unavailable.
    }
  }
  if (!result.publication) return result;

  let instanceId = null;
  if (config && record.instance) {
    try {
      const observer = publicationObserver(config);
      if (observer) {
        // An endpoint match alone cannot distinguish a replacement database on
        // the same port. nativeFor checks against the receipt's data binding.
        await attest();
        instanceId = observer.instanceId;
      }
    } catch {
      // Keep the saved evidence readable even when a link cannot be verified.
    }
  }
  return { ...result, publication: { ...result.publication, instanceId } };
}

function libraryRow(record) {
  const operation = currentOperation(record);
  return {
    id: record.id, request: record.request, title: record.draft?.workflow?.name ?? null,
    ...(record.provider && { provider: record.provider }),
    status: record.pending ? 'recovery_required' : record.status, createdAt: record.createdAt,
    checkedAt: record.monitor?.checkedAt ?? record.test?.testedAt ?? null,
    publishedWorkflowId: record.publication?.workflowId ?? null,
    operation: operation ? { id: operation.id, state: operation.state, phase: operation.phase } : null,
  };
}

async function library(store, query, currentProvider) {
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
  let visible = currentProvider ? await store.list() : await store.library();
  if (currentProvider) {
    const records = new Map(visible.map(record => [record.id, record]));
    const roots = await Promise.all(visible.map(record => providerRequestRoot(record, id => records.get(id))));
    const provider = await currentProvider();
    visible = visible.filter((_, index) => providerRequestGrant(provider, roots[index]));
  }
  const matching = visible.filter(record => {
    if (cursor && (record.createdAt > cursor[0] || (record.createdAt === cursor[0] && record.id >= cursor[1]))) return false;
    const title = (currentProvider ? record.draft?.workflow.name : record.title) ?? '';
    return !search || title.toLowerCase().includes(search) || record.request.toLowerCase().includes(search);
  }).slice(0, limit + 1);
  const page = matching.slice(0, limit);
  const last = page.at(-1);
  const requests = currentProvider ? page.map(libraryRow) : structuredClone(page);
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

function requestRecord(body, parentId = null, allowBriefOnly = false) {
  const request = text(body?.request, 'Request', 4_000);
  const input = allowBriefOnly && body.criteria === undefined ? [] : body.criteria;
  if (!Array.isArray(input) || (!allowBriefOnly && !input.length) || input.length > 12) {
    fail(400, 'invalid_request', 'Provide between one and twelve acceptance criteria.');
  }
  const criteria = input.map(value => text(value, 'Each criterion', 600));
  const workflowId = body.workflowId ?? null;
  if (workflowId !== null && (typeof workflowId !== 'string' || !/^[A-Za-z0-9_-]{1,36}$/.test(workflowId))) {
    fail(400, 'invalid_request', 'Workflow ID is invalid.');
  }
  const source = body.observedWorkflow;
  if (source !== undefined && (!workflowId || !source || typeof source.instanceId !== 'string' ||
      !/^n8n-[a-f0-9]{24}$/.test(source.instanceId) || typeof source.versionId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(source.versionId))) {
    fail(400, 'invalid_request', 'Reopen the workflow in its library and select the version to revise.');
  }
  return {
    id: body.id === undefined ? randomUUID() : checkId(body.id, 'Request ID'),
    request, criteria, workflowId, parentId, status: 'requested',
    ...(source && { observedWorkflow: { instanceId: source.instanceId, versionId: source.versionId } }),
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

async function generate(record, native, directory, studio, evidence, candidate) {
  if (record.publication) conflict('Create a repair request to revise a published workflow.');
  if (record.rollback) conflict('Create a fresh request after rolling back cutover.');
  const source = record.observedWorkflow;
  if (source && publicationObserver(authorConfig())?.instanceId !== source.instanceId) {
    conflict('The observed workflow is not on the configured Studio publication engine. Open the intended workflow in n8n.');
  }
  const target = record.workflowId ? await native.get(record.workflowId) : null;
  if (source && (target?.id !== record.workflowId || target.versionId !== source.versionId)) {
    conflict('The observed workflow version changed. Reopen the workflow and propose a revision from the current version.');
  }
  if (record.providerSource && (native?.identity !== record.providerSource.instance ||
      target?.versionId !== record.providerSource.versionId ||
      nativeRevision(target) !== record.providerSource.revision)) {
    conflict('The granted workflow or its native version changed. Inspect it again and open a new request.');
  }
  if (target?.isArchived) fail(422, 'archived_workflow', 'An archived workflow cannot be the basis of a new publication.');
  const previous = target ? { ...workflowBody(target), nodes: target.nodes.map(withoutCredentials) } : null;
  const { proposedCriteria, ...proposal } = candidate ? await studio.validateProviderDraft({
    candidate, criteria: record.criteria, currentWorkflow: target,
  }) : await studio.createStudioDraft({
    directory, request: record.request, criteria: record.criteria,
    currentWorkflow: previous, monitorEvidence: evidence ?? null,
  });
  if (proposedCriteria && !record.criteria.length) {
    record.criteria = proposedCriteria;
    record.codexCriteriaCount = proposedCriteria.length;
  }
  for (const node of proposal.workflow.nodes) {
    if (['n8n-nodes-base.webhook', 'n8n-nodes-base.formTrigger'].includes(node.type)) {
      node.webhookId ??= randomUUID();
    }
  }
  const baseRevision = target ? nativeRevision(target) : null;
  const original = cutoverOriginal(target);
  if (target) proposal.workflow.name = `${proposal.workflow.name.slice(0, 104)} [Hub ${record.id.slice(0, 8)}]`;
  record.instance = native?.identity ?? null;
  record.base = target ? { revision: baseRevision, ...(original && { original }) } : null;
  const publicationMode = target ? 'sibling' : 'new';
  const baselineActive = target?.active === true;
  record.draft = {
    ...proposal, publicationMode, baselineActive,
    ...(original && { cutover: { workflowId: original.workflowId, name: original.name, versionId: original.versionId } }),
    revision: fingerprint({ request: record.id, instance: record.instance, baseRevision, proposal, publicationMode, baselineActive,
      ...(record.codexCriteriaCount && { criteria: record.criteria }),
      ...(candidate && { precedingRevision: record.draft?.revision ?? null }) }),
    createdAt: now(),
  };
  record.credentialSource = sourceCredentials(target?.nodes ?? []);
  record.diff = workflowDiff(previous, proposal.workflow);
  record.status = 'drafted';
  record.test = null;
  return record;
}

async function test(record, body, publication, studio) {
       if (record.publication || record.rollback) conflict('Create a new request to test another revision.');
  revision(body?.revision, record.draft?.revision);
  const evidence = await studio.testStudioDraft(record.draft);
  if (evidence.passed && !separateEvidence(evidence, publication?.instance)) {
    conflict(publication ? 'The test did not attest to an n8n instance separate from publication.' :
      'The test did not attest to a distinct isolated n8n instance for every case.');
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

const httpNodes = record => record.draft?.workflow.nodes.filter(node => node.type === 'n8n-nodes-base.httpRequest') ?? [];
const needsExactEvidence = record => httpNodes(record).length > 0 || hasInvocationSensitiveChecks(record.draft);

function evidenceRetest(record) {
  const { draft, test } = record;
  if (!test?.passed || test.revision !== draft?.revision) return null;
  const http = httpNodes(record);
  if (http.length && test.httpRequestEvidenceVersion !== httpRequestEvidenceVersion &&
      (test.httpRequestEvidenceVersion !== 1 || http.some(node => fixtureUrlQuery(node.parameters?.url) !== ''))) {
    return 'http';
  }
  return needsInvocationRetest(draft, test) ? 'invocation' : null;
}

function canRetestPendingPublication(record) {
  return record.pending?.action === 'publish' && ['create', 'pause-original'].includes(record.pending.phase) &&
    record.pending.approvalRevision === record.draft?.revision && needsExactEvidence(record) &&
    (!record.test?.passed || record.test.revision !== record.draft.revision || evidenceRetest(record) !== null);
}

function requirePublicationEvidence(record, native) {
  if (!record.test?.passed || record.test.revision !== record.draft.revision) {
    conflict('Run a passing isolated test of the reviewed draft before publishing.');
  }
  const retest = evidenceRetest(record);
  if (retest === 'http') {
    conflict('Run a new passing isolated test of this draft to verify its exact HTTP requests before publishing.');
  }
  if (retest === 'invocation') {
    conflict('Run a new passing isolated test of this draft to verify the asserted node invocations before publishing.');
  }
  if (!separateEvidence(record.test, native.instance)) {
    conflict('Publication requires evidence from a different isolated n8n instance.');
  }
}

async function requireBindingPlan(record, native) {
  const original = await checkBase(record, native);
  const plan = credentialPlan(record, sourceCredentials(original?.nodes ?? []));
  if (plan?.held.length) {
    fail(409, 'credential_binding_held', 'Studio cannot verify every credential dependency in this draft. Review the held nodes before publication.');
  }
  return plan;
}

async function stage(record, body, native, store) {
  approval(body);
  revision(body.revision, record.draft?.revision);
  if (record.publication || record.rollback) conflict('Create a fresh request to stage another workflow.');
  requirePublicationEvidence(record, native);
  if (!await requireBindingPlan(record, native)) conflict('This draft does not require a credential binding stage.');
  if (!native.credentialBindingReady) {
    fail(503, 'credential_read_unavailable', 'Credential binding needs n8n credential metadata read access on the Author API key.');
  }
  if (record.credentialStage) return record;
  record.pending = {
    ...intent('stage', record.draft.revision, native), workflowId: null, workflowName: record.draft.workflow.name,
  };
  await store.save(record);
  return completeStage(record, native, store);
}

async function completeStage(record, native, store, recovering = false) {
  const operation = record.pending;
  if (!operation.workflowId) {
    if (recovering) checkReplay(operation, native);
    const saved = await native.create(record.draft.workflow, `${operation.operationId}:create`);
    if (!saved?.id || !saved.versionId) conflict('n8n did not return the staged workflow and version.');
    operation.workflowId = saved.id;
    operation.nativeVersionId = saved.versionId;
    await store.save(record);
  }
  const workflow = await native.assertDefinition(operation.workflowId, record.draft.workflow);
  if (workflow.id !== operation.workflowId || workflow.versionId !== operation.nativeVersionId ||
      !inactive(workflow) || workflow.isArchived) conflict('The staged n8n workflow is no longer the reviewed inactive version.');
  record.credentialStage = {
    workflowId: workflow.id, nativeVersionId: workflow.versionId, draftRevision: record.draft.revision,
    definitionRevision: unboundNativeRevision(workflow), operationId: operation.operationId, stagedAt: operation.startedAt,
  };
  record.pending = null;
  await store.save(record);
  return record;
}

async function readBindingReview(record, native, plan) {
  const stage = record.credentialStage;
  if (!stage || stage.draftRevision !== record.draft.revision) {
    fail(409, 'credential_binding_required', 'Stage the tested draft inactive, then select its credentials in n8n.');
  }
  const workflow = await native.getOrNull(stage.workflowId);
  if (!workflow || !inactive(workflow)) conflict('The exact staged workflow must still exist and be inactive in n8n.');
  const verified = await verifyCredentialBindings(workflow, stage, plan, native);
  return { ...verified, workflowId: workflow.id, nativeVersionId: workflow.versionId };
}

async function reviewBindings(record, body, native, store) {
  revision(body?.revision, record.draft?.revision);
  if (record.publication || record.rollback) conflict('This request already has a publication receipt.');
  requirePublicationEvidence(record, native);
  const plan = await requireBindingPlan(record, native);
  if (!plan || body.workflowId !== record.credentialStage?.workflowId) {
    conflict('Select the exact staged workflow before verifying credential bindings.');
  }
  const reviewed = await readBindingReview(record, native, plan);
  if (record.bindingReviews?.at(-1)?.revision !== reviewed.revision) {
    (record.bindingReviews ??= []).push({ ...reviewed, verifiedAt: now() });
    await store.save(record);
  }
  return record;
}

async function publish(record, body, native, store) {
  approval(body);
  revision(body.revision, record.draft?.revision);
  if (record.publication) {
    if (record.rollback) conflict('This publication was rolled back. Create a fresh request to publish again.');
    return record;
  }
  if (record.rollback) conflict('This cutover was rolled back. Create a fresh request to publish again.');
  requirePublicationEvidence(record, native);
  const plan = await requireBindingPlan(record, native);
  const binding = plan ? record.bindingReviews?.at(-1) : null;
  if (plan && (!binding || body.bindingRevision !== binding.revision || body.workflowId !== binding.workflowId ||
      body.nativeVersionId !== binding.nativeVersionId)) {
    fail(409, 'credential_binding_required', 'Review and explicitly approve the verified credential binding and exact staged n8n version.');
  }
  if (plan) revision((await readBindingReview(record, native, plan)).revision, binding.revision);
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
    ...intent('publish', binding?.revision ?? record.draft.revision, native),
    strategy, workflowId: binding?.workflowId ?? null, workflowName: record.draft.workflow.name, phase: 'create',
    ...(binding && { bindingRevision: binding.revision, nativeVersionId: binding.nativeVersionId,
      replacementDefinitionRevision: binding.definitionRevision }),
    ...(cutover && { original: record.base.original }),
  };
  await store.save(record);
  try {
    return await completePublication(record, native, store);
  } catch (error) {
    // This bound workflow was already staged. In the create phase no native
    // publication or original pause could have been sent.
    if (binding && record.pending?.phase === 'create') {
      record.pending = null;
      await store.save(record);
    }
    throw error;
  }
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
  return current;
}

const triggerFailure = current => ['failed', 'partial'].includes(current?.publicationStatus?.status);

function checkActivation(current) {
  if (triggerFailure(current)) {
    fail(409, 'native_trigger_error', 'n8n could not activate all triggers. Inspect the workflow in n8n before reconciling.');
  }
}

async function completePublication(record, native, store, recovering = false) {
  const operation = record.pending;
  const definition = record.draft.workflow;
  const plan = credentialPlan(record);
  const held = plan && (!operation.bindingRevision || plan.held.length);
  const requireBindingApproval = () => {
    if (held) fail(409, 'credential_binding_held', 'This operation lacks an approved credential binding. Activation is withheld; inspect the workflows in n8n.');
  };
  // Legacy receipts may confirm an already completed activation by readback.
  if (!recovering || operation.phase !== 'publish' || !operation.workflowId) requireBindingApproval();
  const read = () => operation.bindingRevision ? readReplacement(record, native, operation)
    : native.assertDefinition(operation.workflowId, definition);
  const verifyBinding = async workflow => {
    if (!operation.bindingRevision) return;
    const { revision: verified } = await verifyCredentialBindings(workflow, record.credentialStage, plan, native);
    revision(verified, operation.bindingRevision);
  };
  // A recorded activation may already have taken effect; keep its reconciliation available.
  if (recovering && operation.phase !== 'publish' && needsExactEvidence(record)) {
    requirePublicationEvidence(record, native);
  }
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
  let current = await read();
  checkActivation(current);
  if (current.versionId !== operation.nativeVersionId) conflict('The n8n draft changed after it was created.');
  const readOnlyRecovery = recovering && operation.phase === 'publish' && current.active &&
    current.activeVersionId === operation.nativeVersionId && (!operation.original || operation.publishAcknowledged === true);
  if (!readOnlyRecovery) await verifyBinding(current);
  if (operation.bindingRevision && operation.phase === 'create' && !inactive(current)) {
    conflict('The credential-bound workflow became active outside this approved publication.');
  }
  if (operation.original) {
    if (operation.phase === 'create') {
      if (!inactive(current)) conflict('The new workflow must be inactive before cutover.');
      await checkBase(record, native);
      operation.replacementDefinitionRevision ??= nativeDefinitionRevision(current);
      operation.phase = 'pause-original';
      await store.save(record);
    }
    current = await readReplacement(record, native, operation);
    if (operation.phase === 'pause-original') {
      if (!inactive(current)) conflict('The replacement became active before cutover. Inspect both workflows in n8n.');
      await verifyBinding(current);
      await pauseOriginal(native, operation, record.base.revision, verifyReplay, recovering);
    }
    if (!inactive(await readOriginal(native, operation.original))) {
      conflict('The original is active. Restore it or inspect both workflows in n8n before continuing.');
    }
  }
  // Even a matching active read cannot acknowledge the exact in-flight request.
  const settlingPublish = operation.original && operation.phase === 'publish' && operation.publishAcknowledged !== true;
  if (settlingPublish || !(operation.phase === 'publish' && current.active && current.activeVersionId === current.versionId)) {
    requireBindingApproval();
    if (!settlingPublish && (current.active || current.activeVersionId)) {
      conflict('The new workflow became active outside this approved publication.');
    }
    if (recovering) checkReplay(operation, native);
    if (!operation.original) await checkBase(record, native);
    const previousPhase = operation.phase;
    operation.phase = 'publish';
    operation.publishStartedAt ??= now();
    await store.save(record);
    try {
      if (operation.original || operation.bindingRevision) {
        const replacement = await readReplacement(record, native, operation);
        await verifyBinding(replacement);
        if ((!settlingPublish && !inactive(replacement)) ||
            (operation.original && !inactive(await readOriginal(native, operation.original)))) {
          conflict('The original or replacement is no longer inactive. Activation was withheld.');
        }
        if (operation.bindingRevision && !settlingPublish && !inactive(await readReplacement(record, native, operation))) {
          conflict('The credential-bound workflow is no longer inactive. Activation was withheld.');
        }
      }
    } catch (error) {
      if (operation.bindingRevision && !operation.original && !recovering) {
        record.pending = null;
        await store.save(record);
      } else if (operation.bindingRevision && previousPhase === 'pause-original') {
        // Activation was withheld before dispatch. The operator can still
        // restore the original using the acknowledged pause receipt.
        operation.phase = previousPhase;
        delete operation.publishStartedAt;
        await store.save(record);
      }
      throw error;
    }
    await native.publish(current.id, current.versionId, `${operation.operationId}:publish`);
    if (operation.original) {
      operation.publishAcknowledged = true;
      await store.save(record);
    }
    current = operation.original ? await readReplacement(record, native, operation) : await read();
    checkActivation(current);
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
    ...(operation.bindingRevision && { bindingRevision: operation.bindingRevision, bindingApprovedAt: operation.startedAt }),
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
  const binding = record.bindingReviews?.find(review => review.revision === record.publication.bindingRevision);
  if (!current || nativeRevision(current) !== publishedRevision ||
      (record.publication.bindingRevision && boundNativeRevision(current) !== binding?.definitionRevision)) {
    conflict('The n8n workflow changed since publication. Review the current workflow before rolling back.');
  }
  if (record.publication.strategy === 'cutover') {
    requireCutoverEngine(native);
    await readOriginal(native, record.base.original);
  }
  record.pending = {
    ...intent('rollback', publishedRevision, native), workflowId, workflowName: current.name, nativeVersionId: current.versionId,
    ...(record.publication.bindingRevision && { bindingRevision: record.publication.bindingRevision,
      replacementDefinitionRevision: binding.definitionRevision }),
    ...(record.publication.strategy === 'cutover' && {
      strategy: 'cutover', original: record.base.original, phase: 'stop-replacement',
      ...(!record.publication.bindingRevision && { replacementDefinitionRevision: nativeDefinitionRevision(current) }),
    }),
  };
  await store.save(record);
  return completeRollback(record, native, store);
}

async function completeRollback(record, native, store, recovering = false) {
  if (record.pending.original) return completeCutoverRollback(record, native, store, recovering);
  const { workflowId, nativeVersionId, operationId } = record.pending;
  const read = () => record.pending.bindingRevision ? readReplacement(record, native, record.pending)
    : native.assertDefinition(workflowId, record.draft.workflow);
  let current = await read();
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
    current = await read();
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
  const workflow = operation.bindingRevision ? await native.getOrNull(operation.workflowId)
    : await native.assertDefinition(operation.workflowId, record.draft.workflow);
  const definition = operation.bindingRevision ? boundNativeRevision : nativeDefinitionRevision;
  if (!workflow || workflow.versionId !== operation.nativeVersionId ||
      definition(workflow) !== operation.replacementDefinitionRevision ||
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
    const published = publication?.operationId === body.operationId &&
      (publication.bindingRevision ?? publication.draftRevision) === body.revision;
    const staged = record.credentialStage?.operationId === body.operationId && record.credentialStage?.draftRevision === body.revision;
    const rolledBack = rollback?.operationId === body.operationId && publication?.revision === body.revision;
    const abandoned = rollback?.approvalRevision === body.revision &&
      (rollback?.operationId === body.operationId || (body.restoreOriginal === true && rollback?.supersededOperationId === body.operationId));
    if (body.operationId && (abandoned || (body.restoreOriginal !== true && (published || rolledBack || staged)))) return record;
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
  if (record.pending.action === 'stage') return completeStage(record, native, store, true);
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
  const binding = record.bindingReviews?.find(review => review.revision === record.publication.bindingRevision);
  const drifted = !current || triggerFailure(current) || nativeRevision(current) !== revision || (originalState !== undefined && originalState !== 'inactive') ||
    (record.publication.bindingRevision != null && boundNativeRevision(current) !== binding?.definitionRevision);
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
  if (record.codexCriteriaCount) child.codexCriteriaCount = record.codexCriteriaCount;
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
    return detail(child, await queueBuild(child, { operationId }, store, queueLock));
  });
}

export function createAuthor(injectedStudio, getNative = isolatedN8n) {
  const loadStudio = () => injectedStudio ?? import('../studio/service.mjs');
  const nativeFor = async (record, config = authorConfig()) => {
    const native = await getNative(config);
    if (record.instance && native.identity !== record.instance) {
      conflict('This request belongs to a different n8n publication data binding.');
    }
    return native;
  };
  const untargeted = record => !record.workflowId && !record.observedWorkflow && !record.parentId &&
    !record.instance && !record.publication && !record.rollback && !record.pending && !record.credentialStage;
  const localDraft = record => record.instance === null && record.draft && untargeted(record);
  const draftNative = async record => {
    if (localDraft(record)) return null;
    const config = authorConfig();
    const allowLocal = !config && publicationSetupIncomplete() && untargeted(record);
    try {
      return await nativeFor(record, config);
    } catch (error) {
      if (allowLocal && error.code === 'authoring_unconfigured') return null;
      throw error;
    }
  };
  const testNative = record => localDraft(record) ? null : nativeFor(record);
  const bindTarget = async (record, reviewed) => {
    revision(reviewed, record.draft?.revision);
    if (!localDraft(record)) conflict('Only a local draft without a publication target can be bound.');
    const native = await nativeFor(record);
    record.instance = native.identity;
    record.draft.revision = fingerprint({ request: record.id, instance: native.identity, localRevision: reviewed });
    record.draft.createdAt = now();
    record.test = null;
    record.status = 'drafted';
  };
  const runner = buildRunner({
    async draft({ context, record }) {
      return generate(record, await draftNative(record), context.root, await loadStudio(), record.monitorEvidence);
    },
    async test({ record, operation }) {
      return test(record, { revision: operation.draftRevision }, await testNative(record), await loadStudio());
    },
  });
  return {
    studioActivity,
    startAuthor: async ({ directory, emit }) => {
      await recoverControlEvents(directory, emit);
      const context = await authorContext(directory, emit);
      await runner.open(context.root, context, true);
      operatorViews.set(context.root, { managed: true });
      return async () => {
        try { await runner.close(context.root); } finally { operatorViews.delete(context.root); }
      };
    },
    async authorRoute(args) {
      const reply = await route(args, { runner, loadStudio, nativeFor, draftNative, testNative, bindTarget, localDraft });
      if (args.method === 'GET' && reply?.id && args.path === collection + '/' + reply.id) {
        const diagnostic = diagnostics.get(resolve(args.directory, 'author', reply.id));
        if (diagnostic) return { ...reply, diagnostic };
      }
      return reply;
    },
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

function providerGrant(provider, workflowId, native, versionId) {
  const binding = Object.hasOwn(provider.bindings, workflowId) ? provider.bindings[workflowId] : null;
  return workflowIdPattern.test(workflowId) && provider.workflows.has(workflowId) && Boolean(binding) &&
    (!native || binding.instance === native.identity) && (versionId === undefined || binding.versionId === versionId);
}

function providerWorkflow(provider, workflowId, native, versionId) {
  if (!providerGrant(provider, workflowId, native, versionId)) {
    fail(404, 'workflow_not_granted', 'Workflow version was not found in this provider’s grants.');
  }
}

async function providerRequestRoot(record, findRequest) {
  const owner = record?.provider;
  if (!owner) return null;
  const visited = new Set();
  while (record?.provider === owner && !visited.has(record.id)) {
    if (!record.parentId) return record;
    if (!uuid.test(record.parentId)) return null;
    visited.add(record.id);
    record = await findRequest(record.parentId);
  }
  return null;
}

function providerRequestGrant(provider, root) {
  return root?.provider === provider.id && (root.assignedBy !== 'operator' || Boolean(root.providerEnrollmentId)) &&
    (root.providerEnrollmentId ?? null) === (provider.enrollmentId ?? null) &&
    (!root.workflowId || (typeof root.providerSource?.versionId === 'string' &&
    providerGrant(provider, root.workflowId, { identity: root.instance }, root.providerSource.versionId)));
}

async function providerGrantRoute({ method, body, query, directory }, nativeFor) {
  if (!['GET', 'POST'].includes(method)) fail(405, 'method_not_allowed', 'Use GET or POST for provider access.');
  const fields = ['workflowId', 'instanceId', 'versionId'];
  const values = method === 'GET' ? Object.fromEntries(query) : body;
  requireProviderFields(values, method === 'GET' ? fields : [...fields, 'providerId', 'granted', 'expectedRevision', 'controls']);
  const { workflowId, instanceId, versionId, providerId, granted, expectedRevision, controls = false } = values;
  if (typeof controls !== 'boolean' || (controls && granted !== true)) {
    fail(400, 'invalid_provider_request', 'Live controls require a separate grant on the current version.');
  }
  if (typeof workflowId !== 'string' || !workflowIdPattern.test(workflowId) ||
      typeof instanceId !== 'string' || !/^n8n-[a-f0-9]{24}$/.test(instanceId) ||
      typeof versionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(versionId)) {
    fail(400, 'invalid_provider_request', 'Select an observed current workflow version.');
  }
  const attest = async () => {
    const config = authorConfig();
    if (publicationObserver(config)?.instanceId !== instanceId) {
      conflict('The selected workflow is outside the verified Studio engine.');
    }
    const native = await nativeFor({}, config);
    const target = await native.get(workflowId);
    if (target?.id !== workflowId || providerVersion(target) !== versionId) {
      conflict('The current native version changed. Refresh and review the workflow.');
    }
    const definition = controls ? approvedDefinition(target, native, publicationObserver(config)) : null;
    return { instance: native.identity, versionId, definition };
  };
  if (method === 'GET') {
    const { instance } = await attest();
    return workflowGrants(await enrolledProviders(directory), workflowId, instance, versionId);
  }
  if (typeof providerId !== 'string' || !providerIdPattern.test(providerId) ||
      typeof granted !== 'boolean' || typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
    fail(400, 'invalid_provider_request', 'Choose an enrolled provider and review current access.');
  }
  return updateWorkflowGrant(directory, { workflowId, providerId, granted, expectedRevision, controls, attest });
}

const providerVersion = target => {
  if (typeof target?.versionId !== 'string' || !target.versionId || target.isArchived) {
    fail(409, 'provider_source_unavailable', 'An unarchived workflow with a native version is required.');
  }
  return target.versionId;
};

async function providerRoute({ method, path, body, directory, query, emit, provider: currentProvider, assigned = false },
  { runner, loadStudio, nativeFor, draftNative, testNative }) {
  const provider = await currentProvider();
  const operation = /^[/]controls[/]([A-Za-z0-9_-]{1,36})$/.exec(path.slice(collection.length));
  if (operation && ['GET', 'POST'].includes(method)) {
    const workflowId = operation[1];
    providerWorkflow(provider, workflowId);
    if (!provider.bindings[workflowId].control) {
      fail(403, 'provider_controls_denied', 'Live controls require a separate operator grant for this version.');
    }
    const config = authorConfig();
    const native = await nativeFor({}, config);
    const access = async () => {
      const latest = await currentProvider();
      providerWorkflow(latest, workflowId, native, provider.bindings[workflowId].versionId);
      if (latest.id !== provider.id || latest.enrollmentId !== provider.enrollmentId ||
          !same(latest.bindings[workflowId], provider.bindings[workflowId])) {
        fail(403, 'provider_controls_denied', 'Live control access changed. Inspect current grants.');
      }
    };
    await access();
    const lookup = query.get('executionId');
    if ([...query].length && (method !== 'GET' || [...query].length !== 1 || !lookup || !/^[A-Za-z0-9_-]{1,128}$/.test(lookup))) {
      fail(400, 'provider_control_invalid', 'Inspect a single execution ID.');
    }
    return controlRoute({ directory, workflowId, native, observer: publicationObserver(config), lookup,
      binding: provider.bindings[workflowId], access, emit, body: method === 'POST' ? body : undefined });
  }
  const checkGrant = async (workflowId, native, versionId) =>
    providerWorkflow(await currentProvider(), workflowId, native, versionId);
  const context = await authorContext(directory, emit);
  const { root, store, lock } = context;
  const suffix = path.slice(collection.length);
  const reply = record => providerDetail(detail(record));
  const verifyAccess = async record => {
    const source = await providerRequestRoot(record, store.find);
    if (!providerRequestGrant(await currentProvider(), source)) {
      fail(404, 'request_not_found', 'Authoring request was not found.');
    }
    return record;
  };

  if (method === 'GET' && !suffix) {
    const view = query.get('view') ?? 'library';
    if (view === 'catalog') {
      const result = await (await loadStudio()).providerCatalog(query.get('type'), query.get('part'));
      await currentProvider();
      return result;
    }
    if (view === 'grants') {
      const config = authorConfig();
      const observer = publicationObserver(config);
      const native = observer ? await nativeFor({}, config).catch(() => null) : null;
      const capabilities = { controlsEnabled: Boolean(observer?.controls), boundEngine: Boolean(native?.identity && native.idempotencyVerified),
        mcpConfigured: Boolean(observer?.mcpToken), stopConfigured: Boolean(native?.stop) };
      const current = await currentProvider();
      const workflowIds = [...current.workflows].filter(id => providerGrant(current, id));
      const controlIds = workflowIds.filter(id => current.bindings[id].control);
      return { provider: current.id, workflowIds, controlProtocol: 'hub-controls-v1', controlIds, capabilities };
    }
    if (view === 'library') return library(store, query, currentProvider);
    fail(400, 'invalid_author_view', 'Use the provider library, grants or catalog view.');
  }

  const workflow = /^[/]workflows[/]([^/]+)$/.exec(suffix);
  if (workflow && method === 'GET') {
    const workflowId = workflow[1];
    providerWorkflow(provider, workflowId);
    const native = await nativeFor({});
    await checkGrant(workflowId, native);
    const target = await native.get(workflowId);
    if (target?.id !== workflowId) conflict('The verified engine did not return the requested workflow.');
    const versionId = providerVersion(target);
    const studio = await (await loadStudio()).studioCapabilities();
    const source = projectStudioSource(target, null, studio.nodeTypes ?? []);
    await checkGrant(workflowId, native, versionId);
    return { workflowId, versionId, active: target.active === true, source: source.currentWorkflow };
  }

  if (method === 'POST' && !suffix) {
    requireProviderFields(body, ['id', 'request', 'criteria', 'workflowId', 'nativeVersionId']);
    checkId(body.id, 'Request ID');
    const record = requestRecord(body);
    record.provider = provider.id;
    record.providerEnrollmentId = provider.enrollmentId;
    if (assigned) record.assignedBy = 'operator';
    if (record.workflowId) {
      providerWorkflow(provider, record.workflowId);
      if (typeof body.nativeVersionId !== 'string' || !body.nativeVersionId) {
        fail(400, 'invalid_provider_request', 'Inspect the granted workflow before creating a revision request.');
      }
    } else if (body.nativeVersionId !== undefined) {
      fail(400, 'invalid_provider_request', 'A native version requires a granted workflow ID.');
    }
    return lock(record.id, async () => {
      const current = await store.find(record.id);
      if (current) {
        await verifyAccess(current);
        if (assigned && current.assignedBy !== 'operator') conflict('Use a fresh request ID for this assignment.');
        if (!same([current.request, current.criteria, current.workflowId, current.providerSource?.versionId],
          [record.request, record.criteria, record.workflowId, body.nativeVersionId])) {
          fail(409, 'request_id_conflict', 'This request ID already belongs to different authoring requirements.');
        }
        return reply(current);
      }
      if (record.workflowId) {
        const native = await nativeFor(record);
        await checkGrant(record.workflowId, native);
        const target = await native.get(record.workflowId);
        if (target?.id !== record.workflowId) conflict('The verified engine did not return the requested workflow.');
        const versionId = providerVersion(target);
        revision(body.nativeVersionId, versionId);
        await checkGrant(record.workflowId, native, versionId);
        record.instance = native.identity;
        record.providerSource = { instance: native.identity, versionId, revision: nativeRevision(target) };
      }
      await verifyAccess(record);
      await store.save(record);
      return reply(await verifyAccess(record));
    });
  }

  const [, id, action] = /^[/]([^/]+)(?:[/]([^/]+))?$/.exec(suffix) ?? [];
  if (!uuid.test(id ?? '') || !((method === 'GET' && !action) ||
      (method === 'POST' && ['draft', 'test', 'monitor', 'repair'].includes(action)))) {
    fail(403, 'provider_action_forbidden', 'This operation is outside the author provider role.');
  }
  if (method === 'GET') return reply(await verifyAccess(await store.get(id)));

  // Check provider access before returning any per-request busy state.
  if (action === 'draft' || action === 'test') await verifyAccess(await store.get(id));
  await runner.open(root, context);
  return runRequest(root, id, action, async () => {
    const record = await verifyAccess(await store.get(id));
    if (record.pending || activeOperation(currentOperation(record))) conflict('Resolve the active operation first.');
    if (action === 'monitor' || action === 'repair') {
      requireProviderFields(body, action === 'monitor' ? ['revision'] : ['revision', 'id', 'request', 'criteria']);
      revision(body.revision, record.publication?.revision);
      const native = await nativeFor(record);
      if (action === 'monitor') {
        const monitored = await monitor(record, native, store);
        return reply(await verifyAccess(monitored));
      }
      checkId(body.id, 'Repair request ID');
      const child = requestRecord({ ...body, workflowId: record.publication.workflowId }, record.id);
      if (child.id === id) conflict('Use a new request ID for the repair.');
      child.provider = provider.id;
      child.providerEnrollmentId = provider.enrollmentId;
      const existingChild = async current => {
        if (current) {
          await verifyAccess(current);
          if (!same([current.parentId, current.request, current.criteria], [id, child.request, child.criteria])) {
            fail(409, 'request_id_conflict', 'This request ID already belongs to different authoring requirements.');
          }
          return reply(current);
        }
      };
      const existing = await existingChild(await store.find(child.id));
      if (existing) return existing;
      return lock(child.id, async () => {
        const raced = await existingChild(await store.find(child.id));
        if (raced) return raced;
        if (record.rollback) conflict('The publication was rolled back. Inspect the intended workflow.');
        const target = await native.get(child.workflowId);
        child.instance = native.identity;
        child.providerSource = { instance: native.identity, versionId: providerVersion(target), revision: nativeRevision(target) };
        await verifyAccess(child);
        await store.save(child);
        return reply(await verifyAccess(child));
      });
    }
    if (record.credentialStage || record.publication || record.rollback) {
      conflict('Create a separate repair or revision request for a staged or published workflow.');
    }
    return runner.diagnostic(async () => {
      await verifyAccess(record);
      const studio = await loadStudio();
      if (action === 'draft') {
        requireProviderFields(body, ['expectedRevision', 'candidate']);
        if (body.expectedRevision !== (record.draft?.revision ?? null)) {
          conflict('The requested revision is stale or missing. Refresh and review the current revision.');
        }
        if (!body.candidate || typeof body.candidate !== 'object' || Array.isArray(body.candidate)) {
          fail(400, 'invalid_provider_request', 'Submit a native workflow candidate and its fixture plan.');
        }
        await generate(record, await draftNative(record), root, studio, null, body.candidate);
      } else {
        requireProviderFields(body, ['revision']);
        revision(body.revision, record.draft?.revision);
        const native = await testNative(record);
        record.test = null;
        record.status = 'drafted';
        await store.save(record);
        await test(record, body, native, studio);
      }
      await verifyAccess(record);
      await store.save(record);
      return reply(await verifyAccess(record));
    });
  });
}

// An operator can share one brief with the already enrolled Codex author.
// This never issues a credential or changes any provider or workflow grants.
async function desktopHandoff({ method, body, directory, emit }, services) {
  const enrollment = async () => {
    const entry = (await enrolledProviders(directory)).get('provider:codex');
    if (!entry) return null;
    const { id, enrollmentId, bindings, workflows, grantsRevision } = entry;
    if (!enrollmentId) return { needsIdentity: true };
    const revision = fingerprint(['desktop-author-v1', enrollmentId, grantsRevision, [...workflows], bindings]);
    return { revision, provider: { id, enrollmentId, bindings, workflows } };
  };
  if (method === 'GET') {
    const current = await enrollment();
    if (current?.needsIdentity) return { enrolled: false, needsIdentity: true };
    return current ? { enrolled: true, revision: current.revision } : { enrolled: false };
  }
  if (method !== 'POST') fail(405, 'method_not_allowed', 'Use GET or POST for Desktop requests.');
  requireProviderFields(body, ['expectedEnrollment', 'instanceId', 'id', 'request', 'criteria', 'workflowId', 'nativeVersionId']);
  const { expectedEnrollment, instanceId, ...proposal } = body;
  const provider = async (preflight = false) => {
    const current = await enrollment();
    if (!current?.revision || current.revision !== expectedEnrollment) {
      // Only this initial rejection proves the write was never attempted.
      if (preflight === true) fail(409, 'codex_access_changed',
        'Codex access changed. Review the updated connection before saving again.');
      conflict('The Codex enrollment or its grants changed. Check the author connection again.');
    }
    return current.provider;
  };
  await provider(true);
  if (proposal.workflowId ? !instanceId || publicationObserver(authorConfig())?.instanceId !== instanceId :
      instanceId !== undefined) {
    conflict('Open the current workflow on the verified Studio engine to share a revision.');
  }
  // Reuse the provider create path so source version, request replay and
  // enrollment checks are identical to those of the scoped author client.
  const saved = await providerRoute({ method, path: collection, body: proposal, directory, emit,
    provider, assigned: true }, services);
  return { id: saved.id, provider: 'codex', assignedBy: 'operator' };
}

async function route({ method, path, body, directory, query = new URLSearchParams(), emit, role, provider },
  { runner, loadStudio, nativeFor, draftNative, testNative, bindTarget, localDraft }) {
  if (path !== collection && !path.startsWith(`${collection}/`)) return undefined;
  if (provider && role?.startsWith('provider:')) {
    return providerRoute({ method, path, body, directory, query, emit, provider },
      { runner, loadStudio, nativeFor, draftNative, testNative });
  }
  if (role && role !== 'ui') fail(403, 'authoring_forbidden', 'Authoring requires a private Hub session.');
  if (path === `${collection}/codex-handoff`) {
    if (role !== 'ui') fail(403, 'authoring_forbidden', 'Only the operator can share briefs with Codex.');
    return desktopHandoff({ method, body, directory, emit }, { runner, loadStudio, nativeFor, draftNative, testNative });
  }
  if (path === `${collection}/provider-grants`) {
    if (role !== 'ui') fail(403, 'authoring_forbidden', 'Provider access requires the operator UI role.');
    return providerGrantRoute({ method, body, query, directory }, nativeFor);
  }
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
  if (method === 'GET' && id && query.get('view') === 'brief') {
    const saved = await store.get(id);
    return { request: saved.request, criteria: saved.criteria };
  }
  if (view && !['library', 'capabilities'].includes(view)) fail(400, 'invalid_author_view', 'Unknown authoring view.');
  await runner.open(root, context, view !== 'library' && view !== 'capabilities');
  if (view === 'library') return library(store, query);
  const config = authorConfig();
  if (method === 'GET') {
    if (id) {
      const record = await store.get(id);
      const result = await detailWithPublicationLink(record, config, nativeFor);
      if (record.assignedBy !== 'operator' || record.provider !== 'codex') return result;
      const current = (await enrolledProviders(directory)).get('provider:codex');
      return { ...result, assignmentActive: Boolean(current && providerRequestGrant(current, record)) };
    }
    const capabilities = { configured: false, studioReady: false, localDraftReady: false, publicationReady: false,
      cutoverReady: false, credentialBindingReady: false, isolated: true, publicationTarget: config?.target ?? null };
    try {
      if (!config) fail(503, 'authoring_unconfigured', 'Configure the dedicated loopback n8n publication engine and a separate Author key.');
      const native = await nativeFor({}, config);
      capabilities.publicationReady = true;
      capabilities.cutoverReady = native.cutoverReady === true;
      capabilities.credentialBindingReady = native.credentialBindingReady === true;
      const observer = publicationObserver(config);
      capabilities.controlAccess = observer?.controls ? (native.stop ? 'enabled' : 'without-stop') : 'disabled';
      if (Number.isInteger(native.additionalScopeCount)) {
        // Only an enabled, usable Stop permission is part of the requested setup.
        capabilities.additionalScopeCount = Math.max(0, native.additionalScopeCount - Number(capabilities.controlAccess === 'enabled'));
      }
    } catch (error) {
      capabilities.publicationReason = error.status ? error.message : 'Could not verify the publication engine.';
    }
    try {
      const { configured: studioReady, reason: studioReason, engineVersion } = await (await loadStudio()).studioCapabilities();
      Object.assign(capabilities, { studioReady, studioReason, engineVersion });
    } catch {
      capabilities.studioReason = 'Could not verify the isolated Studio runtime.';
    }
    capabilities.configured = capabilities.studioReady && capabilities.publicationReady;
    capabilities.localDraftReady = capabilities.studioReady && publicationSetupIncomplete();
    capabilities.reason = capabilities.studioReason ?? capabilities.publicationReason;
    return view === 'capabilities' ? { capabilities } :
      { requests: (await store.list()).map(record => detail(record)), capabilities };
  }
  if (!id) {
    const proposed = requestRecord(body, null, true);
    const result = await lock(proposed.id, async () => {
      const current = await store.find(proposed.id);
      if (current?.provider) conflict('This request belongs to an author client. Open its existing request to continue.');
      if (current && (current.parentId !== null || !same(
        [current.request, current.codexCriteriaCount ? [] : current.criteria, current.workflowId, current.observedWorkflow ?? null],
        [proposed.request, proposed.criteria, proposed.workflowId, proposed.observedWorkflow ?? null],
      ))) {
        fail(409, 'request_id_conflict', 'This request ID already belongs to different authoring requirements.');
      }
      const record = current ?? proposed;
      if (body.build !== undefined) return detail(record, await queueBuild(record, body.build, store, queueLock));
      if (!current) await store.save(record);
      return detail(record);
    });
    if (body.build !== undefined) runner.kick();
    return result;
  }
  if (action === 'build') {
    const result = await lock(id, async () => {
      const record = await store.get(id);
      if (record.provider && !body?.bindRevision) conflict('The provider submits revisions for this request.');
      return detail(record, await queueBuild(record, body, store, queueLock, bindTarget));
    });
    runner.kick();
    return result;
  }
  return runRequest(root, id, action, async () => {
    const record = await store.get(id);
    if (action === 'cancel') return detail(record, await cancelBuild(record, body, store));
    if (action === 'draft' && record.provider) conflict('The provider submits revisions for this request.');
    if (activeOperation(currentOperation(record))) {
      conflict('Build and test is still active for this request.');
    }
     const pendingRetest = action === 'test' && canRetestPendingPublication(record);
     if (record.credentialStage && (action === 'draft' ||
         (action === 'test' && record.test?.passed && record.test.revision === record.draft?.revision &&
           !pendingRetest && !evidenceRetest(record) && !hasInvocationSensitiveChecks(record.draft)))) {
       conflict('This staged workflow belongs to the tested draft. Create a fresh request to change the definition.');
     }
     if (record.pending && action !== 'reconcile' && !pendingRetest) {
       conflict('A prior n8n operation requires verification in the publication engine.');
     }
     if (action === 'repair') {
       const result = await repair(record, body, nativeFor, store, lock, queueLock);
       runner.kick();
       return result;
     }
     if (localDraft(record) && !['draft', 'test'].includes(action)) {
       fail(409, 'publication_binding_required', 'Bind this local draft to the publication engine and rerun its isolated tests first.');
     }
     const native = await (action === 'draft' ? draftNative(record) : action === 'test' ? testNative(record) : nativeFor(record));
      if (['stage', 'verify-bindings', 'publish', 'rollback', 'reconcile'].includes(action)) {
        const mutate = { stage, 'verify-bindings': reviewBindings, publish, rollback, reconcile }[action];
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
