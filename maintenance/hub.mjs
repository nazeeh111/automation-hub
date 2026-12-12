import { spawnSync } from 'node:child_process';
import { lstat, mkdir, open, readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BackupError, contains, copyTree, inventory, privateDirectory, publish, sameInventory, writePrivateJson } from './files.mjs';

const hubDirectory = join(homedir(), 'Library', 'Application Support', 'Automation Hub Next');
const localState = ['service-lock.sqlite', 'service-lock.sqlite-journal', 'service-lock.sqlite-shm', 'service-lock.sqlite-wal',
  'browser-sessions', 'transfer-approvals'];
const lsofPath = process.platform === 'linux' ? '/usr/bin/lsof' : '/usr/sbin/lsof';

export class BusyHub extends BackupError {}

async function assertQuiescent(directory) {
  const entries = await readdir(directory);
  if (entries.some(name => ['endpoint.json', 'endpoint.tmp', 'control.sock', 'control-owner.json'].includes(name))) {
    throw new BusyHub('Hub backup skipped: the private worker control entries still exist.');
  }
  // Covers workers without a control socket and external processes holding
  // SQLite or attachments open. No process identifiers or paths reach logs.
  const result = spawnSync(lsofPath, ['-w', '-t', '+D', directory], { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') {
    throw new BackupError(`Could not establish that the Hub data directory is quiescent: lsof is required at ${lsofPath}.`);
  }
  if (result.error || result.signal || result.stderr || ![0, 1].includes(result.status)) {
    throw new BackupError('Could not establish that the Hub data directory is quiescent.');
  }
  if (result.stdout.trim().split(/\s+/).some(pid => pid && pid !== String(process.pid))) {
    throw new BusyHub('Hub backup skipped: a process still has the data tree open.');
  }
}

async function separate(source, destination) {
  const targetParent = await privateDirectory(dirname(resolve(destination)));
  if (contains(source, targetParent)) throw new BackupError('Choose a destination outside the source tree.');
}

export async function backupHub(source, destination, { initializeLease = false } = {}) {
  source = await privateDirectory(source);
  await separate(source, destination);
  await assertQuiescent(source);
  const lock = join(source, 'service-lock.sqlite');
  let lockStat;
  try {
    lockStat = await lstat(lock);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!initializeLease) throw new BusyHub('Hub backup skipped: the new private service has not initialized its lease.');
    // Restore omits this machine-local SQLite lease. Reserve it exclusively
    // for the installer, then use the same lock and quiescence checks as usual.
    const fresh = await open(lock, 'wx', 0o600);
    await fresh.close();
    lockStat = await lstat(lock);
  }
  if (!lockStat.isFile() || lockStat.nlink !== 1 || lockStat.uid !== process.getuid() || (lockStat.mode & 0o022)) {
    throw new BackupError('The Hub service lease is not an owner-controlled regular file.');
  }
  const lease = new DatabaseSync(lock);
  try {
    lease.exec('PRAGMA busy_timeout=0');
    try {
      lease.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      if (error.errcode !== 5) throw error;
      throw new BusyHub('Hub backup skipped: the private worker lease is held.');
    }
    await assertQuiescent(source);
    return await publish(destination, async stage => {
      const before = await inventory(source, localState);
      const payload = join(stage, 'data');
      await mkdir(payload, { mode: 0o700 });
      await copyTree(source, payload, localState);
      sameInventory(before, await inventory(payload));
      await assertQuiescent(source);
      sameInventory(before, await inventory(source, localState));
      await writePrivateJson(stage, 'manifest.json', { kind: 'hub', version: 1, at: new Date().toISOString(), files: before });
    });
  } finally {
    lease.close();
  }
}

export async function restoreHub(snapshot, destination) {
  snapshot = await privateDirectory(snapshot);
  await separate(snapshot, destination);
  if (resolve(destination) === hubDirectory) throw new BackupError('Restore into a fresh rehearsal directory first.');
  const manifest = JSON.parse(await readFile(join(snapshot, 'manifest.json'), 'utf8'));
  if (manifest.kind !== 'hub' || manifest.version !== 1 || !Array.isArray(manifest.files)) {
    throw new BackupError('This is not a supported Hub backup.');
  }
  const payload = await privateDirectory(join(snapshot, 'data'));
  return publish(destination, async stage => {
    sameInventory(manifest.files, await inventory(payload));
    await copyTree(payload, stage);
    sameInventory(manifest.files, await inventory(stage));
  });
}
