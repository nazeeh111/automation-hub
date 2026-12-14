import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { startHub } from '../hub/service.mjs';
import * as workers from '../hub/workers/service.mjs';
import { credentialId, credentialName, fixtureItems, workerWorkflow, workflowId } from '../hub/workers/n8n-workflow.mjs';

const exec = promisify(execFile);
const image = process.env.WORKER_PROOF_N8N_IMAGE ?? 'docker.n8n.io/n8nio/n8n:2.50.9@sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573';
assert.ok(process.env.HUB_WORKER_CODEX_EXECUTABLE, 'Set the absolute path to a local Codex executable.');
process.env.HUB_WORKER_FIXTURES = '1';
const directory = await realpath(await mkdtemp(join(process.env.WORKER_PROOF_TMP ?? tmpdir(), 'worker-n8n-proof-')));
const name = `hub-scoped-workers-proof-${randomUUID().slice(0, 12)}`;
const docker = (...args) => exec('docker', args, { timeout: 160_000, maxBuffer: 32 * 1024 * 1024 });
const inContainer = async (...args) => {
  try {
    await docker('exec', name, ...args);
  } catch (error) {
    const detail = /Execution error:\s*=+\s*([^\r\n]{1,160})/.exec(error.stderr ?? '')?.[1];
    throw new Error(`Isolated n8n ${args[1]} failed (${error.code ?? 'unknown exit'}).${detail ? ` ${detail}` : ''}`);
  }
};
const upload = async (file, object) => {
  const transfer = docker('exec', '-i', name, 'node', '-e',
    'const fs=require("node:fs");fs.writeFileSync(process.argv[1],fs.readFileSync(0),{mode:0o600})', file);
  transfer.child.stdin.end(JSON.stringify(object));
  await transfer;
};
let hub;
let launched = false;
try {
  hub = await startHub({ directory, port: 0, modules: { workers } });
  const token = async role => (await readFile(join(directory, `${role}.token`), 'utf8')).trim();
  const runtime = await token('runtime');
  const ui = await token('ui');
  const port = new URL(hub.origin).port;
  const origin = `http://host.docker.internal:${port}`;
  const request = async (path, { method = 'GET', body, bearer = ui } = {}) => {
    const response = await fetch(`${hub.origin}/api/workers${path}`, {
      method, headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${data.error}`);
    return data;
  };
  await docker('run', '--detach', '--rm', '--name', name, '--pull=never',
    '--env', 'N8N_DIAGNOSTICS_ENABLED=false', '--env', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
    '--env', 'N8N_TEMPLATES_ENABLED=false', '--env', 'N8N_RUNNERS_ENABLED=true',
    '--entrypoint', 'node', image, '-e', 'setInterval(() => {}, 60000)');
  launched = true;
  await upload('/home/node/worker-credential.json', [{
    id: credentialId, name: credentialName, type: 'httpHeaderAuth',
    data: { name: 'Authorization', value: `Bearer ${runtime}` },
  }]);
  await upload('/home/node/worker-workflow.json', workerWorkflow({
    origin, items: fixtureItems(), runPrefix: 'fixture', pollSeconds: 1, maxPasses: 45, linkNative: false,
  }));
  await inContainer('n8n', 'import:credentials', '--input=/home/node/worker-credential.json');
  await inContainer('n8n', 'import:workflow', '--input=/home/node/worker-workflow.json');
  const execution = inContainer('n8n', 'execute', `--id=${workflowId}`);
  let settled = false;
  void execution.finally(() => { settled = true; }).catch(() => {});

  let answered = false;
  const deadline = performance.now() + 100_000;
  while (performance.now() < deadline && !settled) {
    const { items } = await request('/needs-you');
    const waiting = items.filter(item => item.status === 'waiting_input');
    if (!answered && waiting.length === 2) {
      // Let the n8n Wait node return from at least one polling pass before acting as the separate UI operator.
      await delay(4000);
      for (const item of waiting) {
        const route = `/runs/${item.runId}/items/${item.id}`;
        const handoff = await request(`${route}/handoff`);
        if (handoff.request.kind === 'browser') {
          assert.deepEqual(handoff.request.screen, { title: 'Review text', text: 'Synthetic browser checkpoint' });
        }
        const input = { revision: handoff.revision, requestId: handoff.request.id, answer: `operator answered ${item.id}` };
        await assert.rejects(request(`${route}/input`, { method: 'POST', body: input, bearer: runtime }), /403/);
        const result = await request(`${route}/input`, { method: 'POST', body: input });
        assert.equal(result.item.status, 'queued');
      }
      answered = true;
    }
    await delay(250);
  }
  await execution;
  assert.ok(answered, 'Both exact handoffs must be answered.');
  const { runs } = await request('/runs', { bearer: runtime });
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].counts, { completed: 320 });
  const run = runs[0].id;
  const item = async id => (await request(`/runs/${run}/items/${id}`, { bearer: runtime })).item;
  assert.equal((await item('row-314')).result.normalized, 'synthetic row 314');
  assert.equal((await item('ask-browser')).result.confirmedText, 'operator answered ask-browser');
  assert.equal((await item('ask-script')).result.normalized, 'operator answered ask-script');
  assert.equal((await item('api-absent')).attempt, 2);
  assert.equal((await item('api-recorded')).attempt, 1);
  assert.equal((await item('codex')).result.provider, 'local-responses-fixture');
  assert.deepEqual(await request('/needs-you'), { items: [], nextCursor: null });

  const post = (route, body, bearer = runtime) => request(route, { method: 'POST', body, bearer });
  const secondRun = 'restart-test';
  const retryRoute = `/runs/${secondRun}`;
  await post('/runs', {
    runId: secondRun,
    items: ['done', 'left'].map(id => ({ id, worker: 'script.normalize', input: { text: `${id} item` } })),
  });
  const original = await post(`${retryRoute}/items/done/step`, { revision: 0 });
  await post(`${retryRoute}/cancel`, { revision: 0 }, ui);
  await post(`${retryRoute}/restart`, { revision: 1 }, ui);
  const resumeId = `${workflowId}Resume`;
  await upload('/home/node/worker-resume.json', workerWorkflow({
    origin, id: resumeId, resumeRunId: secondRun, resumeItemIds: ['done', 'left'], pollSeconds: 1, linkNative: false,
  }));
  await inContainer('n8n', 'import:workflow', '--input=/home/node/worker-resume.json');
  await inContainer('n8n', 'execute', `--id=${resumeId}`);
  assert.deepEqual(await request(`${retryRoute}/items/done`), original);
  const resumed = await request(`${retryRoute}/items/left`);
  assert.equal(resumed.item.attempt, 1);
  assert.equal(resumed.item.result.normalized, 'left item');

  await hub.close();
  hub = undefined;
  delete process.env.HUB_WORKER_FIXTURES;
  const production = join(directory, 'production-scope');
  await mkdir(production, { mode: 0o700 });
  const script = join(production, 'normalize.mjs');
  await writeFile(script, await readFile(new URL('../hub/workers/normalize.mjs', import.meta.url)), { mode: 0o600 });
  await writeFile(join(production, 'workers-policy.json'), JSON.stringify({
    version: 1, hosts: [], workers: [
      { id: 'owner.normalize', kind: 'script', description: 'Owner-installed transform', script, maxStartsPerMinute: 1 },
    ],
  }), { mode: 0o600 });
  const requests = [];
  hub = await startHub({ directory: production, port: 0, modules: { workers: {
    ...workers,
    async workerRoute(args) {
      const entry = { path: args.path, method: args.method, revision: args.body?.revision, at: Date.now() };
      if (args.path.includes('/items/')) requests.push(entry);
      try {
        const result = await workers.workerRoute(args);
        entry.status = result?.item?.status;
        entry.attempt = result?.item?.attempt;
        entry.returnedRevision = result?.item?.revision;
        return result;
      } catch (error) {
        entry.code = error.code;
        entry.retryAt = error.retryAt;
        throw error;
      }
    },
  } } });
  const productionToken = (await readFile(join(production, 'runtime.token'), 'utf8')).trim();
  const productionWorkflowId = `${workflowId}Production`;
  const productionCredentialId = `${credentialId}Production`;
  const productionCredentialName = `${credentialName} (production-mode proof)`;
  const productionFlow = workerWorkflow({
    origin: `http://host.docker.internal:${new URL(hub.origin).port}`,
    id: productionWorkflowId, runPrefix: 'production', pollSeconds: 1, linkNative: false,
    items: ['a', 'b', 'c'].map(id => ({
      id, worker: 'owner.normalize', input: { text: `   owner scope ${id}   ` },
    })),
  });
  for (const node of productionFlow.nodes.filter(node => node.credentials)) {
    node.credentials = { httpHeaderAuth: { id: productionCredentialId, name: productionCredentialName } };
  }
  await upload('/home/node/worker-production-credential.json', [{
    id: productionCredentialId, name: productionCredentialName, type: 'httpHeaderAuth',
    data: { name: 'Authorization', value: `Bearer ${productionToken}` },
  }]);
  await upload('/home/node/worker-production.json', productionFlow);
  await inContainer('n8n', 'import:credentials', '--input=/home/node/worker-production-credential.json');
  await inContainer('n8n', 'import:workflow', '--input=/home/node/worker-production.json');
  await inContainer('n8n', 'execute', `--id=${productionWorkflowId}`);
  const { runs: productionRuns } = await request('/runs', { bearer: productionToken });
  assert.equal(productionRuns.length, 1);
  assert.deepEqual(productionRuns[0].counts, { completed: 3 });
  const refusals = requests.filter(entry => entry.code === 'WORKER_START_RATE');
  assert.ok(refusals.length >= 3, 'One item must be throttled again in the exact action loop.');
  assert.equal(new Set(refusals.map(entry => entry.path)).size, 2);
  for (const refusal of refusals) {
    const itemPath = refusal.path.slice(0, -5);
    const later = requests.slice(requests.indexOf(refusal) + 1);
    const exact = later.filter(entry => entry.path === itemPath || entry.path === refusal.path);
    assert.equal(exact[0].method, 'GET');
    assert.ok(exact[0].at >= Date.parse(refusal.retryAt));
    assert.equal(exact[0].status, 'queued');
    assert.equal(exact[0].attempt, 0);
    assert.equal(exact[1].method, 'POST');
    assert.equal(exact[1].revision, exact[0].returnedRevision);
  }
  for (const id of ['a', 'b', 'c']) {
    const { item: productionItem } = await request(`/runs/${productionRuns[0].id}/items/${id}`, { bearer: productionToken });
    assert.equal(productionItem.attempt, 1);
    assert.deepEqual(productionItem.result, { normalized: `owner scope ${id}` });
  }
  console.log(JSON.stringify({
    proof: 'isolated n8n workflow', image, run, items: 320, completed: 320,
    actualSteps: ['script subprocess', 'HTTP receipt', 'offline Chromium', 'isolated Codex CLI'],
    operatorHandoffs: 2, exactRetries: ['api-absent'], reconciledWithoutRetry: ['api-recorded'],
    resume: 'an exact restarted run completed without replaying the completed item',
    productionMode: 'n8n waited for a one-start-per-minute cap and re-read exact items before stepping three sandboxed scripts',
    startRateRefusals: refusals.length,
  }, null, 2));
} finally {
  if (launched) await docker('stop', '--time', '2', name).catch(() => {});
  await hub?.close();
  await rm(directory, { recursive: true, force: true });
}
