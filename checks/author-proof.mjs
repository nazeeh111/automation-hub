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

const firstUse = process.argv.includes('--first-use');
const liveCodex = process.argv.includes('--live-codex');
assert(!liveCodex || (firstUse && !process.argv.includes('--fixture-codex')),
  '--live-codex requires --first-use and cannot be combined with --fixture-codex.');
const fixtureCodex = (firstUse && !liveCodex) || process.argv.includes('--fixture-codex');
const renderBrowser = firstUse || process.argv.includes('--browser');
const proofId = randomUUID();
const proofRoot = resolve('.data/author-fixture');
await mkdir(proofRoot, { recursive: true, mode: 0o700 });
const directory = await mkdtemp(join(proofRoot, 'proof-'));

const name = `automation-hub-author-proof-${proofId}`;
const proofLabel = 'com.automation-hub.author.proof-run';
const socket = await localDockerSocket();
const docker = (...args) => run('docker', ['--host', socket, ...args]);
let created, hub, tokens, config, native, broker, studioContainers, browser;
const evidence = {
  proofId, publicationInstance: null,
  codex: fixtureCodex ? 'actual Codex CLI with local deterministic Responses fixture' : 'live Codex CLI',
  checks: [],
};

async function bootstrap() {
  created = (await docker(
    'run', '-d', '--pull', 'never', '--name', name, '--label', `${proofLabel}=${proofId}`,
    '--label', 'com.automation-hub.author.isolated=true', '-p', '127.0.0.1::5678',
    '-e', 'N8N_SECURE_COOKIE=false', '-e', 'N8N_DIAGNOSTICS_ENABLED=false',
    '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false', '-e', 'GENERIC_TIMEZONE=UTC',
    '-e', 'N8N_USE_WORKFLOW_PUBLICATION_SERVICE=false', '-e', 'N8N_SCHEDULER_ENABLED=false',
    '-e', 'N8N_MULTI_MAIN_SETUP_ENABLED=false', verifiedImage,
  )).trim();
  evidence.publicationInstance = created;
  const [inspection] = JSON.parse(await docker('inspect', created));
  assert.equal(inspection.Id, created);
  assert.equal(inspection.Name, `/${name}`);
  assert.equal(inspection.Config.Labels[proofLabel], proofId);
  assert.equal(inspection.Mounts.length, 0, 'Disposable publisher must have fresh container-local state.');
  const [bind] = inspection.NetworkSettings.Ports['5678/tcp'];
  assert.equal(bind.HostIp, '127.0.0.1');
  const origin = `http://127.0.0.1:${bind.HostPort}`;
  let ready;
  const readinessDeadline = performance.now() + 90_000;
  while (!ready && performance.now() < readinessDeadline) {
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
      scopes: ['workflow:create', 'workflow:read', 'workflow:list', 'workflow:update', 'workflow:activate',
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
  request: 'Create a UTC schedule every five seconds. Emit a JSON heartbeat: status is ready when the trigger supplies a timestamp and missing when it does not. Output numeric code 42.',
  criteria: ['Output status is ready for a timestamp input and missing without one.',
    'Output code is exactly the number 42.', 'The schedule runs every five seconds in UTC.'],
};

async function tested(record) {
  await action(record, 'test', { revision: 'stale' }, 409);
  return verifyTest(await action(record, 'test', { revision: record.draft.revision }));
}

async function verifyTest(tested) {
  assert.equal(tested.status, 'tested', JSON.stringify(tested.test));
  assert(tested.test.executionId, 'Expected a native execution id');
  assert(tested.test.instanceId, 'Expected an isolated runtime identity');
  assert.notEqual(tested.test.instanceId, native?.instance);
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

async function scheduledHeartbeat(record, { after = 0, repaired = false } = {}) {
  for (let attempt = 0; attempt < 38; attempt++) {
    const { monitor } = await action(record, 'monitor');
    const run = monitor.executions.find(run => run.status === 'success' && Date.parse(run.startedAt) > after);
    if (monitor.health === 'healthy' && run) {
      const execution = await native.execution(run.id);
      assert.equal(execution.workflowId, record.publication.workflowId);
      assert.equal(execution.mode, 'trigger');
      const result = execution.data.resultData;
      const source = result.runData[record.draft.boundaries.trigger][0].data.main[0][0].json.timestamp;
      assert.match(source, /(?:Z|\+00:00)$/, 'n8n emitted the real trigger timestamp in UTC.');
      const output = result.runData[result.lastNodeExecuted].at(-1).data.main[0][0].json;
      assert.equal(output.status, 'ready', 'The real scheduled trigger supplied its timestamp.');
      assert.equal(output.code, 42);
      assert.equal(output.repaired, repaired ? true : undefined);
      return { executionId: run.id, startedAt: run.startedAt, triggerTimestamp: source, output };
    }
    await delay(2_000);
  }
  assert.fail(`No successful scheduled heartbeat for ${record.publication.workflowId}.`);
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
  const build = page.getByRole('button', { name: 'Build and test', exact: true });
  if (firstUse) {
    await page.getByText(/Build and test uses local fixtures/).waitFor({ timeout: 45_000 });
    await page.getByText('Target a workflow by ID', { exact: true }).click();
    const target = page.getByLabel('Existing n8n workflow ID (optional)');
    await target.fill('synthetic-workflow');
    await build.waitFor({ state: 'hidden' });
    await target.clear();
  }
  await page.getByLabel('What should the workflow do?').fill(spec.request);
  await page.getByLabel('Acceptance criteria').fill(spec.criteria.join('\n'));
  const response = page.waitForResponse(response =>
    response.url() === `${hub.origin}/api/author` && response.request().method() === 'POST');
  await build.click({ timeout: 45_000 });
  const request = await (await response).json();
  assert(request.id);
  await page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).get('request') === request.id);
  await page.getByRole('region', { name: 'Build receipts' }).waitFor();
  await page.close();
  return { request, input: { ...spec, id: request.id, build: { operationId: request.operation.id } } };
}

async function reviewInBrowser(verified) {
  if (!renderBrowser) return;
  const page = await browserPage();
  await page.goto(`${hub.origin}/#automations?view=authoring&request=${verified.id}`);
  await page.getByText('Review workflow changes', { exact: true }).click();
  const addedNode = verified.diff.added.find(change => change.path.startsWith('nodes/'));
  await page.getByText(addedNode.path, { exact: true }).waitFor();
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

async function confirmInBrowser(record, { name, confirmation, actionName, body, expectedStatus = 200, originalVersion }) {
  if (!renderBrowser) return action(record, actionName, body, expectedStatus);
  const page = await browserPage();
  try {
    await page.goto(`${hub.origin}/#automations?view=authoring&request=${record.id}`);
    await page.getByRole('button', { name, exact: true }).click();
    const group = page.getByRole('group', { name: `${actionName} confirmation` });
    if (originalVersion) await group.getByText(originalVersion, { exact: true }).waitFor();
    const response = page.waitForResponse(response =>
      response.url() === `${hub.origin}/api/author/${record.id}/${actionName}` && response.request().method() === 'POST');
    await group.getByRole('button', { name: confirmation, exact: true }).click();
    const accepted = await response;
    assert.deepEqual(accepted.request().postDataJSON(), body);
    assert.equal(accepted.status(), expectedStatus);
    return await accepted.json();
  } finally {
    await page.close();
  }
}

async function checkCutover(original, replacement) {
  const originalId = original.publication.workflowId;
  const originalVersion = original.publication.nativeVersionId;
  const before = await scheduledHeartbeat(original);
  const approval = { revision: replacement.draft.revision, approved: true, strategy: 'cutover' };
  await action(replacement, 'publish', { ...approval, revision: 'stale' }, 409);
  await action(replacement, 'publish', { ...approval, approved: false }, 400);
  assert.equal((await native.get(originalId)).activeVersionId, originalVersion);

  const fetchActual = globalThis.fetch;
  const mutations = [];
  const publishAttempts = [];
  let replacementId, delayedPublish, releasePublish = false;
  globalThis.fetch = async (url, options) => {
    const key = options?.headers?.['Idempotency-Key'];
    if (options?.method === 'POST' && replacementId && url === `${config.origin}/api/v1/workflows/${replacementId}/publish`) {
      publishAttempts.push(key);
      if (!releasePublish) {
        if (delayedPublish) return new Response('{}', { status: 409 });
        delayedPublish = { url, options: { ...options, signal: undefined } };
        throw new Error('Proof timed out before the replacement activation completed.');
      }
    }
    const response = await fetchActual(url, options);
    if (options?.method !== 'POST' || !response.ok || !url.startsWith(`${config.origin}/api/v1/workflows`)) return response;
    if (url === `${config.origin}/api/v1/workflows`) {
      replacementId = (await response.clone().json()).id;
      return response;
    }
    const [originalWorkflow, replacementWorkflow] = await Promise.all([native.get(originalId), native.get(replacementId)]);
    assert(!(originalWorkflow.active && replacementWorkflow.active), 'No native cutover mutation leaves both workflows active.');
    if (mutations.some(mutation => mutation.key === key)) return response;
    mutations.push({ key, original: originalWorkflow.activeVersionId, replacement: replacementWorkflow.activeVersionId });
    if (mutations.length === 1 || mutations.length === 3) throw new Error('Proof discarded a successful native write response.');
    return response;
  };
  try {
    await confirmInBrowser(replacement, { name: 'Review cutover', confirmation: 'Pause original and activate replacement',
      actionName: 'publish', body: approval, expectedStatus: 503, originalVersion });
    assert(mutations[0].key.endsWith(':pause-original'));
    assert.deepEqual([mutations[0].original, mutations[0].replacement], [null, null]);
    const { recovery } = await call('GET', `author/${replacement.id}`);
    assert.equal(recovery.phase, 'pause-original');
    assert.equal(recovery.canRestoreOriginal, true);
    const resume = { revision: recovery.revision, operationId: recovery.operationId, approved: true };
    const reconcile = expectedStatus => confirmInBrowser(replacement, { name: 'Review reconciliation',
      confirmation: 'Confirm reconciliation', actionName: 'reconcile', body: resume, expectedStatus });
    await reconcile(503);
    const held = (await call('GET', `author/${replacement.id}`)).recovery;
    assert.equal(held.operationId, recovery.operationId);
    assert.equal(held.phase, 'publish');
    assert.equal(held.canRestoreOriginal, false);
    const restore = { ...resume, restoreOriginal: true };
    assert.equal((await action(replacement, 'reconcile', restore, 409)).code, 'cutover_publish_unsettled');
    await reconcile(409);
    assert.equal((await native.get(originalId)).activeVersionId, null);
    assert.equal((await native.get(replacementId)).activeVersionId, null);
    releasePublish = true;
    const completed = await fetch(delayedPublish.url, delayedPublish.options);
    assert.equal(completed.ok, true);
    assert.equal((await action(replacement, 'reconcile', restore, 409)).code, 'cutover_publish_unsettled');
    const revised = await reconcile(200);
    assert.deepEqual(publishAttempts, Array(4).fill(`${recovery.operationId}:publish`));
    assert.equal(revised.publication.strategy, 'cutover');
    assert.equal(revised.publication.workflowId, replacementId);
    assert.equal(revised.publication.original.versionId, originalVersion);
    assert.equal(mutations[1].original, null);
    assert.equal(mutations[1].replacement, revised.publication.nativeVersionId);
    const cutoverAt = Date.parse(revised.publication.publishedAt);
    const during = await scheduledHeartbeat(revised, { after: cutoverAt, repaired: true });
    assert.equal((await action(revised, 'monitor')).monitor.originalState, 'inactive');
    assert(!(await native.executions(originalId)).some(run => Date.parse(run.startedAt) > cutoverAt));

    const rollback = { revision: revised.publication.revision, approved: true };
    await action(revised, 'rollback', { ...rollback, revision: 'stale' }, 409);
    await confirmInBrowser(revised, { name: 'Roll back cutover', confirmation: 'Confirm rollback',
      actionName: 'rollback', body: rollback, expectedStatus: 503, originalVersion });
    const pending = (await call('GET', `author/${revised.id}`)).recovery;
    assert.equal(pending.phase, 'stop-replacement');
    assert.deepEqual([mutations[2].original, mutations[2].replacement], [null, null]);
    const rolledBack = await confirmInBrowser(revised, { name: 'Review reconciliation', confirmation: 'Confirm reconciliation',
      actionName: 'reconcile', body: { ...rollback, operationId: pending.operationId } });
    assert.equal(rolledBack.status, 'rolled_back');
    assert.equal(rolledBack.rollback.restoredVersionId, originalVersion);
    assert.deepEqual([mutations[3].original, mutations[3].replacement], [originalVersion, null]);
    assert.deepEqual(mutations.map(({ key }) => key.split(':').at(-1)),
      ['pause-original', 'publish', 'stop-replacement', 'restore-original']);
    const rollbackAt = Date.parse(rolledBack.rollback.rolledBackAt);
    const after = await scheduledHeartbeat(original, { after: rollbackAt });
    assert(!(await native.executions(replacementId)).some(run => Date.parse(run.startedAt) > rollbackAt));
    evidence.checks.push({ check: 'exclusive cutover and rollback with durable reconciliation after lost native replies and delayed activation',
      originalId, originalVersion, replacementId, replacementVersion: revised.publication.nativeVersionId,
      before, during, after, mutations, browser: renderBrowser,
      delayedPublish: { restoreWithheldBeforeAndAfterNativeCompletion: true, sameKeyAttempts: publishAttempts.length },
      originalMonitorState: 'inactive' });
  } finally {
    globalThis.fetch = fetchActual;
  }
}

async function verifyInitialBuild() {
  const { input, request } = await submitInitialBuild();
  assert.equal(request.operation.state, 'queued');
  const duplicate = await call('POST', 'author', input);
  assert.equal(duplicate.id, request.id);
  assert.equal(duplicate.operation.id, input.build.operationId);
  await call('POST', 'author', { ...input, request: 'Conflicting replay' }, 409);
  const buildResult = await awaitBuild(request);
  if (buildResult.operation.state !== 'succeeded') {
    evidence.checks.push({ check: 'initial build stopped before publication', requestId: request.id,
      operationId: buildResult.operation.id, state: buildResult.operation.state,
      phase: buildResult.operation.phase, errorCode: buildResult.operation.error?.code });
    await writeFile(join(directory, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
    console.log(`Authoring proof receipt: ${join(directory, 'evidence.json')}`);
  }
  assert.equal(buildResult.operation.state, 'succeeded', JSON.stringify(buildResult.operation));
  const verified = await verifyTest(buildResult);
  assert(verified.diff.added.some(change => change.path.startsWith('nodes/')));
  assert(verified.draft.untestedCriteria.some(check => check.criterion === 3));
  assert.equal(verified.operation.draftRevision, verified.draft.revision);
  assert.equal(verified.operation.executionId, verified.test.executionId);
  return { input, request, verified };
}

async function verifyFirstUse(verified) {
  assert.equal(verified.draft.publicationBound, false);
  assert.equal(verified.publication, null);
  assert.equal(verified.test.revision, verified.draft.revision);
  if (liveCodex) {
    const { nodes, settings } = verified.draft.workflow;
    const trigger = nodes.find(node => node.name === verified.draft.boundaries.trigger);
    assert.equal(trigger.type, 'n8n-nodes-base.scheduleTrigger');
    assert.equal(settings.timezone, 'UTC');
    const [interval, ...others] = trigger.parameters.rule.interval;
    assert.equal(others.length, 0);
    assert(interval.field === 'seconds' && interval.secondsInterval === 5 ||
      interval.field === 'cronExpression' && interval.expression === '*/5 * * * * *',
    'Live proposal must configure a single five-second schedule.');
    const outputs = new Map(verified.draft.cases.map(({ name, input }) =>
      [name, typeof input[0]?.timestamp === 'string' ? 'ready' : 'missing']));
    const { checks } = verified.test;
    const value = (check, key) => check.field.length === 1 && check.field[0] === key ? check.actual :
      check.field.length === 0 ? check.actual?.[key] : undefined;
    for (const expected of ['ready', 'missing']) {
      assert(checks.some(check => check.criterion === 1 && check.item === 0 &&
        outputs.get(check.case) === expected && value(check, 'status') === expected),
      `Live proposal must demonstrate ${expected} from the corresponding native fixture input.`);
    }
    assert(checks.some(check => check.criterion === 2 && value(check, 'code') === 42),
      'Live proposal must demonstrate the native numeric code.');
  } else {
    assert.equal(verified.test.cases.length, 2);
    assert.equal(verified.test.checks.length, 3);
  }
  const page = await browserPage();
  await page.goto(`${hub.origin}/#automations?view=authoring&request=${verified.id}`);
  await page.getByText('Isolated run passed', { exact: true }).waitFor();
  await page.getByText(/This draft has no publication target/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Publish revision' }).count(), 0);
  await page.close();
  const denial = await action(verified, 'publish', { revision: verified.draft.revision, approved: true }, 409);
  assert.equal(denial.code, 'publication_binding_required');
  evidence.checks.push({
    check: 'rendered untargeted build and test without a publication engine',
    requestId: verified.id, buildOperationId: verified.operation.id, engineVersion: verified.draft.validation.engineVersion,
    publicationBound: verified.draft.publicationBound, publicationRejected: denial.code,
    cases: verified.test.cases.map(({ name, instanceId, executionId }) => ({ name, instanceId, executionId })),
    assertions: verified.test.checks.map(({ criterion, expected, actual }) => ({ criterion, expected, actual })),
  });
}

async function verifyPublicationLifecycle({ input, request, verified }) {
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
  await checkCutover(publication, testedRepair);
  const restored = await native.get(id);
  assert.equal(restored.active, true);
  assert.equal(restored.activeVersionId, published.activeVersionId);
  assert.deepEqual(workflowBody(restored), workflowBody(published));

  const fresh = await call('POST', 'author', { ...spec, workflowId: id });
  const secondDraft = await action(fresh, 'draft');
  await tested(secondDraft);
  const outsideEdit = { ...workflowBody(restored), name: 'External edit to authoring proof' };
  const outside = await fetch(`${config.origin}/api/v1/workflows/${id}?publishIfActive=false`, {
    method: 'PUT', headers: { 'X-N8N-API-KEY': config.key, 'Content-Type': 'application/json' },
    body: JSON.stringify(outsideEdit),
  });
  assert(outside.ok, `Synthetic external fixture edit failed: ${outside.status}`);
  await action(secondDraft, 'publish', { revision: secondDraft.draft.revision, approved: true, strategy: 'cutover' }, 409);
  await action(publication, 'rollback', { revision: publication.publication.revision, approved: true }, 409);
  assert.equal((await native.get(id)).name, outsideEdit.name);
  assert.equal((await action(publication, 'monitor')).monitor.health, 'drifted');
  evidence.checks.push({ check: 'outside edit preserved; stale publication and rollback refused; monitor reports drift', workflowId: id });

  const second = await call('POST', 'author', spec);
  const secondReady = await tested(await action(second, 'draft'));
  const secondPub = await action(secondReady, 'publish', { revision: secondReady.draft.revision, approved: true });
  const scheduled = await scheduledHeartbeat(secondPub);
  const secondRollback = await loseRollbackReceipt(secondPub);
  assert.equal(secondRollback.status, 'rolled_back');
  assert.equal((await native.get(secondPub.publication.workflowId)).active, false);
  const feed = await call('GET', 'events', undefined, 200, 'reporter');
  assert(feed.events.some(event => event.source === 'author' && event.status === 'published'));
  evidence.checks.push({ check: 'real scheduled execution observed healthy; approved rollback unpublishes new workflow',
    workflowId: secondPub.publication.workflowId, ...scheduled, rollbackOperationId: secondRollback.rollback.operationId });
}

try {
  if (firstUse) {
    for (const key of ['HUB_AUTHOR_N8N_URL', 'HUB_AUTHOR_N8N_CONTAINER', 'HUB_AUTHOR_N8N_API_KEY',
      'HUB_N8N_URL', 'HUB_N8N_API_KEY', 'HUB_N8N_MCP_TOKEN']) delete process.env[key];
  } else {
    await bootstrap();
  }
  studioContainers = await guardStudioContainers(directory, proofId, socket);
  if (fixtureCodex) broker = await installResponsesFixture(directory, { untargeted: firstUse });
  hub = await start();
  tokens = Object.fromEntries(await Promise.all(['ui', 'reporter'].map(async role =>
    [role, (await readFile(join(directory, `${role}.token`), 'utf8')).trim()])));
  await call('GET', 'author', undefined, 403, 'reporter');
  const { capabilities } = await call('GET', 'author?view=capabilities');
  if (firstUse) {
    assert.equal(capabilities.studioReady, true);
    assert.equal(capabilities.localDraftReady, true);
    assert.equal(capabilities.publicationReady, false);
  } else {
    assert(capabilities.configured);
  }
  const initial = await verifyInitialBuild();
  if (firstUse) await verifyFirstUse(initial.verified);
  else await verifyPublicationLifecycle(initial);
  if (broker) {
    assert.equal(broker.count(), firstUse ? 1 : 4, 'Each draft must traverse the local Responses fixture through Codex.');
    evidence.codexFixtureRequests = broker.count();
  }
  await writeFile(join(directory, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  console.log(`Authoring proof: ${join(directory, 'evidence.json')}`);
} finally {
  await browser?.close();
  await hub?.close();
  await broker?.close();
  if (created) {
    const [inspection] = JSON.parse(await docker('inspect', created));
    assert.equal(inspection.Config.Labels[proofLabel], proofId);
    await docker('rm', '-f', created);
  }
}
