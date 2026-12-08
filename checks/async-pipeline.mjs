import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { localDockerSocket, verifiedImage } from '../hub/author/n8n.mjs';
import { asyncPipelineWorkflow } from '../hub/pipelines/async-workflow.mjs';
import { fixturePort, makeArtifact, sha256 } from './async-pipeline-fixture.mjs';

const cases = [
  { scenario: 'success', events: ['pending', 'complete', 'downloaded', 'stored', 'receipt-read'] },
  { scenario: 'receipt-mismatch', events: ['pending', 'complete', 'downloaded', 'stored', 'receipt-read'],
    error: /Receipt mismatch for fixture-receipt-mismatch; reconcile the existing object before retrying/ },
  { scenario: 'provider-failure', events: ['pending', 'failed'], error: /Provider job failed: fixture-provider-failure/ },
  { scenario: 'poll-limit', events: ['pending', 'pending', 'pending'], error: /Poll limit reached for fixture-poll-limit/ },
  { scenario: 'destination-denied', events: ['pending', 'complete', 'downloaded', 'publish-denied'], error: /\b403\b|forbidden/i },
];
const socket = await localDockerSocket();
const name = `automation-hub-async-${randomUUID()}`;
const origin = `http://127.0.0.1:${fixturePort}`;
const exec = promisify(execFile);
const { DOCKER_HOST, DOCKER_CONTEXT, ...env } = process.env;
const docker = (...args) => exec('docker', ['--host', socket, ...args], { timeout: 75_000, maxBuffer: 2_000_000, env });
const credential = role => ({
  id: `AsyncFixture${role}`,
  name: `Async fixture ${role}`,
  type: 'httpHeaderAuth',
  data: { name: 'Authorization', value: `Bearer ${randomBytes(32).toString('hex')}` },
});
const [publish, receipt] = ['Publish', 'Receipt'].map(credential);
const reference = ({ id, name }) => ({ id, name });
const source = makeArtifact();
const exportTemplate = asyncPipelineWorkflow();
assert.equal(exportTemplate.active, false);
assert(!Object.hasOwn(exportTemplate, 'id'));
assert(exportTemplate.nodes.every(node => !node.credentials));
assert.deepEqual(exportTemplate.nodes.filter(node => node.type.endsWith('Trigger')).map(node => node.type),
  ['n8n-nodes-base.manualTrigger']);

let container;
try {
  container = (await docker('run', '-d', '--pull=never', '--network=none', '--name', name,
    '-e', 'N8N_DIAGNOSTICS_ENABLED=false', '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
    '-e', 'N8N_PERSONALIZATION_ENABLED=false', '-e', 'N8N_TEMPLATES_ENABLED=false',
    '-e', 'N8N_SCHEDULER_ENABLED=false', '-e', 'N8N_RUNNERS_ENABLED=true',
    '-e', 'NODE_FUNCTION_ALLOW_BUILTIN=crypto', '-e', 'N8N_DEFAULT_BINARY_DATA_MODE=filesystem',
    '--entrypoint', 'sh', verifiedImage, '-c', 'sleep 600')).stdout.trim();
  const inContainer = (...args) => docker('exec', container, ...args);
  const upload = async (file, object) => {
    const transfer = docker('exec', '-i', container, 'node', '-e',
      'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], fs.readFileSync(0), { mode: 0o600 });', file);
    transfer.child.stdin.end(JSON.stringify(object));
    await transfer;
  };
  const get = async path => JSON.parse((await inContainer('node', '-e', `
    fetch(process.argv[1], { signal: AbortSignal.timeout(2000) }).then(async response => {
      if (!response.ok) throw new Error('Fixture HTTP ' + response.status);
      console.log(await response.text());
    }).catch(error => { console.error(error.message); process.exitCode = 1; });
  `, origin + path)).stdout);
  const [inspection] = JSON.parse((await docker('inspect', container)).stdout);
  assert.equal(inspection.Name, `/${name}`);
  assert.equal(inspection.Config.Image, verifiedImage);
  assert.equal(inspection.HostConfig.NetworkMode, 'none');
  assert.deepEqual(inspection.Mounts, []);
  assert.deepEqual(Object.keys(inspection.HostConfig.PortBindings ?? {}), []);
  const version = (await inContainer('n8n', '--version')).stdout.trim();
  assert.equal(version, /:([^:@]+)@/.exec(verifiedImage)[1]);
  console.log(`Disposable n8n ${version} (${verifiedImage})`);

  await docker('cp', fileURLToPath(new URL('./async-pipeline-fixture.mjs', import.meta.url)), `${container}:/tmp/fixture.mjs`);
  await upload('/tmp/credentials.json', [publish, receipt]);
  await docker('exec', '-d', container, 'node', '/tmp/fixture.mjs', '/tmp/credentials.json');
  const readyBy = performance.now() + 10_000;
  for (;;) {
    try {
      assert.deepEqual(await get('/healthz'), { fixture: true });
      break;
    } catch (error) {
      if (performance.now() >= readyBy) throw new Error('Isolated simulator did not become ready', { cause: error });
      await delay(250);
    }
  }
  await inContainer('n8n', 'import:credentials', '--input=/tmp/credentials.json');
  const workflows = cases.map(({ scenario }) => ({
    ...asyncPipelineWorkflow({
      scenario, providerOrigin: origin, destinationOrigin: origin,
      publishCredential: reference(scenario === 'destination-denied' ? receipt : publish),
      receiptCredential: reference(receipt),
    }),
    name: `Async fixture: ${scenario}`,
  }));
  await upload('/tmp/workflows.json', workflows);
  await inContainer('n8n', 'import:workflow', '--input=/tmp/workflows.json');
  const savedWorkflows = async () => {
    await inContainer('n8n', 'export:workflow', '--all', '--output=/tmp/imported.json');
    return JSON.parse((await inContainer('cat', '/tmp/imported.json')).stdout);
  };
  const saved = await savedWorkflows();
  assert.equal(saved.length, cases.length);

  for (const [index, { scenario, events, error: expectedError }] of cases.entries()) {
    const draft = saved.find(workflow => workflow.name === workflows[index].name);
    assert(draft?.id);
    assert.equal(draft.active, false);
    assert.deepEqual(draft.connections, workflows[index].connections);
    const execute = () => inContainer('n8n', 'execute', `--id=${draft.id}`, '--rawOutput');
    let execution;
    if (expectedError) {
      await assert.rejects(execute, error => {
        assert.equal(typeof error.code, 'number', 'Expected a native execution failure');
        assert.match(`${error.stdout}\n${error.stderr}`, expectedError);
        return true;
      });
    } else {
      const { stdout } = await execute();
      const start = stdout.search(/^\{\s*$/m);
      assert(start >= 0, 'n8n did not return native execution output');
      execution = JSON.parse(stdout.slice(start, stdout.lastIndexOf('}') + 1));
      assert.equal(execution.status, 'success');
    }
    const job = await get(`/evidence/fixture-${scenario}`);
    assert.deepEqual(job.events, ['accepted', ...events], scenario);
    let previous = job.acceptedAt;
    for (const poll of job.polls) {
      assert(poll.at - previous >= 900, `${scenario}: poll bypassed the one-second Wait node`);
      previous = poll.at;
    }
    if (events.includes('stored')) {
      assert.deepEqual(job.decoded, { bytes: source.length, sha256: sha256(source), exact: true }, scenario);
      assert(job.receipt.bytes >= 7 * 1024 * 1024, 'The uploaded archive must remain media-sized');
    } else {
      assert.equal(job.receipt, undefined, `${scenario}: nothing should be stored`);
    }
    if (execution) {
      const steps = execution.data.resultData.runData;
      assert.equal(steps['Wait before polling'].length, 2);
      assert.equal(steps['Publish archive'][0].data.main[0][0].json.status, 'stored');
      assert.deepEqual(steps['Verify receipt'][0].data.main[0][0].json, { ...job.receipt, status: 'verified' });
    }
    const size = job.receipt ? `; ${source.length} bytes downloaded, ${job.receipt.bytes} uploaded` : '';
    console.log(`PASS ${scenario}: ${job.events.join(' → ')}${size}`);
  }

  assert((await savedWorkflows()).every(workflow => workflow.active === false));
} finally {
  if (container) await docker('rm', '-f', '-v', container);
}
