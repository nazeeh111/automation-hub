import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const child = `
  import { readFile } from 'node:fs/promises';
  import { join } from 'node:path';
  import { startHub } from ${JSON.stringify(new URL('../hub/service.mjs', import.meta.url).href)};
  import * as workers from ${JSON.stringify(new URL('../hub/workers/service.mjs', import.meta.url).href)};
  const [directory, timestamp, requests] = process.argv.slice(1);
  const OriginalDate = Date;
  globalThis.Date = class extends OriginalDate {
    constructor(...args) { super(...(args.length ? args : [Number(timestamp)])); }
    static now() { return Number(timestamp); }
  };
  const hub = await startHub({ directory, port: 0, modules: { workers } });
  try {
    const authorization = 'Bearer ' + await readFile(join(directory, 'runtime.token'), 'utf8');
    const results = [];
    for (const {path, body} of JSON.parse(requests)) {
      const response = await fetch(hub.origin + '/api/workers' + path, {
        method: body === undefined ? 'GET' : 'POST',
        body: JSON.stringify(body),
        headers: { authorization, 'content-type': 'application/json' },
      });
      results.push({ status: response.status, retryAfter: response.headers.get('Retry-After'), data: await response.json() });
    }
    console.log(JSON.stringify(results));
  } finally {
    await hub.close();
  }
`;

test('installed start rates survive process restarts and a refused revision can start at the rolling boundary', async t => {
  const directory = await realpath(await mkdtemp(join(process.env.WORKER_PROOF_TMP ?? tmpdir(), 'worker-rate-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, 'never-run.mjs');
  await writeFile(script, 'throw Error("sandbox must not run in this proof");\n', { mode: 0o600 });
  const definition = { kind: 'script', description: 'Isolated rate proof', script };
  const install = rate => writeFile(join(directory, 'workers-policy.json'), JSON.stringify({
    version: 1, hosts: [], workers: [
      { ...definition, id: 'limited', maxStartsPerMinute: rate },
      { ...definition, id: 'other' },
    ],
  }), { mode: 0o600 });
  const epoch = Date.parse('2026-01-15T10:00:00Z');
  const runAt = async (offset, ...requests) => {
    const { stdout } = await exec(process.execPath, [
      '--input-type=module', '-e', child, directory, String(epoch + offset), JSON.stringify(requests),
    ], { env: { HUB_WORKER_DOCKER_EXECUTABLE: join(directory, 'missing-docker') }, timeout: 10_000 });
    return JSON.parse(stdout);
  };
  const itemPath = (run, item) => `/runs/${run}/items/${item}`;
  const step = (run, item) => ({ path: `${itemPath(run, item)}/step`, body: { revision: 0 } });
  const create = (runId, ids, worker = 'limited') => ({
    path: '/runs', body: { runId, items: ids.map(id => ({ id, worker, input: { text: 'proof' } })) },
  });
  const catalog = { path: '/catalog' };
  await install(31);
  assert.equal((await runAt(0, catalog))[0].data.setup, 'invalid_policy');
  await install(2);
  const [installed, made, first] = await runAt(0, catalog, create('first', ['a', 'b']), step('first', 'a'));
  assert.deepEqual(installed.data.workers.map(worker => worker.maxStartsPerMinute), [2, 30]);
  assert.equal(made.status, 200);
  assert.equal(first.data.item.attempt, 1);
  const [second, queued, blocked] = await runAt(8_000, step('first', 'b'), create('second', ['c']), step('second', 'c'));
  assert.equal(second.data.item.attempt, 1);
  assert.equal(queued.status, 200);
  assert.equal(blocked.data.retryAt, new Date(epoch + 60_000).toISOString());

  await install(1);
  const exact = step('second', 'c');
  const [limited, unchanged, , other] = await runAt(60_000, exact, { path: itemPath('second', 'c') },
    create('independent', ['d'], 'other'), step('independent', 'd'));
  assert.equal(limited.status, 429);
  assert.equal(limited.retryAfter, '8');
  assert.equal(limited.data.code, 'WORKER_START_RATE');
  assert.equal(limited.data.retryAt, new Date(epoch + 68_000).toISOString());
  assert.equal(limited.data.retryAfterSeconds, 8);
  assert.deepEqual([unchanged.data.item.status, unchanged.data.item.revision, unchanged.data.item.attempt], ['queued', 0, 0]);
  assert.equal(other.data.item.attempt, 1);

  const [almost] = await runAt(67_999, exact);
  assert.equal(almost.retryAfter, '1');
  const [retried, replay] = await runAt(68_000, exact, exact);
  assert.equal(retried.status, 200);
  assert.equal(retried.data.item.attempt, 1);
  assert.deepEqual(replay.data, retried.data);

  await writeFile(script, 'throw Error("updated proof worker");\n');
  const [newVersion, stillLimited] = await runAt(68_001, create('new-version', ['e']), step('new-version', 'e'));
  assert.equal(newVersion.status, 200);
  assert.equal(stillLimited.data.code, 'WORKER_START_RATE');
  assert.equal(stillLimited.data.retryAt, new Date(epoch + 128_000).toISOString());
});

test('n8n defers only a refused step and reads its exact item before choosing the next action', async () => {
  const { workerWorkflow } = await import('../hub/workers/n8n-workflow.mjs');
  const flow = workerWorkflow({ origin: 'http://127.0.0.1:4321', items: [], pollSeconds: 2 });
  const execute = (node, inputs, source) => {
    const { parameters } = flow.nodes.find(entry => entry.name === node);
    return Function('$input', '$', '$runIndex', parameters.jsCode)(
      { all: () => inputs.map(json => ({ json })) },
      () => ({ itemMatching: index => ({ json: source[index] }), first: () => ({ json: source[0] }) }),
      0,
    ).map(entry => entry.json);
  };
  const capacity = { statusCode: 429, body: { code: 'WORKER_CAPACITY' } };
  const itemRoute = '/runs/shipment/items/order';
  const source = [{ runId: 'shipment', itemId: 'order' }];
  const refused = execute('Initial step', [capacity], source);
  const plan = responses => execute('Plan exact item actions', responses, [{ run: { id: 'shipment' } }]);
  const [read] = plan(refused);
  assert.equal(read.method, 'GET');
  assert.equal(read.route, itemRoute);
  assert.ok(read.waitSeconds >= 1 && read.waitSeconds <= 2);
  const next = status => plan(execute('Run exact action', [{
    statusCode: 200, body: { item: { id: 'order', status, revision: 4 } },
  }], [read]))[0];
  assert.deepEqual(next('queued'), { method: 'POST', route: itemRoute + '/step', revision: 4, waitSeconds: 1 });
  assert.equal(next('needs_reconciliation').route, itemRoute + '/reconcile');
  assert.equal(next('completed').route, '/runs/shipment?limit=1');
  assert.throws(() => execute('Run exact action', [capacity], [read]), /WORKER_CAPACITY/);
  assert.throws(() => execute('Initial step', [{ ...capacity, body: { code: 'WORKER_MODEL_BUDGET' } }], source), /WORKER_MODEL_BUDGET/);
});
