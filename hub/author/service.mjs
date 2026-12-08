import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { authorConfig, isolatedN8n } from './n8n.mjs';
import { canonical, fail, fingerprint, nativeRevision, workflowBody } from './support.mjs';

const collection = '/api/author';
const actions = new Set(['draft', 'test', 'publish', 'rollback', 'monitor', 'repair']);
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
    async list() {
      const names = await readdir(directory);
      const requests = await Promise.all(names.filter(name => name.endsWith('.json') && uuid.test(name.slice(0, -5)))
        .map(name => get(name.slice(0, -5))));
      return requests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async save(record) {
      record.updatedAt = now();
      const temporary = join(directory, `${record.id}.${randomUUID()}.tmp`);
      await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
      await rename(temporary, path(record.id));
      const status = { requested: 'created', drafted: 'draft', tested: 'tested', test_failed: 'failed',
        published: 'published', rolled_back: 'restored' }[record.status];
      const key = [record.id, record.status, record.draft?.revision, record.test?.testedAt,
        record.publication?.revision, record.rollback?.revision, record.monitor?.checkedAt].join(':');
      if (status && !record.pending) emit?.({ key, status });
    },
  };
}

function detail(record) {
  const { instance, base, pending, ...result } = record;
  if (pending) {
    result.status = 'recovery_required';
    result.recovery = {
      action: pending.action,
      operationId: pending.operationId,
      workflowId: pending.workflowId ?? null,
      workflowName: pending.workflowName,
      nativeVersionId: pending.nativeVersionId ?? null,
      message: 'A native authoring write is pending or could not be verified. Inspect the n8n publication engine before making further changes.',
    };
  }
  return result;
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
    id: randomUUID(), request, criteria, workflowId, parentId, status: 'requested',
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

async function generate(record, native, directory, store, studio, evidence) {
  if (record.publication) conflict('Create a repair request to revise a published workflow.');
  const target = record.workflowId ? await native.get(record.workflowId) : null;
  if (target?.isArchived) fail(422, 'archived_workflow', 'An archived workflow cannot be the basis of a new publication.');
  const previous = target ? workflowBody(target) : null;
  const proposal = await studio.createStudioDraft({
    directory, request: record.request, criteria: record.criteria,
    currentWorkflow: previous, monitorEvidence: evidence ?? null,
  });
  const baseRevision = target ? nativeRevision(target) : null;
  if (target) proposal.workflow.name = `${proposal.workflow.name.slice(0, 104)} [Hub ${record.id.slice(0, 8)}]`;
  record.instance = native.identity;
  record.base = target ? { revision: baseRevision } : null;
  const publicationMode = target ? 'sibling' : 'new';
  const baselineActive = target?.active === true;
  record.draft = {
    ...proposal, publicationMode, baselineActive,
    revision: fingerprint({ request: record.id, instance: native.identity, baseRevision, proposal, publicationMode, baselineActive }),
    createdAt: now(),
  };
  record.diff = workflowDiff(previous, proposal.workflow);
  record.status = 'drafted';
  record.test = null;
  await store.save(record);
  return record;
}

async function test(record, body, publication, store, studio) {
  if (record.publication) conflict('Create a new request to test a change to a published workflow.');
  revision(body?.revision, record.draft?.revision);
  record.test = null;
  record.status = 'drafted';
  await store.save(record);
  const evidence = await studio.testStudioDraft(record.draft);
  if (evidence.passed && !separateEvidence(evidence, publication.instance)) {
    conflict('The test did not attest to an n8n instance separate from publication.');
  }
  record.test = {
    ...evidence, revision: record.draft.revision, testedAt: now(),
  };
  record.status = evidence.passed ? 'tested' : 'test_failed';
  await store.save(record);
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
  if (!record.test?.passed || record.test.revision !== record.draft.revision) {
    conflict('Run a passing isolated test of the reviewed draft before publishing.');
  }
  if (!separateEvidence(record.test, native.instance)) {
    conflict('Publication requires evidence from a different isolated n8n instance.');
  }
  const targetId = record.workflowId;
  const strategy = record.draft.baselineActive ? 'dual-run-sibling' : record.draft.publicationMode;
  if (targetId && body.strategy !== strategy) {
    if (record.draft.baselineActive) {
      fail(400, 'dual_run_approval_required', 'Explicitly approve dual-run sibling publication. Both the original and the sibling will be active.');
    }
    fail(400, 'sibling_approval_required', 'Approve the versioned sibling strategy explicitly. The original workflow will remain inactive.');
  }
  const definition = record.draft.workflow;
  const before = targetId ? await native.getOrNull(targetId) : null;
  if (targetId && (!before || nativeRevision(before) !== record.base?.revision)) {
    conflict('The n8n workflow changed after drafting. Generate a new draft against the current version.');
  }
  const operationId = randomUUID();
  record.pending = { action: 'publish', operationId, workflowId: null, workflowName: definition.name };
  await store.save(record);
  let staged;
  try {
    if (targetId) {
      const latest = await native.getOrNull(targetId);
      if (!latest || nativeRevision(latest) !== record.base.revision) {
        record.pending = null;
        await store.save(record);
        conflict('The n8n workflow changed before publication.');
      }
    }
    const saved = await native.create(definition);
    record.pending.workflowId = saved.id;
    await store.save(record);
    staged = await native.assertDefinition(saved.id, definition);
    if (staged.versionId !== saved.versionId || staged.active || staged.activeVersionId) {
      conflict('The new workflow changed while its draft was saved.');
    }
    record.pending.nativeVersionId = staged.versionId;
    await store.save(record);
    if (targetId) {
      const latest = await native.getOrNull(targetId);
      if (!latest || nativeRevision(latest) !== record.base.revision) {
        const current = await native.getOrNull(staged.id);
        if (current && nativeRevision(current) === nativeRevision(staged)) {
          await native.remove(staged.id);
          record.pending = null;
          await store.save(record);
        }
        conflict('The original n8n workflow changed before sibling publication.');
      }
    }
    await native.publish(staged.id, staged.versionId);
    const published = await native.assertDefinition(staged.id, definition);
    if (!published.active || published.activeVersionId !== staged.versionId) {
      conflict('n8n did not report the reviewed version as published.');
    }
    record.publication = {
      revision: nativeRevision(published), workflowId: published.id, nativeVersionId: published.activeVersionId,
      draftRevision: record.draft.revision, publishedAt: now(),
      strategy, previousWorkflowId: targetId, operationId,
    };
    record.pending = null;
    record.status = 'published';
    await store.save(record);
    return record;
  } catch (error) {
    // On failure only compensate a draft still matching our own staged write.
    if (record.pending && staged && ['native_operation_failed', 'native_write_conflict'].includes(error.code)) {
      const current = await native.getOrNull(staged.id);
      if (current && nativeRevision(current) === nativeRevision(staged)) {
        await native.remove(staged.id);
        record.pending = null;
        await store.save(record);
      }
    }
    throw error;
  }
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
  const operationId = randomUUID();
  record.pending = { action: 'rollback', operationId, workflowId, workflowName: current.name, nativeVersionId: current.versionId };
  await store.save(record);
  const latest = await native.getOrNull(workflowId);
  if (!latest || nativeRevision(latest) !== publishedRevision) {
    record.pending = null;
    await store.save(record);
    conflict('The n8n workflow changed before rollback.');
  }
  await native.unpublish(workflowId);
  const restored = await native.assertDefinition(workflowId, record.draft.workflow);
  if (restored.active || restored.activeVersionId || restored.versionId !== current.versionId) {
    conflict('n8n did not report the expected unpublication state after rollback.');
  }
  record.rollback = { revision: nativeRevision(restored), workflowId, rolledBackAt: now(), operationId };
  record.status = 'rolled_back';
  record.pending = null;
  await store.save(record);
  return record;
}

const failedExecution = execution => ['error', 'crashed', 'canceled'].includes(execution.status);

async function monitor(record, native, store) {
  if (!record.publication || record.rollback) conflict('Monitor is available for a current publication.');
  const { workflowId, revision } = record.publication;
  const current = await native.getOrNull(workflowId);
  const executions = current ? (await native.executions(workflowId))
    .filter(run => run.startedAt && Date.parse(run.startedAt) >= Date.parse(record.publication.publishedAt) - 1000) : [];
  const drifted = !current || nativeRevision(current) !== revision;
  const lastFinished = executions.find(run => failedExecution(run) || run.status === 'success');
  const health = drifted ? 'drifted' : !lastFinished ? 'no_executions' :
    failedExecution(lastFinished) ? 'failing' : 'healthy';
  record.monitor = { checkedAt: now(), health, drifted, executions };
  await store.save(record);
  return record;
}

async function repair(record, body, native, directory, store, studio) {
  await monitor(record, native, store);
  const request = body?.request === undefined
    ? `Repair this isolated workflow while preserving the original requirements: ${record.request}`.slice(0, 4_000)
    : body.request;
  if (body?.criteria !== undefined && !Array.isArray(body.criteria)) {
    fail(400, 'invalid_request', 'Additional repair criteria must be a list.');
  }
  const criteria = [...record.criteria, ...(body?.criteria ?? [])];
  const child = requestRecord({ request, criteria, workflowId: record.publication.workflowId }, record.id);
  const evidence = { ...record.monitor };
  const failure = evidence.executions.find(failedExecution);
  if (failure) {
    const execution = await native.execution(failure.id);
    const result = execution.data?.resultData;
    evidence.failure = {
      executionId: failure.id, node: result?.lastNodeExecuted ?? null,
      message: String(result?.error?.message ?? '').slice(0, 500),
    };
  }
  await store.save(child);
  return generate(child, native, directory, store, studio, evidence);
}

export function createAuthorRoute(injectedStudio) {
  return args => route(args, injectedStudio);
}

export const authorRoute = createAuthorRoute();

async function route({ method, path, body, directory, emit, role }, injectedStudio) {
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
  const root = resolve(directory, 'author');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const store = persistence(root, emit);
  const config = authorConfig();
  const loadStudio = () => injectedStudio ?? import('../studio/service.mjs');
  if (method === 'GET') {
    if (id) return detail(await store.get(id));
    const studio = await (await loadStudio()).studioCapabilities();
    return {
      requests: (await store.list()).map(detail),
      capabilities: {
        ...studio, configured: !!config && studio.configured, isolated: true,
        publicationTarget: config?.target ?? null,
        ...(config ? {} : { reason: 'Configure the dedicated loopback n8n publication engine.' }),
      },
    };
  }
  return serial(root, async () => {
    if (!id) {
      const record = requestRecord(body);
      await store.save(record);
      return detail(record);
    }
    const record = await store.get(id);
    if (record.pending) conflict('A prior n8n operation requires verification in the publication engine.');
    const native = await isolatedN8n(config);
    if (record.instance && native.identity !== record.instance) {
      conflict('This request belongs to a different n8n publication data binding.');
    }
    if (action === 'publish') return detail(await publish(record, body, native, store));
    if (action === 'rollback') return detail(await rollback(record, body, native, store));
    if (action === 'monitor') return detail(await monitor(record, native, store));
    const studio = await loadStudio();
    if (action === 'draft') return detail(await generate(record, native, root, store, studio));
    if (action === 'test') return detail(await test(record, body, native, store, studio));
    return detail(await repair(record, body, native, root, store, studio));
  });
}
