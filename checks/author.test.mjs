import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { authorConfig } from '../hub/author/n8n.mjs';
import { createAuthor, createAuthorRoute, studioActivity } from '../hub/author/service.mjs';
import { nativeRevision } from '../hub/author/support.mjs';
import { httpRequestEvidenceVersion } from '../hub/studio/http.mjs';
import { invocationEvidenceVersion } from '../hub/studio/invocations.mjs';
import { configuration as observerConfig } from '../hub/n8n/client.mjs';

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
  await assert.rejects(call('POST', '/api/author', { request: 'Emit an item.', criteria: null }), { status: 400 });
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

test('local drafting stays isolated until the exact draft is bound, retested and approved', async t => {
  const { directory } = await setup(t);
  const config = {
    HUB_AUTHOR_N8N_URL: 'http://127.0.0.1:15971',
    HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-author-local-build',
    HUB_AUTHOR_N8N_API_KEY: 'local-build-fixture',
  };
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  process.env.HUB_AUTHOR_N8N_URL = config.HUB_AUTHOR_N8N_URL;
  process.env.HUB_AUTHOR_N8N_CONTAINER = config.HUB_AUTHOR_N8N_CONTAINER;
  delete process.env.HUB_AUTHOR_N8N_API_KEY;
  let studioReady = true;
  let attested = true;
  let identity = 'publication';
  let draftCalls = 0;
  let testEvidence = isolatedEvidence;
  let current;
  const writes = [];
  const { authorRoute, startAuthor } = createAuthor({
    studioCapabilities: () => ({ configured: studioReady, reason: studioReady ? undefined : 'Docker unavailable' }),
    createStudioDraft() { draftCalls++; return makeDraft(); },
    testStudioDraft: () => testEvidence,
  }, async config => {
    if (!config) throw Object.assign(new Error('Missing publication setup.'), { status: 503, code: 'authoring_unconfigured' });
    if (!attested) throw Object.assign(new Error('Publication engine could not be verified.'), { status: 503, code: 'authoring_unavailable' });
    return {
      identity, instance: publicationInstance,
      async create(workflow) {
        writes.push('create');
        current = { ...workflow, id: 'new-workflow', versionId: 'native-version', active: false, activeVersionId: null };
        return current;
      },
      assertDefinition: async () => current,
      async publish(id, version) {
        writes.push('publish');
        assert.equal(id, current.id);
        current = { ...current, active: true, activeVersionId: version };
      },
    };
  });
  const stop = await startAuthor({ directory });
  try {
    const call = (method, path = '', body, search) => authorRoute({
      method, path: `/api/author${path}`, body, directory, query: new URLSearchParams(search), role: 'ui',
    });
    const capabilities = async () => (await call('GET', '', undefined, 'view=capabilities')).capabilities;
    assert.equal((await capabilities()).studioReady, true);
    assert.equal((await capabilities()).localDraftReady, true);
    assert.equal((await capabilities()).publicationReady, false);
    studioReady = false;
    assert.equal((await capabilities()).localDraftReady, false);
    studioReady = true;
    const terminal = record => ['succeeded', 'failed'].includes(record.operation.state);
    const targeted = await call('POST', '', { ...request, workflowId: 'native', build: { operationId: randomUUID() } });
    const held = await until(() => call('GET', `/${targeted.id}`), terminal);
    assert.equal(held.operation.error.code, 'authoring_unconfigured');
    assert.equal(draftCalls, 0);
    const parent = await call('POST', '', request);
    parent.instance = identity;
    parent.publication = { workflowId: 'published' };
    await writeFile(join(directory, 'author', `${parent.id}.json`), JSON.stringify(parent));
    await assert.rejects(call('POST', `/${parent.id}/repair`, { id: randomUUID(), build: { operationId: randomUUID() } }),
      { code: 'authoring_unconfigured' });

    const queued = await call('POST', '', { ...request, build: { operationId: randomUUID() } });
    const path = `/${queued.id}`;
    const action = (verb, body) => call('POST', `${path}/${verb}`, body);
    const completed = () => until(() => call('GET', path), terminal);
    const local = await completed();
    assert.equal(local.operation.state, 'succeeded');
    assert.equal(local.draft.publicationBound, false);
    assert.equal(local.test.revision, local.draft.revision);
    const localApproval = { revision: local.draft.revision, approved: true };
    await assert.rejects(action('publish', localApproval), { code: 'publication_binding_required' });
    const bind = { operationId: randomUUID(), bindRevision: local.draft.revision };
    await assert.rejects(action('build', bind), { code: 'authoring_unconfigured' });
    Object.assign(process.env, config);
    attested = false;
    assert.equal((await capabilities()).studioReady, true);
    assert.equal((await capabilities()).localDraftReady, false);
    const unavailable = await call('POST', '', request);
    await assert.rejects(call('POST', `/${unavailable.id}/draft`), { code: 'authoring_unavailable' });
    await assert.rejects(action('build', bind), { code: 'authoring_unavailable' });
    attested = true;
    assert.equal((await capabilities()).configured, true);
    assert.equal((await capabilities()).localDraftReady, false);
    await assert.rejects(action('stage', localApproval), { code: 'publication_binding_required' });
    await assert.rejects(action('publish', localApproval), { code: 'publication_binding_required' });
    assert.equal((await action('test', localApproval)).draft.publicationBound, false);
    await action('build', { operationId: randomUUID() });
    assert.equal((await completed()).draft.publicationBound, false);
    await assert.rejects(action('build', { ...bind, bindRevision: 'stale' }), { status: 409 });
    testEvidence = { ...isolatedEvidence, instanceId: publicationInstance, cases: [{ instanceId: publicationInstance }] };
    const bound = await action('build', bind);
    assert.equal(bound.operation.phase, 'test');
    assert.equal(bound.test, null);
    assert.equal(bound.draft.publicationBound, true);
    assert.notEqual(bound.draft.revision, local.draft.revision);
    assert.deepEqual(bound.draft.workflow, local.draft.workflow);
    assert.equal((await action('build', bind)).operation.id, bind.operationId);
    await assert.rejects(action('build', { operationId: bind.operationId }), { code: 'operation_id_conflict' });
    assert.match((await completed()).operation.error.message, /separate from publication/);
    await assert.rejects(action('publish', { revision: bound.draft.revision, approved: true }), /Run a passing isolated test/);
    testEvidence = isolatedEvidence;
    identity = 'different-publication';
    const retry = await action('build', { operationId: randomUUID(), retryOf: bind.operationId });
    assert.equal(retry.operation.draftRevision, bound.draft.revision);
    assert.match((await completed()).operation.error.message, /different n8n publication data binding/);
    identity = 'publication';
    await action('build', { operationId: randomUUID(), retryOf: retry.operation.id });
    const retested = await completed();
    assert.equal(retested.operation.state, 'succeeded');
    assert.equal(retested.test.revision, bound.draft.revision);
    assert.equal(draftCalls, 2, 'Binding and retesting do not regenerate the graph');
    await assert.rejects(action('publish', localApproval), { status: 409 });
    await assert.rejects(action('publish', { revision: retested.draft.revision }), { code: 'approval_required' });
    assert.deepEqual(writes, []);
    const published = await action('publish', { revision: retested.draft.revision, approved: true });
    assert.equal(published.publication.draftRevision, retested.draft.revision);
    assert.deepEqual(writes, ['create', 'publish']);
  } finally {
    await stop();
  }
});

test('a library revision stays bound to the selected observer, workflow and version', async t => {
  const overrides = {
    HUB_N8N_URL:'http://127.0.0.1:15970', HUB_N8N_API_KEY:'observer-fixture',
    HUB_AUTHOR_N8N_URL:'http://127.0.0.1:15971', HUB_AUTHOR_N8N_API_KEY:'author-fixture',
    HUB_AUTHOR_N8N_CONTAINER:'automation-hub-author-fixture',
  };
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key,process.env[key]]));
  Object.assign(process.env,overrides);
  t.after(() => { for (const [key,value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const selected = {instanceId:observerConfig(process.env).instanceId,versionId:'selected-version'};
  const workflow = {...makeDraft().workflow,id:'shared-id',versionId:'changed-version',active:false};
  let reads=0, drafts=0;
  const {open} = await setup(t);
  const {call} = open({createStudioDraft() {drafts++;return makeDraft();}},
    {get: async () => {reads++;return workflow;}});
  const input={...request,id:randomUUID(),workflowId:workflow.id,observedWorkflow:selected};
  await call('POST','',input);
  await assert.rejects(call('POST','',{...input,observedWorkflow:{...selected,versionId:'another-version'}}),{code:'request_id_conflict'});
  await assert.rejects(call('POST',`/${input.id}/draft`),/not on the configured Studio publication engine/);
  assert.equal(reads,0);
  process.env.HUB_AUTHOR_N8N_URL = process.env.HUB_N8N_URL;
  await assert.rejects(call('POST',`/${input.id}/draft`),/version changed/);
  assert.equal(drafts,0);
  workflow.versionId = selected.versionId;
  const drafted = await call('POST',`/${input.id}/draft`);
  assert.equal(drafted.status,'drafted');
  assert.equal(drafts,1);
});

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

test('brief-only builds retain proposed criteria across queued tests, replay, and rebuild', async t => {
  const { open } = await setup(t);
  const criteria = ['Emit a heartbeat with the requested status.'];
  const inputs = [];
  const { call } = open({
    createStudioDraft(context) {
      inputs.push(context.criteria);
      return { ...makeDraft(), ...(!context.criteria.length && { proposedCriteria: criteria }) };
    },
    testStudioDraft: () => isolatedEvidence,
  });
  const input = { id: randomUUID(), request: 'Emit a ready heartbeat.', build: { operationId: randomUUID() } };
  const path = '/' + input.id;
  const completed = () => until(() => call('GET', path), record => record.operation.state === 'succeeded');
  await call('POST', '', input);
  const draft = await completed();
  assert.deepEqual(draft.criteria, criteria);
  assert.equal(draft.codexCriteriaCount, 1);
  assert.deepEqual((await call('POST', '', input)).criteria, criteria);
  await assert.rejects(call('POST', '', { ...input, criteria }), { status: 409 });
  await call('POST', path + '/build', { operationId: randomUUID() });
  assert.equal((await completed()).codexCriteriaCount, 1);
  assert.deepEqual(inputs, [[], criteria]);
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
  parent.codexCriteriaCount = 1;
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
  assert.equal(repaired.codexCriteriaCount, 1);
  assert.deepEqual(repaired.criteria, [...request.criteria, ...input.criteria]);
  assert.deepEqual(repairContext.monitorEvidence.failure, { executionId: '1', node: 'Emit heartbeat' });
  assert.equal(executionReads, 1);
});

test('cutover recovery can abandon the replacement and restore exactly the original after restart', async t => {
  const origin = 'http://127.0.0.1:15972';
  for (const [key, value] of Object.entries({
    HUB_AUTHOR_N8N_URL: origin, HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-author-handoff',
    HUB_AUTHOR_N8N_API_KEY: 'fixture-handoff-key',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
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
  assert.equal((await first.call('GET', `/${id}`)).sourceEditorUrl, `${origin}/workflow/${target.id}`);
  const differentEngine = open(studio, { ...native, identity: 'another-engine' });
  assert.equal((await differentEngine.call('GET', `/${id}`)).sourceEditorUrl, undefined);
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

test('running Hub shares compact operator reads and retries a failed or superseded scan', async t => {
  const { directory, open, connect } = await setup(t);
  const { call, start } = open({});
  const stop = await start();
  const save = text => call('POST', '', { request: text });
  const poll = q => call('GET', '', undefined, { view: 'library', q });
  const { id } = await save('First heartbeat');
  const file = join(directory, 'author', `${id}.json`);
  const original = fs.readFile;
  let reads = 0, duringRead;
  const probe = t.mock.method(fs, 'readFile', async (...args) => {
    if (args[0] === file) {
      reads++;
      const hook = duringRead;
      duringRead = undefined;
      await hook?.();
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    const [activity, first, second] = await Promise.all([studioActivity(directory), poll(''), poll('HEARTBEAT')]);
    assert.deepEqual(activity, { requests: [], truncated: false });
    assert.deepEqual(first, second);
    first.requests[0].request = 'Changed by the caller';
    assert.equal((await poll('')).requests[0].request, 'First heartbeat');
    assert.equal(reads, 1, 'One scan serves activity, searches and repeat polls.');
    assert.equal((await call('GET', `/${id}`)).request, 'First heartbeat');
    assert.equal(reads, 2, 'Detail still reads its source.');

    await save('Invalidate the warm page');
    duringRead = () => save('Arrived during the scan');
    assert.equal((await poll('arrived')).requests.length, 1);
    await save('Retry fixture');
    duringRead = () => { throw new Error('Fixture read failed'); };
    await assert.rejects(poll(''), /Fixture read failed/);
    assert.equal((await poll('')).requests.length, 4);
    await connect({})('POST', '', { request: 'Saved through another route' });
    assert.equal((await poll('another route')).requests.length, 1);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
    await stop();
  }
  const offline = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...offline, request: 'Edited offline' }));
  assert.equal((await poll('offline')).requests[0].id, id);
  await writeFile(file, JSON.stringify(offline));
  assert.equal((await poll('heartbeat')).requests[0].id, id, 'Standalone reads remain uncached.');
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

test('older passing HTTP evidence cannot authorize a new native publication', async t => {
  const { open } = await setup(t);
  const draft = makeDraft();
  draft.workflow.nodes.push({ name: 'Send POST', type: 'n8n-nodes-base.httpRequest',
    parameters: { method: 'POST', url: 'https://fixture.invalid/write' } });
  let evidence = isolatedEvidence;
  let creates = 0;
  const { call } = open({
    createStudioDraft: () => draft,
    testStudioDraft: () => evidence,
  }, {
    create: () => {
      creates++;
      throw new Error('Stop after reaching native create');
    },
  });
  const { id } = await call('POST', '', request);
  const { draft: { revision } } = await call('POST', `/${id}/draft`, {});
  await call('POST', `/${id}/test`, { revision });
  const publish = () => call('POST', `/${id}/publish`, { revision, approved: true });
  await assert.rejects(publish(), { status: 409, message: /verify its exact HTTP requests/ });
  assert.equal(creates, 0);
  // The earlier exact matcher was sufficient for a static URL with no embedded query.
  evidence = { ...isolatedEvidence, httpRequestEvidenceVersion: 1 };
  await call('POST', `/${id}/test`, { revision });
  await assert.rejects(publish(), /Stop after reaching native create/);
  assert.equal(creates, 1);
});

test('only legacy receipts for invocation-sensitive checks require a retest before publication', async t => {
  const { open } = await setup(t);
  const edge = node => ({ node, type: 'main', index: 0 });
  const graph = () => {
    const draft = makeDraft();
    draft.workflow.connections = {
      Start: { main: [[edge('Left'), edge('Right')]] },
      Left: { main: [[edge('Shared')]] },
      Right: { main: [[edge('Shared')]] },
      Shared: { main: [[edge('After shared')]] },
    };
    return draft;
  };
  let draft = graph();
  let evidence = isolatedEvidence;
  let creates = 0;
  const { call } = open({
    createStudioDraft: () => draft,
    testStudioDraft: () => evidence,
  }, {
    create: () => {
      creates++;
      throw new Error('Stop after reaching native create');
    },
  });
  async function prepare(node) {
    draft = { ...graph(), checks: [{ node }] };
    const { id } = await call('POST', '', request);
    const { draft: { revision } } = await call('POST', `/${id}/draft`, {});
    const retest = () => call('POST', `/${id}/test`, { revision });
    await retest();
    return { retest, publish: () => call('POST', `/${id}/publish`, { revision, approved: true }) };
  }
  const repeated = await prepare('After shared');
  await assert.rejects(repeated.publish(), { status: 409, message: /verify the asserted node invocations/ });
  assert.equal(creates, 0);
  const single = await prepare('Left');
  await assert.rejects(single.publish(), /Stop after reaching native create/);
  assert.equal(creates, 1);
  evidence = { ...isolatedEvidence, invocationEvidenceVersion };
  await repeated.retest();
  await assert.rejects(repeated.publish(), /Stop after reaching native create/);
  assert.equal(creates, 2);
});

test('pending HTTP publication can safely retest its exact draft before activation and still reconcile an attempted activation', async t => {
  const { directory, open } = await setup(t);
  const draft = makeDraft();
  draft.workflow.nodes.push({
    id: 'post', name: 'Send POST', type: 'n8n-nodes-base.httpRequest',
    parameters: { method: 'POST', url: 'https://fixture.invalid/write?source=old' },
  });
  const currentEvidence = { ...isolatedEvidence, httpRequestEvidenceVersion };
  let evidence = currentEvidence;
  const creates = [];
  const activations = [];
  let replacement;
  const lost = Object.assign(new Error('The native write response was lost.'), { status: 503, code: 'receipt_lost' });
  const { call } = open({
    createStudioDraft: () => draft,
    testStudioDraft: () => evidence,
  }, {
    idempotencyVerified: true, credentialFingerprint: 'fixture',
    create(workflow, key) {
      creates.push(key);
      replacement ??= { ...workflow, id: 'replacement', versionId: 'version', active: false, activeVersionId: null };
      if (creates.length === 1) throw lost;
      return replacement;
    },
    assertDefinition: () => structuredClone(replacement),
    publish(id, versionId, key) {
      activations.push(key);
      Object.assign(replacement, { active: true, activeVersionId: versionId });
      throw lost;
    },
  });
  const { id } = await call('POST', '', request);
  const { draft: { revision } } = await call('POST', `/${id}/draft`, {});
  const action = (name, fields = {}) => call('POST', `/${id}/${name}`, { revision, ...fields });
  await action('test');
  await assert.rejects(action('publish', { approved: true }), { code: 'receipt_lost' });
  const path = join(directory, 'author', `${id}.json`);
  async function ageEvidence() {
    const record = JSON.parse(await readFile(path, 'utf8'));
    record.test.httpRequestEvidenceVersion = 1;
    await writeFile(path, JSON.stringify(record));
    return call('GET', `/${id}`);
  }
  const { recovery, evidenceRetest } = await ageEvidence();
  const reconcile = () => action('reconcile', { approved: true, operationId: recovery.operationId });
  assert.equal(recovery.phase, 'create');
  assert.equal(recovery.canRetest, true);
  assert.equal(evidenceRetest, 'http');
  await assert.rejects(reconcile(), { status: 409, message: /verify its exact HTTP requests/ });
  await assert.rejects(action('test', { revision: 'wrong' }), { status: 409 });
  evidence = { ...currentEvidence, passed: false };
  const failed = await action('test');
  assert.equal(failed.recovery.canRetest, true);
  assert.equal(failed.recovery.operationId, recovery.operationId);
  assert.deepEqual([creates.length, activations.length], [1, 0]);
  evidence = currentEvidence;
  const retested = await action('test');
  assert.equal(retested.test.revision, revision);
  assert.equal(retested.recovery.canRetest, undefined);
  assert.equal(retested.recovery.operationId, recovery.operationId);
  await assert.rejects(reconcile(), { code: 'receipt_lost' });
  assert.deepEqual(creates, [`${recovery.operationId}:create`, `${recovery.operationId}:create`]);
  const attempted = await ageEvidence();
  assert.equal(attempted.recovery.phase, 'publish');
  assert.equal(attempted.recovery.canRetest, undefined);
  await assert.rejects(action('test'), { status: 409 });
  assert.equal((await reconcile()).publication.operationId, recovery.operationId);
  assert.deepEqual(activations, [`${recovery.operationId}:publish`]);
});
