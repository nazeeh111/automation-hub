import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { run } from '../hub/author/support.mjs';

export async function guardStudioContainers(directory, proofId, socket) {
  const docker = (await run('which', ['docker'])).trim();
  const commands = join(directory, 'proof-commands');
  const receipts = join(directory, 'studio-container-receipts.jsonl');
  await mkdir(commands, { mode: 0o700 });
  await writeFile(join(commands, 'docker'), `#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const docker = ${JSON.stringify(docker)};
const socket = ${JSON.stringify(socket)};
const label = 'com.automation-hub.author.proof-run';
const proofId = ${JSON.stringify(proofId)};
const { DOCKER_CONTEXT, DOCKER_HOST, ...pinnedEnv } = process.env;
const call = (args, stdio) => spawnSync(docker, args, { stdio, env: pinnedEnv, encoding: 'utf8' });
const command = [...args];
if (args[0] === '--host') {
  assert.equal(args[1], socket, 'Proof may only use the selected local socket.');
  args.splice(0, 2);
}
if (args[0] === 'create') {
  const name = args[args.indexOf('--name') + 1];
  assert(/^automation-hub-studio-[a-f0-9-]+$/.test(name), 'Proof only allows new Studio test containers.');
  assert.equal(args[args.indexOf('--network') + 1], 'none');
  assert(args.includes('--read-only') && !args.some(arg => ['--mount', '--volume', '-v', '--publish', '-p'].includes(arg)));
  const created = call(['--host', socket, 'create', '--label', label + '=' + proofId,
    '--label', 'com.automation-hub.disposable=true', ...args.slice(1)], ['ignore', 'pipe', 'inherit']);
  if (created.status !== 0) process.exit(created.status ?? 1);
  const id = created.stdout.trim();
  assert(/^[a-f0-9]{64}$/.test(id));
  try {
    const verified = call(['--host', socket, 'inspect', '--type=container', id], ['ignore', 'pipe', 'inherit']);
    assert.equal(verified.status, 0);
    const [container] = JSON.parse(verified.stdout);
    assert.equal(container.Id, id);
    assert.equal(container.Name, '/' + name);
    assert.equal(container.Config.Labels[label], proofId);
    assert.equal(container.Config.Labels['com.automation-hub.disposable'], 'true');
    assert.equal(container.HostConfig.NetworkMode, 'none');
    assert.equal(container.HostConfig.Privileged, false);
    assert.equal(container.HostConfig.AutoRemove, true);
    assert.equal(container.HostConfig.ReadonlyRootfs, true);
    assert.equal(container.Mounts.length, 0);
    appendFileSync(${JSON.stringify(receipts)}, JSON.stringify({ id, proofId }) + '\\n', { mode: 0o600 });
  } catch (error) {
    call(['--host', socket, 'rm', '-f', id], 'inherit');
    throw error;
  }
  process.stdout.write(created.stdout);
} else if (['start', 'rm'].includes(args[0])) {
  const result = call(['--host', socket, ...args], 'inherit');
  process.exitCode = result.status ?? 1;
} else {
  const result = spawnSync(docker, command, { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}
`, { mode: 0o700 });
  process.env.PATH = [commands, process.env.PATH].filter(Boolean).join(delimiter);
  return async () => new Set((await readFile(receipts, 'utf8')).trim().split('\n')
    .map(line => JSON.parse(line)).filter(receipt => receipt.proofId === proofId).map(receipt => receipt.id));
}
