import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export class BackupError extends Error {}

export function contains(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function privateDirectory(directory) {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw new BackupError('Use an owner-only directory (mode 0700).');
  }
  return realpath(directory);
}

export async function inventory(directory, omit = []) {
  const entries = [];
  async function walk(folder) {
    for (const name of (await readdir(folder)).sort()) {
      const file = join(folder, name);
      const stat = await lstat(file);
      const key = relative(directory, file);
      if (omit.includes(key)) continue;
      if (stat.uid !== process.getuid() || (stat.mode & 0o022)) {
        throw new BackupError('The tree contains a file with unsafe ownership or write permissions.');
      }
      if (stat.isDirectory()) {
        entries.push([key, 'directory', stat.mode & 0o777]);
        await walk(file);
      } else if (stat.isFile() && stat.nlink === 1) {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        entries.push([key, hash.digest('hex'), stat.mode & 0o777]);
      } else {
        throw new BackupError('The tree contains a link, socket, or unsupported file. Quiesce the service and resolve it before backing up.');
      }
    }
  }
  await walk(directory);
  return entries;
}

export async function writePrivateJson(directory, name, value) {
  await writeFile(join(directory, name), `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

export function sameInventory(first, second) {
  if (JSON.stringify(first) !== JSON.stringify(second)) {
    throw new BackupError('File verification failed: the source changed or the backup does not match its inventory.');
  }
}

export async function publish(destination, populate) {
  const target = resolve(destination);
  const parent = await privateDirectory(dirname(target));
  // The mkdir is an exclusive reservation. Competing restores cannot replace
  // an existing destination; incomplete stages are recognizable by their name.
  await mkdir(target, { mode: 0o700 });
  let stage;
  try {
    stage = join(parent, `.partial-${randomUUID()}`);
    await mkdir(stage, { mode: 0o700 });
    await populate(stage);
    await rename(stage, target);
  } catch (error) {
    if (stage) await rm(stage, { recursive: true, force: true });
    await rmdir(target).catch(() => {});
    throw error;
  }
  return target;
}

export async function copyTree(source, destination, omit = []) {
  for (const name of await readdir(source)) {
    if (omit.includes(name)) continue;
    await cp(join(source, name), join(destination, name),
      { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true, verbatimSymlinks: true });
  }
}
