import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { authorRoute, startAuthor } from '../hub/author/service.mjs';
import { authorConfig, isolatedN8n, localDockerSocket, verifiedImage } from '../hub/author/n8n.mjs';
import { run, workflowBody } from '../hub/author/support.mjs';
import { startHub } from '../hub/service.mjs';
import { guardStudioContainers } from './author-docker.mjs';
import { installResponsesFixture } from './author-responses.mjs';

const fixtureCodex = process.argv.includes('--fixture-codex');
const renderBrowser = process.argv.includes('--browser');
const proofId = randomUUID();
const proofRoot = resolve('.data/author-fixture');
await mkdir(proofRoot, { recursive: true, mode: 0o700 });
const directory = await mkdtemp(join(proofRoot, 'proof-'));
process.env.HUB_AUTHOR_PROOF_RUN_ID = proofId;

const name = `automation-hub-author-proof-${proofId}`;
const proofLabel = 'com.automation-hub.author.proof-run';
const socket = await localDockerSocket();
const docker = (...args) => run('docker', ['--host', socket, ...args]);
const created = (await run('docker', [
  '--host', socket, 'run', '-d', '--pull', 'never', '--name', name, '--label', `${proofLabel}=${proofId}`,
  '--label', 'com.automation-hub.author.isolated=true', '-p', '127.0.0.1::5678',
  '-e', 'N8N_SECURE_COOKIE=false', '-e', 'N8N_DIAGNOSTICS_ENABLED=false',
  '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false', '-e', 'GENERIC_TIMEZONE=UTC', verifiedImage,
])).trim();
let hub, tokens, config, native, broker, studioContainers, browser;
const evidence = {
  proofId, publicationInstance: created,
  codex: fixtureCodex ? 'actual Codex CLI with local deterministic Responses fixture' : 'live Codex CLI',
  checks: [],
};

async function bootstrap() {
  const [inspection] = JSON.parse(await docker('inspect', created));
  assert.equal(inspection.Id, created);
  assert.equal(inspection.Name, `/${name}`);
  assert.equal(inspection.Config.Labels[proofLabel], proofId);
  assert.equal(inspection.Mounts.length, 0, 'Disposable publisher must have fresh container-local state.');
  const [bind] = inspection.NetworkSettings.Ports['5678/tcp'];
  assert.equal(bind.HostIp, '127.0.0.1');
  const origin = `http://127.0.0.1:${bind.HostPort}`;
  let ready;
  for (let attempt = 0; attempt < 40 && !ready; attempt++) {
    ready = await fetch(`${origin}/healthz/readiness`, { signal: AbortSignal.timeout(1_000) })
      .then(response => response.ok, () => false);
    if (!ready) await delay(500);
  }
  assert(ready, 'n8n proof container failed readiness.');
  const headers = { 'Content-Type': 'application/json', 'browser-id': proofId };
  const setup = await fetch(`${origin}/rest/owner/setup`, {
    method: 'POST', headers,
    body: JSON.stringify({
      email: 'author-proof@example.invalid', firstName: 'Author', lastName: 'Proof',
      password: `Az1!${randomBytes(20).toString('hex')}`,
    }),
  });
  assert(setup.ok, `Disposable owner setup returned ${setup.status}.`);
  const cookie = setup.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const apiKey = await fetch(`${origin}/rest/api-keys`, {
    method: 'POST', headers: { ...headers, cookie },
    body: JSON.stringify({
      label: 'Disposable Author proof', expiresAt: Math.floor(Date.now() / 1_000) + 3_600,
      scopes: ['workflow:create', 'workflow:read', 'workflow:list', 'workflow:update', 'workflow:delete', 'workflow:activate',
        'workflow:deactivate', 'execution:list', 'execution:read'],
    }),
  });
  assert(apiKey.ok, `Disposable key setup returned ${apiKey.status}.`);
  const { data } = await apiKey.json();
  assert(data.rawApiKey);
  process.env.HUB_AUTHOR_N8N_URL = origin;
  process.env.HUB_AUTHOR_N8N_CONTAINER = name;
  process.env.HUB_AUTHOR_N8N_API_KEY = data.rawApiKey;
  delete process.env.HUB_N8N_API_KEY;
  config = authorConfig();
  native = await isolatedN8n(config);
  assert.equal(native.instance, created, 'Proof never sends writes to an existing configured target.');
}

async function call(method, path, body, status = 200, role = 'ui') {
  const response = await fetch(`${hub.origin}/api/${path}`, {
    method,
    headers: { Authorization: `Bearer ${tokens[role]}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
  return data;
}

const action = (record, verb, body, status) => call('POST', `author/${record.id}/${verb}`, body, status);
const spec = {
  request: 'Create a UTC schedule every minute. Emit a JSON heartbeat: status is ready when the trigger supplies a timestamp and missing when it does not. Output numeric code 42.',
  criteria: ['Output status is ready for a timestamp input and missing without one.',
    'Output code is exactly the number 42.', 'The schedule runs every minute in UTC.'],
};

async function tested(record) {
  await action(record, 'test', { revision: 'stale' }, 409);
  return verifyTest(await action(record, 'test', { revision: record.draft.revision }));
}

async function verifyTest(tested) {
  assert.equal(tested.status, 'tested', JSON.stringify(tested.test));
  assert(tested.test.executionId, 'Expected a native execution id');
  assert(tested.test.instanceId, 'Expected an isolated runtime identity');
  assert.notEqual(tested.test.instanceId, native.instance);
  const owned = await studioContainers();
  assert(tested.test.cases.every(fixture => owned.has(fixture.instanceId)),
    'All test evidence must come from uniquely labeled containers launched by this proof.');
  assert(tested.test.checks.every(check => check.passed));
  return tested;
}

async function awaitBuild(record) {
  for (let attempt = 0; attempt < 540; attempt++) {
    const result = await call('GET', `author/${record.id}`);
    if (!['queued', 'running', 'canceling'].includes(result.operation.state)) return result;
    await delay(500);
  }
  assert.fail('Timed out waiting for the build receipt.');
}

async function start() {
  return startHub({ directory, port: 0, modules: { author: { authorRoute, startAuthor } } });
}

async function browserPage() {
  if (!browser) browser = await (await import('playwright')).chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, reducedMotion: 'reduce' });
  await page.goto(`${hub.origin}/#session=${tokens.ui}`);
  await page.getByRole('complementary', { name: 'Automation index' }).waitFor();
  return page;
}

async function submitInitialBuild() {
  if (!renderBrowser) {
    const input = { ...spec, id: randomUUID(), build: { operationId: randomUUID() } };
    return { input, request: await call('POST', 'author', input) };
  }
  const page = await browserPage();
  await page.getByRole('link', { name: 'Studio', exact: true }).click();
  await page.getByRole('button', { name: 'New request', exact: true }).click();
  await page.getByLabel('What should the workflow do?').fill(spec.request);
  await page.getByLabel('Acceptance criteria').fill(spec.criteria.join('\n'));
  const response = page.waitForResponse(response =>
    response.url() === `${hub.origin}/api/author` && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Build and test', exact: true }).click({ timeout: 45_000 });
  const request = await (await response).json();
  assert(request.id);
  await page.getByRole('heading', { name: spec.request, exact: true }).waitFor();
  await page.getByRole('region', { name: 'Build receipts' }).waitFor();
  await page.close();
  return { request, input: { ...spec, id: request.id, build: { operationId: request.operation.id } } };
}

async function reviewInBrowser(verified) {
  if (!renderBrowser) return;
  const page = await browserPage();
  await page.goto(`${hub.origin}/#automations?view=authoring&request=${verified.id}`);
  await page.getByText('Review workflow changes', { exact: true }).click();
  await page.getByText('nodes/Emit heartbeat', { exact: true }).waitFor();
  await page.getByText('Test evidence', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Publish revision', exact: true }).click({ timeout: 45_000 });
  await page.getByRole('group', { name: 'publish confirmation' }).waitFor();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'All requests' }).click();
  await page.getByRole('heading', { name: 'Automation requests' }).waitFor();
  await page.close();
  evidence.checks.push({ check: 'production UI creates build, closes, reopens review, and requires explicit publication confirmation' });
}

async function checkRestartRecovery(verified) {
  const original = JSON.parse(await readFile(join(directory, 'author', `${verified.id}.json`), 'utf8'));
  const queueAt = new Date().toISOString();
  const id = randomUUID();
  const queuedId = randomUUID();
  const interruptedId = randomUUID();
  const receipt = { ...original.operations.at(-1), createdAt: queueAt, executionId: null, finishedAt: null };
  const record = { ...original, id, status: 'drafted', test: null, publication: null, rollback: null,
    operations: [{ ...receipt, id: interruptedId, state: 'running' }] };
  const queued = { ...record, id: randomUUID(),
    operations: [{ ...receipt, id: queuedId, state: 'queued', startedAt: null }] };
  await hub.close();
  hub = null;
  const path = value => join(directory, 'author', `${value.id}.json`);
  await Promise.all([record, queued].map(value =>
    writeFile(path(value), JSON.stringify(value), { mode: 0o600 })));
  const responsesBefore = broker?.count();
  hub = await start();
  // Inspect disk without an author request to prove startup dispatch.
  let resumed;
  for (let attempt = 0; attempt < 180; attempt++) {
    resumed = JSON.parse(await readFile(path(queued), 'utf8'));
    if (!['queued', 'running'].includes(resumed.operations[0].state)) break;
    await delay(500);
  }
  assert.equal(resumed.operations[0].state, 'succeeded', JSON.stringify(resumed.operations[0]));
  assert.equal(resumed.test.revision, verified.draft.revision);
  const interrupted = await call('GET', `author/${id}`);
  assert.equal(interrupted.operation.id, interruptedId);
  assert.equal(interrupted.operation.state, 'interrupted');
  const retry = await action(interrupted, 'build', { operationId: randomUUID(), retryOf: interruptedId });
  assert.equal(retry.operation.phase, 'test');
  const completed = await verifyTest(await awaitBuild(retry));
  assert.equal(completed.operation.state, 'succeeded');
  assert.equal(completed.test.revision, verified.draft.revision);
  assert.equal(completed.buildReceipts[0].state, 'interrupted');
  assert.equal(broker?.count(), responsesBefore, 'Restart and retry reuse the review revision without another model call.');
  evidence.checks.push({ check: 'restart dispatches saved queued test without a UI; simulated interrupted test needs explicit retry',
    queuedOperationId: queuedId, interruptedOperationId: interruptedId, retryOperationId: completed.operation.id,
    testExecutionId: completed.test.executionId });
}

async function losePublicationReceipts(record, approval) {
  const fetchActual = globalThis.fetch;
  let nativeId, nativeVersion;
  const createKeys = [];
  const publishKeys = [];
  const createPath = `${config.origin}/api/v1/workflows`;
  globalThis.fetch = async (url, options) => {
    const response = await fetchActual(url, options);
    if (url === createPath && options?.method === 'POST' && response.ok) {
      const idempotencyKey = options.headers['Idempotency-Key'];
      createKeys.push(idempotencyKey);
      const operation = await response.clone().json();
      if (!nativeId) {
        nativeId = operation.id;
        throw new Error('Proof discarded the successful native create reply.');
      }
      assert.equal(operation.id, nativeId, 'n8n replayed the existing workflow instead of creating another.');
    } else if (url === `${createPath}/${nativeId}/publish` && options?.method === 'POST' && response.ok) {
      publishKeys.push(options.headers['Idempotency-Key']);
      nativeVersion = JSON.parse(options.body).versionId;
      throw new Error('Proof discarded the successful native publish reply.');
    }
    return response;
  };
  try {
    await action(record, 'publish', approval, 503);
    const { status, recovery } = await call('GET', `author/${record.id}`);
    assert.equal(status, 'recovery_required');
    assert.equal(recovery.workflowId, null);
    assert.equal(recovery.revision, approval.revision);
    await action(record, 'publish', approval, 409);
    await action(record, 'reconcile', { ...approval, operationId: 'incorrect' }, 409);
    const retry = { ...approval, operationId: recovery.operationId };
    const currentTime = Date.now;
    try {
      Date.now = () => currentTime() + 12 * 60 * 60 * 1000;
      await action(record, 'reconcile', retry, 409);
    } finally {
      Date.now = currentTime;
    }
    assert.equal(createKeys.length, 1, 'An expired operation does not replay.');
    await action(record, 'reconcile', retry, 503);
    const next = (await call('GET', `author/${record.id}`)).recovery;
    assert.equal(next.workflowId, nativeId);
    assert.equal(next.nativeVersionId, nativeVersion);
    const published = await action(record, 'reconcile', retry);
    assert.deepEqual((await action(record, 'reconcile', retry)).publication, published.publication);
    assert.deepEqual(createKeys, [`${recovery.operationId}:create`, `${recovery.operationId}:create`]);
    assert.deepEqual(publishKeys, [`${recovery.operationId}:publish`]);
    assert.equal(published.publication.operationId, recovery.operationId);
    assert.equal(published.publication.workflowId, nativeId);
    evidence.checks.push({ check: 'lost create and publish replies reconciled by native idempotency and version readback; expiry rejected',
      operationId: recovery.operationId, workflowId: nativeId, nativeVersion });
    return published;
  } finally {
    globalThis.fetch = fetchActual;
  }
}

async function loseRollbackReceipt(record) {
  const approval = { revision: record.publication.revision, approved: true };
  const fetchActual = globalThis.fetch;
  const url = `${config.origin}/api/v1/workflows/${record.publication.workflowId}/unpublish`;
  let unpublishRequests = 0;
  globalThis.fetch = async (target, options) => {
    const response = await fetchActual(target, options);
    if (target !== url || options?.method !== 'POST' || !response.ok) return response;
    unpublishRequests++;
    throw new Error('Proof discarded the successful native unpublish reply.');
  };
  try {
    await action(record, 'rollback', approval, 503);
    const { recovery } = await call('GET', `author/${record.id}`);
    assert.equal(recovery.action, 'rollback');
    const retry = { ...approval, operationId: recovery.operationId };
    const rolledBack = await action(record, 'reconcile', retry);
    assert.equal(unpublishRequests, 1, 'Verified readback reconciles rollback without another write.');
    assert.deepEqual((await action(record, 'reconcile', retry)).rollback, rolledBack.rollback);
    return rolledBack;
  } finally {
    globalThis.fetch = fetchActual;
  }
}

try {
  await bootstrap();
  studioContainers = await guardStudioContainers(directory, proofId, socket);
  if (fixtureCodex) broker = await installResponsesFixture(directory);
   hub = await start();
  tokens = Object.fromEntries(await Promise.all(['ui', 'reporter'].map(async role =>
    [role, (await readFile(join(directory, `${role}.token`), 'utf8')).trim()])));
  await call('GET', 'author', undefined, 403, 'reporter');
  assert((await call('GET', 'author?view=capabilities')).capabilities.configured);
   const { input, request } = await submitInitialBuild();
  assert.equal(request.operation.state, 'queued');
  const duplicate = await call('POST', 'author', input);
  assert.equal(duplicate.id, request.id);
  assert.equal(duplicate.operation.id, input.build.operationId);
  await call('POST', 'author', { ...input, request: 'Conflicting replay' }, 409);
   const buildResult = await awaitBuild(request);
  assert.equal(buildResult.operation.state, 'succeeded', JSON.stringify(buildResult.operation));
  const verified = await verifyTest(buildResult);
  assert(verified.diff.added.some(change => change.path.startsWith('nodes/')));
  assert(verified.draft.untestedCriteria.some(check => check.criterion === 3));
  assert.equal(verified.operation.draftRevision, verified.draft.revision);
   assert.equal(verified.operation.executionId, verified.test.executionId);
   await reviewInBrowser(verified);
  const library = await call('GET', 'author?view=library&limit=1&q=heartbeat');
  assert.equal(library.requests[0].operation.id, input.build.operationId);
  assert(!Object.hasOwn(library.requests[0], 'draft'));
  const workflows = await fetch(`${config.origin}/api/v1/workflows`, {
    headers: { 'X-N8N-API-KEY': config.key },
  });
  assert.deepEqual((await workflows.json()).data, [], 'Build and test never creates a publication workflow.');
  const approval = { revision: verified.draft.revision, approved: true };
  await action(verified, 'publish', { revision: verified.draft.revision }, 400);
  const publication = await losePublicationReceipts(verified, approval);
  const id = publication.publication.workflowId;
  const published = await native.get(id);
  assert.equal(published.active, true);
  assert.equal(published.activeVersionId, publication.publication.nativeVersionId);
  evidence.checks.push({ check: 'request → Codex response → reviewed diff → isolated test → approved publication',
    requestId: request.id, buildOperationId: input.build.operationId, workflowId: id, versionId: published.activeVersionId,
    operationId: publication.publication.operationId,
    cases: verified.test.cases.map(({ name, instanceId, executionId }) => ({ name, instanceId, executionId })),
    assertions: verified.test.checks.map(({ criterion, expected, actual }) => ({ criterion, expected, actual })),
  });
  await checkRestartRecovery(verified);

   const repairInput = {
     id: randomUUID(), build: { operationId: randomUUID() },
     request: 'Keep the original UTC heartbeat and its status and code. Extend the JSON output with repaired: true.',
     criteria: ['The emitted output includes repaired as boolean true.'],
   };
   const repair = await action(publication, 'repair', repairInput);
   assert.equal(repair.parentId, publication.id);
   assert.equal(repair.operation.state, 'queued');
   assert.equal((await action(publication, 'repair', repairInput)).id, repair.id);
   await action(publication, 'repair', { ...repairInput, request: 'Conflicting repair' }, 409);
   assert.equal((await native.get(id)).activeVersionId, published.activeVersionId);
   const testedRepair = await verifyTest(await awaitBuild(repair));
   assert(testedRepair.test.checks.some(check => check.criterion === 4 && check.passed));
   const revision = testedRepair.draft.revision;
   await action(testedRepair, 'publish', { revision, approved: true }, 400);
   await action(testedRepair, 'publish', { revision, approved: true, strategy: 'sibling' }, 400);
   const updated = await action(testedRepair, 'publish', { revision, approved: true, strategy: 'dual-run-sibling' });
  assert.notEqual(updated.publication.workflowId, id);
  assert.equal(updated.publication.previousWorkflowId, id);
  assert.notEqual(updated.publication.nativeVersionId, published.activeVersionId);
  await action(updated, 'rollback', { revision: updated.publication.revision }, 400);
   const rolledBack = await loseRollbackReceipt(updated);
  assert.equal(rolledBack.status, 'rolled_back');
  const restored = await native.get(id);
  assert.equal(restored.activeVersionId, published.activeVersionId);
  assert.deepEqual(workflowBody(restored), workflowBody(published));
  assert.equal((await native.get(updated.publication.workflowId)).active, false);
  evidence.checks.push({ check: 'approved repair publishes separate versioned sibling; rollback unpublishes sibling and leaves original unchanged',
    repairedRequestId: repair.id, executionId: testedRepair.test.executionId, preservedVersionId: restored.activeVersionId,
    strategy: updated.publication.strategy, rollbackOperationId: rolledBack.rollback.operationId });

  const fresh = await call('POST', 'author', { ...spec, workflowId: id });
  const secondDraft = await action(fresh, 'draft');
  await tested(secondDraft);
  const outsideEdit = { ...workflowBody(restored), name: 'External edit to authoring proof' };
  const outside = await fetch(`${config.origin}/api/v1/workflows/${id}?publishIfActive=false`, {
    method: 'PUT', headers: { 'X-N8N-API-KEY': config.key, 'Content-Type': 'application/json' },
    body: JSON.stringify(outsideEdit),
  });
  assert(outside.ok, `Synthetic external fixture edit failed: ${outside.status}`);
  await action(secondDraft, 'publish', { revision: secondDraft.draft.revision, approved: true, strategy: 'dual-run-sibling' }, 409);
  await action(publication, 'rollback', { revision: publication.publication.revision, approved: true }, 409);
  assert.equal((await native.get(id)).name, outsideEdit.name);
  assert.equal((await action(publication, 'monitor')).monitor.health, 'drifted');
  evidence.checks.push({ check: 'outside edit preserved; stale publication and rollback refused; monitor reports drift', workflowId: id });

  const second = await call('POST', 'author', spec);
  const secondReady = await tested(await action(second, 'draft'));
  const secondPub = await action(secondReady, 'publish', { revision: secondReady.draft.revision, approved: true });
  let health;
  for (let i = 0; i < 38; i++) {
    health = (await action(secondPub, 'monitor')).monitor;
    if (health.health === 'healthy') break;
    await delay(2_000);
  }
  assert.equal(health.health, 'healthy', JSON.stringify(health));
  const activeExecution = await native.execution(health.executions[0].id);
  const result = activeExecution.data.resultData;
  const output = result.runData[result.lastNodeExecuted].at(-1).data.main[0][0].json;
  assert.equal(output.status, 'ready', 'The real scheduled trigger supplied its timestamp.');
  assert.equal(output.code, 42);
  const secondRollback = await action(secondPub, 'rollback', { revision: secondPub.publication.revision, approved: true });
  assert.equal(secondRollback.status, 'rolled_back');
  assert.equal((await native.get(secondPub.publication.workflowId)).active, false);
  const feed = await call('GET', 'events', undefined, 200, 'reporter');
  assert(feed.events.some(event => event.source === 'author' && event.status === 'published'));
  evidence.checks.push({ check: 'real scheduled execution observed healthy; approved rollback unpublishes new workflow',
    workflowId: secondPub.publication.workflowId, executionId: health.executions[0].id,
    output, rollbackOperationId: secondRollback.rollback.operationId });
  if (broker) {
    assert.equal(broker.count(), 4, 'All four drafts must traverse the local Responses fixture through Codex.');
    evidence.codexFixtureRequests = broker.count();
  }
  await writeFile(join(directory, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  console.log(`Authoring proof: ${join(directory, 'evidence.json')}`);
} finally {
  await browser?.close();
  await hub?.close();
  await broker?.close();
  const [inspection] = JSON.parse(await docker('inspect', created));
  assert.equal(inspection.Config.Labels[proofLabel], proofId);
  await docker('rm', '-f', created);
}
