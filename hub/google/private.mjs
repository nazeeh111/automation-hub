import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

const privateError = () => failure(409, 'Google setup requires valid owner-only files in the Hub calendar directory.');
const DESKTOP = 'google-desktop-client.json';
const TOKEN = 'google-write-token.json';
const writes = new Map();

async function folder(directory, create = false) {
  const path = join(directory, 'calendar');
  if (create) await mkdir(path, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const stats = await lstat(path);
  if (!stats.isDirectory() || (stats.mode & 0o077) || stats.uid !== process.getuid()) throw privateError();
  return path;
}

async function read(directory, filename) {
  let file;
  try {
    const path = join(await folder(directory), filename);
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await file.stat();
    if (!stats.isFile() || (stats.mode & 0o077) || stats.uid !== process.getuid() || stats.size > 16_384) {
      throw privateError();
    }
    const value = JSON.parse(await file.readFile('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw privateError();
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw privateError();
  } finally {
    await file?.close();
  }
}

function value(text, limit = 4096) {
  return typeof text === 'string' && text.length > 0 && text.length <= limit && /^[!-~]+$/.test(text);
}

export async function desktopClient(directory) {
  const raw = await read(directory, DESKTOP);
  if (!raw) return null;
  const { client_id, client_secret } = raw.installed ?? {};
  if (!value(client_id) || (client_secret !== undefined && !value(client_secret))) throw privateError();
  return { client_id, ...(client_secret ? { client_secret } : {}) };
}

export async function readGrant(directory) {
  const raw = await read(directory, TOKEN);
  if (!raw) return null;
  const { client_id, client_secret, refresh_token, account } = raw;
  if (!value(client_id) || (client_secret !== undefined && !value(client_secret))
    || !value(refresh_token) || typeof account !== 'string' || !/^[a-f0-9]{64}$/.test(account)) {
    throw privateError();
  }
  return { client_id, ...(client_secret ? { client_secret } : {}), refresh_token, account };
}

async function saveGrant(directory, grant, observed) {
  let path;
  let temp;
  try {
    if (observed) {
      const current = await readGrant(directory);
      if (!current || Object.keys(observed).some(key => observed[key] !== current[key])) return;
    }
    path = join(await folder(directory, Boolean(grant)), TOKEN);
    if (grant) {
      temp = `${path}.${randomUUID()}.tmp`;
      await writeFile(temp, JSON.stringify(grant), { mode: 0o600, flag: 'wx' });
      await rename(temp, path);
    } else {
      await unlink(path);
    }
  } catch (error) {
    if (grant || error.code !== 'ENOENT') throw privateError();
  } finally {
    if (temp) await unlink(temp).catch(() => {});
  }
}

export function updateGrant(directory, grant, observed) {
  const pending = (writes.get(directory) ?? Promise.resolve()).catch(() => {});
  const work = pending.then(() => saveGrant(directory, grant, observed));
  writes.set(directory, work);
  return work.finally(() => { if (writes.get(directory) === work) writes.delete(directory); });
}
