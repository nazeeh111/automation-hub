import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { authorConfig } from '../hub/author/n8n.mjs';
import { createAuthor, createAuthorRoute } from '../hub/author/service.mjs';
import { nativeRevision } from '../hub/author/support.mjs';

test('publication configuration accepts only a dedicated loopback n8n container', () => {
  const env = {
    HUB_AUTHOR_N8N_URL: 'http://127.0.0.1:15679',
    HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-author-fixture',
    HUB_AUTHOR_N8N_API_KEY: 'synthetic',
  };
  assert.equal(authorConfig(env).origin, 'http://127.0.0.1:15679');
  for (const url of [
    'https://n8n.example.com', 'http://127.0.0.1:15679/api/v1', 'http://localhost:15679',
    'http://username:password@127.0.0.1:15679', 'http://127.0.0.1:15679/?redirect=elsewhere',
  ]) {
    assert.equal(authorConfig({ ...env, HUB_AUTHOR_N8N_URL: url }), null);
  }
  assert.equal(authorConfig({ ...env, HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-n8n-fixture' }), null);
  assert.equal(authorConfig({ ...env, HUB_N8N_API_KEY: env.HUB_AUTHOR_N8N_API_KEY }), null);
  assert.equal(authorConfig({ ...env, HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-engine-local-n8n-1' }).target, 'production');
});

test('private authoring persists requests independently of the native runtimes', async t => {
  const root = resolve('.data', 'author-fixture');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'test-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const studio = { studioCapabilities: () => ({ configured: false, isolated: true, nodeTypes: [] }) };
  const route = createAuthorRoute(studio);
  const events = [];
  const call = (method, path, body, role = 'ui') =>
    route({ method, path, body, role, directory, query: new URLSearchParams(), emit: event => events.push(event) });
  assert.equal(await call('GET', '/api/other'), undefined);
  await assert.rejects(call('GET', '/api/author', undefined, 'reporter'), { status: 403 });
  await assert.rejects(call('POST', '/api/author', { request: 'Emit an item.', criteria: [] }), { status: 400 });
  const created = await call('POST', '/api/author', {
    request: 'Emit an item.', criteria: ['The item is emitted.'],
  });
  assert.equal(created.status, 'requested');
  assert.equal(created.draft, null);
  assert.equal((await call('GET', '/api/author')).capabilities.configured, false);
  assert.deepEqual((await call('GET', '/api/author')).requests, [created]);
  assert.equal((await stat(join(directory, 'author', `${created.id}.json`))).mode & 0o777, 0o600);
  assert.deepEqual(events.map(event => event.status), ['created']);
});

const request = { request: 'Emit a heartbeat.', criteria: ['The heartbeat is emitted.'] };
const publicationInstance = 'a'.repeat(64);
const caseInstance = 'b'.repeat(64);
const isolatedEvidence = {
  passed: true, instanceId: caseInstance, executionId: 'isolated:1', cases: [{ instanceId: caseInstance }],
};
const makeDraft = () => ({ summary: 'Emit a heartbeat', workflow: { name: 'Heartbeat', nodes: [], connections: {}, settings: {} } });
const deferred = () => Promise.withResolvers();

async function setup(t) {
  const root = resolve('.data', 'author-fixture');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'build-test-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const open = (studio, native = {}) => {
    const { authorRoute, startAuthor } = createAuthor(studio,
      async () => ({ instance: publicationInstance, identity: 'publication', ...native }));
    const call = (method, path = '', body, search) => authorRoute({
      method, path: `/api/author${path}`, body, directory, query: new URLSearchParams(search), role: 'ui',
    });
    return { call, start: () => startAuthor({ directory }) };
  };
  return { directory, connect: studio => open(studio).call, open };
}

async function until(probe, accept) {
  for (let i = 0; i < 200; i++) {
    const value = await probe();
    if (accept(value)) return value;
    await delay(10);
  }
  assert.fail('Timed out waiting for the authoring receipt.');
}

test('a detached build deduplicates both IDs and parks the exact draft and evidence for review', async t => {
  const { connect } = await setup(t);
  const drafting = deferred();
  const testing = deferred();
  let drafts = 0;
  let tests = 0;
  const call = connect({
    async createStudioDraft() { drafts++; await drafting.promise; return makeDraft(); },
    async testStudioDraft(draft) {
      tests++;
      await testing.promise;
      assert(draft.revision);
      return isolatedEvidence;
    },
  });
  const id = randomUUID();
  const operationId = randomUUID();
  const input = { ...request, id, build: { operationId } };
  const accepted = await call('POST', '', input);
  assert.equal(accepted.operation.state, 'queued');
  await until(() => call('GET', `/${id}`), record => record.operation.state === 'running');
  assert.equal((await call('POST', '', input)).operation.id, operationId);
  await assert.rejects(call('POST', '', { ...input, criteria: ['Different.'] }), { code: 'request_id_conflict' });
  await assert.rejects(call('POST', `/${id}/build`, { operationId: randomUUID() }), { code: 'build_unavailable' });
  await assert.rejects(call('POST', `/${id}/publish`, { approved: true, revision: 'stale' }), { status: 409 });
  drafting.resolve();
  const committed = await until(() => call('GET', `/${id}`), record => record.operation.phase === 'test');
  assert(committed.draft.revision);
  assert.equal(committed.operation.draftRevision, committed.draft.revision);
  assert.equal(committed.test, null);
  testing.resolve();
  const review = await until(() => call('GET', `/${id}`), record => record.operation.state === 'succeeded');
  assert.equal(review.operation.executionId, review.test.executionId);
  assert.equal(review.draft.revision, review.test.revision);
  assert.equal(review.publication, null);
  assert.equal((await call('POST', `/${id}/build`, { operationId })).operation.state, 'succeeded');
  assert.deepEqual([drafts, tests], [1, 1]);
});

test('repair deduplicates queued work and drafts from execution metadata', async t => {
  const { directory, open } = await setup(t);
  const workflow = { ...makeDraft().workflow, id: 'published', active: true,
    versionId: 'native-version', activeVersionId: 'native-version' };
  let executionReads = 0;
  let repairContext;
  const { call } = open({
    createStudioDraft(context) { repairContext = context; return makeDraft(); },
    testStudioDraft() { return isolatedEvidence; },
  }, {
    get: async () => workflow,
    getOrNull: async () => workflow,
    executions: async () => [{ id: '1', status: 'error', startedAt: new Date().toISOString() }],
    execution: async () => {
      executionReads++;
      return { data: { resultData: { lastNodeExecuted: 'Emit heartbeat', error: { message: 'private payload' } } } };
    },
  });

  const parent = await call('POST', '', request);
  parent.status = 'published';
  parent.instance = 'publication';
  parent.publication = { workflowId: workflow.id, revision: nativeRevision(workflow),
    publishedAt: new Date().toISOString() };
  await writeFile(join(directory, 'author', `${parent.id}.json`), JSON.stringify(parent));

  const input = { id: randomUUID(), build: { operationId: randomUUID() }, criteria: ['Preserve the original workflow.'] };
  const action = body => call('POST', `/${parent.id}/repair`, body);
  const queued = await action(input);
  assert.equal(queued.parentId, parent.id);
  assert.equal(queued.operation.state, 'queued');
  assert.equal((await action(input)).operation.id, input.build.operationId);
  await assert.rejects(action({ ...input, request: 'Different repair' }), { status: 409 });
  const repaired = await until(() => call('GET', `/${queued.id}`), record => record.operation.state === 'succeeded');
  assert.equal(repaired.draft.baselineActive, true);
  assert.deepEqual(repaired.criteria, [...request.criteria, ...input.criteria]);
  assert.deepEqual(repairContext.monitorEvidence.failure, { executionId: '1', node: 'Emit heartbeat' });
  assert.equal(executionReads, 1);
});

test('cutover recovery can abandon the replacement and restore exactly the original after restart', async t => {
  const { open } = await setup(t);
  const target = {
    ...makeDraft().workflow, id: 'original', active: true,
    versionId: 'original-version', activeVersionId: 'original-version',
  };
  const studio = { createStudioDraft: makeDraft, testStudioDraft: () => isolatedEvidence };
  const workflows = new Map([[target.id, structuredClone(target)]]);
  const get = async id => structuredClone(workflows.get(id));
  const mutations = [];
  const native = {
    get, getOrNull: get, assertDefinition: get, cutoverReady: true, idempotencyVerified: true, credentialFingerprint: 'fixture',
    async create(workflow) {
      const replacement = { ...workflow, id: 'replacement', versionId: 'replacement-version', active: false, activeVersionId: null };
      workflows.set(replacement.id, replacement);
      return get(replacement.id);
    },
    async unpublish(id, key) {
      if (mutations.some(mutation => mutation.key === key)) return get(id);
      mutations.push({ id, key });
      Object.assign(workflows.get(id), { active: false, activeVersionId: null });
      throw Object.assign(new Error('Lost unpublish response.'), { status: 503 });
    },
    async publish(id, version, key) {
      mutations.push({ id, version, key });
      Object.assign(workflows.get(id), { active: true, activeVersionId: version });
      throw Object.assign(new Error('Lost restore response.'), { status: 503 });
    },
  };
  const first = open(studio, native);
  const command = (call, id, verb, body) => call('POST', `/${id}/${verb}`, body);
  const { id } = await first.call('POST', '', { ...request, workflowId: target.id });
  const drafted = await command(first.call, id, 'draft');
  assert.equal(drafted.draft.cutover.versionId, target.versionId);
  const { revision } = drafted.draft;
  await command(first.call, id, 'test', { revision });
  native.cutoverReady = false;
  await assert.rejects(command(first.call, id, 'publish', { revision, approved: true, strategy: 'cutover' }),
    { status: 409, code: 'cutover_engine_required' });
  assert.equal(workflows.size, 1);
  native.cutoverReady = true;
  await assert.rejects(command(first.call, id, 'publish', { revision, approved: true, strategy: 'cutover' }), { status: 503 });
  assert.equal((await get(target.id)).active, false);
  assert.equal((await get('replacement')).active, false);

  const { call } = open(studio, native);
  const { recovery } = await call('GET', `/${id}`);
  const restore = { operationId: recovery.operationId, revision, approved: true, restoreOriginal: true };
  assert.equal(recovery.canRestoreOriginal, true);
  await assert.rejects(command(call, id, 'reconcile', { ...restore, revision: 'different' }), { status: 409 });
  workflows.get(target.id).settings = { timezone: 'Etc/UTC' };
  // A mismatched definition cannot be touched even with explicit recovery approval.
  await assert.rejects(command(call, id, 'reconcile', restore), { status: 409 });
  assert.equal(mutations.length, 1);
  workflows.get(target.id).settings = {};
  await assert.rejects(command(call, id, 'reconcile', restore), { status: 503 });
  const pending = (await call('GET', `/${id}`)).recovery;
  const resume = { operationId: pending.operationId, revision, approved: true };
  assert.equal(pending.phase, 'restore-original');
  const recovered = await command(call, id, 'reconcile', restore);
  assert.equal(recovered.status, 'rolled_back');
  assert.equal(recovered.publication, null);
  assert.equal(recovered.rollback.restoredVersionId, target.versionId);
  assert.equal((await get(target.id)).activeVersionId, target.versionId);
  assert.equal((await get('replacement')).active, false);
  assert.deepEqual(mutations.map(item => item.key.split(':').at(-1)), ['pause-original', 'restore-original']);
  assert.deepEqual((await command(call, id, 'reconcile', restore)).rollback, recovered.rollback);
  assert.deepEqual((await command(call, id, 'reconcile', resume)).rollback, recovered.rollback);
});

test('cutover withholds reverse while native publish is processing and monitors both original and replacement', async t => {
  const { open } = await setup(t);
  const target = {
    ...makeDraft().workflow, id: 'original', active: true,
    versionId: 'original-version', activeVersionId: 'original-version',
  };
  const studio = { createStudioDraft: makeDraft, testStudioDraft: () => isolatedEvidence };
  const workflows = new Map([[target.id, structuredClone(target)]]);
  const get = async id => structuredClone(workflows.get(id));
  const updateActivity = (id, version) => {
    Object.assign(workflows.get(id), { active: version !== null, activeVersionId: version });
    assert(!(workflows.get(target.id).active && workflows.get('replacement').active));
  };
  const release = deferred();
  let nativeCompletion, acknowledged = false;
  const writes = [];
  const native = {
    get, getOrNull: get, assertDefinition: get, cutoverReady: true, idempotencyVerified: true, credentialFingerprint: 'fixture',
    executions: async () => [{ id: '1', status: 'success', startedAt: new Date().toISOString() }],
    async create(workflow) {
      workflows.set('replacement', { ...workflow, id: 'replacement', versionId: 'replacement-version', active: false, activeVersionId: null });
      return get('replacement');
    },
    async unpublish(id, key) {
      const repeated = writes.some(write => write.key === key);
      writes.push({ id, key });
      if (repeated) return;
      updateActivity(id, null);
      if (id === target.id) throw Object.assign(new Error('Lost pause acknowledgement.'), { status: 503 });
    },
    async publish(id, version, key) {
      writes.push({ id, key });
      if (id === target.id) {
        updateActivity(id, version);
        return;
      }
      if (!nativeCompletion) {
        nativeCompletion = release.promise.then(() => { updateActivity(id, version); acknowledged = true; });
        throw Object.assign(new Error('Connection timed out before native publication finished.'), { status: 503 });
      }
      if (!acknowledged) throw Object.assign(new Error('Idempotency key is still processing.'), { status: 409 });
    },
  };
  const { call } = open(studio, native);
  const { id } = await call('POST', '', { ...request, workflowId: target.id });
  const command = (verb, body) => call('POST', `/${id}/${verb}`, body);
  const { draft } = await command('draft');
  await command('test', { revision: draft.revision });
  await assert.rejects(command('publish', { revision: draft.revision, approved: true, strategy: 'cutover' }), { status: 503 });
  const paused = (await call('GET', `/${id}`)).recovery;
  assert.equal(paused.phase, 'pause-original');
  await assert.rejects(command('reconcile', {
    operationId: paused.operationId, revision: paused.revision, approved: true,
  }), { status: 503 });
  assert.deepEqual(writes.filter(write => write.id === target.id).map(write => write.key),
    Array(2).fill(`${paused.operationId}:pause-original`));
  const { recovery } = await call('GET', `/${id}`);
  const resume = { operationId: recovery.operationId, revision: recovery.revision, approved: true };
  const restore = { ...resume, restoreOriginal: true };
  assert.equal(recovery.canRestoreOriginal, false);
  assert.equal((await get(target.id)).active, false);
  assert.equal((await get('replacement')).active, false);
  await assert.rejects(command('reconcile', restore), { code: 'cutover_publish_unsettled' });
  await assert.rejects(command('reconcile', resume), { status: 409 });
  assert.equal((await call('GET', `/${id}`)).recovery.operationId, recovery.operationId);
  release.resolve();
  await nativeCompletion;
  await assert.rejects(command('reconcile', restore), { code: 'cutover_publish_unsettled' });
  const published = await command('reconcile', resume);
  assert.equal(published.status, 'published');
  assert.deepEqual(writes.filter(write => write.id === 'replacement').map(write => write.key),
    Array(3).fill(`${recovery.operationId}:publish`));

  const monitor = async (health, originalState) => {
    const checked = (await command('monitor')).monitor;
    assert.equal(checked.health, health);
    assert.equal(checked.originalState, originalState);
  };
  const original = workflows.get(target.id);
  await monitor('healthy', 'inactive');
  Object.assign(original, { active: true, activeVersionId: target.versionId });
  await monitor('drifted', 'active');
  Object.assign(original, { active: false, activeVersionId: null, name: 'Outside edit' });
  await monitor('drifted', 'changed');
  const rollback = { revision: published.publication.revision, approved: true };
  await assert.rejects(command('rollback', rollback), { status: 409 });
  original.name = target.name;
  await monitor('healthy', 'inactive');
  assert.equal((await command('rollback', rollback)).rollback.restoredVersionId, target.versionId);
  assert.equal((await get('replacement')).active, false);
});

test('build capacity, exact cancellation and Codex quota are visible in durable receipts', async t => {
  const { connect } = await setup(t);
  // Hold both model calls while the rest of the queue remains cancelable.
  const release = deferred();
  let drafted = 0;
  const call = connect({
    async createStudioDraft() {
      drafted++;
      await release.promise;
      throw Object.assign(new Error('The configured Codex login has reached its usage limit.'), {
        status: 503, code: 'codex_quota',
      });
    },
  });
  const create = () => call('POST', '', { ...request, id: randomUUID(), build: { operationId: randomUUID() } });
  const queued = await Promise.all(Array.from({ length: 8 }, create));
  await until(() => drafted, count => count === 2);
  await assert.rejects(create(), { status: 429, code: 'author_build_capacity' });
  const records = await Promise.all(queued.map(({ id }) => call('GET', `/${id}`)));
  const running = records.filter(item => item.operation.state === 'running');
  const waiting = records.filter(item => item.operation.state === 'queued');
  assert.equal(running.length, 2);
  assert.equal(waiting.length, 6);
  const cancel = ({ id, operation }) => call('POST', `/${id}/cancel`, { operationId: operation.id });
  assert.equal((await cancel(running[0])).operation.state, 'canceling');
  for (const record of waiting) assert.equal((await cancel(record)).operation.state, 'canceled');
  assert.equal((await cancel(waiting[0])).operation.state, 'canceled');
  release.resolve();
  const canceled = await until(() => call('GET', `/${running[0].id}`), record => record.operation.state === 'canceled');
  const failed = await until(() => call('GET', `/${running[1].id}`), record => record.operation.state === 'failed');
  assert.equal(canceled.draft, null);
  assert.equal(failed.operation.error.code, 'codex_quota');
  assert.equal(drafted, 2);
});

test('restart dispatches queued builds, holds interrupted tests and paginates library offline', async t => {
  const { connect, directory, open } = await setup(t);
  const save = connect({});
  const records = await Promise.all([1, 2, 3].map(() => save('POST', '', { ...request, id: randomUUID() })));
  const archived = records[0];
  const originalId = randomUUID();
  const queuedId = randomUUID();
  const sameTime = '2026-12-08T00:00:00.000Z';
  for (const [index, record] of records.entries()) {
    record.createdAt = sameTime;
    if (index === 0) {
      record.instance = 'publication';
      record.draft = { ...makeDraft(), revision: 'saved-revision' };
      record.operations = [{ id: originalId, state: 'running', phase: 'test', retryOf: null, draftRevision: 'saved-revision' }];
    }
    if (index === 1) record.operations = [{ id: queuedId, state: 'queued', phase: 'draft', retryOf: null, createdAt: sameTime }];
    const path = join(directory, 'author', `${record.id}.json`);
    await writeFile(path, JSON.stringify(record), { mode: 0o600 });
  }
  let drafts = 0;
  let capabilities = 0;
  const { call, start } = open({
    studioCapabilities() { capabilities++; return { configured: true }; },
    createStudioDraft() { drafts++; return makeDraft(); },
    testStudioDraft() { return isolatedEvidence; },
  });
  const query = { view: 'library', limit: '1', q: 'HEARTBEAT' };
  const actual = [];
  let cursor;
  do {
    const result = await call('GET', '', undefined, { ...query, ...(cursor ? { cursor } : {}) });
    assert.equal(result.requests.length, 1);
    assert(!Object.hasOwn(result.requests[0], 'draft'));
    assert(!Object.hasOwn(result.requests[0], 'test'));
    actual.push(result.requests[0]);
    cursor = result.nextCursor;
  } while (cursor);
  assert.deepEqual(actual.map(row => row.id), records.map(row => row.id).sort().reverse());
  assert.equal(actual.find(row => row.id === archived.id).operation.state, 'interrupted');
  assert.equal(actual.find(row => row.id === records[1].id).operation.state, 'queued');
  assert.equal(capabilities, 0);
  assert.equal(drafts, 0);
  const stop = await start();
  t.after(stop);
  const queuedPath = join(directory, 'author', `${records[1].id}.json`);
  await until(async () => JSON.parse(await readFile(queuedPath, 'utf8')), record => record.operations[0].state === 'succeeded');
  assert.equal(drafts, 1, 'Startup alone dispatches the saved queue.');
  const retryId = randomUUID();
  const retry = await call('POST', `/${archived.id}/build`, { operationId: retryId, retryOf: originalId });
  assert.equal(retry.operation.phase, 'test');
  const completed = await until(() => call('GET', `/${archived.id}`), record => record.operation.state === 'succeeded');
  assert.equal(completed.operation.retryOf, originalId);
  assert.equal(completed.test.revision, 'saved-revision');
  const resumed = await until(() => call('GET', `/${records[1].id}`), record => record.operation.state === 'succeeded');
  assert.equal(resumed.operation.id, queuedId);
  assert.equal(drafts, 1, 'Only unstarted queued work regenerates a draft after reconnect.');
  assert.equal(JSON.parse(await readFile(join(directory, 'author', `${archived.id}.json`), 'utf8'))
    .operations[0].state, 'interrupted');
});
