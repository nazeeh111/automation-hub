import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import { BackupError, contains, inventory, privateDirectory, publish, sameInventory, writePrivateJson } from './files.mjs';

const n8nHome = '/home/node/.n8n';
const proof = '/hub-backup-proof';
const safeRun = ['--pull=never', '--network=none', '--log-driver=none'];

function docker(args, { input = 'ignore', output = 'pipe', allowEmpty = false } = {}) {
  const result = spawnSync('docker', args, { stdio: [input, output, 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0 && !(allowEmpty && result.status === 1 && !result.stdout)) {
    throw new BackupError(`Docker ${args[0]} failed. Check the local daemon, source state, and pinned image; diagnostic output was withheld.`);
  }
  return result.stdout?.trim() ?? '';
}

function inspect(id) {
  return JSON.parse(docker(['container', 'inspect', id]))[0];
}

function requireLocalDocker() {
  const context = docker(['context', 'show']);
  const endpoint = process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT ? process.env.DOCKER_HOST :
    docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}', context]);
  if (!endpoint.startsWith('unix:///')) throw new BackupError('Use a local Docker context with a Unix socket.');
}

function mountSpec(type, source, target, options = '') {
  if ([source, target].some(value => !value || /[,\r\n"]/u.test(value))) {
    throw new BackupError('An unsupported Docker mount path was found.');
  }
  return `type=${type},source=${source},target=${target}${options}`;
}

function environment(entries) {
  if (!Array.isArray(entries) || entries.some(line => !/^[A-Za-z_][A-Za-z_0-9]*=[^\r\n\0]*$/u.test(line))) {
    throw new BackupError('An environment entry cannot be safely restored through an env-file.');
  }
  return Object.fromEntries(entries.map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

function plan(source) {
  const env = environment(source.Config.Env);
  if (!['created', 'exited'].includes(source.State.Status)) {
    throw new BackupError('n8n backup refused: the source container has not stopped.');
  }
  const restart = source.HostConfig.RestartPolicy.Name || 'no';
  if (source.HostConfig.AutoRemove || !['no', 'unless-stopped'].includes(restart)) {
    throw new BackupError('The stopped source must retain its filesystem and stay stopped during a daemon restart.');
  }
  if (!['node', '1000', '1000:1000'].includes(source.Config.User) ||
      (env.DB_TYPE && env.DB_TYPE !== 'sqlite') || (env.N8N_USER_FOLDER && env.N8N_USER_FOLDER !== '/home/node') ||
      (env.HOME && env.HOME !== '/home/node') ||
      (env.DB_SQLITE_DATABASE && env.DB_SQLITE_DATABASE !== 'database.sqlite') ||
      (env.DB_TABLE_PREFIX && !/^[A-Za-z0-9_]+$/u.test(env.DB_TABLE_PREFIX)) ||
      (env.EXECUTIONS_MODE && env.EXECUTIONS_MODE !== 'regular') || env.N8N_CONFIG_FILES) {
    throw new BackupError('Unsupported n8n configuration: this backup requires local SQLite, the default user folder, and non-queue execution.');
  }
  if (!/^sha256:[0-9a-f]{64}$/u.test(source.Image) || !source.Config.Image.toLowerCase().includes('n8n')) {
    throw new BackupError('Choose an n8n container using the locally available n8n image.');
  }
  const mounts = source.Mounts.map(({ Type: type, Name, Source, Destination: target, RW: writable, Driver }) => {
    const origin = type === 'volume' ? Name : Source;
    if (!['volume', 'bind'].includes(type) || (type === 'volume' && Driver !== 'local') ||
        !posix.isAbsolute(target) || target === '/' || posix.normalize(target) !== target ||
        ['/dev', '/etc', '/proc', '/run', '/sys', '/bin', '/usr', '/tmp', proof].some(path => contains(path, target) || contains(target, path)) ||
        (contains(n8nHome, target) && target !== n8nHome)) {
      throw new BackupError('Unsupported n8n mount topology; use documented manual recovery for this deployment.');
    }
    mountSpec(type, origin, target);
    if (type === 'volume') {
      const volume = JSON.parse(docker(['volume', 'inspect', origin]))[0];
      if (Object.keys(volume.Options ?? {}).length) throw new BackupError('Local volumes with custom drivers/options require separate provider backup.');
    }
    return { type, origin, target, writable };
  });
  if (mounts.some((mount, i) => mounts.slice(0, i).some(other =>
    contains(mount.target, other.target) || contains(other.target, mount.target)))) {
    throw new BackupError('Overlapping mount targets require separate recovery.');
  }
  for (const [key, value] of Object.entries(env)) {
    if ((/^(N8N_|DB_|QUEUE_).*_FILE$/u.test(key) || key === 'N8N_BINARY_DATA_STORAGE_PATH') && value &&
        (!posix.isAbsolute(value) || !(contains(n8nHome, value) || mounts.some(mount => contains(mount.target, value))))) {
      throw new BackupError('An n8n file-based setting references an uncaptured path.');
    }
  }
  return {
    kind: 'n8n', version: 1, image: source.Image, imageTagAtCapture: source.Config.Image, env: source.Config.Env,
    mounts, homeInLayer: !mounts.some(mount => contains(mount.target, n8nHome)),
  };
}

function noSharedContainers(source, mounts) {
  const running = docker(['container', 'ls', '-q', '--no-trunc']).split('\n').filter(Boolean);
  if (running.some(id => !/^[0-9a-f]{64}$/u.test(id))) throw new BackupError('Docker returned an invalid container ID.');
  const shared = () => new BackupError('A running container can write to the n8n source. No backup was published.');
  if (running.includes(source.Id)) throw shared();
  if (!mounts.length) return;
  for (const id of running) {
    let otherMounts;
    try {
      otherMounts = JSON.parse(docker(['container', 'inspect', id, '--format', '{{json .Mounts}}']));
    } catch (error) {
      if (!(error instanceof BackupError)) throw error;
      // A disposable peer can be removed after listing. Include stopped
      // containers in this lookup so a failed inspect never hides a surviving peer.
      if (docker(['container', 'ls', '-aq', '--no-trunc', '--filter', `id=${id}`]) !== '') throw error;
      continue;
    }
    if (!Array.isArray(otherMounts)) throw new BackupError('Docker did not return the peer container mounts.');
    if (otherMounts.some(otherMount => otherMount.RW && mounts.some(mount =>
      (mount.type === 'volume' && mount.origin === otherMount.Name) ||
      (mount.type === 'bind' && otherMount.Type === 'bind' &&
        (contains(mount.origin, otherMount.Source) || contains(otherMount.Source, mount.origin)))))) {
      throw shared();
    }
  }
}

function saveArchive(args, file) {
  const out = openSync(file, 'wx', 0o600);
  try {
    docker(args, { output: out });
  } finally {
    closeSync(out);
  }
}

function readArchive(file, args) {
  const input = openSync(file, 'r');
  try {
    docker(args, { input });
  } finally {
    closeSync(input);
  }
}

export async function backupN8n(id, destination) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(id)) throw new BackupError('Provide the exact n8n container name or ID.');
  requireLocalDocker();
  const source = inspect(id);
  const manifest = plan(source);
  const unchanged = () => {
    const current = inspect(source.Id);
    if (current.State.Status !== source.State.Status || current.State.StartedAt !== source.State.StartedAt ||
        current.State.FinishedAt !== source.State.FinishedAt) {
      throw new BackupError('The source container changed state during backup.');
    }
    noSharedContainers(source, manifest.mounts);
  };
  unchanged();
  return publish(destination, async stage => {
    const data = join(stage, 'archives');
    await mkdir(data, { mode: 0o700 });
    if (manifest.homeInLayer) {
      saveArchive(['cp', '-a', `${source.Id}:${n8nHome}`, '-'], join(data, 'home.tar'));
    }
    for (const [index, mount] of manifest.mounts.entries()) {
      const options = mount.type === 'volume' ? ',readonly,volume-nocopy' : ',readonly,bind-recursive=disabled';
      saveArchive(['run', '--rm', ...safeRun, '--user=0', '--entrypoint=/bin/sh',
        '--mount', mountSpec(mount.type, mount.origin, '/source-data', options), manifest.image, '-ec',
        'test -d /source-data; tar -C /source-data -cf - .'], join(data, `mount-${index}.tar`));
    }
    unchanged();
    await writePrivateJson(stage, 'manifest.json', { ...manifest, at: new Date().toISOString(), files: await inventory(data) });
  });
}

const proofCommand = `
  set -f
  test -s /home/node/.n8n/database.sqlite
  test -s /home/node/.n8n/config || test -n "$N8N_ENCRYPTION_KEY" || test -n "$N8N_ENCRYPTION_KEY_FILE"
  umask 077
  set -- $(node --no-warnings -e 'const {DatabaseSync}=require("node:sqlite");
    const fs=require("node:fs");
    const configFile="${n8nHome}/config";
    const saved=fs.existsSync(configFile)?JSON.parse(fs.readFileSync(configFile)).encryptionKey:"";
    const keyFile=process.env.N8N_ENCRYPTION_KEY_FILE;
    const external=process.env.N8N_ENCRYPTION_KEY||(keyFile?fs.readFileSync(keyFile,"utf8").trim():"");
    if(typeof (saved||external)!=="string"||!(saved||external)||(saved&&external&&saved!==external)) process.exit(1);
    const prefix=process.env.DB_TABLE_PREFIX || "";
    if(!/^[A-Za-z0-9_]*$/.test(prefix)) process.exit(1);
    const db=new DatabaseSync("${n8nHome}/database.sqlite",{readOnly:true});
    if(db.prepare("PRAGMA quick_check").get().quick_check!=="ok") process.exit(1);
    const count=table=>db.prepare("SELECT count(*) AS total FROM "+prefix+table).get().total;
    console.log(count("workflow_entity"),count("credentials_entity"));
    db.close();')
  test "$#" -eq 2
  if [ "$1" -gt 0 ]; then n8n export:workflow --all --output=${proof}/workflows.json >/dev/null; fi
  if [ "$2" -gt 0 ]; then n8n export:credentials --all --decrypted --output=${proof}/credentials.json >/dev/null; fi
  node -e 'const fs=require("node:fs");
    const read=path=>fs.existsSync(path)?JSON.parse(fs.readFileSync(path)):[];
    const workflows=read("${proof}/workflows.json"),credentials=read("${proof}/credentials.json");
    if(!Array.isArray(workflows)||!Array.isArray(credentials)||workflows.length!==Number(process.argv[1])||
      credentials.length!==Number(process.argv[2])||credentials.some(c=>!c.data||typeof c.data!=="object")) process.exit(1);
    console.log(JSON.stringify({workflows:workflows.length,credentials:credentials.length}));' "$1" "$2"
  rm -f ${proof}/workflows.json ${proof}/credentials.json
`;

export async function restoreN8n(snapshot, { portable = false } = {}) {
  snapshot = await privateDirectory(snapshot);
  const manifest = JSON.parse(await readFile(join(snapshot, 'manifest.json'), 'utf8'));
  if (manifest.kind !== 'n8n' || manifest.version !== 1 || !Array.isArray(manifest.mounts) ||
      !Array.isArray(manifest.files) || !/^sha256:[0-9a-f]{64}$/u.test(manifest.image)) {
    throw new BackupError('This is not a supported n8n backup.');
  }
  environment(manifest.env);
  const data = await privateDirectory(join(snapshot, 'archives'));
  sameInventory(manifest.files, await inventory(data));
  requireLocalDocker();
  // A manifest-list digest pins the release across CPU architectures. A tag alone can move.
  const reference = portable ? manifest.imageTagAtCapture : manifest.image;
  if (portable && !/^docker\.n8n\.io\/n8nio\/n8n:[0-9]+\.[0-9]+\.[0-9]+@sha256:[a-f0-9]{64}$/u.test(reference)) {
    throw new BackupError('Portable recovery requires a snapshot captured from the digest-pinned official n8n image.');
  }
  const image = docker(['image', 'inspect', '--format', '{{.Id}}', reference]);
  if (!/^sha256:[0-9a-f]{64}$/u.test(image)) throw new BackupError('The pinned recovery image is unavailable.');
  const name = `hub-n8n-restore-${randomUUID()}`;
  const scratch = await mkdtemp(join(dirname(snapshot), '.n8n-restore-'));
  const volumes = [];
  let container;
  try {
    const envFile = join(scratch, 'environment');
    await writeFile(envFile, `${manifest.env.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
    const mounts = [];
    for (const [index, mount] of manifest.mounts.entries()) {
      // Anonymous fresh local volumes cannot accidentally reuse a live volume.
      const labels = mount.target === n8nHome ? ['--label', 'io.automationhub.restored=n8n-home'] : [];
      const volume = docker(['volume', 'create', ...labels]);
      volumes.push(volume);
      readArchive(join(data, `mount-${index}.tar`), ['run', '--rm', '-i', ...safeRun, '--user=0',
        '--entrypoint=/bin/sh', '--mount', mountSpec('volume', volume, '/restored-data', ',volume-nocopy'),
        image, '-ec', 'tar -C /restored-data -xpf -']);
      mounts.push('--mount', mountSpec('volume', volume, mount.target, ',volume-nocopy' + (mount.writable ? '' : ',readonly')));
    }
    container = docker(['create', ...safeRun, '--name', name, '--user=node', '--env-file', envFile,
      '--tmpfs', `${proof}:rw,nosuid,nodev,noexec,mode=0700,uid=1000,gid=1000`,
      '--entrypoint=/bin/sh', ...mounts, image, '-c', 'exec sleep infinity']);
    if (manifest.homeInLayer) readArchive(join(data, 'home.tar'), ['cp', '-a', '-', `${container}:/home/node`]);
    docker(['start', container]);
    const counts = JSON.parse(docker(['exec', container, '/bin/sh', '-ec', proofCommand]));
    if (!Number.isInteger(counts.workflows) || !Number.isInteger(counts.credentials)) throw new BackupError('n8n content verification failed.');
    docker(['stop', '-t', '1', container]);
    return { name, volumes, ...counts };
  } catch (error) {
    if (container) docker(['rm', '-f', container], { allowEmpty: true });
    for (const volume of volumes) docker(['volume', 'rm', volume], { allowEmpty: true });
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
