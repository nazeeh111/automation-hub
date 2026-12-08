import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

assert.equal(process.platform, 'darwin', 'Requires a logged-in macOS desktop');
const identifier = 'local.automationhub.next';
const mac = fileURLToPath(new URL('../mac/', import.meta.url));
const artifacts = join(mac, '.build');
const bundle = join(artifacts, 'Automation Hub Next.app');
const info = join(bundle, 'Contents', 'Info.plist');
const agent = `${identifier}.acceptance.${process.pid}`;
const domain = `gui/${process.getuid()}`;
const label = `${domain}/${agent}`;
mkdirSync(artifacts, { recursive: true });
const working = mkdtempSync(join(artifacts, 'native-acceptance-'));
const directory = join(working, 'state');
const acceptance = join(working, 'Automation Hub Next Check.app');
const inspector = join(working, 'mac-window');
const swift = fileURLToPath(new URL('./mac-window.swift', import.meta.url));
let started = false;
let browserServer;

function command(file, args) {
  const result = spawnSync(file, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

function output(file, args) {
  const result = command(file, args);
  assert.equal(result.status, 0, result.stderr || `${file} exited with status ${result.status}`);
  return result.stdout.trim();
}

function servicePID() {
  const details = output('/bin/launchctl', ['print', label]);
  const pid = /^\s+pid = (\d+)$/m.exec(details)?.[1];
  assert.ok(pid, 'LaunchAgent process is not running');
  return pid;
}

async function health(directory) {
  const { origin } = JSON.parse(readFileSync(join(directory, 'endpoint.json'), 'utf8'));
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  const tokenPath = join(directory, 'ui.token');
  const stat = lstatSync(tokenPath);
  assert.ok(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600);
  const token = readFileSync(tokenPath, 'utf8').trim();
  const challenge = randomBytes(32).toString('hex');
  const options = () => ({ redirect: 'error', signal: AbortSignal.timeout(2000) });
  const identity = await fetch(`${origin}/api/identity?challenge=${challenge}`, options());
  assert.equal(identity.status, 200);
  const expected = createHmac('sha256', token).update(`hub-v1:${origin}:${challenge}`).digest('hex');
  assert.ok((await identity.json()).proof === expected, 'Local service identity mismatch');
  assert.equal((await fetch(`${origin}/api/health`, options())).status, 401);
  const authenticated = await fetch(`${origin}/api/health`, {
    ...options(), headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(authenticated.status, 200);
  assert.equal((await authenticated.json()).status, 'online');
  return origin;
}

async function waitFor(check, description, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  do {
    if (check()) return;
    await setTimeout(350);
  } while (Date.now() < deadline);
  assert.fail(description);
}

function startService() {
  const resources = join(bundle, 'Contents', 'Resources');
  const plist = join(working, `${agent}.plist`);
  const entries = [
    ['Label', 'string', agent],
    ['ProgramArguments', 'array'],
    ['ProgramArguments.0', 'string', process.execPath],
    ['ProgramArguments.1', 'string', join(resources, 'hub', 'service.mjs')],
    ['WorkingDirectory', 'string', resources],
    ['EnvironmentVariables', 'dictionary'],
    ['EnvironmentVariables.HUB_DATA_DIR', 'string', directory],
    ['EnvironmentVariables.HUB_PORT', 'string', '0'],
    ['EnvironmentVariables.HUB_WORKER_FIXTURES', 'string', '1'],
    ['RunAtLoad', 'bool', 'YES'],
    ['StandardErrorPath', 'string', join(working, 'service.err')],
  ];
  mkdirSync(directory, { mode: 0o700 });
  output('/usr/bin/plutil', ['-create', 'xml1', plist]);
  for (const [key, type, value] of entries) {
    output('/usr/bin/plutil', ['-insert', key, `-${type}`, ...(value === undefined ? [] : [value]), plist]);
  }
  output('/bin/launchctl', ['bootstrap', domain, plist]);
  started = true;
}

function buildAcceptanceApp(directory, browserPort) {
  const contents = join(acceptance, 'Contents');
  const executable = join(contents, 'MacOS', 'AutomationHubNext');
  mkdirSync(join(contents, 'MacOS'), { recursive: true });
  const acceptanceInfo = join(contents, 'Info.plist');
  copyFileSync(info, acceptanceInfo);
  output('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', `${identifier}.acceptance`, acceptanceInfo]);
  output('/usr/bin/plutil', ['-replace', 'HubDataDirectory', '-string', directory, acceptanceInfo]);
  output('/usr/bin/plutil', ['-replace', 'HubN8NEditorPort', '-integer', String(browserPort), acceptanceInfo]);
  const source = readFileSync(join(mac, 'main.swift'), 'utf8');
  const injectionPoint = '    app.run()';
  assert.ok(source.includes(injectionPoint), 'Native test bootstrap must wrap the app run loop');
  const main = join(working, 'main.swift');
  writeFileSync(main, source.replace(injectionPoint, `
    let args = CommandLine.arguments
    precondition(args.count == 4)
    let acceptance = NativeAcceptance(results: URL(fileURLWithPath: args[1]), phase: args[2], browserURL: args[3])
    Task { await acceptance.run() }
${injectionPoint}`));
  // The system file chooser runs outside this process. Observe the real sheet,
  // then supply the disposable choice so the actual WebKit download still runs.
  const calendar = join(working, 'CalendarFiles.swift');
  const fileSource = readFileSync(join(mac, 'CalendarFiles.swift'), 'utf8');
  const choice = 'guard result == .OK, let destination = panel.url else { completionHandler(nil); return }';
  assert.ok(fileSource.includes(choice));
  writeFileSync(calendar, fileSource.replace(choice, `
    let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    let destination = directory.appendingPathComponent("Native-export.ics")`));
  output('/usr/bin/swiftc', [
    join(mac, 'Endpoint.swift'), calendar,
    fileURLToPath(new URL('./mac-acceptance.swift', import.meta.url)), main, '-o', executable,
  ]);
  output('/usr/bin/codesign', ['--force', '--sign', '-', acceptance]);
}

async function runPhase(phase, browserURL) {
  output('/usr/bin/open', ['-a', acceptance, '--args', working, phase, browserURL]);
  const report = join(working, `${phase}.txt`);
  await waitFor(() => existsSync(report), `Native app did not complete the ${phase} WebKit readback`, 95_000);
  const text = readFileSync(report, 'utf8').trim();
  assert.ok(!text.startsWith('FAILED:'), text);
  assert.match(text, /^Automations, Calendar, Passwords/m);
  assert.match(text, /^Calendar: Personal events, synced calendars/m);
  assert.match(text, /^Passwords: Bitwarden vault/m);
  assert.match(text, /^Automations: Nothing waiting for you/m);
  return text;
}

try {
  output('/usr/bin/codesign', ['--verify', '--strict', bundle]);
  output('/usr/bin/swiftc', [swift, '-o', inspector]);
  browserServer = createServer((request, response) => {
    if (request.url === '/workflow/mac-fixture' && request.method === 'GET') {
      writeFileSync(join(working, 'browser-receipt'), 'opened\n', { mode: 0o600 });
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end('<title>Native handoff check</title><h1>Native Hub test editor</h1>');
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise(resolve => browserServer.listen(0, '127.0.0.1', resolve));
  const browserPort = browserServer.address().port;
  const browserURL = `http://127.0.0.1:${browserPort}/workflow/mac-fixture`;
  buildAcceptanceApp(directory, browserPort);
  startService();
  await waitFor(() => existsSync(join(directory, 'endpoint.json')), 'Disposable LaunchAgent did not start');
  const origin = await health(directory);
  const pid = servicePID();

  const first = await runPhase('first', browserURL);
  assert.match(first, /AppKit performClose closed the native window/);
  assert.match(first, /showed native Open and Save dialogs; a synthetic ICS was imported and exported/);
  assert.ok(existsSync(join(working, 'browser-receipt')), 'User-clicked link did not reach the system browser');
  await waitFor(() => command(inspector, ['gone', acceptance]).status === 0, 'App stayed open after window close');
  assert.equal(await health(directory), origin);
  assert.equal(servicePID(), pid);

  await runPhase('reopened', browserURL);
  assert.equal(command(inspector, ['visible', acceptance]).status, 0, 'Reopened native window is not visible');
  assert.equal(await health(directory), origin);
  assert.equal(servicePID(), pid);
  const screenshot = join(artifacts, 'native-workspace.png');
  copyFileSync(join(working, 'native-workspace.png'), screenshot);
  console.log(first);
  console.log(`Reopened functional native sections with unchanged LaunchAgent PID ${pid}; screenshot: ${screenshot}`);
} finally {
  if (existsSync(inspector)) {
    command(inspector, ['test-terminate', acceptance]);
    await waitFor(() => command(inspector, ['gone', acceptance]).status === 0, 'Native test window remained open', 5000);
  }
  if (started) command('/bin/launchctl', ['bootout', label]);
  if (browserServer) await new Promise(resolve => browserServer.close(resolve));
  rmSync(working, { recursive: true, force: true });
}
