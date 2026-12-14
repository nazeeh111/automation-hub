import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { backupN8n, restoreN8n } from '../maintenance/n8n.mjs';

const image = 'docker.n8n.io/n8nio/n8n:2.50.9@sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573';
const folder = '/home/node/.n8n';
const isolated = ['--network=none', '--pull=never', '--log-driver=none'];

function docker(...args) {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  // Do not include stderr, arguments or expected credential values in assertions.
  assert.equal(result.status, 0, `Fixture Docker ${args[0]} failed`);
  return result.stdout.trim();
}

async function backupDuringContainerRemoval(root, source, snapshot) {
  const realDocker = spawnSync('/bin/sh', ['-c', 'command -v docker'], { encoding: 'utf8' });
  assert.equal(realDocker.status, 0);
  await writeFile(join(root, 'docker'), `#!/bin/sh
if [ "$1 $2 $3" = "container inspect $BACKUP_TEST_PEER" ]; then
  # The backup only needs the unrelated peer's mounts, not its environment.
  if [ "$4" != "--format" ] || [ "$5" != "{{json .Mounts}}" ]; then exit 1; fi
  if [ "$BACKUP_TEST_MODE" = "keep" ]; then exit 1; fi
  "$BACKUP_TEST_DOCKER" rm -f "$BACKUP_TEST_PEER" >/dev/null || exit 1
fi
exec "$BACKUP_TEST_DOCKER" "$@"
`, { mode: 0o700 });
  const peer = docker('run', '-d', ...isolated, '--entrypoint=/bin/sh', image, '-c', 'exec sleep infinity');
  try {
    const cli = fileURLToPath(new URL('../maintenance/backup.mjs', import.meta.url));
    const backup = mode => spawnSync(process.execPath, [cli, 'backup-n8n', source, snapshot], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${root}:${process.env.PATH}`, BACKUP_TEST_DOCKER: realDocker.stdout.trim(),
        BACKUP_TEST_PEER: peer, BACKUP_TEST_MODE: mode },
    });
    const blocked = backup('keep');
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /Docker container failed/u);
    await assert.rejects(lstat(snapshot), { code: 'ENOENT' });
    const recovered = backup('remove');
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(docker('container', 'ls', '-aq', '--filter', `id=${peer}`), '');
  } finally {
    if (docker('container', 'ls', '-aq', '--filter', `id=${peer}`)) docker('rm', '-f', peer);
  }
}

const seed = `
  umask 077
  node -e 'const fs=require("node:fs");
    fs.writeFileSync("/fixture-tmp/credentials.json",JSON.stringify([{id:"backupcredential",
      name:"Restore rehearsal",type:"httpHeaderAuth",data:{name:"X-Fixture",value:process.env.FIXTURE_MARKER}}]));
    fs.writeFileSync("/fixture-tmp/workflows.json",JSON.stringify([{id:"backupworkflow01",
      name:"Restore rehearsal",active:false,nodes:[{id:"manual",name:"Manual",type:"n8n-nodes-base.manualTrigger",
      typeVersion:1,position:[0,0]}],connections:{},settings:{}}]));'
  n8n import:credentials --input=/fixture-tmp/credentials.json >/dev/null
  n8n import:workflow --input=/fixture-tmp/workflows.json >/dev/null
  printf %s "$FIXTURE_MARKER" > /named-files/marker.txt
`;

const check = `
  umask 077
  n8n export:workflow --all --output=/hub-backup-proof/workflows.json >/dev/null
  n8n export:credentials --all --decrypted --output=/hub-backup-proof/credentials.json >/dev/null
  node -e 'const fs=require("node:fs");
    const read=p=>fs.readFileSync(p,"utf8");
    const marker=process.env.FIXTURE_MARKER;
    const w=JSON.parse(read("/hub-backup-proof/workflows.json"));
    const c=JSON.parse(read("/hub-backup-proof/credentials.json"));
    const settings=JSON.parse(read("/home/node/.n8n/config"));
    process.exit(w.length===1 && w[0].id==="backupworkflow01" && !w[0].active &&
      c.length===1 && c[0].data.value===marker && c[0].data.name==="X-Fixture" &&
      typeof settings.encryptionKey==="string" && settings.encryptionKey.length>0 &&
      (!process.env.N8N_ENCRYPTION_KEY || settings.encryptionKey===process.env.N8N_ENCRYPTION_KEY) &&
      read("/named-files/marker.txt")===marker && read("/bind-files/marker.txt")===marker ? 0 : 1);'
`;

async function seedSource(root, marker, containers, volumes, { mountedHome, sourceImage = image }) {
  const bind = join(root, 'bind');
  await mkdir(bind, { mode: 0o755 });
  await writeFile(join(bind, 'marker.txt'), marker, { mode: 0o644 });
  const env = join(root, 'fixture.env');
  await writeFile(env, [
    `FIXTURE_MARKER=${marker}`, ...(mountedHome ? [`N8N_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`] : []),
    'N8N_DIAGNOSTICS_ENABLED=false', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false', 'N8N_TEMPLATES_ENABLED=false',
  ].join('\n'), { mode: 0o600 });
  const mounts = [];
  for (const path of mountedHome ? ['/named-files', folder] : ['/named-files']) {
    const volume = docker('volume', 'create');
    volumes.push(volume);
    const mount = `type=volume,source=${volume},target=${path},volume-nocopy`;
    docker('run', '--rm', ...isolated, '--user=0', '--entrypoint=/bin/sh', '--mount', mount,
      sourceImage, '-ec', `chown 1000:1000 ${path}; chmod 0700 ${path}`);
    mounts.push('--mount', mount);
  }
  mounts.push('--mount', `type=bind,source=${bind},target=/bind-files,readonly`);
  const source = docker('create', ...isolated, ...mounts, '--name', `hub-backup-test-${randomUUID()}`,
    '--tmpfs', '/fixture-tmp:rw,nosuid,nodev,noexec,mode=0700,uid=1000,gid=1000',
    '--env-file', env, '--entrypoint=/bin/sh', sourceImage, '-ec', seed);
  containers.push(source);
  docker('start', '-a', source);
  return source;
}

for (const mountedHome of [false, true]) {
  test(`offline n8n restore verifies workflow, decrypted credential and mounted bytes (home ${mountedHome ? 'volume' : 'layer'})`, async () => {
    const root = await mkdtemp(fileURLToPath(new URL('./.n8n-backup-proof-', import.meta.url)));
    const snapshot = join(root, 'snapshot');
    const marker = randomBytes(32).toString('hex');
    const containers = [];
    const volumes = [];
    try {
      const source = await seedSource(root, marker, containers, volumes, { mountedHome });
      if (mountedHome) {
        docker('update', '--restart=unless-stopped', source);
        const writer = docker('run', '-d', ...isolated, '--entrypoint=/bin/sh', '--mount',
          `type=volume,source=${volumes[0]},target=/shared,volume-nocopy`, image, '-c', 'exec sleep infinity');
        try {
          await assert.rejects(backupN8n(source, snapshot), /A running container can write/u);
          await assert.rejects(lstat(snapshot), { code: 'ENOENT' });
        } finally {
          docker('rm', '-f', writer);
        }
        await backupDuringContainerRemoval(root, source, snapshot);
      } else {
        await backupN8n(source, snapshot);
      }
      assert.equal((await lstat(join(snapshot, 'manifest.json'))).mode & 0o777, 0o600);
      const restored = await restoreN8n(snapshot);
      containers.push(restored.name);
      volumes.push(...restored.volumes);
      assert.equal(restored.workflows, 1);
      assert.equal(restored.credentials, 1);
      assert.equal(restored.volumes.length, mountedHome ? 3 : 2);
      assert.equal(docker('inspect', '--format', '{{.State.Status}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}}', restored.name),
        'exited none 0');
      docker('start', restored.name);
      docker('exec', restored.name, '/bin/sh', '-ec', check);
      assert.equal(docker('inspect', '--format', '{{.State.Status}}', source), 'exited');
      if (mountedHome) {
        const manifestPath = join(snapshot, 'manifest.json');
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        manifest.env = manifest.env.map(entry => entry.startsWith('N8N_ENCRYPTION_KEY=')
          ? `N8N_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}` : entry);
        await writeFile(manifestPath, JSON.stringify(manifest));
        await assert.rejects(restoreN8n(snapshot), /Docker exec failed/u);
      }
      await appendFile(join(snapshot, 'archives', 'mount-0.tar'), 'tampered');
      await assert.rejects(restoreN8n(snapshot), /File verification failed/u);
    } finally {
      for (const container of containers.reverse()) docker('rm', '-f', container);
      for (const volume of volumes.reverse()) docker('volume', 'rm', volume);
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('a newly initialized n8n instance can restore with zero workflows and credentials', async () => {
  const root = await mkdtemp(fileURLToPath(new URL('./.n8n-empty-proof-', import.meta.url)));
  let source;
  let restored;
  try {
    source = docker('create', ...isolated, '--entrypoint=/bin/sh', image, '-ec',
      'n8n export:workflow --all --output=/tmp/workflows.json >/dev/null 2>&1 || test -s /home/node/.n8n/database.sqlite');
    docker('start', '-a', source);
    const snapshot = join(root, 'snapshot');
    await backupN8n(source, snapshot);
    const manifestPath = join(snapshot, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    // A destination with a different architecture won't have the source's image ID.
    manifest.image = 'sha256:' + '0'.repeat(64);
    await writeFile(manifestPath, JSON.stringify({ ...manifest, imageTagAtCapture: 'n8n:latest' }));
    await assert.rejects(restoreN8n(snapshot, { portable: true }), /digest-pinned/);
    await writeFile(manifestPath, JSON.stringify(manifest));
    restored = await restoreN8n(snapshot, { portable: true });
    assert.equal(restored.workflows, 0);
    assert.equal(restored.credentials, 0);
  } finally {
    if (restored) docker('rm', '-f', restored.name);
    if (source) docker('rm', '-f', source);
    await rm(root, { recursive: true, force: true });
  }
});

if (process.env.HUB_CHECK_N8N_UPGRADE === '1') {
  test('an exact 2.49.8 restore can boot and decrypt on 2.50.9 in isolation', async () => {
    const previous = 'docker.n8n.io/n8nio/n8n:2.49.8@sha256:9a83f64039070a846723cdf7d95b85db9ad1e6fadb38cad1ca12eceb04e04f33';
    const root = await mkdtemp(fileURLToPath(new URL('./.n8n-upgrade-proof-', import.meta.url)));
    const marker = randomBytes(32).toString('hex');
    const containers = [];
    const volumes = [];
    try {
      const source = await seedSource(root, marker, containers, volumes, { mountedHome: true, sourceImage: previous });
      const snapshot = join(root, 'snapshot');
      await backupN8n(source, snapshot);
      const restored = await restoreN8n(snapshot);
      containers.push(restored.name);
      volumes.push(...restored.volumes);
      assert.equal(restored.workflows, 1);
      assert.equal(restored.credentials, 1);
      assert.equal(restored.volumes.length, 3);
      assert.equal(docker('inspect', '--format', '{{.Image}}', restored.name),
        docker('image', 'inspect', '--format', '{{.Id}}', previous));
      const manifest = JSON.parse(await readFile(join(snapshot, 'manifest.json'), 'utf8'));
      const env = join(root, 'candidate.env');
      // The new image supplies its own runtime defaults; carry only the
      // fixture's deployment settings and marker from the recovered manifest.
      const preserved = manifest.env.filter(entry => /^(N8N_ENCRYPTION_KEY|FIXTURE_MARKER|N8N_DIAGNOSTICS_ENABLED|N8N_VERSION_NOTIFICATIONS_ENABLED|N8N_TEMPLATES_ENABLED)=/u.test(entry));
      await writeFile(env, `${preserved.join('\n')}\n`, { mode: 0o600 });
      const candidate = docker('create', ...isolated, '--name', `hub-upgrade-target-${randomUUID()}`,
        '--env-file', env, '--volumes-from', restored.name,
        '--tmpfs', '/hub-backup-proof:rw,nosuid,nodev,noexec,mode=0700,uid=1000,gid=1000',
        image);
      containers.push(candidate);
      assert.equal(docker('inspect', '--format', '{{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}}', candidate),
        'none 0');
      docker('start', candidate);
      const readiness = `
        for attempt in $(seq 1 30); do
          if node -e 'fetch("http://127.0.0.1:5678/healthz/readiness").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))'; then
            exit 0
          fi
          sleep 1
        done
        exit 1
      `;
      docker('exec', candidate, '/bin/sh', '-ec', readiness);
      assert.equal(docker('exec', candidate, 'n8n', '--version'), '2.50.9');
      docker('exec', candidate, '/bin/sh', '-ec', check);
      docker('stop', candidate);
      assert.equal(docker('inspect', '--format', '{{.State.Status}}', source), 'exited');

      // Recovery after a migration uses the original snapshot, not the candidate's disks.
      const rollback = await restoreN8n(snapshot);
      containers.push(rollback.name);
      volumes.push(...rollback.volumes);
      assert.equal(rollback.credentials, 1);
      assert.equal(rollback.workflows, 1);
      assert.ok(rollback.volumes.every(volume => !restored.volumes.includes(volume)));
      assert.equal(docker('inspect', '--format', '{{.Image}}', rollback.name),
        docker('image', 'inspect', '--format', '{{.Id}}', previous));
      const recovered = docker('create', ...isolated, '--name', `hub-rollback-target-${randomUUID()}`,
        '--env-file', env, '--volumes-from', rollback.name,
        '--tmpfs', '/hub-backup-proof:rw,nosuid,nodev,noexec,mode=0700,uid=1000,gid=1000',
        previous);
      containers.push(recovered);
      assert.equal(docker('inspect', '--format', '{{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}}', recovered),
        'none 0');
      docker('start', recovered);
      docker('exec', recovered, '/bin/sh', '-ec', readiness);
      assert.equal(docker('exec', recovered, 'n8n', '--version'), '2.49.8');
      docker('exec', recovered, '/bin/sh', '-ec', check);
    } finally {
      for (const container of containers.reverse()) docker('rm', '-f', container);
      for (const volume of volumes.reverse()) docker('volume', 'rm', volume);
      await rm(root, { recursive: true, force: true });
    }
  });
}
