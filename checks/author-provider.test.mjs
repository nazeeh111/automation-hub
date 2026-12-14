import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createAuthor } from '../hub/author/service.mjs';
import { startHub } from '../hub/service.mjs';
import { configuration as observerConfig } from '../hub/n8n/client.mjs';
import { graph } from '../hub/n8n/projection.mjs';
import * as nativeStudio from '../hub/studio/service.mjs';

const workflow = {
  name: 'Fixture heartbeat',
  nodes: [
    { id: 'start', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
    { id: 'output', name: 'Heartbeat', type: 'n8n-nodes-base.set', typeVersion: 3.4, position: [220, 0],
      parameters: { mode: 'manual', assignments: { assignments: [{ id: 'state', name: 'state', type: 'string', value: 'ready' }] }, options: {} } },
  ],
  connections: { Start: { main: [[{ node: 'Heartbeat', type: 'main', index: 0 }]] } },
  settings: { timezone: 'UTC' },
};
const candidate = {
  summary: 'Emit the heartbeat state.',
  workflow,
  fixturePlan: {
    cases: [{ name: 'heartbeat case', input: [{ source: 'fixture' }], http: [], stubs: [] }],
    checks: [{ criterion: 1, case: 'heartbeat case', node: 'Heartbeat', field: ['state'], expected: 'ready', item: 0, output: 0 }],
  },
};
const exec = promisify(execFile);
const graphCheck = process.env.HUB_CHECK_PROVIDER_NATIVE === '1';
const fakeStudio = {
  providerCatalog: (type, part) => type
    ? { type, part: part ?? 'index.ts', parts: ['index.ts', 'mode_manual.ts'], definition: 'Fixture definition' }
    : { engineVersion: 'fixture', nodes: [{ type: workflow.nodes[1].type, version: 3.5 }] },
  studioCapabilities: () => ({ configured: true, nodeTypes: workflow.nodes.map(node => node.type) }),
  validateProviderDraft: ({ candidate }) => ({
    summary: candidate.summary, workflow: structuredClone(candidate.workflow), cases: candidate.fixturePlan.cases,
    checks: candidate.fixturePlan.checks, untestedCriteria: [],
    boundaries: { credentialSetup: [], http: [], stubs: [], untestable: [] },
  }),
  testStudioDraft: draft => ({
    passed: true, instanceId: 'b'.repeat(64), executionId: 'local:1', cases: [{ instanceId: 'b'.repeat(64) }],
    checks: draft.checks.map(check => ({ ...check, actual: check.expected, passed: true })),
  }),
};
const nativeFixtureName = 'Fixture heartbeat edited';
const studio = graphCheck ? {
  ...fakeStudio,
  providerCatalog: nativeStudio.providerCatalog,
  validateProviderDraft: args => (args.candidate.workflow.name === nativeFixtureName
    ? nativeStudio.validateProviderDraft(args) : fakeStudio.validateProviderDraft(args)),
  testStudioDraft: draft => (draft.workflow.name === nativeFixtureName
    ? nativeStudio.testStudioDraft(draft) : fakeStudio.testStudioDraft(draft)),
} : fakeStudio;

test('native provider validation rejects executable code, expression calls and credentials before using Docker', async () => {
  for (const patch of [
    { type: 'n8n-nodes-base.code' },
    { credentials: {} },
    { parameters: { expression: '={{ $json.read() }}' } },
    { parameters: { expression: '={{ $json["constructor"] }}' } },
    { parameters: { data: { constructor: { prototype: {} } } } },
  ]) {
    const graph = structuredClone(candidate);
    Object.assign(graph.workflow.nodes[1], patch);
    await assert.rejects(nativeStudio.validateProviderDraft({ candidate: graph, criteria: ['Emit ready.'] }),
      { code: 'invalid_studio_plan' });
  }
});

test('Grokbot and Codex CLI author, inspect, edit, test and maintain under isolated provider grants', async t => {
  const root = resolve('.data', 'author-fixture');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'provider-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const providers = [];
  for (const id of ['grokbot', 'codex', 'review-helper']) {
    const tokenFile = join(directory, `${id}.token`);
    const options = { env: { ...process.env, HUB_DATA_DIR: directory } };
    const args = ['hub/author/enroll.mjs', id, tokenFile];
    const { stdout } = await exec(process.execPath, args, options);
    const token = (await readFile(tokenFile, 'utf8')).trim();
    assert.match(token, /^[a-f0-9]{64}$/);
    assert(!stdout.includes(token));
    assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
    await assert.rejects(exec(process.execPath, args, options), { code: 1 });
    assert.equal((await readFile(tokenFile, 'utf8')).trim(), token);
    providers.push({ id, token });
  }
  const registryFile = join(directory, 'author-providers.json');
  const registry = JSON.parse(await readFile(registryFile, 'utf8'));
  registry.find(provider => provider.id === 'review-helper').workflows.push('existing');
  await writeFile(registryFile, JSON.stringify(registry), { mode: 0o600 });
  const original = { ...workflow, id: 'existing', active: false, versionId: 'existing-version',
    nodes: workflow.nodes.map(node => ({ ...node, name: node.name, parameters: { ...node.parameters, privateLiteral: 'withheld-sentinel' } })) };
  const workflows = new Map([[original.id, original]]);
  const get = async id => structuredClone(workflows.get(id));
  const writes = [];
  const native = {
    instance: 'a'.repeat(64), identity: 'e'.repeat(64), idempotencyVerified: true, credentialFingerprint: 'fixture',
    get, getOrNull: get, assertDefinition: get,
    executions: async () => [{ id: 'run', status: 'success', startedAt: new Date().toISOString() }],
    async create(workflow) {
      const created = writes.filter(event => event === 'create').length;
      const id = created ? `replacement-${created}` : 'replacement';
      writes.push('create');
      workflows.set(id, { ...workflow, id, versionId: `${id}-version`, active: false });
      return get(id);
    },
    async publish(id, version) {
      writes.push('publish');
      Object.assign(workflows.get(id), { active: true, activeVersionId: version });
    },
  };
  const env = {
    HUB_N8N_URL: 'http://127.0.0.1:49812', HUB_N8N_API_KEY: 'fixture-read-key',
    HUB_AUTHOR_N8N_URL: 'http://127.0.0.1:49812', HUB_AUTHOR_N8N_API_KEY: 'fixture-write-key',
    HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-author-test', HUB_N8N_CONTROLS: '1',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const { instanceId } = observerConfig(process.env);
  const author = createAuthor(studio, async () => native);
  const hub = await startHub({ directory, port: 0, modules: { author } });
  t.after(() => hub.close());
  const request = async (token, path, body) => {
    const response = await fetch(hub.origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const reporter = await readFile(join(directory, 'reporter.token'), 'utf8');
  const ui = await readFile(join(directory, 'ui.token'), 'utf8');
  const [grok, codex, other] = providers;
  const cli = (provider, args, body, status = 0) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['hub/author-client.mjs', provider.id, ...args], {
      env: { ...process.env, HUB_AUTHOR_TOKEN_FILE: join(directory, `${provider.id}.token`),
        HUB_AUTHOR_ORIGIN: hub.origin, HUB_DATA_DIR: directory },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      try {
        assert.equal(code, status, `${provider.id} ${args[0]}: ${err || out}`);
        resolve(JSON.parse(status === 0 ? out : err));
      } catch (error) { reject(error); }
    });
    child.stdin.end(body && JSON.stringify(body));
  });

  // An enrolled author with no valid workflow grants can read public schema metadata.
  const nodeType = workflow.nodes[1].type;
  const catalog = await cli(other, ['catalog']);
  assert.ok(catalog.nodes.some(node => node.type === nodeType && node.version >= 3.4));
  assert.ok(!catalog.nodes.some(node => node.type === 'n8n-nodes-base.code'));
  const description = await cli(other, ['describe', nodeType]);
  assert.equal(description.part, 'index.ts');
  assert.ok(description.parts.includes('mode_manual.ts'));
  const manual = await cli(other, ['describe', nodeType, 'mode_manual.ts']);
  assert.equal(manual.part, 'mode_manual.ts');
  assert.ok(manual.definition.length > 0);
  if (graphCheck) {
    assert.match(manual.definition, /assignments/);
    assert.equal((await cli(other, ['describe', nodeType, '../package.json'], undefined, 1)).status, 404);
    assert.equal((await cli(other, ['describe', 'n8n-nodes-base.code'], undefined, 1)).status, 400);
  }
  assert.equal((await request(reporter, '/api/author?view=catalog')).status, 403);

  const accessRoute = '/api/author/provider-grants';
  const selection = { workflowId: original.id, instanceId, versionId: original.versionId };
  const grants = () => request(ui, `${accessRoute}?${new URLSearchParams(selection)}`);
  const initial = await grants();
  assert.equal(initial.status, 200, JSON.stringify(initial.data));
  assert.deepEqual(initial.data.providers.find(provider => provider.id === other.id),
    { id: other.id, granted: true, current: false });
  assert.equal((await cli(other, ['workflow', original.id], undefined, 1)).status, 404);
  assert.deepEqual((await cli(other, ['grants'])).workflowIds, []);
  for (const { token } of providers) assert(!JSON.stringify(initial.data).includes(token));
  const grant = { ...selection, providerId: other.id, granted: true, expectedRevision: initial.data.revision };
  for (const token of [grok.token, reporter]) {
    assert.equal((await request(token, accessRoute, grant)).status, 403);
  }
  assert.equal((await request(ui, accessRoute, { ...grant, versionId: 'stale' })).status, 409);
  assert.equal((await request(ui, accessRoute, { ...grant, instanceId: 'n8n-' + 'a'.repeat(24) })).status, 409);
  assert.equal((await request(ui, accessRoute, { ...grant, providerId: 'unknown' })).status, 404);
  const enrolled = await request(ui, accessRoute, grant);
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.data));
  assert.equal(enrolled.data.providers.find(provider => provider.id === other.id).current, true);
  assert.equal((await cli(other, ['workflow', original.id])).versionId, original.versionId);
  const revokedDraftRequest = await cli(other, ['create'], { id: randomUUID(),
    request: 'Preserve the approved heartbeat.', criteria: ['Emit the ready state.'],
    workflowId: original.id, nativeVersionId: original.versionId });
  const oldIdentity = native.identity;
  native.identity = 'f'.repeat(64);
  assert.equal((await cli(other, ['workflow', original.id], undefined, 1)).status, 404);
  native.identity = oldIdentity;
  original.versionId = 'other-version';
  assert.equal((await cli(other, ['workflow', original.id], undefined, 1)).status, 404);
  original.versionId = selection.versionId;
  assert.equal((await request(ui, accessRoute, { ...grant, granted: false })).status, 409);
  const removed = await request(ui, accessRoute, { ...grant, granted: false, expectedRevision: enrolled.data.revision });
  assert.equal(removed.status, 200);
  assert.equal((await cli(other, ['workflow', original.id], undefined, 1)).status, 404);
  assert.equal((await request(ui, accessRoute, grant)).status, 409);
  assert.equal((await cli(other, ['draft', revokedDraftRequest.id], { expectedRevision: null, candidate }, 1)).status, 404);
  assert.equal((await cli(other, ['inspect', revokedDraftRequest.id], undefined, 1)).status, 404);
  assert.deepEqual((await cli(other, ['list'])).requests, []);

  if (process.env.HUB_CHECK_PROVIDER_BROWSER === '1') {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const observedAt = new Date().toISOString();
      Object.assign(original, { isArchived: false, active: true, activeVersionId: original.versionId });
      native.cutoverReady = true;
      const observedFlow = { id: original.id, name: original.name, state: 'active', active: true,
        activeVersionId: original.versionId, versionId: original.versionId };
      await page.addInitScript(token => sessionStorage.setItem('automation-hub-session', token), ui);
      await page.route('**/api/n8n**', route => {
        const url = new URL(route.request().url());
        const connection = { state: 'ready', instanceId };
        const data = url.pathname === '/api/n8n' ? { connection, workflows: [observedFlow], observedAt } :
          url.pathname === '/api/n8n/workflows/existing' ? {
            workflow: observedFlow, executions: [], versions: [], observedAt, observationState: 'observed',
            graph: graph(original), graphVersionId: original.versionId,
            observations: { graph: { observationState: 'observed', observedAt } },
          } : { executions: [], runs: [] };
        return route.fulfill({ json: data });
      });
      await page.goto(hub.origin + '/#automations?workflow=existing');
      await page.getByText('Provider access', { exact: true }).click();
      await page.getByRole('button', { name: 'Grant review-helper', exact: true }).click();
      await page.getByText('Granted review-helper access to this version.', { exact: true }).waitFor();
      assert.equal((await cli(other, ['workflow', original.id])).versionId, original.versionId);
      await page.getByRole('button', { name: 'Revoke review-helper', exact: true }).click();
      await page.getByText('Revoked review-helper access.', { exact: true }).waitFor();
      const button = name => page.getByRole('button', { name, exact: true });
      assert.equal(await button('Allow live controls for grokbot').count(), 0);
      await button('Grant grokbot').click();
      await button('Allow live controls for grokbot').waitFor();
      assert.equal((await cli(grok, ['controls', original.id], undefined, 1)).status, 403);
      await button('Allow live controls for grokbot').click();
      await button('Remove live controls for grokbot').waitFor();
      assert.deepEqual((await cli(grok, ['grants'])).controlIds, [original.id]);
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await button('Remove live controls for grokbot').evaluate(node => node.getBoundingClientRect().right <= innerWidth));
      await button('Remove live controls for grokbot').click();
      await button('Allow live controls for grokbot').waitFor();
      assert.equal((await cli(grok, ['controls', original.id], undefined, 1)).status, 403);
      assert.deepEqual((await cli(grok, ['grants'])).workflowIds, [original.id]);
      await button('Revoke grokbot').click();
      await button('Grant grokbot').waitFor();
      assert.deepEqual((await cli(grok, ['grants'])).workflowIds, []);
      Object.assign(original, {active: false, activeVersionId: null});
      assert.equal((await cli(other, ['workflow', original.id], undefined, 1)).status, 404);
    } finally {
      await browser.close();
    }
  }

  const codexGrant = await request(ui, accessRoute, { ...grant, providerId: codex.id, expectedRevision: (await grants()).data.revision });
  assert.equal(codexGrant.status, 200, JSON.stringify(codexGrant.data));
  const brief = { request: 'Emit a fixture heartbeat.', criteria: ['Emit the ready state.'] };
  const newBrief = { id: randomUUID(), ...brief };
  const route = `/api/author/${newBrief.id}`;
  assert.equal((await request(reporter, '/api/author', newBrief)).status, 403);
  assert.equal((await request(reporter, '/api/summary')).status, 200);
  assert.equal((await request(grok.token, '/api/summary')).status, 403);
  assert.equal((await request('', '/api/author')).status, 401);
  const removedAccess = await cli(other, ['grants']);
  assert.equal(removedAccess.provider, other.id);
  assert.deepEqual(removedAccess.workflowIds, []);
  assert.deepEqual(removedAccess.controlIds, []);
  assert.equal((await cli(grok, ['workflow', original.id], undefined, 1)).status, 404);
  const inspection = await cli(codex, ['workflow', original.id]);
  assert.equal(inspection.versionId, original.versionId);
  assert(!JSON.stringify(inspection).includes('withheld-sentinel'));
  const revisionBrief = { id: randomUUID(), ...brief, workflowId: original.id, nativeVersionId: original.versionId };
  assert.equal((await cli(codex, ['create'], { ...revisionBrief, nativeVersionId: 'stale' }, 1)).status, 409);
  const existingRequest = await cli(codex, ['create'], revisionBrief);
  assert.equal(existingRequest.workflowId, original.id);
  original.versionId = 'changed-version';
  assert.equal((await cli(codex, ['draft', existingRequest.id], { expectedRevision: null, candidate }, 1)).status, 409);
  original.versionId = inspection.versionId;
  const codexDraft = await cli(codex, ['draft', existingRequest.id], { expectedRevision: null, candidate });
  assert.equal(codexDraft.draft.publicationMode, 'sibling');
  assert.equal((await cli(codex, ['test', existingRequest.id], { revision: codexDraft.draft.revision })).test.passed, true);

  assert.equal((await cli(grok, ['create'], newBrief)).provider, grok.id);
  assert.equal((await cli(grok, ['create'], newBrief)).id, newBrief.id);
  assert.equal((await cli(codex, ['inspect', newBrief.id], undefined, 1)).status, 404);
  assert.deepEqual((await cli(codex, ['list'])).requests.map(record => record.id), [existingRequest.id]);
  assert.equal((await cli(grok, ['create'], { ...newBrief, approved: true }, 1)).status, 400);
  const draft = await cli(grok, ['draft', newBrief.id], { expectedRevision: null, candidate });
  assert.equal(draft.draft.workflow.name, workflow.name);
  assert.equal(draft.diff, undefined);
  assert.equal((await request(ui, route)).data.diff.added.length, 5);
  const testFirst = await cli(grok, ['test', newBrief.id], { revision: draft.draft.revision });
  assert.equal(testFirst.test.passed, true);
  assert.equal(testFirst.test.checks[0].actual, 'ready');
  const second = structuredClone(candidate);
  second.workflow.name = nativeFixtureName;
  second.workflow.nodes[1].position[0] = 240;
  const edited = await cli(grok, ['draft', newBrief.id], { expectedRevision: draft.draft.revision, candidate: second });
  assert.equal(edited.test, null);
  assert.equal((await cli(grok, ['draft', newBrief.id], { expectedRevision: draft.draft.revision, candidate }, 1)).status, 409);
  assert.equal((await cli(grok, ['test', newBrief.id], { revision: draft.draft.revision }, 1)).status, 409);
  const tested = await cli(grok, ['test', newBrief.id], { revision: edited.draft.revision });
  if (graphCheck) {
    assert.equal(tested.test.passed, true);
    assert.equal(tested.test.checks[0].actual, 'ready');
    assert.match(tested.draft.validation.engineVersion, /^2\./);
    assert.match(tested.test.instanceId, /^[a-f0-9]{64}$/);
  }
  const approval = { revision: tested.draft.revision, approved: true };
  for (const action of ['build', 'stage', 'verify-bindings', 'publish', 'rollback', 'reconcile']) {
    assert.equal((await request(grok.token, `${route}/${action}`, approval)).status, 403);
  }
  assert.deepEqual(writes, []);
  assert.equal((await request(ui, `${route}/publish`, { revision: draft.draft.revision, approved: true })).status, 409);
  const approved = await request(ui, `${route}/publish`, approval);
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.deepEqual(writes, ['create', 'publish']);
  const publication = { revision: approved.data.publication.revision };
  const monitored = await cli(grok, ['monitor', newBrief.id], publication);
  assert.equal(monitored.monitor.health, 'healthy');
  const repairBrief = { ...publication, ...brief, id: randomUUID() };
  const repair = await cli(grok, ['repair', newBrief.id], repairBrief);
  assert.equal(repair.parentId, newBrief.id);
  assert.equal(repair.workflowId, 'replacement');
  assert.equal((await cli(grok, ['repair', newBrief.id], repairBrief)).id, repair.id);
  const repaired = await cli(grok, ['draft', repair.id], { expectedRevision: null, candidate });
  assert.equal(repaired.draft.publicationMode, 'sibling');
  assert.equal((await cli(grok, ['test', repair.id], { revision: repaired.draft.revision })).test.passed, true);
  assert.deepEqual(writes, ['create', 'publish']);

  // A published sibling and its repair descendants still depend on the exact
  // grant used to inspect and revise the original workflow.
  const existingRoute = `/api/author/${existingRequest.id}`;
  const sibling = await request(ui, `${existingRoute}/publish`, {
    approved: true, revision: codexDraft.draft.revision, strategy: 'sibling',
  });
  assert.equal(sibling.status, 200, JSON.stringify(sibling.data));
  const siblingRepair = await cli(codex, ['repair', existingRequest.id], {
    ...brief, id: randomUUID(), revision: sibling.data.publication.revision,
  });
  const repairDraft = await cli(codex, ['draft', siblingRepair.id], { expectedRevision: null, candidate });
  const testedRepair = await cli(codex, ['test', siblingRepair.id], { revision: repairDraft.draft.revision });
  const approvedRepair = await request(ui, `/api/author/${siblingRepair.id}/publish`, {
    approved: true, revision: testedRepair.draft.revision, strategy: 'dual-run-sibling',
  });
  assert.equal(approvedRepair.status, 200, JSON.stringify(approvedRepair.data));
  const nextRepair = await cli(codex, ['repair', siblingRepair.id], {
    ...brief, id: randomUUID(), revision: approvedRepair.data.publication.revision,
  });
  const nextDraft = await cli(codex, ['draft', nextRepair.id], { expectedRevision: null, candidate });

  const revoked = await request(ui, accessRoute, { ...selection, providerId: codex.id, granted: false,
    expectedRevision: (await grants()).data.revision });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  assert.deepEqual((await cli(codex, ['list'])).requests, []);
  for (const denied of [existingRequest.id, siblingRepair.id, nextRepair.id]) {
    assert.equal((await cli(codex, ['inspect', denied], undefined, 1)).status, 404);
    assert.equal((await request(ui, `/api/author/${denied}`)).status, 200);
  }
  assert.equal((await cli(codex, ['draft', nextRepair.id], {
    expectedRevision: nextDraft.draft.revision, candidate,
  }, 1)).status, 404);
  assert.equal((await cli(codex, ['test', nextRepair.id], { revision: nextDraft.draft.revision }, 1)).status, 404);
  assert.equal((await cli(codex, ['monitor', existingRequest.id], { revision: sibling.data.publication.revision }, 1)).status, 404);
  assert.equal((await cli(grok, ['inspect', repair.id])).test.passed, true);
});
