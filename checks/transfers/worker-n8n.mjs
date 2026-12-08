import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { localDockerSocket, verifiedImage } from '../../hub/author/n8n.mjs';
import { chunkBytes } from '../../hub/transfers/resumable.mjs';
import { transferOperationId } from '../../hub/transfers/worker.mjs';
import { workerLink } from '../../hub/ui/routes.mjs';
import { fileLimit } from '../../hub/workers/browser-session/policy.mjs';
import { credentialId, credentialName, workerWorkflow } from '../../hub/workers/n8n-workflow.mjs';
import { readPolicy } from '../../hub/workers/policy.mjs';

const exec = promisify(execFile);
const digest = data => createHash('sha256').update(data).digest('hex');
const directory = await realpath(await mkdtemp(join(process.env.WORKER_PROOF_TMP ?? tmpdir(), 'hub-transfer-n8n-')));
const approvalRoot = join(directory, 'transfer-approvals');
const container = `hub-transfer-proof-${randomUUID()}`;
const socket = await localDockerSocket();
const docker = (...args) => exec('docker', ['--host', socket, ...args], { timeout: 35_000, maxBuffer: 2 * 1024 * 1024 });
const inContainer = (...args) => docker('exec', container, ...args);
const privateJson = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
const records = new Map();
const source = randomBytes(2 * chunkBytes + 411_017);
const prefix = 324_731;
const itemId = 'one';
const server = createServer(async (req, res) => {
  const record = records.get(req.headers['upload-operation']);
  if (!record || req.headers.authorization !== `Bearer ${record.token}` ||
      !Object.entries(record.binding).every(([key, value]) => req.headers[key] === value)) {
    res.writeHead(403).end();
    return;
  }
  const { startPath, binding, bytes } = record;
  record.calls.push(req.method);
  const common = { ...binding, 'cache-control': 'no-store', 'tus-resumable': '1.0.0', 'upload-length': bytes.length };
  if (req.method === 'HEAD' && req.url === startPath) {
    res.writeHead(200, { ...common, 'upload-offset': record.offset,
      'upload-prefix-sha256': digest(bytes.subarray(0, record.offset)), ...record.headOverride }).end();
    return;
  }
  if (req.method === 'GET' && req.url === `${startPath}/receipt` && record.offset === bytes.length) {
    res.writeHead(204, { ...common, 'upload-sha256': digest(bytes), 'upload-receipt': record.receiptId,
      ...record.receiptOverride }).end();
    return;
  }
  const offset = Number(req.headers['upload-offset']);
  const length = Number(req.headers['content-length']);
  if (req.method !== 'PATCH' || req.url !== startPath || record.writing || offset !== record.offset ||
      req.headers['content-type'] !== 'application/offset+octet-stream' ||
      !Number.isSafeInteger(length) || length < 1 || length > chunkBytes || offset + length > bytes.length) {
    res.writeHead(409).end();
    return;
  }
  record.writing = true;
  record.starts.push(offset);
  let disconnected;
  const interrupted = ['partial', 'canceled'].includes(record.fault);
  const target = interrupted ? offset + prefix : offset + length;
  try {
    for await (const part of req) {
      const accepted = part.subarray(0, target - record.offset);
      accepted.copy(bytes, record.offset);
      record.offset += accepted.length;
      if (record.offset === target && !disconnected && interrupted) {
        record.acceptedAt = performance.now();
        disconnected = new Promise(resolve => req.socket.once('close', resolve));
      }
    }
    record.ranges.push([offset, record.offset]);
    if (disconnected) {
      record.notify?.();
      await disconnected;
      record.closedAt = performance.now();
    } else if (interrupted) {
      res.destroy();
    } else {
      res.writeHead(204, { 'tus-resumable': '1.0.0', 'upload-offset': record.offset }).end();
    }
  } catch {
    res.destroy();
  } finally {
    record.writing = false;
  }
});

let hub;
let origin;
let browser;
let launched = false;
let tokens;
const definitions = [];
const install = () => privateJson(join(directory, 'workers-policy.json'), { version: 1, hosts: [], workers: definitions });

async function startHub() {
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG', 'TMPDIR']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  Object.assign(env, {
    HUB_DATA_DIR: directory, HUB_PORT: origin ? new URL(origin).port : '0',
    HUB_WORKER_TRANSFER_LOOPBACK_FIXTURE: '1',
  });
  hub = spawn(process.execPath, [fileURLToPath(new URL('../../hub/service.mjs', import.meta.url))],
    { env, stdio: ['ignore', 'pipe', 'ignore'] });
  const ready = new Promise(resolve => {
    let output = '';
    hub.stdout.on('data', chunk => {
      output += chunk;
      const announcement = /Automation Hub listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (announcement) resolve(announcement[1]);
    });
  });
  origin = await Promise.race([
    ready, once(hub, 'exit').then(() => assert.fail('Disposable Hub stopped before readiness')),
    delay(10_000, null, { ref: false }).then(() => assert.fail('Disposable Hub readiness timed out')),
  ]);
  tokens = Object.fromEntries(await Promise.all(['runtime', 'ui'].map(async role =>
    [role, (await readFile(join(directory, `${role}.token`), 'utf8')).trim()])));
}

async function stopHub(signal) {
  const stopped = once(hub, 'exit');
  hub.kill(signal);
  await stopped;
  hub = undefined;
}

async function worker(path, { body, role = 'ui', status = 200 } = {}) {
  const response = await fetch(`${origin}/api/workers${path}`, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(18_000),
    headers: { authorization: `Bearer ${tokens[role]}`, 'content-type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  });
  const data = await response.json();
  assert.equal(response.status, status, `${path}: ${data.error ?? ''}`);
  return data;
}

async function approve(ledger, name, fault) {
  const workerId = `transfer.${name}`;
  const runId = `proof-${name}`;
  const approval = {
    version: 1, runId, itemId, origin: `http://127.0.0.1:${server.address().port}`,
    accountId: `${name}-account`, objectId: `${name}-object`, receiptId: `${name}-receipt`,
    length: source.length, hash: digest(source),
  };
  const operationId = transferOperationId(ledger, runId, itemId);
  const token = randomBytes(32).toString('hex');
  const record = {
    fault, token, bytes: Buffer.alloc(source.length), offset: 0, calls: [], starts: [], ranges: [],
    receiptId: approval.receiptId, startPath: `/uploads/${operationId}`,
    binding: { 'upload-operation': operationId, 'upload-account': approval.accountId, 'upload-object': approval.objectId },
  };
  records.set(operationId, record);
  const folder = join(approvalRoot, workerId);
  const approvalFile = join(folder, 'approval.json');
  const artifact = join(folder, 'artifact.bin');
  await mkdir(join(folder, 'checkpoints'), { recursive: true, mode: 0o700 });
  await Promise.all([
    privateJson(approvalFile, approval),
    writeFile(artifact, source, { mode: 0o600 }),
    writeFile(join(folder, 'destination.token'), token, { mode: 0o600 }),
  ]);
  const definition = { id: workerId, kind: 'resumable-transfer', description: 'Disposable local transfer', maxStartsPerMinute: 1 };
  definitions.push(definition);
  return {
    record, approval, approvalFile, artifact, definition, runId,
    runPath: `/runs/${runId}`, itemPath: `/runs/${runId}/items/${itemId}`,
    inputs: { runId, items: [{ id: itemId, worker: workerId, input: {} }] },
  };
}

async function upload(path, value) {
  const copy = docker('exec', '-i', container, 'node', '-e',
    'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], fs.readFileSync(0), { mode: 0o600 });', path);
  copy.child.stdin.end(JSON.stringify(value));
  await copy;
}

try {
  await mkdir(approvalRoot, { mode: 0o700 });
  await install();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await startHub();
  const { id: ledger } = await worker('/local-identity');
  const first = await approve(ledger, 'partial', 'partial');
  const canceled = await approve(ledger, 'cancel', 'canceled');
  const changed = await approve(ledger, 'changed', '');
  await install();
  assert(source.length > fileLimit);
  assert.equal((await worker('/catalog', { role: 'runtime' })).workers.length, 3);
  assert((await worker('/catalog')).workers.every(entry => entry.setup === 'ready'));
  assert(Object.values(readPolicy(directory, { remote: true }).workers).every(entry =>
    entry.placement === 'local-only' && !entry.options && !entry.valid({}, first.runId, itemId)));
  assert(Object.values(readPolicy(directory).workers).every(entry => entry.setup === 'transfer_setup_required'),
    'Loopback fixture origins are disabled outside the explicitly opted-in disposable process');

  await worker('/runs', { role: 'runtime', status: 400, body: { ...first.inputs, runId: 'wrong-run' } });
  await worker('/runs', { role: 'runtime', status: 400, body: {
    ...first.inputs, items: [{ ...first.inputs.items[0], id: 'wrong-item' }],
  } });
  await worker('/runs', { role: 'runtime', status: 400, body: {
    ...first.inputs, items: [{ ...first.inputs.items[0], input: { origin: 'http://unapproved.invalid', command: 'unapproved' } }],
  } });
  await worker('/runs', { role: 'runtime', body: changed.inputs });
  await writeFile(changed.artifact, Buffer.alloc(source.length));
  assert.equal((await worker(`${changed.itemPath}/step`, {
    role: 'runtime', body: { revision: 0 }, status: 409,
  })).code, 'TRANSFER_POLICY_CHANGED');
  assert.deepEqual(changed.record.calls, []);

  const hostConfig = process.platform === 'linux' ? ['--network=host'] : [];
  await docker('run', '--detach', '--rm', '--pull=never', '--name', container, ...hostConfig,
    '-e', 'N8N_DIAGNOSTICS_ENABLED=false', '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
    '-e', 'N8N_TEMPLATES_ENABLED=false', '-e', 'N8N_RUNNERS_ENABLED=true',
    '--entrypoint', 'node', verifiedImage, '-e', 'setInterval(() => {}, 60000)');
  launched = true;
  assert.equal((await inContainer('n8n', '--version')).stdout.trim(), /:([^:@]+)@/.exec(verifiedImage)[1]);
  const n8nOrigin = process.platform === 'linux' ? origin : `http://host.docker.internal:${new URL(origin).port}`;
  const makeFlow = (id, options) => workerWorkflow({
    id, origin: n8nOrigin, pollSeconds: 1, maxPasses: 4, linkNative: false, ...options,
  });
  const workflows = [
    makeFlow('TransferStart', { approvedRunId: first.runId, items: first.inputs.items }),
    makeFlow('TransferContinue', { resumeRunId: first.runId, resumeItemIds: [itemId] }),
    makeFlow('TransferCancel', { approvedRunId: canceled.runId, items: canceled.inputs.items }),
  ];
  assert(workflows.every(flow => !flow.active));
  const exported = JSON.stringify(workflows);
  for (const entry of [first, canceled, changed]) {
    for (const value of [entry.record.token, entry.approval.accountId, entry.approval.objectId,
      entry.approval.receiptId, entry.approval.hash, entry.approval.origin, entry.artifact]) {
      assert(!exported.includes(value));
    }
  }
  await upload('/home/node/worker-credential.json', [{ id: credentialId, name: credentialName, type: 'httpHeaderAuth',
    data: { name: 'Authorization', value: `Bearer ${tokens.runtime}` } }]);
  await upload('/home/node/worker-workflows.json', workflows);
  await inContainer('n8n', 'import:credentials', '--input=/home/node/worker-credential.json');
  await inContainer('n8n', 'import:workflow', '--input=/home/node/worker-workflows.json');
  const execute = id => inContainer('n8n', 'execute', `--id=${id}`, '--rawOutput');
  const heldNative = async id => assert.rejects(execute(id), error => {
    assert.match(`${error.stdout}\n${error.stderr}`, /Local transfer one requires operator review/);
    return true;
  });
  await heldNative('TransferStart');
  const readFirst = async () => (await worker(first.itemPath, { role: 'runtime' })).item;
  const pending = await readFirst();
  assert.deepEqual([pending.status, pending.transferHold, pending.attempt, pending.error.code],
    ['needs_reconciliation', true, 1, 'TRANSFER_OUTCOME_UNKNOWN']);
  assert.deepEqual(first.record.ranges, [[0, prefix]]);
  assert.deepEqual(first.record.calls, ['HEAD', 'PATCH']);
  const heldFor = first.record.closedAt - first.record.acceptedAt;
  assert(heldFor >= 4000 && heldFor < 10_000, 'A single PATCH must time out without another write');
  assert.deepEqual((await worker(`${first.itemPath}/step`, { role: 'runtime', body: { revision: 0 } })).item, pending);
  await worker(`${first.itemPath}/retry`, { role: 'runtime', body: { revision: pending.revision }, status: 409 });
  await worker(`${first.itemPath}/reconcile`, { role: 'runtime', body: { revision: pending.revision }, status: 403 });
  await worker(`${first.itemPath}/transfer-resume`, { role: 'runtime', body: { revision: pending.revision }, status: 403 });
  assert.deepEqual(first.record.calls, ['HEAD', 'PATCH']);

  const hubPid = hub.pid;
  await stopHub('SIGKILL');
  await startHub();
  assert.notEqual(hub.pid, hubPid);
  assert.deepEqual(await readFirst(), pending);
  await privateJson(first.approvalFile, { ...first.approval, accountId: 'changed-account' });
  const review = (action, status = 200) => worker(`${first.itemPath}/${action}`, { body: { revision: pending.revision }, status });
  assert.equal((await review('transfer-resume', 409)).code, 'TRANSFER_POLICY_CHANGED');
  assert.deepEqual(first.record.calls, ['HEAD', 'PATCH']);
  await privateJson(first.approvalFile, first.approval);
  first.record.headOverride = { 'upload-object': 'wrong-object' };
  assert.equal((await review('transfer-resume', 409)).code, 'TRANSFER_BINDING_MISMATCH');
  first.record.headOverride = { 'upload-offset': prefix + 1 };
  assert.equal((await review('transfer-resume', 409)).code, 'TRANSFER_OFFSET_MISMATCH');
  first.record.headOverride = {};
  assert.deepEqual((await review('reconcile')).item, pending);
  assert.deepEqual(first.record.starts, [0]);

  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.addInitScript(token => sessionStorage.setItem('automation-hub-session', token), tokens.ui);
  await page.goto(origin + workerLink(first.runId, itemId));
  await page.getByRole('button', { name: 'Verify checkpoint and queue continuation' }).click();
  await page.getByText('Transfer checkpoint verified. Resume the exact run and item in n8n.', { exact: true }).waitFor();
  const queued = await readFirst();
  assert.equal(queued.status, 'queued');
  assert.equal(queued.attempt, 1);
  const rate = await worker(`${first.itemPath}/step`, { role: 'runtime', body: { revision: queued.revision }, status: 429 });
  assert.equal(rate.code, 'WORKER_START_RATE');
  assert.deepEqual(await readFirst(), queued);
  first.definition.maxStartsPerMinute = 2;
  await install();
  first.record.fault = '';
  first.record.receiptOverride = { 'upload-receipt': 'wrong-receipt' };
  await heldNative('TransferContinue');
  assert.deepEqual(first.record.starts, [0, prefix, prefix + chunkBytes, prefix + 2 * chunkBytes]);
  assert.deepEqual(first.record.ranges, [[0, prefix], [prefix, prefix + chunkBytes],
    [prefix + chunkBytes, prefix + 2 * chunkBytes], [prefix + 2 * chunkBytes, source.length]]);
  assert.deepEqual(first.record.bytes, source);
  const receiptPending = await readFirst();
  assert.deepEqual([receiptPending.status, receiptPending.error.code], ['needs_reconciliation', 'TRANSFER_RECEIPT_MISMATCH']);
  assert.equal((await worker(`${first.itemPath}/reconcile`, {
    body: { revision: receiptPending.revision }, status: 409,
  })).code, 'TRANSFER_RECEIPT_MISMATCH');
  assert.deepEqual(await readFirst(), receiptPending);
  first.record.receiptOverride = {};
  await page.reload();
  await page.getByRole('button', { name: 'Check durable receipt' }).click();
  await page.getByText('Receipt check recorded.', { exact: true }).waitFor();
  const completed = await readFirst();
  assert.deepEqual([completed.status, completed.attempt, completed.result],
    ['completed', 2, { status: 'verified', bytes: source.length }]);
  const traffic = first.record.calls.length;
  await execute('TransferContinue');
  assert.equal(first.record.calls.length, traffic, 'An already verified item must not access the destination again');

  const writeStarted = new Promise(resolve => { canceled.record.notify = resolve; });
  const cancelExecution = heldNative('TransferCancel');
  cancelExecution.catch(() => {});
  await Promise.race([
    writeStarted,
    cancelExecution.then(() => assert.fail('Native execution stopped before accepting bytes')),
    delay(15_000, null, { ref: false }).then(() => assert.fail('Native cancel proof did not reach PATCH')),
  ]);
  const canceledRun = await worker(`${canceled.runPath}/cancel`, { body: { revision: 0 } });
  assert.equal(canceledRun.run.status, 'canceled');
  await cancelExecution;
  const cancelItem = (await worker(canceled.itemPath)).item;
  assert.equal(cancelItem.error.code, 'WORKER_CANCELED_DURING_WRITE');
  await worker(`${canceled.itemPath}/transfer-resume`, { body: { revision: cancelItem.revision }, status: 409 });
  assert.deepEqual(canceled.record.ranges, [[0, prefix]]);
  console.log(`PASS pinned native n8n → local worker: ${source.length} exact bytes after Hub restart; no replay, explicit UI continuation, durable start rate`);
  console.log('PASS write timeout, wrong identity/receipt, stale state/step, changed manifest/file, runtime approval, remote placement, and in-flight cancel held');
} finally {
  await browser?.close();
  if (hub) await stopHub('SIGKILL');
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  if (launched) await docker('rm', '-f', '-v', container);
  await rm(directory, { recursive: true, force: true });
}
