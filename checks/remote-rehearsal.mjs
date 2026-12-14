import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { request as tlsRequest } from 'node:https';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startRemoteWorkerHost } from '../hub/remote/service.mjs';
import { localTransfer } from '../hub/remote/local-transfer.mjs';
import { runGrokbot } from '../hub/reporting/grokbot.mjs';
import { startHub } from '../hub/service.mjs';
import * as workers from '../hub/workers/service.mjs';
import { credentialId, credentialName, workerWorkflow, workflowId } from '../hub/workers/n8n-workflow.mjs';

const exec = promisify(execFile);
const docker = (...args) => exec('docker', args, { timeout: 60_000 });
const suffix = randomBytes(6).toString('hex');
const network = `hub-remote-proof-${suffix}`;
const workerName = `${network}-worker`;
const engineName = `${network}-n8n`;
const hostname = 'hub-remote.test';
const image = 'docker.n8n.io/n8nio/n8n:2.50.9@sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573';
const project = fileURLToPath(new URL('../', import.meta.url));
const work = join(project, '.work');
const started = [];
const runtimeToken = async dir => (await readFile(join(dir, 'runtime.token'), 'utf8')).trim();
const dryProcess = 'setInterval(() => {}, 60_000)';

// The rehearsal must not inherit an operator connection or enable live model calls.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('HUB_N8N_') || name.startsWith('HUB_GROKBOT_')
      || ['HUB_WORKER_FIXTURES', 'HUB_WORKER_ALLOW_LIVE_CODEX'].includes(name)) {
    delete process.env[name];
  }
}

function request(origin, path, { ca, token, method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const outbound = tlsRequest(`${origin}${path}`, {
      method, ca, servername: new URL(origin).hostname, family: 4,
      lookup: (_host, _opts, callback) => callback(null, '127.0.0.1', 4),
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers,
        ...(body ? { 'Content-Type': 'application/json' } : {}) },
      signal: AbortSignal.timeout(20_000),
    }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, value: JSON.parse(Buffer.concat(chunks)) });
      } catch (error) {
        reject(error);
      }
    });
    outbound.on('error', reject);
    outbound.end(body ? JSON.stringify(body) : undefined);
  });
}

async function transfer(container, path, data) {
  const child = docker('exec', '-i', container, 'node', '-e',
    'const fs=require("node:fs"); fs.writeFileSync(process.argv[1],fs.readFileSync(0),{mode:0o600})', path);
  child.child.stdin.end(data);
  await child;
}

async function eventually(probe) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const result = await probe();
    if (result) return result;
    await delay(350);
  }
  throw new Error('The isolated service did not report the expected result.');
}

async function reconnect(remote, directory, script, remoteToken, send, changeRemotePolicy) {
  const localDir = join(directory, 'local');
  const local = await startHub({ directory: localDir, port: 0, modules: { workers } });
  try {
    await writeFile(join(localDir, 'workers-policy.json'), JSON.stringify({
      version: 1, hosts: [], workers: [{ id: 'mac.only', kind: 'script', description: 'Local transform', script }],
    }), { mode: 0o600 });
    const inputFile = join(localDir, 'input.json');
    const text = 'Only in the local result';
    await writeFile(inputFile, JSON.stringify({ text }), { mode: 0o600 });
    const desktop = process.platform === 'darwin';
    const env = {
      HUB_DATA_DIR: localDir, HUB_REMOTE_OPERATOR_ORIGIN: remote.operatorOrigin,
      HUB_REMOTE_OPERATOR_TOKEN_FILE: join(directory, 'ui.token'),
      HUB_LOCAL_N8N_WORKER_ORIGIN: desktop ? local.origin.replace('127.0.0.1', 'host.docker.internal') : local.origin,
    };
    const exact = { runId: 'placement', itemId: 'mac-only', env };
    const prepare = async () => localTransfer({ ...exact, mode: 'prepare', revision: 0, inputFile });
    const record = async () => localTransfer({ ...exact, mode: 'record' });
    const flow = await prepare();
    assert.deepEqual(await prepare(), flow, 'A replay must return the same exact local flow.');
    const route = '/api/workers/runs/placement/items/mac-only';
    assert.equal((await send(`${route}/local-transfer`)).status, 403);
    const candidate = await fetch(`${remote.operatorOrigin}${route}/local-transfer`, {
      method: 'POST', headers: { authorization: `Bearer ${remoteToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 1, localHubId: '720c4911-c5c0-4ea1-89d3-226ca81e57fc' }),
    });
    assert.equal(candidate.status, 409, 'A second ledger cannot take the same hold.');
    await assert.rejects(record(), /no completed result/);
    await changeRemotePolicy();
    const fencedStep = await send(`${route}/step`, { method: 'POST', body: { revision: 1 } });
    assert.equal(fencedStep.value.item.error.code, 'WORKER_LOCAL_ONLY');
    assert.equal(fencedStep.value.item.attempt, 0);
    const name = `${network}-local-n8n`;
    await docker('run', '--detach', '--rm', '--name', name, '--pull=never',
      ...(desktop ? [] : ['--network', 'host']),
      '--env', 'N8N_DIAGNOSTICS_ENABLED=false', '--env', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
      '--env', 'N8N_TEMPLATES_ENABLED=false', '--env', 'N8N_RUNNERS_ENABLED=true',
      '--entrypoint', 'node', image, '-e', dryProcess);
    started.push(name);
    flow.nodes.find(node => node.name === 'Wait for next pass').parameters.amount = 1;
    const token = await runtimeToken(localDir);
    await Promise.all([
      transfer(name, '/home/node/flow.json', JSON.stringify(flow)),
      transfer(name, '/home/node/credential.json', JSON.stringify([{
        id: credentialId, name: credentialName, type: 'httpHeaderAuth',
        data: { name: 'Authorization', value: `Bearer ${token}` },
      }])),
    ]);
    await docker('exec', name, 'n8n', 'import:credentials', '--input=/home/node/credential.json');
    await docker('exec', name, 'n8n', 'import:workflow', '--input=/home/node/flow.json');
    await docker('exec', name, 'n8n', 'execute', `--id=${flow.id}`);
    await docker('exec', name, 'n8n', 'execute', `--id=${flow.id}`);
    const linked = await record();
    assert.equal(linked.item.status, 'completed');
    assert.equal(linked.item.attempt, 0);
    const { localTransfer: evidence } = linked.item.result;
    assert.equal(evidence.attempt, 1);
    assert.equal(evidence.itemId, 'mac-only');
    assert.equal(evidence.evidence, 'operator_relayed_local_ledger');
    assert.ok(!JSON.stringify(linked).includes(text), 'Local payload must stay local.');
    assert.deepEqual(await record(), linked);
    assert.deepEqual((await send(route)).value, linked);
    const localResult = await fetch(`${local.origin}/api/workers/runs/${evidence.runId}/items/${evidence.itemId}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.deepEqual((await localResult.json()).item.result, { normalized: text });
  } finally {
    await local.close();
  }
}

async function reportingScope(directory, send) {
  const received = new Set();
  const secret = randomBytes(24).toString('hex');
  const receiver = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { key, event } = JSON.parse(body);
    if (request.headers.authorization !== `Bearer ${secret}` || request.headers['idempotency-key'] !== key || !event.reference) {
      response.writeHead(401).end();
      return;
    }
    const status = received.has(key) ? 'duplicate' : 'accepted';
    received.add(key);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ key, status }));
  });
  await new Promise((resolve, reject) => receiver.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    const token = (await readFile(join(directory, 'reporter.token'), 'utf8')).trim();
    assert.equal((await send('/api/workers/health', { token })).status, 401);
    assert.equal((await send('/api/events', { token })).status, 404);
    const env = {
      HUB_DATA_DIR: directory, GROKBOT_STATE_DIR: join(directory, 'reporting'),
      GROKBOT_OUTBOUND_URL: `http://127.0.0.1:${receiver.address().port}/receive`, GROKBOT_OUTBOUND_TOKEN: secret,
    };
    await runGrokbot({ env });
    const count = received.size;
    assert.ok(count > 0);
    await runGrokbot({ env });
    assert.equal(received.size, count);
  } finally {
    await new Promise(resolve => receiver.close(resolve));
  }
}

async function productionScope(directory, certFile, keyFile) {
  await mkdir(directory, { mode: 0o700 });
  const script = join(directory, 'normalize.mjs');
  const policyFile = join(directory, 'workers-policy.json');
  await writeFile(script, await readFile(join(project, 'hub/workers/normalize.mjs')), { mode: 0o600 });
  const definition = { id: 'owner.normalize', kind: 'script', description: 'Synthetic transform', script };
  const setPolicy = workers => writeFile(policyFile, JSON.stringify({ version: 1, hosts: [], workers }), { mode: 0o600 });
  const definitions = [
    { ...definition, placement: 'remote' },
    { ...definition, id: 'mac.only', script: '/mac-only/not-on-this-host.mjs', placement: 'local-only' },
    { ...definition, id: 'mac.default', script: '/mac-only/not-on-this-host.mjs' },
  ];
  await setPolicy(definitions);
  const remote = await startRemoteWorkerHost({ directory, hubPort: 0, hostname, port: 0, certFile, keyFile });
  try {
    const token = await runtimeToken(directory);
    const ui = (await readFile(join(directory, 'ui.token'), 'utf8')).trim();
    const ca = await readFile(certFile);
    const send = (path, options = {}) => request(remote.origin, path, { ca, token, ...options });
    const root = '/api/workers';
    await assert.rejects(request(remote.origin, `${root}/health`, { token }));
    assert.equal((await send('/api/health')).status, 404);
    assert.equal((await send('/api/deployment')).status, 404);
    assert.equal((await send('/api/deployment', { token: ui })).status, 404);
    const diagnostic = await fetch(`${remote.operatorOrigin}/api/deployment`, {
      headers: { Authorization: `Bearer ${ui}` },
    });
    assert.equal(diagnostic.status, 200);
    const { deployment, runtime, observedAt } = await diagnostic.json();
    assert.equal(deployment, 'remote');
    assert.deepEqual(runtime, { listener: 'listening', origin: remote.origin, workerRecovery: 'ready' });
    assert.ok(Number.isFinite(Date.parse(observedAt)));
    assert.equal((await send('/api/workers/../health')).status, 404);
    assert.equal((await send('/')).status, 404);
    assert.equal((await send(`${root}/health`, { token: '' })).status, 401);
    assert.equal((await send(`${root}/health`, { token: ui })).status, 401);
    assert.equal((await send(`${root}/health`, { headers: { Host: 'unrelated.test' } })).status, 404);
    assert.equal((await send(`${root}/health`, { headers: { Origin: remote.origin } })).status, 404);
    assert.deepEqual(await send(`${root}/health`), {
      status: 200, value: { status: 'online', deployment: 'remote', workerRecovery: 'ready' },
    });
    const { value: catalog } = await send(`${root}/catalog`);
    assert.deepEqual(catalog.workers.map(({ id, setup, placement }) => [id, setup, placement]), [
      ['owner.normalize', 'ready', 'remote'], ['mac.only', 'local_only', 'local-only'],
      ['mac.default', 'local_only', 'local-only'],
    ]);
    const post = (path, body) => send(`${root}${path}`, { method: 'POST', body });
    assert.equal((await post('/runs', { runId: 'placement',
      items: catalog.workers.map(({ id }) => ({ id: id.replace('.', '-'), worker: id, input: { text: '  synthetic   input  ' } })),
    })).status, 200);
    const path = `${root}/runs/placement`;
    const held = [];
    for (const id of ['mac-only', 'mac-default']) {
      const response = await post(`/runs/placement/items/${id}/step`, { revision: 0 });
      assert.equal(response.status, 200);
      const { item } = response.value;
      assert.equal(item.status, 'queued');
      assert.equal(item.error.code, 'WORKER_LOCAL_ONLY');
      assert.equal(item.revision, 0);
      assert.equal(item.attempt, 0);
      assert.deepEqual(await send(`${path}/items/${id}`), response);
      held.push(response.value);
    }
    const pending = (await send(`${path}/items/owner-normalize`)).value;
    const flow = workerWorkflow({ origin: remote.origin, items: [], linkNative: false });
    const planner = flow.nodes.find(node => node.name === 'Plan exact item actions').parameters.jsCode;
    const plan = responses => new Function('$runIndex', '$input', '$', planner)(0,
      { all: () => responses.map(json => ({ json })) }, () => ({ first: () => ({ json: { run: { id: 'placement' } } }) }));
    assert.deepEqual(plan([pending, ...held]).map(({ json }) => [json.method, json.route]), [
      ['POST', '/runs/placement/items/owner-normalize/step'],
      ['GET', '/runs/placement/items/mac-only'], ['GET', '/runs/placement/items/mac-default'],
    ]);
    assert.deepEqual(plan(held), []);
    const stepped = await post('/runs/placement/items/owner-normalize/step', { revision: 0 });
    assert.deepEqual(stepped.value.item.result, { normalized: 'synthetic input' });
    assert.equal(stepped.value.item.attempt, 1);
    assert.deepEqual(await post('/runs/placement/items/owner-normalize/step', { revision: 0 }), stepped);
    assert.deepEqual((await send(path)).value.run.counts, { queued: 2, completed: 1 });
    await reconnect(remote, directory, script, ui, send, () => setPolicy(definitions.map(worker =>
      worker.id === 'mac.only' ? { ...definition, id: worker.id, placement: 'remote' } : worker)));
    assert.deepEqual((await send(path)).value.run.counts, { queued: 1, completed: 2 });
    await reportingScope(directory, send);
    assert.equal((await post('/runs/placement/cancel', { revision: 0 })).status, 403);
    const canceled = await fetch(`${remote.operatorOrigin}${path}/cancel`, {
      method: 'POST', headers: { authorization: `Bearer ${ui}`, 'content-type': 'application/json' }, body: '{"revision":0}',
    });
    assert.equal((await canceled.json()).run.status, 'canceled');
  } finally {
    await remote.close();
  }
}

async function scheduledScope(certFile, keyFile) {
  const source = join(project, 'hub');
  const settings = ['--network', network, '--pull=never', '--detach', '--rm', '--entrypoint', 'node'];
  await docker('run', ...settings, '--name', workerName, '--network-alias', hostname,
    '--mount', `type=bind,src=${source},dst=/project/hub,readonly`, image, '-e', dryProcess);
  started.push(workerName);
  await docker('run', ...settings, '--name', engineName, '--env', 'NODE_EXTRA_CA_CERTS=/home/node/worker-ca.pem',
    '--env', 'N8N_SECURE_COOKIE=false', '--env', 'N8N_DIAGNOSTICS_ENABLED=false',
    '--env', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false', '--env', 'N8N_TEMPLATES_ENABLED=false',
    '--env', 'N8N_RUNNERS_ENABLED=true', '--env', 'GENERIC_TIMEZONE=Etc/UTC', image, '-e', dryProcess);
  started.push(engineName);
  const [cert, key] = await Promise.all([readFile(certFile), readFile(keyFile)]);
  await Promise.all([
    transfer(workerName, '/home/node/cert.pem', cert),
    transfer(workerName, '/home/node/key.pem', key),
    transfer(engineName, '/home/node/worker-ca.pem', cert),
  ]);
  await docker('exec', '-d', '--env', 'HUB_WORKER_FIXTURES=1', workerName, 'node', '--input-type=module', '-e', `
    import { startRemoteWorkerHost } from '/project/hub/remote/service.mjs';
    await startRemoteWorkerHost({
      directory: '/home/node/worker-data', hubPort: 0, hostname: ${JSON.stringify(hostname)},
      port: 8443, bind: '0.0.0.0', certFile: '/home/node/cert.pem', keyFile: '/home/node/key.pem', rehearsal: true,
    });
  `);
  const token = await eventually(async () => {
    try {
      return (await docker('exec', workerName, 'cat', '/home/node/worker-data/runtime.token')).stdout.trim();
    } catch {
      return null;
    }
  });
  const origin = `https://${hostname}:8443`;
  // Do not place the worker token in any command-line arguments.
  const send = async path => {
    const proc = docker('exec', '-i', engineName, 'node', '-e', `
      const bearer=require('node:fs').readFileSync(0,'utf8');
      fetch(process.argv[1],{headers:{authorization:'Bearer '+bearer},signal:AbortSignal.timeout(2000)})
        .then(async response => {
          if (!response.ok) process.exit(1);
          console.log(JSON.stringify(await response.json()));
        }).catch(() => process.exit(1));
    `, `${origin}/api/workers${path}`);
    proc.child.stdin.end(token);
    const { stdout } = await proc.catch(() => ({ stdout: '' }));
    return stdout && JSON.parse(stdout);
  };
  const health = await eventually(() => send('/health'));
  assert.equal(health.workerRecovery, 'ready');
  const workflow = workerWorkflow({
    origin, runPrefix: 'scheduled', linkNative: false, pollSeconds: 1,
    items: [
      { id: 'text', worker: 'script.normalize', input: { text: '  synthetic  Linux  schedule  ' } },
      { id: 'receipt', worker: 'api.receipt', input: { text: 'Only one receipt', fault: 'after-write' } },
    ],
  });
  Object.assign(workflow.nodes[0], {
    type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2,
    parameters: { rule: { interval: [{ field: 'seconds', secondsInterval: 5 }] } },
  });
  await Promise.all([
    transfer(engineName, '/home/node/worker-flow.json', JSON.stringify(workflow)),
    transfer(engineName, '/home/node/worker-credential.json', JSON.stringify([{
      id: credentialId, name: credentialName, type: 'httpHeaderAuth',
      data: { name: 'Authorization', value: `Bearer ${token}` },
    }])),
  ]);
  await docker('exec', engineName, 'n8n', 'import:credentials', '--input=/home/node/worker-credential.json');
  await docker('exec', engineName, 'n8n', 'import:workflow', '--input=/home/node/worker-flow.json');
  await docker('exec', engineName, 'n8n', 'publish:workflow', `--id=${workflowId}`);
  await docker('exec', '-d', engineName, 'n8n', 'start');
  const completed = await eventually(async () => (await send('/runs'))?.runs?.find(run => run.status === 'finished'));
  assert.deepEqual(completed.counts, { completed: 2 });
  const { items } = await send(`/runs/${completed.id}`);
  const receipt = items.find(item => item.id === 'receipt');
  assert.equal(receipt.attempt, 1);
  assert.equal(receipt.result.text, 'Only one receipt');
  assert.equal(items.find(item => item.id === 'text').result.normalized, 'synthetic Linux schedule');
  assert.match(completed.id, /^scheduled-\d+$/);
  const executionId = completed.id.slice('scheduled-'.length);
  const readNative = await docker('exec', engineName, 'node', '--input-type=module', '-e', `
    import { randomBytes } from 'node:crypto';
    import assert from 'node:assert/strict';
    import { setTimeout as delay } from 'node:timers/promises';
    const origin = 'http://127.0.0.1:5678';
    const browser = { 'browser-id': 'isolated-proof', 'content-type': 'application/json' };
    const owner = await fetch(origin+'/rest/owner/setup', {method:'POST',headers:browser,body:JSON.stringify({
      email:'remote-proof@example.invalid',firstName:'Isolated',lastName:'Rehearsal',
      password:'Aa1!'+randomBytes(24).toString('hex'),
    })});
    assert.ok(owner.ok, 'fixture owner setup: '+owner.status);
    const keyResponse = await fetch(origin+'/rest/api-keys', {method:'POST',headers:{
      ...browser,cookie:owner.headers.getSetCookie()[0].split(';')[0],
    },body:JSON.stringify({label:'Isolated remote proof',scopes:['execution:read'],expiresAt:Math.floor(Date.now()/1000)+600})});
    assert.ok(keyResponse.ok, 'fixture key setup: '+keyResponse.status);
    const { data:{rawApiKey} } = await keyResponse.json();
    let execution;
    for (let attempt = 0; attempt < 30; attempt++) {
      const observed = await fetch(origin+'/api/v1/executions/'+process.argv[1], {headers:{'x-n8n-api-key':rawApiKey}});
      assert.ok(observed.ok, 'fixture execution read: '+observed.status);
      execution = await observed.json();
      if (!['new','running','waiting'].includes(execution.status)) break;
      await delay(250);
    }
    const {id, mode, status, workflowId} = execution;
    console.log(JSON.stringify({id, mode, status, workflowId}));
  `, executionId);
  const native = JSON.parse(readNative.stdout);
  assert.deepEqual(native, { id: executionId, mode: 'trigger', status: 'success', workflowId });
}

await mkdir(work, { recursive: true });
const root = await realpath(await mkdtemp(join(work, 'remote-rehearsal-')));
try {
  const endpoint = (await docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')).stdout.trim();
  assert.ok(endpoint.startsWith('unix://') && (!process.env.DOCKER_HOST || process.env.DOCKER_HOST.startsWith('unix://')),
    'Run the rehearsal only on a local Docker Unix socket.');
  const certFile = join(root, 'cert.pem');
  const keyFile = join(root, 'key.pem');
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', `/CN=${hostname}`, '-addext', `subjectAltName=DNS:${hostname}`, '-keyout', keyFile, '-out', certFile]);
  await chmod(keyFile, 0o600);
  await productionScope(join(root, 'production'), certFile, keyFile);
  const local = await startHub({ directory: join(root, 'mac-hub'), port: 0, modules: {} });
  await local.close();
  await assert.rejects(fetch(local.origin, { signal: AbortSignal.timeout(1500) }));
  await docker('network', 'create', '--internal', network);
  await scheduledScope(certFile, keyFile);
  console.log('Remote rehearsal passed: authenticated TLS and role fences, Mac-only holds, a local n8n continuation replayed without another attempt, local receipt correlation, the reporting bridge with a synthetic receiver, and a published n8n schedule in isolated Linux containers with the simulated Mac Hub stopped. The schedule reconciled an ambiguous fixture receipt without replaying it. No live deployment or personal accounts.');
} finally {
  await Promise.all(started.map(name => docker('stop', '--time', '2', name).catch(() => {})));
  await docker('network', 'rm', network).catch(() => {});
  await rm(root, { recursive: true, force: true });
}
