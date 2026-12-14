import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { initial } from '../hub/sample/workflows.mjs';

const image = 'docker.n8n.io/n8nio/n8n:2.50.9@sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573';
const name = `hub-sample-${randomUUID().slice(0, 12)}`;
const root = new URL('../', import.meta.url);
const docker = (args, options = {}) => execFileSync('docker', args, {
  encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
  ...options,
}).trim();
const inside = (...args) => docker(['exec', name, ...args]);
const write = process.argv.includes('--write-evidence');
assert.ok(process.argv.slice(2).every(arg => arg === '--write-evidence'), 'Unknown capture option.');

const [metadata] = JSON.parse(docker(['image', 'inspect', image]));
let started = false;
let capture;
try {
  docker(['run', '--rm', '-d', '--pull', 'never', '--name', name, '--network', 'none',
    '--tmpfs', '/home/node/.n8n:uid=1000,gid=1000,mode=0700',
    '-e', 'N8N_LISTEN_ADDRESS=127.0.0.1', '-e', 'N8N_SECURE_COOKIE=false',
    '-e', 'N8N_DIAGNOSTICS_ENABLED=false', '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
    '-e', 'N8N_TEMPLATES_ENABLED=false', '-e', 'GENERIC_TIMEZONE=Etc/UTC',
    '--entrypoint', 'sleep', metadata.Id, 'infinity']);
  started = true;
  const [container] = JSON.parse(docker(['inspect', name]));
  assert.equal(container.HostConfig.NetworkMode, 'none');
  assert.deepEqual(container.HostConfig.PortBindings ?? {}, {});
  assert.ok(container.Mounts.every(mount => mount.Type === 'tmpfs'));
  inside('mkdir', '-p', '/tmp/showcase/hub/sample', '/tmp/showcase/hub/n8n', '/tmp/showcase/checks');
  // Let the isolated n8n user own these files, including from a 0600 checkout.
  const stage = (file, input) => docker(['exec', '-i', name, 'sh', '-c',
    'umask 077; cat > "$1"', 'stage', `/tmp/showcase/${file}`], { input });
  for (const file of [
    'checks/sample-native.mjs', 'hub/sample/workflows.mjs', 'hub/n8n/client.mjs',
    'hub/n8n/projection.mjs', 'hub/n8n/schedule.mjs',
  ]) {
    stage(file, await readFile(new URL(file, root)));
  }
  stage('workflows.json', JSON.stringify(initial.map(({ workflow }) => workflow)));
  inside('n8n', 'import:workflow', '--input=/tmp/showcase/workflows.json');
  docker(['exec', '-d', name, 'n8n', 'start']);
  const version = inside('n8n', '--version').split('\n').at(-1);
  assert.equal(version, '2.50.9');
  const digest = image.replace(`:${version}@`, '@');
  assert.ok(metadata.RepoDigests.includes(digest), 'The demonstration requires the pinned public engine image.');
  const source = {
    instanceId: 'sample:warehouse-operations',
    image, version, imageId: metadata.Id, repositoryDigests: [digest],
    platform: `${metadata.Os}/${metadata.Architecture}`,
  };
  capture = JSON.parse(inside('node', '/tmp/showcase/checks/sample-native.mjs', JSON.stringify(source)));
} finally {
  if (started) docker(['stop', '--time', '4', name]);
}
const evidenceFile = new URL('hub/sample/evidence.json', root);
if (write) {
  await writeFile(evidenceFile, `${JSON.stringify(capture, null, 2)}\n`);
} else {
  const saved = JSON.parse(await readFile(evidenceFile, 'utf8'));
  // Runtime timestamps and durations vary; compare the rest of the native evidence.
  const withoutTiming = ({ startTime, executionTime, ...value }) => value;
  const behavior = capture => capture.workflows.map(({ workflow, graph, versions, executions }) => ({
    id: workflow.id, name: workflow.name, tags: workflow.tags, graph,
    versionGraphs: versions.map(row => row.graph),
    runs: executions.map(({ execution, result, graph, trace }) => ({
      mode: execution.mode, status: execution.status, graph, trace,
      result: { ...result, nodes: result.nodes.map(({ attempts, ...node }) => ({
        ...withoutTiming(node), attempts: attempts.map(withoutTiming),
      })) },
    })),
  }));
  assert.deepEqual(behavior(capture), behavior(saved), 'Native evidence differs from the checked-in sample.');
}
const workflowCount = capture.workflows.length;
const runCount = capture.workflows.reduce((total, record) => total + record.executions.length, 0);
console.log(`Verified ${runCount} native executions across ${workflowCount} isolated workflows at ${capture.observedAt}.`);
