import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { startWorkers, workerRoute } from '../hub/workers/service.mjs';
import { scopedResponse } from '../hub/workers/network.mjs';

process.env.HUB_WORKER_FIXTURES = '1';
const api = '/api/workers';
const suffix = (run, item) => `/runs/${run}/items/${item}`;
const inputItem = (id, worker, input) => ({ id, worker, input });

async function workspace(t) {
  const directory = await realpath(await mkdtemp(join(process.env.WORKER_PROOF_TMP ?? tmpdir(), 'worker-proof-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const send = (method, path, body, role = 'runtime', extra = {}) => workerRoute({
    method, path: api + path, body, role, directory, ...extra,
  });
  const create = (runId, items) => send('POST', '/runs', { runId, items });
  const step = (runId, id, revision = 0, extra) =>
    send('POST', `${suffix(runId, id)}/step`, { revision }, 'runtime', extra);
  const get = (runId, id) => send('GET', suffix(runId, id)).then(response => response.item);
  return { directory, send, create, step, get };
}

async function assertInterruptedStep(directory, run, item, { env = process.env, interruptAtClaim = true } = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { workerRoute } from ${JSON.stringify(new URL('../hub/workers/service.mjs', import.meta.url).href)};
    const [directory, run, item, interruptAtClaim] = process.argv.slice(1);
    await workerRoute({
      method: 'POST', path: '/api/workers/runs/' + run + '/items/' + item + '/step',
      body: { revision: 0 }, directory, role: 'runtime',
      emit(event) {
        if (interruptAtClaim === 'true' && event.runId === run && event.itemId === item && event.status === 'running') {
          process.kill(process.pid, 'SIGKILL');
        }
      },
    });
  `, directory, run, item, String(interruptAtClaim)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, 'SIGKILL', `Worker fixture exited with code ${code} rather than being interrupted.\n${stderr}`);
}

test('scoped roles validate routes and inputs before any worker executes', async t => {
  const { send, create, step } = await workspace(t);
  await assert.rejects(send('GET', '/runs', undefined, 'operator'), { status: 403 });
  await assert.rejects(send('GET', '/runs/a/unknown'), { status: 404 });
  const { workers } = await send('GET', '');
  assert.deepEqual(workers.map(worker => worker.kind), ['script', 'api', 'browser', 'codex', 'browser', 'script']);
  const items = [inputItem('a', 'script.normalize', { text: 'hello', review: true })];
  await assert.rejects(send('POST', '/runs', { runId: 'roles', items }, 'ui'), { status: 403 });
  await assert.rejects(create('roles', [inputItem('a', 'script.normalize', {
    text: 'hello', executable: '/bin/sh',
  })]), { status: 400 });
  await assert.rejects(create('roles', [inputItem('a', 'api.receipt', {
    text: 'hello', url: 'http://127.0.0.1',
  })]), { status: 400 });
  await assert.rejects(create('roles', [inputItem('a', 'browser.review', {
    text: 'hello', url: 'https://example.invalid/',
  })]), { status: 400 });
  await assert.rejects(create('roles', [inputItem('a', 'codex.fixture', {
    text: 'hello', provider: 'custom',
  })]), { status: 400 });
  await assert.rejects(create('roles', [inputItem('a', 'constructor', { text: 'hello' })]), { status: 400 });
  await assert.rejects(create('roles', [...items, ...items]), { status: 400 });
  await create('roles', items);
  await assert.rejects(send('POST', `${suffix('roles', 'a')}/step`, { revision: 0 }, 'ui'), { status: 403 });
  await assert.rejects(send('POST', '/runs/roles/cancel', { revision: 0 }), { status: 403 });
  await assert.rejects(step('roles', 'a', 1), { status: 409 });
  const { item } = await step('roles', 'a');
  await assert.rejects(send('GET', `${suffix('roles', 'a')}/handoff`), { status: 403 });
  await assert.rejects(send('POST', `${suffix('roles', 'a')}/input`, {
    revision: item.revision, requestId: item.request.id, answer: 'ignored',
  }), { status: 403 });
});

test('native scopes require explicit matching correlation and preserve the original batch identity', async t => {
  const env = ['HUB_N8N_URL', 'HUB_N8N_INSTANCE_ID', 'HUB_N8N_API_KEY', 'HUB_N8N_MCP_TOKEN'];
  const previous = Object.fromEntries(env.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of env) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.HUB_N8N_URL = 'http://127.0.0.1:1';
  process.env.HUB_N8N_INSTANCE_ID = 'worker-scope-fixture';
  delete process.env.HUB_N8N_API_KEY;
  delete process.env.HUB_N8N_MCP_TOKEN;

  const { directory, send, create, step } = await workspace(t);
  const items = [inputItem('exact', 'script.normalize', { text: 'review me', review: true })];
  const provider = { workflowId: 'workflow', executionId: '100' };
  const body = { runId: 'batch', items, provider };
  const { run } = await send('POST', '/runs', body);
  const { instanceId } = run.provider;
  const query = fields => ({ query: new URLSearchParams({ instanceId, ...fields }) });
  const scoped = fields => send('GET', '/scoped', undefined, 'ui', query(fields));
  const resume = (runId, nativeExecution, role) =>
    send('POST', `/runs/${runId}/resume`, { provider: nativeExecution }, role);
  const next = { workflowId: 'resume-workflow', executionId: '101' };

  assert.equal((await create('legacy', items)).run.provider, null);
  assert.equal((await resume('legacy', provider)).run.provider, null);
  await assert.rejects(resume('batch', next, 'ui'), { status: 403 });
  await assert.rejects(send('POST', '/runs', { ...body, provider: { ...provider, instanceId } }), { status: 400 });
  await assert.rejects(send('POST', '/runs', { ...body, provider: next }), { status: 409 });
  assert.deepEqual((await send('POST', '/runs', body)).run, run);
  assert.deepEqual((await resume('batch', next)).run, run);
  assert.deepEqual((await resume('batch', next)).run, run);
  await step('batch', 'exact');
  await step('legacy', 'exact');
  await startWorkers({ directory });
  const match = await scoped({ ...next, verify: '1' });
  assert.deepEqual(match.runs.map(row => [row.id, row.participation]), [['batch', ['resume']]]);
  assert.deepEqual(match.runs[0].provider, run.provider);
  assert.deepEqual(match.counts, { waiting_input: 1 });
  assert.deepEqual(match.attention.map(row => row.itemPath), ['/api/workers/runs/batch/items/exact']);
  assert.deepEqual(match.nativeExecution, { state: 'unavailable', workflowId: null, executionId: null, versionId: null });
  assert.deepEqual((await scoped({ workflowId: provider.workflowId, executionId: next.executionId })).runs, []);
  assert.deepEqual((await scoped({ ...provider, instanceId: 'another-instance' })).runs, []);
  process.env.HUB_N8N_INSTANCE_ID = 'different-worker-scope-fixture';
  await assert.rejects(resume('batch', next), { status: 409 });
  assert.deepEqual((await scoped(provider)).runs, []);
});

test('320 synthetic inputs persist, paginate and replay without a duplicate step', async t => {
  const { create, send, step, get } = await workspace(t);
  const items = Array.from({ length: 320 }, (_, index) => inputItem(
    `row-${String(index).padStart(3, '0')}`, 'script.normalize', { text: `  synthetic   row ${index}  ` },
  ));
  await create('batch', items);
  assert.deepEqual((await create('batch', items)).run.counts, { queued: 320 });
  await assert.rejects(create('batch', items.toReversed()), { status: 409 });
  const readAll = async () => {
    let cursor;
    const read = [];
    do {
      const query = new URLSearchParams({ limit: '37', ...(cursor ? { after: cursor } : {}) });
      const page = await send('GET', '/runs/batch', undefined, 'ui', { query });
      read.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return read;
  };
  assert.deepEqual((await readAll()).map(item => item.id), items.map(item => item.id));
  for (let index = 0; index < items.length; index += 8) {
    await Promise.all(items.slice(index, index + 8).map(entry => step('batch', entry.id)));
  }
  const completed = await readAll();
  assert.equal(completed.length, 320);
  completed.forEach((item, index) => {
    assert.equal(item.status, 'completed');
    assert.equal(item.attempt, 1);
    assert.equal(item.result.normalized, `synthetic row ${index}`);
  });
  assert.deepEqual((await send('GET', '/runs/batch')).run.counts, { completed: 320 });
  assert.deepEqual((await step('batch', items[0].id)).item, completed[0]);
  assert.deepEqual(await get('batch', items[0].id), completed[0]);
});

test('duplicate in-flight delivery only claims one step; cancel fences the late result and restart keeps completed work', async t => {
  const { create, send, step, get } = await workspace(t);
  await create('cancel', [
    inputItem('done', 'script.normalize', { text: 'done' }),
    inputItem('busy', 'script.normalize', { text: 'busy' }),
  ]);
  const { item: done } = await step('cancel', 'done');
  const first = step('cancel', 'busy');
  const second = await step('cancel', 'busy');
  assert.equal(second.item.status, 'running');
  assert.equal(second.item.attempt, 1);
  const canceled = await send('POST', '/runs/cancel/cancel', { revision: 0 }, 'ui');
  assert.equal(canceled.run.status, 'canceled');
  assert.equal((await first).item.status, 'canceled');
  assert.deepEqual(await get('cancel', 'done'), done);
  const restarted = await send('POST', '/runs/cancel/restart', { revision: canceled.run.revision }, 'ui');
  assert.deepEqual(restarted.run.counts, { completed: 1, queued: 1 });
  const busy = await get('cancel', 'busy');
  assert.equal((await step('cancel', 'busy')).item.status, 'queued');
  assert.equal((await step('cancel', 'busy', busy.revision)).item.attempt, 2);
  assert.deepEqual(await get('cancel', 'done'), done);
});

test('browser handoff survives a canceled checkpoint, matches exact item and resumes only on a subsequent step', async t => {
  const { create, send, step, get } = await workspace(t);
  const literal = '<img src="https://example.invalid/" onerror="alert(1)">& text';
  await create('browser', [
    inputItem('browser', 'browser.review', { text: literal }),
    inputItem('script', 'script.normalize', { text: 'original', review: true }),
  ]);
  const { item: original } = await step('browser', 'browser');
  assert.equal(original.status, 'waiting_input', JSON.stringify(original.error));
  assert.equal(original.request.screen, undefined);
  const { item: script } = await step('browser', 'script');
  const handoffPath = `${suffix('browser', 'browser')}/handoff`;
  const handoff = await send('GET', handoffPath, undefined, 'ui');
  assert.deepEqual(handoff, {
    runId: 'browser', itemId: 'browser', revision: original.revision,
    request: { id: original.request.id, operationId: 'browser/browser', kind: 'browser',
      prompt: 'Review the browser text and enter the exact text to confirm.',
      screen: { title: 'Review text', text: literal } },
  });
  const input = (id, decision, answer) => send('POST', `${suffix('browser', id)}/input`, {
    revision: decision.revision, requestId: decision.request.id, answer,
  }, 'ui');
  await assert.rejects(input('script', original, 'wrong item'), { status: 409 });
  await input('script', script, '  operator  replacement ');
  await send('POST', '/runs/browser/cancel', { revision: 0 }, 'ui');
  await assert.rejects(send('GET', handoffPath, undefined, 'ui'), { status: 409 });
  await send('POST', '/runs/browser/restart', { revision: 1 }, 'ui');
  const { revision } = await get('browser', 'browser');
  const { item: reopened } = await step('browser', 'browser', revision);
  assert.notEqual(reopened.request.id, original.request.id);
  assert.equal(reopened.request.operationId, original.request.operationId);
  await assert.rejects(input('browser', original, 'old request'), { status: 409 });
  const { item: answered } = await input('browser', reopened, 'reviewed by an operator');
  assert.equal(answered.status, 'queued');
  assert.deepEqual((await input('browser', reopened, 'reviewed by an operator')).item, answered);
  await assert.rejects(input('browser', reopened, 'different answer'), { status: 409 });
  const { item: resumed } = await step('browser', 'browser', answered.revision);
  assert.deepEqual(resumed.result, { confirmedText: 'reviewed by an operator' });
  const scriptResumed = await get('browser', 'script');
  assert.deepEqual((await step('browser', 'script', scriptResumed.revision)).item.result,
    { normalized: 'operator replacement' });
});

test('HTTP reply loss reconciles before selective retry and preserves exactly one receipt', async t => {
  const { create, send, step, get } = await workspace(t);
  await create('receipts', [
    inputItem('recorded', 'api.receipt', { text: 'committed', fault: 'after-write' }),
    inputItem('missing', 'api.receipt', { text: 'not committed initially', fault: 'before-write' }),
  ]);
  for (const id of ['recorded', 'missing']) {
    const result = await step('receipts', id);
    assert.equal(result.item.status, 'needs_reconciliation');
    await assert.rejects(send('POST', `${suffix('receipts', id)}/retry`, {
      revision: result.item.revision,
    }), { status: 409 });
    const reconcile = () => send('POST', `${suffix('receipts', id)}/reconcile`, {
      revision: result.item.revision,
    });
    const resolved = await reconcile();
    assert.deepEqual(await reconcile(), resolved);
    assert.equal(resolved.item.status, id === 'recorded' ? 'completed' : 'retryable');
  }
  const recorded = await get('receipts', 'recorded');
  assert.equal(recorded.attempt, 1);
  assert.equal(recorded.result.text, 'committed');
  const missing = await get('receipts', 'missing');
  const { item: retried } = await send('POST', `${suffix('receipts', 'missing')}/retry`, {
    revision: missing.revision,
  });
  const { item: completed } = await step('receipts', 'missing', retried.revision);
  assert.equal(completed.attempt, 2);
  assert.equal(completed.result.text, 'not committed initially');
  assert.notEqual(completed.result.receiptId, recorded.result.receiptId);
  assert.deepEqual(await get('receipts', 'recorded'), recorded);
});

test('the isolated application approval authorizes only the retained form on its exact item', async t => {
  const { directory, create, send, step, get } = await workspace(t);
  const text = 'Synthetic candidate <note>\nNo real employer';
  const worker = 'browser.application';
  const run = 'application';
  const app = suffix(run, 'a');
  const doc = suffix(run, 'b');
  await assert.rejects(create('wrong-target', [inputItem('a', worker, {
    text, url: 'https://employer.example.invalid/',
  })]), { status: 400 });
  await create(run, [
    inputItem('a', worker, { text, fault: 'after-write' }),
    inputItem('b', 'script.document', { text }),
    inputItem('c', worker, { text }),
  ]);
  assert.equal((await get(run, 'a')).attempt, 0);
  const { item: appPreview } = await step(run, 'a');
  assert.equal(appPreview.status, 'waiting_input', JSON.stringify(appPreview.error));
  assert.equal(appPreview.request.screen, undefined);
  assert.equal(appPreview.result, null);
  assert.deepEqual((await step(run, 'a', appPreview.revision)).item, appPreview);
  const { item: docPreview } = await step(run, 'b');
  const handoff = await send('GET', `${app}/handoff`, undefined, 'ui');
  assert.deepEqual(handoff.request.screen, { title: 'Application to Automation Hub test site', text });
  assert.equal(handoff.request.expectedAnswer, undefined);
  assert.equal(handoff.request.authorizeEffect, undefined);
  await startWorkers({ directory });
  assert.deepEqual(await send('GET', `${app}/handoff`, undefined, 'ui'), handoff);
  const confirmation = { revision: handoff.revision, requestId: handoff.request.id, answer: 'SUBMIT TO TEST SITE' };
  await assert.rejects(send('POST', `${doc}/input`, confirmation, 'ui'), { status: 409 });
  await assert.rejects(send('POST', `${app}/input`, confirmation), { status: 403 });
  await assert.rejects(send('POST', `${app}/input`, { ...confirmation, answer: 'approve' }, 'ui'), { status: 400 });
  await assert.rejects(send('POST', `${app}/input`, { ...confirmation, revision: 0 }, 'ui'), { status: 409 });
  assert.deepEqual(await get(run, 'a'), appPreview);
  assert.deepEqual(await get(run, 'b'), docPreview);
  const { item: queued } = await send('POST', `${app}/input`, confirmation, 'ui');
  assert.equal(queued.status, 'queued');
  assert.equal(queued.attempt, 1);
  assert.equal(queued.result, null);
  assert.deepEqual((await step(run, 'a', appPreview.revision)).item, queued);
  assert.deepEqual(await send('POST', `${app}/input`, confirmation, 'ui'), { item: queued });
  const deliveries = await Promise.all([step(run, 'a', queued.revision), step(run, 'a', queued.revision)]);
  assert.ok(deliveries.some(({ item }) => item.status === 'needs_reconciliation'));
  assert.ok(deliveries.every(({ item }) => item.attempt === 2));
  const pending = await get(run, 'a');
  await assert.rejects(send('POST', `${app}/retry`, { revision: pending.revision }), { status: 409 });
  await startWorkers({ directory });
  assert.deepEqual(await get(run, 'a'), pending);
  const { item: completed } = await send('POST', `${app}/reconcile`, { revision: pending.revision });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.attempt, 2);
  assert.match(completed.result.receiptId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(completed.result, {
    receiptId: completed.result.receiptId,
    operationId: 'application/a', destination: 'Application to Automation Hub test site', submittedText: text,
  });
  assert.deepEqual((await step(run, 'a', queued.revision)).item, completed);

  const docInput = { revision: docPreview.revision, requestId: docPreview.request.id, answer: 'APPROVE DOCUMENT' };
  const { request: draft } = await send('GET', `${doc}/handoff`, undefined, 'ui');
  const { item: accepted } = await send('POST', `${doc}/input`, docInput, 'ui');
  const { item: finalized } = await step(run, 'b', accepted.revision);
  assert.equal(finalized.status, 'completed');
  assert.deepEqual(finalized.result, {
    filename: 'intake-summary.txt', mediaType: 'text/plain', content: draft.screen.text,
    sha256: 'a172f9cb7c2fe5e746f46a78471afa60f5c6806f009f279658e6eb1ac5731097',
  });

  const third = suffix(run, 'c');
  const { item: other } = await step(run, 'c');
  await send('POST', `/runs/${run}/cancel`, { revision: 0 }, 'ui');
  await send('POST', `/runs/${run}/restart`, { revision: 1 }, 'ui');
  const { item: reopened } = await step(run, 'c', (await get(run, 'c')).revision);
  assert.notEqual(reopened.request.id, other.request.id);
  await assert.rejects(send('POST', `${third}/input`, {
    ...confirmation, revision: reopened.revision, requestId: other.request.id,
  }, 'ui'), { status: 409 });
  const { item: approved } = await send('POST', `${third}/input`, {
    ...confirmation, revision: reopened.revision, requestId: reopened.request.id,
  }, 'ui');
  const { item: submitted } = await step(run, 'c', approved.revision);
  assert.equal(submitted.status, 'completed', JSON.stringify(submitted.error));
  assert.equal(submitted.result.operationId, 'application/c');
  assert.notEqual(submitted.result.receiptId, completed.result.receiptId);
});

test('an interrupted application preview cannot become an uncertain write before approval', async t => {
  const { directory, create, get, send } = await workspace(t);
  await create('preview', [inputItem('a', 'browser.application', { text: 'Synthetic preview' })]);
  await assertInterruptedStep(directory, 'preview', 'a');
  const reopened = await get('preview', 'a');
  assert.equal(reopened.status, 'retryable');
  assert.equal(reopened.result, null);
  await assert.rejects(send('POST', `${suffix('preview', 'a')}/reconcile`, {
    revision: reopened.revision,
  }), { status: 409 });
});

test('abrupt process death recovers a durable write claim before the next n8n step', async t => {
  const { directory, create, get, send, step } = await workspace(t);
  await create('restart', [inputItem('write', 'api.receipt', { text: 'after restart' })]);
  await assertInterruptedStep(directory, 'restart', 'write');
  const recovered = await get('restart', 'write');
  assert.equal(recovered.status, 'needs_reconciliation');
  assert.equal(recovered.error.code, 'WORKER_INTERRUPTED');
  const { item: reconciled } = await send('POST', `${suffix('restart', 'write')}/reconcile`, {
    revision: recovered.revision,
  });
  const { item: retried } = await send('POST', `${suffix('restart', 'write')}/retry`, {
    revision: reconciled.revision,
  });
  assert.equal((await step('restart', 'write', retried.revision)).item.attempt, 2);
});

test('actual Codex CLI accepts only the local assistant-only Responses fixture', {
  skip: !process.env.HUB_WORKER_CODEX_EXECUTABLE && 'Set HUB_WORKER_CODEX_EXECUTABLE to run this check.',
}, async t => {
  const { create, step } = await workspace(t);
  await create('codex', [inputItem('one', 'codex.fixture', { text: 'synthetic input' })]);
  const { item } = await step('codex', 'one');
  assert.equal(item.status, 'completed', JSON.stringify(item.error));
  assert.deepEqual(item.result, { label: 'fixture-reviewed', provider: 'local-responses-fixture' });
});

test('outbox retries lost acknowledgements with the same keys after the database reopens', async t => {
  const { send, step, create } = await workspace(t);
  const items = [inputItem('one', 'script.normalize', { text: 'hello' })];
  await create('events', items);
  const failedKeys = [];
  await step('events', 'one', 0, {
    emit: async event => {
      failedKeys.push(event.key);
      throw new Error('simulated lost acknowledgement');
    },
  });
  assert.ok(failedKeys.length);
  const delivered = [];
  const emit = event => delivered.push(event);
  const ledger = await send('GET', '/runs/events', undefined, 'ui', { emit });
  assert.deepEqual(ledger.run.counts, { completed: 1 });
  assert.deepEqual(delivered.map(event => event.status), ['active', 'running', 'completed']);
  assert.equal(delivered[0].key, failedKeys[0]);
  assert.equal(new Set(delivered.map(event => event.key)).size, 3);
  await send('GET', '/runs/events', undefined, 'ui', { emit });
  assert.equal(delivered.length, 3);
});

test('normal mode requires private installed policy and fences changed scripts and live model setup', async t => {
  delete process.env.HUB_WORKER_FIXTURES;
  t.after(() => { process.env.HUB_WORKER_FIXTURES = '1'; });
  const { send, step, create, directory } = await workspace(t);
  const policyPath = join(directory, 'workers-policy.json');
  const script = join(directory, 'fixed.mjs');
  const codexTrap = join(directory, 'codex-must-not-run');
  // The hosted Node installation may be group-writable; this private stub never calls a provider.
  await writeFile(codexTrap, '#!/bin/sh\nexit 97\n', { mode: 0o700 });
  const hostSecret = join(directory, 'synthetic-host-token');
  await writeFile(hostSecret, 'synthetic-credential-never-in-container', { mode: 0o600 });
  let networkRequests = 0;
  const fixture = createServer((_request, response) => {
    networkRequests++;
    response.end('not reachable');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(() => new Promise(resolve => fixture.close(resolve)));
  const source = `
    import { readFileSync } from 'node:fs';
    import { networkInterfaces } from 'node:os';
    const input = JSON.parse(readFileSync(0, 'utf8'));
    let hostFile = false;
    let network = false;
    try { readFileSync(${JSON.stringify(hostSecret)}); hostFile = true; } catch {}
    try {
      await fetch('http://host.docker.internal:${fixture.address().port}/', { signal: AbortSignal.timeout(400) });
      network = true;
    } catch {}
    process.stdout.write(JSON.stringify({
      text: input.text.toUpperCase(), hostFile, network,
      interfaces: Object.values(networkInterfaces()).flat().filter(entry => !entry.internal).length,
      inherited: Boolean(process.env.HUB_WORKER_FIXTURES || process.env.DOCKER_HOST),
    }));
  `;
  await writeFile(script, source, { mode: 0o600 });
  assert.deepEqual(await send('GET', '/catalog'), { mode: 'production', setup: 'missing_policy', workers: [] });
  const install = async policy => writeFile(policyPath, JSON.stringify(policy), { mode: 0o600 });
  const policy = { version: 1, hosts: ['example.com'], workers: [
    { id: 'local.upper', kind: 'script', description: 'Owner-installed example', script },
    { id: 'sample.json', kind: 'api', description: 'Read approved JSON', url: 'https://example.com/feed.json' },
    { id: 'sample.page', kind: 'browser', description: 'Read approved HTML', url: 'https://example.com/review' },
    { id: 'sample.model', kind: 'codex', description: 'Opt-in model', instruction: 'Return plain text',
      model: 'gpt-5.4-mini-2026-03-17', maxOutputTokens: 100 },
  ], codex: { executable: codexTrap, keyFile: join(directory, 'model-key'), dailyCalls: 10,
    perItemMicroUsd: 410000, dailyMicroUsd: 410000,
    pricing: { 'gpt-5.4-mini-2026-03-17': {
      inputMicroUsdPerMillion: 1000000, outputMicroUsdPerMillion: 6000000,
      validThroughUtc: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
    } },
  } };
  await install({ ...policy, hosts: [] });
  assert.equal((await send('GET', '/catalog')).setup, 'invalid_policy');
  await install(policy);
  const catalog = await send('GET', '/catalog');
  assert.deepEqual(catalog.workers.map(worker => worker.id),
    ['local.upper', 'sample.json', 'sample.page', 'sample.model']);
  await assert.rejects(create('production', [inputItem('fake', 'api.receipt', { text: 'bad' })]), { status: 400 });
  await assert.rejects(create('production', [inputItem('fake', 'browser.application', { text: 'bad' })]), { status: 400 });
  await assert.rejects(create('production', [inputItem('api', 'sample.json', { url: 'https://example.com/other' })]), { status: 400 });
  await create('production', [
    inputItem('script', 'local.upper', { text: 'owner program' }),
    inputItem('changed', 'local.upper', { text: 'before owner change' }),
    inputItem('codex', 'sample.model', { text: 'do not use a live account' }),
    inputItem('more-model', 'sample.model', { text: 'do not use a live account' }),
  ]);
  if (catalog.workers[0].setup === 'ready') {
    const previousMask = process.umask(0o077);
    let executed;
    try {
      executed = await step('production', 'script');
    } finally {
      process.umask(previousMask);
    }
    assert.equal(executed.item.status, 'completed', JSON.stringify(executed.item.error));
    assert.deepEqual(executed.item.result,
      { text: 'OWNER PROGRAM', hostFile: false, network: false, inherited: false, interfaces: 0 });
    assert.equal(networkRequests, 0);
  } else {
    assert.equal(catalog.workers[0].setup, 'script_sandbox_required');
    const unavailable = await step('production', 'script');
    assert.equal(unavailable.item.error.code, 'SCRIPT_SANDBOX_REQUIRED');
    t.diagnostic('Docker sandbox unavailable; verified that the script cannot fall back to host execution.');
  }
  await assert.rejects(step('production', 'codex'), { status: 503, code: 'WORKER_SETUP_REQUIRED' });
  await writeFile(policy.codex.keyFile, 'synthetic-dead-key-never-transmitted', { mode: 0o600 });
  const optIn = process.env.HUB_WORKER_ALLOW_LIVE_CODEX;
  await assertInterruptedStep(directory, 'production', 'codex', {
    env: { ...process.env, HUB_WORKER_ALLOW_LIVE_CODEX: '1' },
  });
  const { item: metered } = await send('GET', `${suffix('production', 'codex')}`);
  assert.equal(metered.status, 'failed');
  assert.equal(metered.error.code, 'CODEX_MODEL_UNCONFIRMED');
  await assert.rejects(send('POST', `${suffix('production', 'codex')}/retry`, {
    revision: metered.revision,
  }), { status: 409 });
  try {
    process.env.HUB_WORKER_ALLOW_LIVE_CODEX = '1';
    await assert.rejects(step('production', 'more-model'), { status: 429, code: 'WORKER_MODEL_BUDGET' });
  } finally {
    if (optIn === undefined) delete process.env.HUB_WORKER_ALLOW_LIVE_CODEX;
    else process.env.HUB_WORKER_ALLOW_LIVE_CODEX = optIn;
  }
  const docker = process.env.HUB_WORKER_DOCKER_EXECUTABLE;
  try {
    process.env.HUB_WORKER_DOCKER_EXECUTABLE = join(directory, 'missing-docker');
    assert.equal((await send('GET', '/catalog')).workers[0].setup, 'script_sandbox_required');
    await create('unavailable', [inputItem('script', 'local.upper', { text: 'must not run on host' })]);
    const unavailable = await step('unavailable', 'script');
    assert.equal(unavailable.item.error.code, 'SCRIPT_SANDBOX_REQUIRED');
    assert.equal(unavailable.item.status, 'retryable');
  } finally {
    if (docker === undefined) delete process.env.HUB_WORKER_DOCKER_EXECUTABLE;
    else process.env.HUB_WORKER_DOCKER_EXECUTABLE = docker;
  }
  await writeFile(script, `${source}\n// Owner edited the script.`);
  await assert.rejects(step('production', 'changed'), { status: 409, code: 'WORKER_CONFLICT' });
});

test('worker restart removes a real orphaned Docker sandbox and its script snapshot', async t => {
  delete process.env.HUB_WORKER_FIXTURES;
  t.after(() => { process.env.HUB_WORKER_FIXTURES = '1'; });
  const { create, directory, get, send } = await workspace(t);
  const script = join(directory, 'orphan.mjs');
  const dockerProxy = join(directory, 'docker-interrupt-after-create.cjs');
  const receipt = join(directory, 'container.json');
  const docker = process.env.HUB_WORKER_DOCKER_EXECUTABLE
    ?? (process.platform === 'linux' ? '/usr/bin/docker' : '/usr/local/bin/docker');
  const socket = process.env.HUB_WORKER_DOCKER_SOCKET
    ?? (process.platform === 'linux' ? '/var/run/docker.sock' : join(homedir(), '.docker/run/docker.sock'));
  const exec = promisify(execFile);
  const dockerCommand = (...args) => exec(docker, args, {
    env: { PATH: '/usr/bin:/bin', HOME: directory, DOCKER_HOST: `unix://${socket}` },
    timeout: 5000,
  });
  await writeFile(script, 'throw Error("Container should be orphaned before this script starts.");', { mode: 0o600 });
  await writeFile(join(directory, 'workers-policy.json'), JSON.stringify({
    version: 1, hosts: [], workers: [{ id: 'local.orphan', kind: 'script', description: 'Orphan test', script }],
  }), { mode: 0o600 });
  const { workers } = await send('GET', '/catalog');
  assert.equal(workers[0].setup, 'ready', 'Orphan proof requires the pinned image and a working local Docker socket.');
  await writeFile(dockerProxy, `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(docker)}, args, { encoding: 'utf8' });
if (result.error) throw result.error;
if (result.status === 0 && args[0] === 'container' && args[1] === 'create') {
  writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({
    id: result.stdout.trim(), name: args[args.indexOf('--name') + 1],
  }), { mode: 0o600 });
  process.kill(process.ppid, 'SIGKILL');
}
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.status ?? 1;
`, { mode: 0o700 });
  // This cleanup only names the exact container created by the interrupted test fixture.
  try {
    await create('orphan', [inputItem('script', 'local.orphan', { text: 'stop after Docker create' })]);
    await assertInterruptedStep(directory, 'orphan', 'script', {
      env: { ...process.env, HUB_WORKER_DOCKER_EXECUTABLE: dockerProxy },
      interruptAtClaim: false,
    });
    const { id, name } = JSON.parse(await readFile(receipt, 'utf8'));
    assert.match(id, /^[a-f0-9]{64}$/);
    assert.match(name, /^hub-script-worker-[a-f0-9-]{36}$/);
    const snapshot = join(directory, 'worker-runtime', `${name}.mjs`);
    assert.equal((await dockerCommand('container', 'inspect', '--format', '{{.State.Status}}', id)).stdout.trim(), 'created');
    await access(snapshot);

    await startWorkers({ directory });
    // Check cleanup before a worker route can initiate a second cleanup attempt.
    assert.equal((await dockerCommand('container', 'ls', '--all', '--quiet', '--filter', `id=${id}`)).stdout.trim(), '');
    await assert.rejects(access(snapshot), { code: 'ENOENT' });
    const recovered = await get('orphan', 'script');
    assert.equal(recovered.status, 'retryable');
    assert.equal(recovered.error.code, 'WORKER_INTERRUPTED');
  } finally {
    try {
      const { id } = JSON.parse(await readFile(receipt, 'utf8'));
      if (/^[a-f0-9]{64}$/.test(id)) await dockerCommand('container', 'rm', '--force', id);
    } catch {}
  }
});

test('needs-you pages only actionable states across independent runs', async t => {
  const { create, send, step } = await workspace(t);
  await create('b', [
    inputItem('a', 'script.normalize', { text: 'review', review: true }),
    inputItem('b', 'script.normalize', { text: 'still queued' }),
  ]);
  await create('a', [inputItem('c', 'api.receipt', { text: 'uncertain', fault: 'after-write' })]);
  await step('b', 'a');
  await step('a', 'c');
  const attention = after => send('GET', '/needs-you', undefined, 'ui', {
    query: new URLSearchParams({ limit: '1', ...(after ? { after } : {}) }),
  });
  const first = await attention();
  assert.equal(first.nextCursor, 'a.c');
  assert.deepEqual(first.items.map(item => [item.runId, item.id, item.status]), [['a', 'c', 'needs_reconciliation']]);
  const second = await attention(first.nextCursor);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(second.items.map(item => [item.runId, item.id, item.status]), [['b', 'a', 'waiting_input']]);
  await assert.rejects(attention('malformed'), { status: 400 });
});

test('public connection pins DNS and rejects the loopback resolution before opening a socket', async () => {
  await assert.rejects(scopedResponse('https://localhost/', {
    signal: AbortSignal.timeout(1000), types: ['application/json'],
  }), { code: 'NETWORK_SCOPE_DENIED' });
});
