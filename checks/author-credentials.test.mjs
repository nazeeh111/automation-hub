import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createAuthorRoute } from '../hub/author/service.mjs';
import { canonical, workflowBody } from '../hub/author/support.mjs';
import { httpRequestEvidenceVersion } from '../hub/studio/http.mjs';

const credential = {
  id: 'private-reference', name: 'Private credential name', type: 'httpHeaderAuth', isResolvable: false,
  updatedAt: '2026-01-01T12:00:00.000Z', data: { value: 'private secret value' },
};
const http = 'n8n-nodes-base.httpRequest';
const node = {
  id: 'http-node', name: 'Call API', type: http, typeVersion: 4.2,
  parameters: { authentication: 'genericCredentialType', genericAuthType: credential.type, url: 'https://example.invalid/' },
};
const draft = { workflow: { name: 'Binding test', nodes: [node], connections: {}, settings: {} } };
const reference = { id: credential.id, name: credential.name };

async function fixture(t, { proposal = draft, original } = {}) {
  const root = resolve('.data', 'author-fixture');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'credential-unit-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const workflows = new Map(original ? [[original.id, structuredClone(original)]] : []);
  const changes = [];
  const writes = new Set();
  const get = id => structuredClone(workflows.get(id));
  const metadata = structuredClone(credential);
  const native = {
    instance: 'a'.repeat(64), identity: 'test-engine', credentialFingerprint: 'author-key',
    idempotencyVerified: true, credentialBindingReady: true, cutoverReady: true,
    get, getOrNull: get, executions: () => [],
    async credentialMetadata(id) { return id === metadata.id ? structuredClone(metadata) : null; },
    async assertDefinition(id, expected) {
      const actual = get(id);
      assert.equal(canonical(workflowBody(actual)), canonical(expected));
      return actual;
    },
    async create(workflow, key) {
      if (writes.has(key)) return get('staged');
      writes.add(key);
      changes.push(['create', key]);
      workflows.set('staged', { ...structuredClone(workflow), id: 'staged', active: false,
        activeVersionId: null, versionId: 'unbound-1', isArchived: false });
      if (native.loseCreate) throw new Error('Create receipt lost');
      return get('staged');
    },
    async publish(id, versionId, key) {
      if (writes.has(key)) return get(id);
      writes.add(key);
      changes.push(['publish', id, versionId]);
      Object.assign(workflows.get(id), { active: true, activeVersionId: versionId });
      if (native.losePublish) throw new Error('Publish receipt lost');
      return get(id);
    },
    async unpublish(id, key) {
      if (writes.has(key)) return get(id);
      writes.add(key);
      changes.push(['unpublish', id]);
      Object.assign(workflows.get(id), { active: false, activeVersionId: null });
      native.afterUnpublish?.(id);
      return get(id);
    },
  };
  const caseInstance = 'b'.repeat(64);
  const studio = {
    createStudioDraft: ({ currentWorkflow }) => {
      assert(!currentWorkflow?.nodes.some(node => Object.hasOwn(node, 'credentials')));
      return structuredClone(proposal);
    },
    testStudioDraft: () => ({ passed: true, instanceId: caseInstance, cases: [{ instanceId: caseInstance }], httpRequestEvidenceVersion }),
  };
  let route = createAuthorRoute(studio, () => native);
  const call = (method, path, body) => route({ method, path: `/api/author${path}`, body, directory, role: 'ui' });
  const request = await call('POST', '', { request: 'Test the authenticated request.', criteria: ['It succeeds.'],
    ...(original && { workflowId: original.id }) });
  const action = (name, body) => call('POST', `/${request.id}/${name}`, body);
  const detail = () => call('GET', `/${request.id}`);
  const file = join(directory, 'author', `${request.id}.json`);
  const drafted = await action('draft');
  const { revision } = drafted.draft;
  await action('test', { revision });
  return { native, studio, metadata, workflows, changes, action, detail, file, revision,
    restart() { route = createAuthorRoute(studio, () => native); } };
}

test('a failed staged retest can be retried without recreating the native workflow', async t => {
  const f = await fixture(t);
  const { revision } = f;
  const stage = (await f.action('stage',{revision,approved:true})).credentialReadiness.stage;
  const legacy = JSON.parse(await readFile(f.file,'utf8'));
  delete legacy.test.httpRequestEvidenceVersion;
  await writeFile(f.file,JSON.stringify(legacy));
  const passingTest = f.studio.testStudioDraft;
  f.studio.testStudioDraft = () => ({passed:false,cases:[]});
  assert.equal((await f.action('test',{revision})).status,'test_failed');
  f.studio.testStudioDraft = passingTest;
  const recovered = await f.action('test',{revision});
  assert.equal(recovered.test.passed,true);
  assert.equal(recovered.credentialReadiness.stage.workflowId,stage.workflowId);
  assert.deepEqual(f.changes.map(([operation]) => operation),['create']);
});

test('credential staging is inactive, idempotent and recovers a lost create separately from publication', async t => {
  const f = await fixture(t);
  const approval = { revision: f.revision, approved: true };
  await assert.rejects(f.action('publish', approval), { code: 'credential_binding_required' });
  await assert.rejects(f.action('stage', { revision: f.revision }), { code: 'approval_required' });
  assert.equal(f.changes.length, 0);
  f.native.loseCreate = true;
  await assert.rejects(f.action('stage', approval), /Create receipt lost/);
  f.restart();
  const { recovery } = await f.detail();
  assert.equal(recovery.action, 'stage');
  const body = { ...approval, operationId: recovery.operationId };
  const received = await f.action('reconcile', body);
  assert.equal(received.credentialReadiness.stage.nativeVersionId, 'unbound-1');
  assert.equal((await f.action('reconcile', body)).credentialReadiness.stage.operationId, recovery.operationId);
  assert.equal((await f.action('stage', approval)).credentialReadiness.stage.operationId, recovery.operationId);
  assert.equal(f.workflows.get('staged').active, false);
  assert.deepEqual(f.changes.map(([action]) => action), ['create']);
  await assert.rejects(f.action('draft'), { status: 409 });
});

test('only a verified binding-only delta can be approved and metadata changes require a new review', async t => {
  const f = await fixture(t);
  const approval = { revision: f.revision, approved: true };
  const { workflowId } = (await f.action('stage', approval)).credentialReadiness.stage;
  const stage = f.workflows.get(workflowId);
  const verify = () => f.action('verify-bindings', { revision: f.revision, workflowId });
  const assertHeld = () => assert.rejects(verify(), { code: 'credential_binding_conflict' });
  await assertHeld();
  stage.versionId = 'bound-2';
  stage.nodes[0].credentials = { [credential.type]: { ...reference, data: credential.data } };
  await assertHeld();
  stage.nodes[0].credentials = { [credential.type]: { ...reference, id: 'missing' } };
  await assertHeld();
  stage.nodes[0].credentials = { [credential.type]: reference };
  stage.nodes[0].parameters.url = 'https://changed.invalid/';
  await assertHeld();
  stage.nodes[0].parameters.url = node.parameters.url;
  stage.pinData = { 'Call API': [{ json: { fake: true } }] };
  await assertHeld();
  delete stage.pinData;
  stage.active = true;
  stage.activeVersionId = stage.versionId;
  await assert.rejects(verify(), { status: 409 });
  stage.active = false;
  stage.activeVersionId = null;
  const first = (await verify()).credentialReadiness.reviews.at(-1);
  const approve = review => ({ ...approval, workflowId, nativeVersionId: review.nativeVersionId, bindingRevision: review.revision });
  await assert.rejects(f.action('publish', { ...approve(first), workflowId: 'different' }), { code: 'credential_binding_required' });
  await assert.rejects(f.action('publish', { ...approve(first), nativeVersionId: 'different' }), { code: 'credential_binding_required' });
  f.metadata.isResolvable = true;
  await assertHeld();
  f.metadata.isResolvable = false;
  f.metadata.updatedAt = '2026-01-01T12:01:00.000Z';
  await assert.rejects(f.action('publish', approve(first)), { status: 409 });
  assert.equal(stage.active, false);
  const { reviews } = (await verify()).credentialReadiness;
  assert.equal(reviews.length, 2);
  assert.notEqual(reviews[0].revision, reviews[1].revision);
  f.native.losePublish = true;
  await assert.rejects(f.action('publish', approve(reviews[1])), /Publish receipt lost/);
  f.restart();
  const { recovery } = await f.detail();
  assert.equal(recovery.revision, reviews[1].revision);
  const reconcile = { approved: true, operationId: recovery.operationId, revision: recovery.revision };
  const published = await f.action('reconcile', reconcile);
  assert.equal(published.publication.bindingRevision, reviews[1].revision);
  assert.equal((await f.action('reconcile', reconcile)).publication.operationId, recovery.operationId);
  await f.action('rollback', { approved: true, revision: published.publication.revision });
  assert.equal(stage.active, false);
  assert.deepEqual(f.changes.map(([action]) => action), ['create', 'publish', 'unpublish']);
  const saved = await readFile(f.file, 'utf8');
  for (const value of [credential.id, credential.name, credential.data.value]) assert(!saved.includes(value));
});

test('unsupported nodes, scrubbed original auth, and legacy pending publication remain held', async t => {
  for (const unsupported of [
    { ...node, type: 'n8n-nodes-base.slack', parameters: {} },
    { ...node, parameters: { ...node.parameters, authentication: 'predefinedCredentialType' } },
    { ...node, parameters: { ...node.parameters, provideSslCertificates: true } },
    { ...node, parameters: { authentication: 'none', sendHeaders: true,
      headerParameters: { parameters: [{ name: 'Authorization', value: '={{ $json.authorization }}' }] } } },
  ]) {
    const f = await fixture(t, { proposal: { workflow: { ...draft.workflow, nodes: [unsupported] } } });
    assert.equal((await f.detail()).credentialReadiness.held.length, 1);
    await assert.rejects(f.action('stage', { approved: true, revision: f.revision }), { code: 'credential_binding_held' });
    assert.equal(f.changes.length, 0);
  }
  const original = { ...draft.workflow, id: 'original', versionId: 'original-v1', active: false, activeVersionId: null,
    nodes: [{ ...node, credentials: { [credential.type]: reference } }] };
  const f = await fixture(t, { original, proposal: { workflow: { ...draft.workflow,
    nodes: [{ ...node, parameters: { authentication: 'none' } }] } } });
  assert.equal((await f.detail()).credentialReadiness.held.length, 1);
  await assert.rejects(f.action('publish', { approved: true, revision: f.revision, strategy: 'sibling' }), { code: 'credential_binding_held' });
  const record = JSON.parse(await readFile(f.file));
  record.pending = { action: 'publish', phase: 'create', operationId: 'legacy', approvalRevision: f.revision };
  await writeFile(f.file, JSON.stringify(record));
  await assert.rejects(f.action('reconcile', { approved: true, revision: f.revision, operationId: 'legacy' }), { code: 'credential_binding_held' });
  assert.deepEqual(f.changes, []);
});

test('credential-bound cutover and rollback retain strict replacement and original version checks', async t => {
  const original = { ...draft.workflow, id: 'original', versionId: 'original-v1', active: true, activeVersionId: 'original-v1',
    nodes: [{ ...node, credentials: { [credential.type]: reference } }] };
  const f = await fixture(t, { original });
  const approval = { approved: true, revision: f.revision };
  const { workflowId } = (await f.action('stage', approval)).credentialReadiness.stage;
  const stage = f.workflows.get(workflowId);
  stage.versionId = 'bound-2';
  stage.nodes[0].credentials = { [credential.type]: reference };
  const { reviews } = (await f.action('verify-bindings', { revision: f.revision, workflowId })).credentialReadiness;
  const publish = { ...approval, workflowId, nativeVersionId: stage.versionId,
    bindingRevision: reviews[0].revision, strategy: 'cutover' };
  f.workflows.get(original.id).versionId = 'external-edit';
  await assert.rejects(f.action('publish', publish), { status: 409 });
  assert.equal(f.changes.length, 1);
  f.workflows.get(original.id).versionId = original.versionId;
  const published = await f.action('publish', publish);
  assert.equal(published.publication.original.workflowId, original.id);
  assert.equal(published.publication.nativeVersionId, 'bound-2');
  const rollback = await f.action('rollback', { approved: true, revision: published.publication.revision });
  assert.equal(rollback.rollback.restoredVersionId, original.versionId);
  assert.deepEqual(f.changes.slice(1), [
    ['unpublish', original.id], ['publish', workflowId, 'bound-2'], ['unpublish', workflowId], ['publish', original.id, original.versionId],
  ]);
});

test('a binding conflict after pausing the original leaves a safe path to restore it', async t => {
  const original = { ...draft.workflow, id: 'original', versionId: 'original-v1', active: true, activeVersionId: 'original-v1',
    nodes: [{ ...node, credentials: { [credential.type]: reference } }] };
  const f = await fixture(t, { original });
  const approval = { approved: true, revision: f.revision };
  const { workflowId } = (await f.action('stage', approval)).credentialReadiness.stage;
  const stage = f.workflows.get(workflowId);
  stage.versionId = 'bound-2';
  stage.nodes[0].credentials = { [credential.type]: reference };
  const { reviews } = (await f.action('verify-bindings', { revision: f.revision, workflowId })).credentialReadiness;
  f.native.afterUnpublish = () => { f.metadata.updatedAt = '2026-01-01T12:01:00.000Z'; };
  await assert.rejects(f.action('publish', { ...approval, workflowId, nativeVersionId: stage.versionId,
    bindingRevision: reviews[0].revision, strategy: 'cutover' }), { status: 409 });
  assert.equal(stage.active, false);
  const { recovery } = await f.detail();
  assert.equal(recovery.canRestoreOriginal, true);
  const restored = await f.action('reconcile', { approved: true, operationId: recovery.operationId,
    revision: recovery.revision, restoreOriginal: true });
  assert.equal(restored.rollback.restoredVersionId, original.versionId);
  assert.deepEqual(f.changes.slice(1), [['unpublish', original.id], ['publish', original.id, original.versionId]]);
});
