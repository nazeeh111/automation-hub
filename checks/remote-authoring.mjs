import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRemoteWorkerHost } from '../hub/remote/service.mjs';

for (const name of Object.keys(process.env)) {
  if (/^(?:HUB_|GROKBOT_)/.test(name)) delete process.env[name];
}

const root = await mkdtemp(join(await realpath(tmpdir()), 'hub-remote-author-'));
const directory = join(root, 'hub');
const credentials = join(root, 'provider');
const tokenFile = join(credentials, 'fixture-author.token');
const certFile = join(root, 'fixture-cert.pem');
const keyFile = join(root, 'fixture-key.pem');
const hostname = 'workers.author-fixture.internal';
const options = { directory, hubPort: 0, hostname, port: 0, certFile, keyFile };
const id = randomUUID();
const workflow = {
  name: 'Remote author fixture',
  nodes: [
    { id: 'start', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
    { id: 'output', name: 'Heartbeat', type: 'n8n-nodes-base.set', typeVersion: 3.4, position: [220, 0],
      parameters: { mode: 'manual', assignments: { assignments: [{ id: 'state', name: 'state', type: 'string', value: 'ready' }] }, options: {} } },
  ],
  connections: { Start: { main: [[{ node: 'Heartbeat', type: 'main', index: 0 }]] } },
  settings: { timezone: 'UTC' },
};
const candidate = {
  summary: 'Emit the ready heartbeat.',
  workflow,
  fixturePlan: {
    cases: [{ name: 'heartbeat case', input: [{ source: 'fixture' }], http: [], stubs: [] }],
    checks: [{ criterion: 1, case: 'heartbeat case', node: 'Heartbeat', field: ['state'], expected: 'ready', item: 0, output: 0 }],
  },
};

function cli(origin, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['hub/author-client.mjs', 'fixture-author', ...args], {
      env: { ...process.env, HUB_AUTHOR_ORIGIN: origin, HUB_AUTHOR_TOKEN_FILE: tokenFile },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    let error = '';
    child.stdout.setEncoding('utf8').on('data', data => { output += data; });
    child.stderr.setEncoding('utf8').on('data', data => { error += data; });
    child.stdin.on('error', reject);
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) reject(new Error('Fixture author client failed: ' + error));
      else {
        try { resolve(JSON.parse(output)); } catch (parseError) { reject(parseError); }
      }
    });
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

function tlsStatus(origin, path, token, ca) {
  return new Promise((resolve, reject) => {
    const { host, port } = new URL(origin);
    const req = request({
      hostname: '127.0.0.1', servername: hostname, port, ca, path, timeout: 5_000,
      headers: { host, authorization: 'Bearer ' + token },
    }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    req.once('timeout', () => req.destroy(new Error('Fixture TLS request timed out.')));
    req.once('error', reject);
    req.end();
  });
}

let host;
try {
  await Promise.all([mkdir(directory, { mode: 0o700 }), mkdir(credentials, { mode: 0o700 })]);
  execFileSync('openssl', ['req', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048', '-keyout', keyFile,
    '-out', certFile, '-subj', '/CN=' + hostname], { stdio: 'ignore' });
  await chmod(keyFile, 0o600);
  execFileSync(process.execPath, ['hub/author/enroll.mjs', 'fixture-author', tokenFile],
    { env: { ...process.env, HUB_DATA_DIR: directory }, stdio: 'ignore' });
  const provider = (await readFile(tokenFile, 'utf8')).trim();
  const challenge = '/api/identity?role=provider%3Afixture-author&challenge=' + 'a'.repeat(64);
  host = await startRemoteWorkerHost(options);
  const operator = (await readFile(join(directory, 'ui.token'), 'utf8')).trim();
  const auth = token => ({ headers: { authorization: 'Bearer ' + token } });
  const sample = '/api/sample/n8n';
  const inventory = await fetch(host.operatorOrigin + sample, auth(operator));
  assert.equal(inventory.status, 200);
  assert.equal((await inventory.json()).sample, true);
  assert.equal((await fetch(host.operatorOrigin + '/api/author?view=library', auth(operator))).status, 404);
  assert.equal((await fetch(host.operatorOrigin + challenge)).status, 400);
  await host.close();
  host = null;

  process.env.HUB_REMOTE_AUTHORING = '1';
  process.env.HUB_REMOTE_MANAGED_SETUP = '1';
  host = await startRemoteWorkerHost(options);
  const runtime = (await readFile(join(directory, 'runtime.token'), 'utf8')).trim();
  const ca = await readFile(certFile);
  const deployment = await (await fetch(host.operatorOrigin + '/api/deployment', auth(operator))).json();
  assert.equal(deployment.managedSetup, true);
  const recent = await fetch(host.operatorOrigin + sample + '/runs?state=recent', auth(operator));
  assert.equal((await recent.json()).runs.length, 4);
  assert.equal((await fetch(host.operatorOrigin + sample, { ...auth(operator), method: 'POST' })).status, 405);
  assert.equal((await fetch(host.operatorOrigin + sample, auth(runtime))).status, 403);
  assert.equal((await fetch(host.operatorOrigin + sample, auth(provider))).status, 403);
  assert.equal(await tlsStatus(host.origin, sample, runtime, ca), 404);
  assert.equal((await fetch(host.operatorOrigin + '/api/connect/status', auth(runtime))).status, 403);
  assert.equal(await tlsStatus(host.origin, '/api/workers/health', runtime, ca), 200);
  for (const token of [provider, operator, runtime]) {
    assert.equal(await tlsStatus(host.origin, '/api/author?view=library', token, ca), 404);
    assert.equal(await tlsStatus(host.origin, challenge, token, ca), 404);
    assert.equal(await tlsStatus(host.origin, '/api/connect/status', token, ca), 404);
  }
  assert.equal(await tlsStatus(host.origin, '/api/workers/health', provider, ca), 401);
  assert.equal((await fetch(host.operatorOrigin + '/api/author?view=library', auth(runtime))).status, 403);

  await cli(host.operatorOrigin, ['create'], { id, request: 'Verify a fixture heartbeat.', criteria: ['Emit ready.'] });
  await cli(host.operatorOrigin, ['draft', id], { expectedRevision: null, candidate });
  const result = await cli(host.operatorOrigin, ['inspect', id]);
  assert.equal(result.draft.workflow.name, workflow.name);
  assert.equal(typeof result.draft.revision, 'string');
  assert.equal(result.publication, null);
  const tested = await cli(host.operatorOrigin, ['test', id], { revision: result.draft.revision });
  assert.equal(tested.test.passed, true);
  assert.equal(tested.test.checks[0].actual, 'ready');
  const operatorLibrary = await fetch(host.operatorOrigin + '/api/author?view=library', auth(operator));
  assert.equal(operatorLibrary.status, 200);
  assert.equal((await operatorLibrary.json()).requests[0].id, id);
  const forbidden = await fetch(host.operatorOrigin + '/api/author/' + id + '/publish', {
    method: 'POST', headers: { ...auth(provider).headers, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(forbidden.status, 403);
  console.log('Remote authoring passed: disabled by default, real Studio provider draft, isolated native fixture test and operator review over loopback, worker TLS refused authoring and author identity, provider publication denied.');
} finally {
  await host?.close();
  await rm(root, { recursive: true, force: true });
}
