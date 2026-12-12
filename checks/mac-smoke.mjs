import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

assert.equal(process.platform, 'darwin', 'Requires a logged-in macOS desktop');
const identifier = 'local.automationhub.next';
const mac = fileURLToPath(new URL('../mac/', import.meta.url));
const artifacts = process.env.HUB_MAC_BUILD_DIR || join(mac, '.build');
const bundle = join(artifacts, 'Automation Hub Next.app');
const previousBundle = process.env.HUB_MAC_PREVIOUS_BUNDLE;
if (previousBundle) assert.ok(isAbsolute(previousBundle), 'Use the absolute path to a signed disposable build');
const info = join(bundle, 'Contents', 'Info.plist');
const agent = `${identifier}.acceptance.${process.pid}`;
const domain = `gui/${process.getuid()}`;
const label = `${domain}/${agent}`;
mkdirSync(artifacts, { recursive: true });
const working = mkdtempSync(join(artifacts, 'native-acceptance-'));
const agentPlist = join(working, `${agent}.plist`);
const directory = join(working, 'state');
const acceptance = join(working, 'Automation Hub Next Check.app');
const inspector = join(working, 'mac-window');
const swift = fileURLToPath(new URL('./mac-window.swift', import.meta.url));
let started = false;
let engine;
const engineWrites = [];
const fixtureKey = randomBytes(24).toString('hex');
const node = (id, name, x, type = 'set') => ({
  id, name, type: `n8n-nodes-base.${type}`, typeVersion: type === 'set' ? 3.4 : 1, position: [x, 0],
});
const workflow = {
  id: 'mac-fixture', name: 'Native workflow fixture', active: true,
  activeVersionId: 'version-1', versionId: 'version-1',
  nodes: [node('start', 'Manual trigger', 0, 'manualTrigger'), node('step-1', 'Prepare report', 240),
    node('step-2', 'Send report', 480)],
  connections: {
    'Manual trigger': { main: [[{ node: 'Prepare report', type: 'main', index: 0 }]] },
    'Prepare report': { main: [[{ node: 'Send report', type: 'main', index: 0 }]] },
  },
  settings: { timezone: 'Etc/UTC' },
};
const inventory = [workflow, ...Array.from({ length: 36 }, (_, index) => ({
  id: `mac-list-${index}`, name: `Synthetic workflow ${String(index + 1).padStart(2, '0')}`, active: false,
}))];
const startTime = Date.now() - 1000;
const attempt = (executionIndex, json, previousNode) => ({
  executionIndex, executionStatus: 'success', startTime: startTime + executionIndex * 20, executionTime: 20,
  source: previousNode ? [{ previousNode, previousNodeOutput: 0, previousNodeRun: 0 }] : [],
  data: { main: [[{ json }]] },
});
const executionSummary = {
  id: '42', workflowId: workflow.id, status: 'success', mode: 'manual',
  startedAt: new Date(startTime).toISOString(), stoppedAt: new Date(startTime + 60).toISOString(),
  workflowVersionId: workflow.versionId,
};
const execution = {
  ...executionSummary, workflowData: workflow,
  data: { resultData: { lastNodeExecuted: 'Send report', runData: {
    'Manual trigger': [attempt(0, {})],
    'Prepare report': [attempt(1, { message: 'Native pipeline output' }, 'Manual trigger')],
    'Send report': [attempt(2, { status: 'Report ready' }, 'Prepare report')],
  } } },
};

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
    if (await check()) return;
    await setTimeout(350);
  } while (Date.now() < deadline);
  assert.fail(description);
}

function startService(engineOrigin, serviceBundle = bundle) {
  const resources = join(serviceBundle, 'Contents', 'Resources');
  const startup = join(resources, 'mac', 'service-environment.mjs');
  const loader = serviceBundle === previousBundle && !existsSync(startup)
    ? join(resources, 'service-environment.mjs') : startup;
  const entries = [
    ['Label', 'string', agent],
    ['ProgramArguments', 'array'],
    ['ProgramArguments.0', 'string', process.execPath],
    ['ProgramArguments.1', 'string', '--import'],
    ['ProgramArguments.2', 'string', pathToFileURL(loader).href],
    ['ProgramArguments.3', 'string', join(resources, 'hub', 'service.mjs')],
    ['WorkingDirectory', 'string', resources],
    ['EnvironmentVariables', 'dictionary'],
    ['EnvironmentVariables.HUB_DATA_DIR', 'string', directory],
    ['EnvironmentVariables.HUB_PORT', 'string', '0'],
    ['RunAtLoad', 'bool', 'YES'],
    ['KeepAlive', 'bool', 'YES'],
    ['StandardErrorPath', 'string', join(working, 'service.err')],
  ];
  if (!existsSync(directory)) {
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, 'service.env'), `HUB_N8N_URL=${engineOrigin}\nHUB_N8N_API_KEY=${fixtureKey}\n`, { mode: 0o600 });
  }
  output('/usr/bin/plutil', ['-create', 'xml1', agentPlist]);
  for (const [key, type, value] of entries) {
    output('/usr/bin/plutil', ['-insert', key, `-${type}`, ...(value === undefined ? [] : [value]), agentPlist]);
  }
  output('/bin/launchctl', ['bootstrap', domain, agentPlist]);
  started = true;
}

async function stopService() {
  output('/bin/launchctl', ['bootout', label]);
  await waitFor(() => command('/bin/launchctl', ['print', label]).status !== 0 &&
    !existsSync(join(directory, 'endpoint.json')), 'Disposable LaunchAgent did not close cleanly');
  started = false;
  rmSync(agentPlist);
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
  const packaged = join(bundle, 'Contents', 'Resources', 'cloud', 'connect');
  if (existsSync(packaged)) {
    const cloud = join(contents, 'Resources', 'cloud');
    const tools = join(working, 'cloud-test-tools');
    mkdirSync(cloud, { recursive: true });
    mkdirSync(tools, { mode: 0o700 });
    copyFileSync(packaged, join(cloud, 'connect'));
    // Terminal executes the real launcher. This scoped SSH substitute checks
    // its destination without contacting any host or reading the user's keys.
    writeFileSync(join(tools, 'ssh'), `#!/bin/bash
set -eu
[[ "$*" == "-o StrictHostKeyChecking=yes -o BatchMode=yes -o ForwardAgent=no hub-acceptance sudo -n /opt/automation-hub/cloud/verify" ]]
printf verified > "$(dirname "$0")/../cloud-verify.receipt"
`, { mode: 0o700 });
    output('/usr/bin/plutil', ['-replace', 'HubNodeDirectory', '-string', tools, acceptanceInfo]);
  }
  const source = readFileSync(join(mac, 'main.swift'), 'utf8');
  const injectionPoint = '    app.run()';
  assert.ok(source.includes(injectionPoint), 'Native test bootstrap must wrap the app run loop');
  const main = join(working, 'main.swift');
  const restartPoint = 'try InstalledService.restart()';
  assert.ok(source.includes(restartPoint), 'The fixture must substitute only the native restart target');
  const fixtureSource = source.replace(restartPoint, `try NativeAcceptance.restartFixtureService(${JSON.stringify(label)})`);
  writeFileSync(main, fixtureSource.replace(injectionPoint, `
    let args = CommandLine.arguments
    precondition(args.count == 4)
    let acceptance = NativeAcceptance(results: URL(fileURLWithPath: args[1]), phase: args[2], browserURL: args[3])
    Task { await acceptance.run() }
${injectionPoint}`));
  output('/usr/bin/swiftc', [
    join(mac, 'Endpoint.swift'),
    fileURLToPath(new URL('./mac-acceptance.swift', import.meta.url)), main, '-o', executable,
  ]);
  // Finder metadata can appear on new app bundles in synced project folders.
  for (const attribute of ['com.apple.FinderInfo', 'com.apple.ResourceFork']) {
    output('/usr/bin/xattr', ['-dr', attribute, acceptance]);
  }
  output('/usr/bin/codesign', ['--force', '--sign', '-', acceptance]);
}

async function runPhase(phase, browserURL) {
  output('/usr/bin/open', ['-a', acceptance, '--args', working, phase, browserURL]);
  const report = join(working, `${phase}.txt`);
  await waitFor(() => existsSync(report), `Native app did not complete the ${phase} WebKit readback`, 95_000);
  const text = readFileSync(report, 'utf8').trim();
  assert.ok(!text.startsWith('FAILED:'), text);
  assert.match(text, /^Workflow visualizer: scrolled the workflow list and selected the fixture graph/m);
  assert.match(text, /^Run evidence: opened a successful run, fitted its graph, and inspected the selected node/m);
  assert.match(text, /^Appearance: applied light and dark palettes/m);
  return text;
}

try {
  output('/usr/bin/codesign', ['--verify', '--strict', bundle]);
  output('/usr/bin/swiftc', [swift, '-o', inspector]);
  engine = createServer((request, response) => {
    const { pathname: path, searchParams } = new URL(request.url, 'http://127.0.0.1');
    if (request.method !== 'GET') {
      engineWrites.push(`${request.method} ${path}`);
      return response.writeHead(405, { Allow: 'GET' }).end();
    }
    if (path === '/workflow/mac-fixture') {
      const privateHeaders = ['authorization', 'referer', 'x-n8n-api-key'].some(header => request.headers[header]);
      writeFileSync(join(working, 'browser-receipt'), privateHeaders ? 'unexpected headers\n' : 'opened\n', { mode: 0o600 });
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end('<title>Native handoff check</title><h1>Native Hub test editor</h1>');
      return;
    }
    if (!path.startsWith('/api/')) return response.writeHead(404).end();
    if (request.headers['x-n8n-api-key'] !== fixtureKey) return response.writeHead(401).end();
    const records = {
      '/api/v1/workflows': { data: inventory, nextCursor: null },
      '/api/v1/workflows/mac-fixture': workflow,
      '/api/v1/executions': { data: [executionSummary], nextCursor: null },
      '/api/v1/executions/42': searchParams.get('includeData') === 'true' ? execution : executionSummary,
    };
    if (!Object.hasOwn(records, path)) return response.writeHead(404).end();
    response.setHeader('Content-Type', 'application/json').end(JSON.stringify(records[path]));
  });
  await new Promise(resolve => engine.listen(0, '127.0.0.1', resolve));
  const browserPort = engine.address().port;
  const engineOrigin = `http://127.0.0.1:${browserPort}`;
  const browserURL = `${engineOrigin}/workflow/mac-fixture`;
  buildAcceptanceApp(directory, browserPort);
  const tokenFile = join(directory, 'ui.token');
  const loadToken = () => readFileSync(tokenFile, 'utf8').trim();
  const preferences = (origin, token, body) => fetch(`${origin}/api/preferences`, {
    redirect: 'error', signal: AbortSignal.timeout(2000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body && { method: 'PUT', body: JSON.stringify(body) }),
  });
  let previousState;
  if (previousBundle) {
    output('/usr/bin/codesign', ['--verify', '--strict', previousBundle]);
    startService(engineOrigin, previousBundle);
    await waitFor(() => existsSync(join(directory, 'endpoint.json')), 'Prior disposable LaunchAgent did not start');
    const oldOrigin = await health(directory);
    const oldToken = loadToken();
    const oldPid = servicePID();
    const saved = await preferences(oldOrigin, oldToken, { theme: 'light', sidebarCollapsed: false });
    assert.equal(saved.status, 200);
    const settings = await saved.json();
    assert.equal(settings.theme, 'light');
    previousState = { oldPid, oldToken, settings };
    await stopService();
  }

  startService(engineOrigin);
  await waitFor(() => existsSync(join(directory, 'endpoint.json')), 'Disposable LaunchAgent did not start');
  const origin = await health(directory);
  const token = loadToken();
  await waitFor(async () => {
    const response = await fetch(`${origin}/api/n8n`, {
      redirect: 'error', signal: AbortSignal.timeout(2000), headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) return false;
    const state = await response.json();
    return state.workflows?.length === inventory.length;
  }, 'The disposable Hub did not load the full n8n fixture inventory');
  const pid = servicePID();
  if (previousState) {
    assert.notEqual(pid, previousState.oldPid);
    assert.ok(token === previousState.oldToken, 'Native upgrade must preserve the UI token');
    const saved = await preferences(origin, token);
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), previousState.settings);
    console.log('Switched signed service bundles on an isolated LaunchAgent; original token and preferences persisted.');
  }

  const first = await runPhase('first', browserURL);
  assert.match(first, /AppKit performClose closed the native window/);
  assert.equal(readFileSync(join(working, 'browser-receipt'), 'utf8'), 'opened\n',
    'The editor handoff must reach the browser without Hub credentials or referrer');
  await waitFor(() => command(inspector, ['gone', acceptance]).status === 0, 'App stayed open after window close');
  assert.equal(await health(directory), origin);
  assert.equal(servicePID(), pid);

  const reopened = await runPhase('reopened', browserURL);
  assert.match(reopened, /Connection recovery: repeated Reconnect and two confirmed service restarts/);
  assert.notEqual(await health(directory), origin);
  assert.notEqual(servicePID(), pid);
  assert.deepEqual(engineWrites, [], 'The visualizer must only read this disposable n8n fixture');
  const screenshot = join(artifacts, 'native-workspace.png');
  copyFileSync(join(working, 'native-workspace.png'), screenshot);
  copyFileSync(join(working, 'native-workspace-dark.png'), join(artifacts, 'native-workspace-dark.png'));
  copyFileSync(join(working, 'native-recovered.png'), join(artifacts, 'native-recovered.png'));
  console.log(first);
  console.log(reopened);
  console.log(`Restarted only the fixture LaunchAgent from PID ${pid} to ${servicePID()}; screenshot: ${screenshot}`);
} finally {
  try {
    if (existsSync(inspector)) {
      command(inspector, ['test-terminate', acceptance]);
      await waitFor(() => command(inspector, ['gone', acceptance]).status === 0, 'Native test window remained open', 5000);
    }
  } finally {
    try {
      if (started) await stopService();
    } finally {
      if (engine) await new Promise(resolve => engine.close(resolve));
      if (!started) rmSync(working, { recursive: true, force: true });
    }
  }
}
