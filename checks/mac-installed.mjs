import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const uid = String(process.getuid());
const label = 'local.automationhub.next.service';
const bundle = join(homedir(), 'Applications', 'Automation Hub Next.app');
const agent = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
const info = join(bundle, 'Contents', 'Info.plist');
const bundledDist = join(bundle, 'Contents', 'Resources', 'dist');
const sourceDist = fileURLToPath(new URL('../dist/', import.meta.url));
const windowProbe = fileURLToPath(new URL('./mac-window.swift', import.meta.url));

function output(command, args) {
  return execFileSync(command, args, { encoding: 'utf8', timeout: 12_000 }).trim();
}

function setting(plist, key) {
  return output('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist]);
}

function servicePID() {
  const details = output('/bin/launchctl', ['print', `gui/${uid}/${label}`]);
  assert.match(details, /^\s+state = running$/m);
  const pid = /^\s+pid = (\d+)$/m.exec(details)?.[1];
  assert.ok(pid, 'Installed LaunchAgent has no service PID');
  return pid;
}

async function waitForWindow(state) {
  const deadline = Date.now() + 15_000;
  do {
    try {
      output('/usr/bin/swift', [windowProbe, state === 'visible' ? 'front-visible' : state, bundle]);
      return;
    } catch (error) {
      if (error.status !== 1) throw error;
    }
    await setTimeout(250);
  } while (Date.now() < deadline);
  assert.fail(`Installed window did not become ${state}`);
}

output('/usr/bin/codesign', ['--verify', '--strict', bundle]);
await waitForWindow('visible');
const pid = servicePID();
assert.equal(setting(agent, 'ProgramArguments.3'), join(bundle, 'Contents', 'Resources', 'hub', 'service.mjs'));

const directory = setting(info, 'HubDataDirectory');
const { origin } = JSON.parse(readFileSync(join(directory, 'endpoint.json'), 'utf8'));
assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
const token = readFileSync(join(directory, 'ui.token'), 'utf8').trim();
const options = () => ({ redirect: 'error', signal: AbortSignal.timeout(2000) });

async function verifyHealth() {
  const challenge = randomBytes(32).toString('hex');
  const identity = await fetch(`${origin}/api/identity?challenge=${challenge}`, options());
  const proof = createHmac('sha256', token).update(`hub-v1:${origin}:${challenge}`).digest('hex');
  assert.ok(identity.ok && (await identity.json()).proof === proof, 'Installed service identity failed');
  const health = await fetch(`${origin}/api/health`, {
    ...options(), headers: { Authorization: `Bearer ${token}` },
  });
  assert.ok(health.ok && (await health.json()).status === 'online', 'Installed service health failed');
}

async function verifyAsset(file, path) {
  const bundled = readFileSync(join(bundledDist, file));
  assert.deepEqual(bundled, readFileSync(join(sourceDist, file)), `Installed ${file} differs from the production build`);
  const response = await fetch(`${origin}${path}`, options());
  assert.ok(response.ok, `Installed service returned HTTP ${response.status} for ${path}`);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bundled, `Installed service did not serve bundled ${file}`);
  return bundled;
}

await verifyHealth();
const index = (await verifyAsset('index.html', '/')).toString('utf8');
const assets = [...index.matchAll(/(?:src|href)="(\/assets\/[\w.-]+\.(?:js|css))"/g)].map(([, path]) => path);
assert.ok(assets.some(path => path.endsWith('.js')) && assets.some(path => path.endsWith('.css')),
  'Installed index must reference the built JavaScript and stylesheet');
for (const path of assets) await verifyAsset(path.slice(1), path);

const installedEnvironment = JSON.parse(output('/usr/bin/plutil', [
  '-extract', 'EnvironmentVariables', 'json', '-o', '-', agent,
]));
assert.deepEqual(Object.keys(installedEnvironment).sort(),
  ['HOME', 'HUB_DATA_DIR', 'HUB_MAC_DOCKER_DEFAULT', 'HUB_PORT', 'PATH']);
const home = setting(agent, 'EnvironmentVariables.HOME');
const path = setting(agent, 'EnvironmentVariables.PATH');
const [dockerPath, dockerEngine] = output('/bin/launchctl', [
  'asuser', uid, '/usr/bin/env', '-i', `HOME=${home}`, `PATH=${path}`,
  '/bin/sh', '-c', 'command -v docker && docker version --format "{{.Server.Version}}"',
]).split('\n');
const docker = statSync(realpathSync(dockerPath));
assert.ok(docker.isFile() && (docker.mode & 0o111) && !(docker.mode & 0o022) && [0, process.getuid()].includes(docker.uid));
assert.equal(installedEnvironment.HUB_MAC_DOCKER_DEFAULT, realpathSync(dockerPath));
assert.match(dockerEngine, /^\d+\.\d+\.\d+/);

output('/usr/bin/swift', [windowProbe, 'quit', bundle]);
try {
  await waitForWindow('gone');
  assert.equal(servicePID(), pid);
  await verifyHealth();
} finally {
  output('/usr/bin/open', ['-a', bundle]);
}
await waitForWindow('visible');
assert.equal(servicePID(), pid);
await verifyHealth();
console.log(`Installed signature and served bundle match the production build: ${assets.join(', ')}.`);
console.log(`The native window quit and reopened with authenticated service PID ${pid} unchanged; Docker ${dockerEngine} resolves via ${dockerPath}.`);
