import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import {
  closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { backupHub } from '../maintenance/hub.mjs';
import { replaceService, requireIdle, serviceReady } from './replacement.mjs';

const mac = dirname(fileURLToPath(import.meta.url));
const project = dirname(mac);
const name = 'Automation Hub Next';
const identifier = 'local.automationhub.next';
const label = `${identifier}.service`;
const home = homedir();
const applications = join(home, 'Applications');
const agents = join(home, 'Library', 'LaunchAgents');
const installedBundle = join(applications, `${name}.app`);
const installedPlist = join(agents, `${label}.plist`);
const defaultDataDirectory = join(home, 'Library', 'Application Support', name);
const buildRoot = resolve(process.env.HUB_MAC_BUILD_DIR || join(mac, '.build'));
const domain = `gui/${process.getuid?.()}`;
const target = `${domain}/${label}`;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.signal}).`);
  return result.stdout;
}

function loaded() {
  return spawnSync('/bin/launchctl', ['print', target], { stdio: 'ignore' }).status === 0;
}

async function bootout(accepted, optional = false) {
  if (optional && !loaded()) return;
  run('/bin/launchctl', ['bootout', target]);
  accepted?.();
  await finishStop(optional ? 30000 : 5000);
}

async function finishStop(timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (loaded() && Date.now() < deadline) await setTimeout(150);
  if (loaded()) throw new Error(`LaunchAgent is still unloading: ${target}`);
}

async function bootstrap() {
  const deadline = Date.now() + 5000;
  do {
    const result = spawnSync('/bin/launchctl', ['bootstrap', domain, installedPlist], { encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status === 0) return;
    if (result.status !== 5 || loaded() || Date.now() >= deadline) {
      throw new Error(result.stderr.trim() || `launchctl bootstrap failed (${result.status}).`);
    }
    await setTimeout(250);
  } while (true);
}

function stat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const entry = lstatSync(path);
  if (!entry.isDirectory() || entry.uid !== process.getuid() || (entry.mode & 0o077) !== 0) {
    throw new Error(`Expected a private, user-owned directory (0700): ${path}`);
  }
}

function prepareLogs(directory) {
  for (const stream of ['out', 'err']) {
    const path = join(directory, `service.${stream}.log`);
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT |
      constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) !== 0) {
        throw new Error(`Expected a private, user-owned log file (0600): ${path}`);
      }
    } finally {
      closeSync(fd);
    }
  }
}

function configuration(previous = {}) {
  const rawDirectory = process.env.HUB_DATA_DIR ?? previous.dataDirectory ?? defaultDataDirectory;
  const rawPort = process.env.HUB_PORT ?? previous.port ?? '4321';
  const editorPort = process.env.HUB_MAC_N8N_EDITOR_PORT ?? previous.editorPort ?? '5678';
  if (!isAbsolute(rawDirectory)) throw new Error('HUB_DATA_DIR must be an absolute path.');
  if (!/^(0|[1-9]\d{0,4})$/.test(rawPort) || Number(rawPort) > 65535) {
    throw new Error('HUB_PORT must be a port from 0 through 65535.');
  }
  if (!/^[1-9]\d{0,4}$/.test(editorPort) || Number(editorPort) > 65535) {
    throw new Error('HUB_MAC_N8N_EDITOR_PORT must be a port from 1 through 65535.');
  }
  const dataDirectory = resolve(rawDirectory);
  return { dataDirectory, port: rawPort, editorPort };
}

function trustedExecutable(path) {
  if (!isAbsolute(path)) return null;
  try {
    const resolved = realpathSync(path);
    const entry = statSync(resolved);
    if (entry.isFile() && (entry.mode & 0o111) && !(entry.mode & 0o022) &&
        [0, process.getuid()].includes(entry.uid)) return resolved;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return null;
}

function serviceTools() {
  const search = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin',
    '/Applications/Docker.app/Contents/Resources/bin', '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin',
    '/Applications/Codex.app/Contents/Resources', dirname(process.execPath)];
  const path = [...new Set(search)].filter(directory => {
    if (!existsSync(directory)) return false;
    const entry = statSync(directory);
    return entry.isDirectory() && !(entry.mode & 0o022) && [0, process.getuid()].includes(entry.uid);
  });
  for (const directory of path) {
    const executable = trustedExecutable(join(directory, 'docker'));
    if (!executable) continue;
    const ordered = [directory, ...path.filter(entry => entry !== directory)];
    return { HOME: home, PATH: ordered.join(':'), HUB_MAC_DOCKER_DEFAULT: executable };
  }
  return { HOME: home, PATH: path.join(':') };
}

function xml(value) {
  return value.replace(/[<>&"']/g, character => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
  })[character]);
}

function plist(path, contents) {
  writeFileSync(path, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${contents}
</dict></plist>
`, { mode: 0o600 });
  run('/usr/bin/plutil', ['-lint', '-s', path]);
}

function infoPath(bundle) {
  return join(bundle, 'Contents', 'Info.plist');
}

function requireManaged(path, key, expected) {
  const entry = stat(path);
  if (!entry) return false;
  if (entry.isSymbolicLink() || entry.uid !== process.getuid()) {
    throw new Error(`Refusing to replace an unmanaged installation: ${path}`);
  }
  const file = entry.isDirectory() ? infoPath(path) : path;
  const result = spawnSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', file], { encoding: 'utf8' });
  if (result.status !== 0 || result.stdout.trim() !== expected) {
    throw new Error(`Refusing to replace an unmanaged installation: ${path}`);
  }
  return true;
}

function stageBundle(bundle, settings) {
  const contents = join(bundle, 'Contents');
  const executables = join(contents, 'MacOS');
  const resources = join(contents, 'Resources');
  mkdirSync(executables, { recursive: true });
  mkdirSync(resources);
  // Ship exactly the committed product, excluding working files and private settings.
  const root = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: project, encoding: 'utf8' });
  const bundledCloud = root.status === 0 && realpathSync(root.stdout.trim()) === realpathSync(project) &&
    spawnSync('git', ['diff', '--quiet', 'HEAD', '--'], { cwd: project }).status === 0;
  if (bundledCloud) {
    const folder = join(resources, 'cloud');
    mkdirSync(folder);
    cpSync(join(project, 'cloud', 'connect'), join(folder, 'connect'));
    run('git', ['archive', '--format=tar', '--output', join(folder, 'release.tar'), 'HEAD'], { cwd: project });
  }
  const { version } = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected a numeric release version.');
  plist(infoPath(bundle), `  <key>CFBundleIdentifier</key><string>${identifier}</string>
  <key>CFBundleName</key><string>${name}</string>
  <key>CFBundleDisplayName</key><string>${name}</string>
  <key>CFBundleExecutable</key><string>AutomationHubNext</string>
  <key>CFBundleIconFile</key><string>AutomationHubNext</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>HubCloudRelease</key><${bundledCloud ? 'true' : 'false'}/>
  <key>HubNodeDirectory</key><string>${xml(dirname(process.execPath))}</string>
  <key>HubDataDirectory</key><string>${xml(settings.dataDirectory)}</string>
  <key>HubN8NEditorPort</key><integer>${settings.editorPort}</integer>`);
  cpSync(join(mac, 'AutomationHubNext.icns'), join(resources, 'AutomationHubNext.icns'));
  run('/usr/bin/swiftc', [
    '-O', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos13.0`,
    '-o', join(executables, 'AutomationHubNext'),
    join(mac, 'Endpoint.swift'), join(mac, 'main.swift'),
  ]);
  cpSync(join(project, 'hub'), join(resources, 'hub'), {
    recursive: true, filter: source => {
      const file = lstatSync(source);
      if (file.isDirectory()) return basename(source) !== 'node_modules' && !basename(source).startsWith('.');
      return file.isFile() && (/\.(?:mjs|cjs|md)$/.test(source) || source === join(project, 'hub', 'sample', 'evidence.json'));
    },
  });
  cpSync(join(project, 'dist'), join(resources, 'dist'), { recursive: true });
  cpSync(join(mac, 'service-environment.mjs'), join(resources, 'mac', 'service-environment.mjs'));
  for (const file of ['package.json', 'package-lock.json', 'LICENSE']) {
    cpSync(join(project, file), join(resources, file));
  }
  run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: resources });
  // Finder metadata can appear on new app bundles in synced project folders.
  for (const attribute of ['com.apple.FinderInfo', 'com.apple.ResourceFork']) {
    run('/usr/bin/xattr', ['-dr', attribute, bundle]);
  }
  run('/usr/bin/codesign', ['--force', '--sign', '-', bundle]);
  run('/usr/bin/codesign', ['--verify', '--strict', bundle]);
}

function buildWeb() {
  if (!existsSync(join(project, 'hub', 'service.mjs'))) {
    throw new Error('The checkout is missing hub/service.mjs.');
  }
  if (spawnSync('npm', ['ls', '--depth=0', '--include=dev'], { cwd: project, stdio: 'ignore' }).status !== 0) {
    run('npm', ['ci', '--include=dev', '--no-audit', '--no-fund'], { cwd: project });
  }
  run('npm', ['run', 'build'], { cwd: project });
}

function stageAgent(path, settings) {
  const resources = join(installedBundle, 'Contents', 'Resources');
  const log = stream => xml(join(settings.dataDirectory, `service.${stream}.log`));
  const tools = Object.entries(serviceTools())
    .map(([key, value]) => `    <key>${key}</key><string>${xml(value)}</string>`).join('\n');
  plist(path, `  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(process.execPath)}</string>
    <string>--import</string>
    <string>${xml(pathToFileURL(join(resources, 'mac', 'service-environment.mjs')).href)}</string>
    <string>${xml(join(resources, 'hub', 'service.mjs'))}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(resources)}</string>
  <key>EnvironmentVariables</key><dict>
    <key>HUB_DATA_DIR</key><string>${xml(settings.dataDirectory)}</string>
    <key>HUB_PORT</key><string>${settings.port}</string>
${tools}
  </dict>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>Umask</key><string>077</string>
  <key>StandardOutPath</key><string>${log('out')}</string>
  <key>StandardErrorPath</key><string>${log('err')}</string>`);
}

function publish(staged, destination, existed) {
  const previous = join(dirname(staged), 'previous');
  if (existed) renameSync(destination, previous);
  try {
    renameSync(staged, destination);
  } catch (error) {
    if (existed) renameSync(previous, destination);
    throw error;
  }
  return () => {
    renameSync(destination, staged);
    if (existed) renameSync(previous, destination);
  };
}

function stageIn(parent) {
  return mkdtempSync(join(parent, '.automation-hub-next-'));
}

// An optional cleanup warning must never replace the actual build or
// rollback error. Only private stages created by this process are removed.
function cleanStage(directory) {
  try { rmSync(directory, { recursive: true, force: true }); }
  catch { console.warn(`Could not remove the temporary build directory at ${directory}`); }
}

function build() {
  const settings = configuration();
  mkdirSync(buildRoot, { recursive: true });
  const destination = join(buildRoot, `${name}.app`);
  const existed = requireManaged(destination, 'CFBundleIdentifier', identifier);
  buildWeb();
  // Reserve a fresh output exclusively. When replacing a prior signed build,
  // keep it available until its replacement has passed signature verification.
  if (!existed) {
    mkdirSync(destination, { mode: 0o700 });
    try { stageBundle(destination, settings); }
    catch (error) { cleanStage(destination); throw error; }
  } else {
    const stage = stageIn(buildRoot);
    try {
      const bundle = join(stage, `${name}.app`);
      stageBundle(bundle, settings);
      publish(bundle, destination, true);
    } finally { cleanStage(stage); }
  }
  console.log(destination);
}

async function waitForService({ dataDirectory, port }, { beforeStop = false } = {}) {
  const deadline = Date.now() + 15_000;
  do {
    try {
      const { origin } = JSON.parse(readFileSync(join(dataDirectory, 'endpoint.json'), 'utf8'));
      if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) ||
          (port !== '0' && new URL(origin).port !== port)) throw new Error();
      const tokenFile = join(dataDirectory, 'ui.token');
      const metadata = lstatSync(tokenFile);
      if (!metadata.isFile() || metadata.uid !== process.getuid() || (metadata.mode & 0o7777) !== 0o600) {
        throw new Error();
      }
      const token = readFileSync(tokenFile, 'utf8').trim();
      if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error();
      const challenge = randomBytes(32).toString('hex');
      const options = () => ({ redirect: 'error', headers: { connection: 'close' }, signal: AbortSignal.timeout(1000) });
      const identity = await fetch(`${origin}/api/identity?challenge=${challenge}`, options());
      const expected = createHmac('sha256', token).update(`hub-v1:${origin}:${challenge}`).digest('hex');
      if (!identity.ok || (await identity.json()).proof !== expected) throw new Error();
      const health = await fetch(`${origin}/api/health?view=upgrade`, {
        ...options(), headers: { connection: 'close', Authorization: `Bearer ${token}` },
      });
      if (health.ok && serviceReady(await health.json(), { beforeStop })) return;
    } catch (error) {
      if (error.code === 'HUB_BUSY') throw error;
      // The independent process may still be opening its private state.
    }
    await setTimeout(250);
  } while (Date.now() < deadline);
  throw new Error(`LaunchAgent did not become healthy. See ${join(dataDirectory, 'service.err.log')}.`);
}

function installedValue(path, key) {
  return run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).replace(/\n$/, '');
}

async function snapshot(directory, options) {
  const folder = directory + ' Backups';
  privateDirectory(folder);
  const destination = join(folder, 'hub-' + new Date().toISOString().replaceAll(':', '-'));
  await backupHub(directory, destination, options);
  console.log(`Verified private Hub backup: ${destination}`);
}

async function backupInstalled() {
  if (!requireManaged(installedPlist, 'Label', label)) throw new Error('Install Automation Hub first.');
  const dataDirectory = installedValue(installedPlist, 'EnvironmentVariables.HUB_DATA_DIR');
  const port = installedValue(installedPlist, 'EnvironmentVariables.HUB_PORT');
  const running = loaded();
  if (running) await bootout();
  try {
    await snapshot(dataDirectory);
  } finally {
    if (running) {
      await bootstrap();
      await waitForService({ dataDirectory, port });
    }
  }
}

async function install() {
  const hadBundle = requireManaged(installedBundle, 'CFBundleIdentifier', identifier);
  const hadPlist = requireManaged(installedPlist, 'Label', label);
  const previous = {
    dataDirectory: hadPlist ? installedValue(installedPlist, 'EnvironmentVariables.HUB_DATA_DIR') :
      hadBundle ? installedValue(infoPath(installedBundle), 'HubDataDirectory') : undefined,
    port: hadPlist ? installedValue(installedPlist, 'EnvironmentVariables.HUB_PORT') : undefined,
    editorPort: hadBundle ? installedValue(infoPath(installedBundle), 'HubN8NEditorPort') : undefined,
  };
  const settings = configuration(previous);
  const wasLoaded = loaded();
  if (wasLoaded && !hadPlist) throw new Error(`LaunchAgent label already in use: ${target}`);
  privateDirectory(settings.dataDirectory);
  buildWeb();
  const bundleStage = stageIn(applications);
  let agentStage;
  let keepStaging = false;
  try {
    agentStage = stageIn(agents);
    const bundle = join(bundleStage, `${name}.app`);
    const agent = join(agentStage, `${label}.plist`);
    stageBundle(bundle, settings);
    stageAgent(agent, settings);
    await replaceService({
      running: wasLoaded,
      async beforeStop() {
        await waitForService(previous, { beforeStop: true });
        requireIdle(previous.dataDirectory);
      },
      stop: bootout, finishStop,
      async snapshot() {
        // Protect retained data and restores without a lease before the swap.
        if (readdirSync(settings.dataDirectory).length) {
          await snapshot(settings.dataDirectory, { initializeLease: true });
        }
        prepareLogs(settings.dataDirectory);
      },
      publishBundle: () => publish(bundle, installedBundle, hadBundle),
      publishAgent: () => publish(agent, installedPlist, hadPlist),
      start: bootstrap,
      verify: () => waitForService(settings),
      verifyPrevious: () => waitForService(previous),
      preserve() {
        keepStaging = true;
        return [bundleStage, agentStage].join(', ');
      },
    });
    console.log(installedBundle);
  } finally {
    if (!keepStaging) {
      cleanStage(bundleStage);
      if (agentStage) cleanStage(agentStage);
    }
  }
}

async function withInstallationLock(action) {
  run('/bin/launchctl', ['print', domain], { stdio: 'ignore' });
  mkdirSync(applications, { recursive: true });
  mkdirSync(agents, { recursive: true });
  const lock = join(agents, `.${label}.install`);
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Installation is locked: ${lock}`);
    throw error;
  }
  try {
    await action();
  } finally {
    rmdirSync(lock);
  }
}

async function openApp() {
  if (!requireManaged(installedBundle, 'CFBundleIdentifier', identifier) ||
      !requireManaged(installedPlist, 'Label', label)) {
    await install();
  } else if (!loaded()) {
    await bootstrap();
  }
  run('/usr/bin/open', ['-a', installedBundle]);
}

try {
  if (process.platform !== 'darwin' || process.getuid() === 0) {
    throw new Error('Run the app tools as your regular user in macOS.');
  }
  const [command = 'open', ...args] = process.argv.slice(2);
  if (args.length) throw new Error('Usage: mac/hub {build|install|open|stop|backup}');
  switch (command) {
    case 'build': build(); break;
    case 'backup': await withInstallationLock(backupInstalled); break;
    case 'install': await withInstallationLock(install); break;
    case 'open': await withInstallationLock(openApp); break;
    case 'stop':
      await withInstallationLock(async () => {
        if (requireManaged(installedPlist, 'Label', label) && loaded()) await bootout();
      });
      break;
    default: throw new Error('Usage: mac/hub {build|install|open|stop|backup}');
  }
} catch (error) {
  console.error(`Automation Hub Next: ${error.message}`);
  process.exitCode = 1;
}
