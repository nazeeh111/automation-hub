import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createAuthor } from '../hub/author/service.mjs';
import { authorConfig, isolatedN8n, localDockerSocket, verifiedImage } from '../hub/author/n8n.mjs';
import { run } from '../hub/author/support.mjs';
import { testStudioDraft } from '../hub/studio/service.mjs';
import { startHub } from '../hub/service.mjs';
import { guardStudioContainers } from './author-docker.mjs';

const proofId = randomUUID();
const name = `automation-hub-author-credential-${proofId}`;
const socket = await localDockerSocket();
const docker = (...args) => run('docker', ['--host', socket, ...args]);
const root = resolve('.data', 'author-fixture');
await mkdir(root, { recursive: true, mode: 0o700 });
const directory = await mkdtemp(join(root, 'credential-proof-'));
const secret = randomUUID();
const credentialName = `Proof ${randomUUID()}`;
const site = 'http://127.0.0.1:17633';
const read = 'Fetch fixture';
const workflow = {
  name: 'Credential binding proof',
  nodes: [
    { id: randomUUID(), name: 'Start', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0],
      parameters: { path: proofId, httpMethod: 'GET', responseMode: 'lastNode', options: {} } },
    { id: randomUUID(), name: read, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [240, 0],
      parameters: { url: site, authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth', options: {} } },
  ],
  connections: { Start: { main: [[{ node: read, type: 'main', index: 0 }]] } },
  settings: { executionOrder: 'v1' },
};
const proposal = {
  summary: 'Read an authenticated HTTP endpoint.',
  workflow,
  boundaries: { trigger: 'Start', http: [read], credentialSetup: [read], stubs: [], untestable: [] },
  untestedCriteria: [],
  checks: [{ criterion: 1, case: 'Offline', node: read, output: 0, item: 0, field: ['result'], expected: 'offline-only' }],
  cases: [{ name: 'Offline', input: [{}], stubs: [], http: [{ node: read, method: 'GET', status: 200,
    response: { result: 'offline-only' } }] }],
};
const author = createAuthor({ createStudioDraft: () => structuredClone(proposal), testStudioDraft,
  studioCapabilities: () => ({ configured: true, engineVersion: '2.49.8' }) });
let container, hub, browser;

try {
  container = (await docker('run', '-d', '--pull', 'never', '--name', name,
    '--label', `com.automation-hub.author.proof-run=${proofId}`, '--label', 'com.automation-hub.author.isolated=true',
    '-p', '127.0.0.1::5678', '-e', 'N8N_SECURE_COOKIE=false', '-e', 'N8N_DIAGNOSTICS_ENABLED=false',
    '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false', verifiedImage)).trim();
  const [inspection] = JSON.parse(await docker('inspect', container));
  assert.equal(inspection.Id, container);
  assert.equal(inspection.Name, `/${name}`);
  assert.equal(inspection.Mounts.length, 0);
  const [port] = inspection.NetworkSettings.Ports['5678/tcp'];
  assert.equal(port.HostIp, '127.0.0.1');
  const origin = `http://127.0.0.1:${port.HostPort}`;
  let ready = false;
  const readinessDeadline = performance.now() + 90_000;
  while (!ready && performance.now() < readinessDeadline) {
    ready = await fetch(`${origin}/healthz/readiness`, { signal: AbortSignal.timeout(1_000) })
      .then(response => response.ok, () => false);
    if (!ready) await delay(500);
  }
  assert(ready, 'Disposable publication engine did not start.');

  await docker('exec', '-d', container, 'node', '-e', `
    require('node:http').createServer((request, response) => {
      const authenticated = request.headers['x-proof-key'] === process.argv[1];
      response.writeHead(authenticated ? 200 : 401, {'Content-Type': 'application/json'});
      response.end(JSON.stringify({ result: authenticated ? 'authenticated-live' : 'denied' }));
    }).listen(17633, '127.0.0.1');`, secret);
  const denied = await docker('exec', container, 'node', '-e', `
    fetch(process.argv[1]).then(response => console.log(response.status));`, site);
  assert.equal(denied.trim(), '401', 'Disposable site requires the credential.');

  const headers = { 'Content-Type': 'application/json', 'browser-id': proofId };
  const owner = await fetch(`${origin}/rest/owner/setup`, { method: 'POST', headers,
    body: JSON.stringify({ email: 'binding-proof@example.invalid', firstName: 'Binding', lastName: 'Proof',
      password: `Az1!${randomUUID()}` }) });
  assert(owner.ok, `Disposable owner setup: ${owner.status}.`);
  headers.cookie = owner.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  async function editor(method, path, body) {
    const response = await fetch(`${origin}/rest/${path}`, { method, headers, body: JSON.stringify(body) });
    assert(response.ok, `Disposable editor ${method} ${path.split('/')[0]}: ${response.status}.`);
    return (await response.json()).data;
  }
  const key = await editor('POST', 'api-keys', {
    label: 'Disposable Studio publication', expiresAt: Math.floor(Date.now() / 1000) + 3600,
    scopes: ['workflow:create', 'workflow:read', 'workflow:activate', 'workflow:deactivate',
      'execution:list', 'execution:read', 'credential:read'],
  });
  process.env.HUB_AUTHOR_N8N_URL = origin;
  process.env.HUB_AUTHOR_N8N_CONTAINER = name;
  process.env.HUB_AUTHOR_N8N_API_KEY = key.rawApiKey;
  delete process.env.HUB_N8N_URL;
  delete process.env.HUB_N8N_API_KEY;
  const native = await isolatedN8n(authorConfig());
  assert.equal(native.instance, container);
  assert.equal(native.credentialBindingReady, true);

  const fixtureContainers = await guardStudioContainers(directory, proofId, socket);
  hub = await startHub({ directory, port: 0, modules: { author } });
  const token = (await readFile(join(directory, 'ui.token'), 'utf8')).trim();
  async function call(path, body, status = 200) {
    const response = await fetch(`${hub.origin}/api/author${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, `${path}: ${result.code ?? 'unexpected result'} ${result.error ?? ''}`);
    assert(!JSON.stringify(result).includes(secret), 'Hub response includes the disposable credential value.');
    assert(!JSON.stringify(result).includes(credentialName), 'Hub response includes the disposable credential name.');
    return result;
  }

  const request = await call('', { request: 'Read the authenticated site.', criteria: ['Return the fixture result.'] });
  const action = (operation, body, status) => call(`/${request.id}/${operation}`, body, status);
  const draft = await action('draft', {});
  const { revision } = draft.draft;
  const tested = await action('test', { revision });
  assert.equal(tested.test.passed, true, tested.test.diagnostic ?? 'Isolated test must pass.');
  assert((await fixtureContainers()).has(tested.test.instanceId));
  assert.equal((await action('publish', { revision, approved: true }, 409)).code, 'credential_binding_required');
  assert.equal((await action('stage', { revision }, 400)).code, 'approval_required');
  let page;
  if (process.argv.includes('--browser')) {
    browser = await (await import('playwright')).chromium.launch();
    page = await browser.newPage();
    await page.goto(`${hub.origin}/#session=${token}`);
    await page.getByRole('link', { name: 'Studio', exact: true }).waitFor();
    await page.goto(`${hub.origin}/#automations?view=authoring&request=${request.id}`);
    assert.equal(await page.getByRole('button', { name: 'Publish revision', exact: true }).count(), 0);
  }
  async function clickAction(operation, label) {
    const receipt = page.waitForResponse(response =>
      response.url() === `${hub.origin}/api/author/${request.id}/${operation}` && response.request().method() === 'POST');
    await page.getByRole('button', { name: label, exact: true }).click();
    assert.equal((await receipt).status(), 200);
    return call(`/${request.id}`);
  }
  if (page) await page.getByRole('button', { name: 'Review inactive staging', exact: true }).click();
  const stagedRequest = page ? await clickAction('stage', 'Create inactive workflow')
    : await action('stage', { revision, approved: true });
  const staged = stagedRequest.credentialReadiness.stage;
  const { workflowId } = staged;
  if (page) {
    const editorLink = page.getByRole('link', { name: `Open ${workflowId} in n8n` });
    assert.equal(await editorLink.getAttribute('href'), `${origin}/workflow/${workflowId}`);
  }
  assert.equal((await native.get(workflowId)).active, false);
  assert.equal((await action('verify-bindings', { workflowId, revision }, 409)).code, 'credential_binding_conflict');

  const credential = await editor('POST', 'credentials', {
    name: credentialName, type: 'httpHeaderAuth', data: { name: 'X-Proof-Key', value: secret },
  });
  const stagedNative = await native.get(workflowId);
  const nodes = stagedNative.nodes.map(node => node.name === read
    ? { ...node, credentials: { httpHeaderAuth: { id: credential.id, name: credentialName } } } : node);
  await editor('PATCH', `workflows/${workflowId}`, { nodes, versionId: stagedNative.versionId });
  const reviewedRequest = page ? await clickAction('verify-bindings', 'Verify saved bindings')
    : await action('verify-bindings', { workflowId, revision });
  const reviewed = reviewedRequest.credentialReadiness.reviews.at(-1);
  assert.notEqual(reviewed.nativeVersionId, staged.nativeVersionId);
  assert.equal((await native.get(workflowId)).active, false);
  const approval = { revision, workflowId, nativeVersionId: reviewed.nativeVersionId, bindingRevision: reviewed.revision };

  if (page) await page.getByRole('button', { name: 'Review bound publication' }).click();
  const published = page ? await clickAction('publish', 'Confirm publication')
    : await action('publish', { ...approval, approved: true });
  assert.equal(published.publication.workflowId, workflowId);
  assert.equal(published.publication.nativeVersionId, reviewed.nativeVersionId);
  assert.equal(published.publication.bindingRevision, reviewed.revision);
  // Native publication can precede webhook registration. Only retry an
  // explicit non-admission, never a lost or ambiguous execution response.
  const deadline = Date.now() + 30_000;
  for (;;) {
    const response = await fetch(`${origin}/webhook/${proofId}`, { redirect:'error', signal:AbortSignal.timeout(5000) });
    const result = await response.json();
    if (response.status === 404 && result.message?.includes('not registered') && Date.now() < deadline) {
      await delay(250);
      continue;
    }
    assert.equal(response.status, 200);
    assert.deepEqual(result, { result: 'authenticated-live' });
    break;
  }
  assert.equal((await action('monitor', {})).monitor.drifted, false);
  assert.equal((await action('rollback', { revision: published.publication.revision, approved: true })).status, 'rolled_back');
  const stored = await readFile(join(directory, 'author', `${request.id}.json`), 'utf8');
  for (const privateValue of [secret, credential.id, credentialName]) assert(!stored.includes(privateValue));
  assert.equal((await native.get(workflowId)).active, false);
  console.log('Verified isolated fixture test, inactive native binding, exact-version approval, authenticated HTTP execution and rollback.');
} finally {
  await browser?.close();
  await hub?.close();
  if (container) await docker('rm', '-f', container);
  await rm(directory, { recursive: true, force: true });
}
