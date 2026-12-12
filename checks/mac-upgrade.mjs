// Run the Mac installer against a disposable home and a unique LaunchAgent.
// No installed bundle, operator account, n8n instance or real credentials.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startHub } from '../hub/service.mjs';
import { backupHub, restoreHub } from '../maintenance/hub.mjs';

assert.equal(process.platform, 'darwin');
process.umask(0o077);
const mac = fileURLToPath(new URL('../mac/', import.meta.url));
const working = join(mac, '.build');
await mkdir(working, { recursive: true });
const home = await mkdtemp(join(working, 'upgrade-'));
const id = 'local.automationhub.next.acceptance.' + randomUUID();
const target = 'gui/' + process.getuid() + '/' + id + '.service';
const manager = join(mac, '.' + id + '.mjs');
const original = await readFile(join(mac, 'manage.mjs'), 'utf8');
assert(original.includes("const identifier = 'local.automationhub.next';") && original.includes('const home = homedir();'));
const isolated = original.replace("const identifier = 'local.automationhub.next';", 'const identifier = ' + JSON.stringify(id) + ';')
  .replace('const home = homedir();', 'const home = ' + JSON.stringify(home) + ';');
const data = join(home, 'Custom state');
const snapshots = () => readdir(data + ' Backups');
const bundle = join(home, 'Applications', 'Automation Hub Next.app');
const plist = join(home, 'Library', 'LaunchAgents', id + '.service.plist');
const config = { HUB_DATA_DIR: data, HUB_PORT: '0', HUB_MAC_N8N_EDITOR_PORT: '15671' };
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('HUB_')));
function manage(command, settings = {}, success = true) {
  const result = spawnSync(process.execPath, [manager, command], {
    encoding: 'utf8', env: { ...cleanEnv, ...settings }, timeout: 150000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status === 0, success, result.stderr || 'Unexpected installer status');
  return result;
}

let token;
async function check() {
  for (let i = 0; i < 60; i++) {
    const raw = await readFile(join(data, 'endpoint.json'), 'utf8').catch(() => null);
    if (raw) {
      const { origin } = JSON.parse(raw);
      assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
      const res = await fetch(origin + '/api/preferences', { redirect: 'error', headers: { Authorization: 'Bearer ' + token } });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).theme, 'dark');
      return;
    }
    await setTimeout(200);
  }
  assert.fail('Custom data directory did not come back online');
}

try {
  await writeFile(manager, isolated, { flag: 'wx' });
  const seed = join(home, 'seed');
  const service = await startHub({ directory: seed, port: 0, modules: {} });
  try {
    token = (await readFile(join(seed, 'ui.token'), 'utf8')).trim();
    const saved = await fetch(service.origin + '/api/preferences', {
      method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'dark', sidebarCollapsed: true }),
    });
    assert.equal(saved.status, 200);
    await saved.json();
  } finally { await service.close(); }
  await backupHub(seed, join(home, 'seed-copy'));
  await restoreHub(join(home, 'seed-copy'), data);
  assert(!(await readdir(data)).includes('service-lock.sqlite'));
  manage('install', config);
  await check();
  assert.equal((await snapshots()).length, 1);
  manage('backup');
  await check();
  assert.equal((await snapshots()).length, 2);
  manage('stop');
  await rename(bundle, join(home, 'prior.app'));
  await rename(plist, join(home, 'prior.plist'));
  manage('install', config);
  await check();
  assert.equal((await snapshots()).length, 3);

  // A link in the data tree must block replacement, then recover the previous service.
  const sentinel = join(data, 'unsafe-link');
  await symlink(join(home, 'prior.plist'), sentinel);
  assert.match(manage('install', {}, false).stderr, /link, socket, or unsupported file/);
  await rm(sentinel);
  await check();
  assert.equal((await snapshots()).length, 3);
  manage('install');
  await check();
  assert.equal((await snapshots()).length, 4);
  const setting = (path, key) => spawnSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', path], { encoding: 'utf8' }).stdout.trim();
  assert.equal(setting(plist, 'EnvironmentVariables.HUB_PORT'), '0');
  assert.equal(setting(join(bundle, 'Contents', 'Info.plist'), 'HubN8NEditorPort'), '15671');
  console.log('Verified restored and retained data, backups, blocked upgrade recovery, original token, preferences and custom ports.');
} finally {
  const loaded = () => spawnSync('/bin/launchctl', ['print', target], { stdio: 'ignore' }).status === 0;
  if (loaded()) manage('stop');
  assert(!loaded());
  await rm(manager, { force: true });
  await rm(home, { recursive: true });
}
