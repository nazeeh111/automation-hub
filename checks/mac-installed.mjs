import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const uid = String(process.getuid());
const label = 'local.automationhub.next.service';
const bundle = join(homedir(), 'Applications', 'Automation Hub Next.app');
const agent = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
const info = join(bundle, 'Contents', 'Info.plist');

function output(command, args) {
  return execFileSync(command, args, { encoding: 'utf8', timeout: 12_000 }).trim();
}

function setting(plist, key) {
  return output('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist]);
}

output('/usr/bin/codesign', ['--verify', '--strict', bundle]);
output('/usr/bin/swift', [fileURLToPath(new URL('./mac-window.swift', import.meta.url)), 'visible', bundle]);
const details = output('/bin/launchctl', ['print', `gui/${uid}/${label}`]);
assert.match(details, /^\s+state = running$/m);
assert.match(details, /^\s+pid = \d+$/m);
assert.equal(setting(agent, 'ProgramArguments.3'), join(bundle, 'Contents', 'Resources', 'hub', 'service.mjs'));

const directory = setting(info, 'HubDataDirectory');
const { origin } = JSON.parse(readFileSync(join(directory, 'endpoint.json'), 'utf8'));
assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
const token = readFileSync(join(directory, 'ui.token'), 'utf8').trim();
const challenge = randomBytes(32).toString('hex');
const options = () => ({ redirect: 'error', signal: AbortSignal.timeout(2000) });
const identity = await fetch(`${origin}/api/identity?challenge=${challenge}`, options());
const proof = createHmac('sha256', token).update(`hub-v1:${origin}:${challenge}`).digest('hex');
assert.ok(identity.ok && (await identity.json()).proof === proof, 'Installed service identity failed');
const health = await fetch(`${origin}/api/health`, {
  ...options(), headers: { Authorization: `Bearer ${token}` },
});
assert.ok(health.ok && (await health.json()).status === 'online', 'Installed service health failed');

const docker = setting(agent, 'EnvironmentVariables.HUB_WORKER_DOCKER_EXECUTABLE');
const home = setting(agent, 'EnvironmentVariables.HOME');
const path = setting(agent, 'EnvironmentVariables.PATH');
const [dockerPath, dockerEngine] = output('/bin/launchctl', [
  'asuser', uid, '/usr/bin/env', '-i', `HOME=${home}`, `PATH=${path}`,
  '/bin/sh', '-c', 'command -v docker && docker version --format "{{.Server.Version}}"',
]).split('\n');
assert.equal(realpathSync(dockerPath), docker);
assert.match(dockerEngine, /^\d+\.\d+\.\d+/);
console.log(`Installed code signature, visible native window, and authenticated service verified; Docker ${dockerEngine} resolves via ${dockerPath}.`);
