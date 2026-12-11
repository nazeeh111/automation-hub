import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { chmod, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { workerFailure } from './network.mjs';
import { digest, scriptSource } from './policy.mjs';

const exec = promisify(execFile);
const image = 'docker.n8n.io/n8nio/n8n@sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573';
const label = 'org.automation-hub.worker-token';
const container = claim => `hub-script-worker-${claim}`;
const snapshot = (directory, claim) => join(directory, `${container(claim)}.mjs`);

function dockerOptions(directory) {
  const executable = process.env.HUB_WORKER_DOCKER_EXECUTABLE
    ?? (process.platform === 'linux' ? '/usr/bin/docker' : '/usr/local/bin/docker');
  const socket = process.env.HUB_WORKER_DOCKER_SOCKET
    ?? (process.platform === 'linux' ? '/var/run/docker.sock' : join(homedir(), '.docker/run/docker.sock'));
  if (!isAbsolute(executable) || !isAbsolute(socket)) throw new Error('Invalid Docker configuration');
  const installed = lstatSync(realpathSync(executable));
  const local = lstatSync(socket);
  if (!installed.isFile() || !(installed.mode & 0o111) || (installed.mode & 0o022) || !local.isSocket()) {
    throw new Error('Missing local Docker sandbox');
  }
  return {
    executable, env: { PATH: '/usr/bin:/bin', HOME: directory, DOCKER_HOST: `unix://${socket}` },
    timeout: 2500, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
  };
}

async function docker(directory, args) {
  const { executable, ...options } = dockerOptions(directory);
  return (await exec(executable, args, options)).stdout.trim();
}

async function cachedImage(directory) {
  const id = await docker(directory, ['image', 'inspect', '--format', '{{.Id}}', image]);
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error('Invalid cached sandbox image identity');
  return id;
}

export async function sandboxAvailable(directory) {
  try {
    await cachedImage(directory);
    return true;
  } catch {
    return false;
  }
}

export async function removeSandbox(directory, claim) {
  try {
    await rm(snapshot(directory, claim), { force: true });
    const name = container(claim);
    const matching = await docker(directory, [
      'container', 'ls', '--all', '--filter', `name=^/${name}$`, '--filter', `label=${label}=${claim}`,
      '--format', '{{.ID}}',
    ]);
    if (!matching) return true;
    if (!/^[a-f0-9]{12,64}$/.test(matching)) return false;
    await docker(directory, ['container', 'rm', '--force', matching]);
    return true;
  } catch {
    return false;
  }
}

export async function runSandboxedScript(options, item, { directory, claim, signal }, subprocess) {
  let id;
  try {
    id = await cachedImage(directory);
  } catch {
    throw workerFailure('SCRIPT_SANDBOX_REQUIRED', 'Start the configured local Docker daemon and install the approved cached sandbox image.', true);
  }
  signal.throwIfAborted();
  const source = scriptSource(options.script);
  if (digest(source) !== options.scriptHash) {
    throw workerFailure('SCRIPT_CHANGED', 'The installed script changed. Create a new run.');
  }
  const file = snapshot(directory, claim);
  await writeFile(file, source, { flag: 'wx', mode: 0o400 });
  // The service umask is 0077. Give the container UID read access to this
  // single immutable mount inside the ledger's owner-only staging directory.
  await chmod(file, 0o444);
  // docker --mount parses commas as delimiters. Never pass an ambiguous source path.
  if (file.includes(',')) throw workerFailure('SCRIPT_SANDBOX_REQUIRED', 'Use a Hub data directory without commas.');
  signal.throwIfAborted();
  try {
    await docker(directory, [
      'container', 'create', '--pull=never', '--rm', '--interactive', '--name', container(claim),
      '--label', `${label}=${claim}`, '--network', 'none', '--read-only', '--user', '65534:65534',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--cpus', '0.50',
      '--memory', '128m', '--memory-swap', '128m', '--pids-limit', '32', '--ulimit', 'nofile=128:128',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=8m,mode=1777',
      '--workdir', '/tmp', '--env', 'HOME=/tmp', '--env', 'TMPDIR=/tmp',
      '--mount', `type=bind,source=${file},destination=/worker.mjs,readonly`,
      '--entrypoint', '/usr/bin/timeout', id,
      '-s', 'KILL', '6', 'node', '--max-old-space-size=48', '/worker.mjs',
    ]);
  } catch {
    throw workerFailure('SCRIPT_SANDBOX_FAILED', 'Docker could not create the scoped script container.', true);
  }
  const { executable, env } = dockerOptions(directory);
  const result = await subprocess(executable, ['container', 'start', '--attach', '--interactive', container(claim)], {
    cwd: directory, env, input: JSON.stringify({ text: item.input.text }), signal, code: 'SCRIPT_FAILED',
  });
  return { result: JSON.parse(result) };
}
