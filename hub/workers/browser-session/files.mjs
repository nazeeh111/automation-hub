import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { workerFailure } from '../network.mjs';
import { contentType, fileLimit, profileId, sha256 } from './policy.mjs';

const owned = info => typeof process.getuid !== 'function' || info.uid === process.getuid();
const fileError = () => workerFailure('BROWSER_SESSION_FILE', 'The file did not match its approved type, size, digest, or private permissions.');

async function directory(path) {
  try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (!info.isDirectory() || !owned(info) || (info.mode & 0o077)) throw fileError();
  return path;
}

export async function sessionPaths(root, options) {
  const store = await directory(join(root, 'browser-sessions'));
  const account = await directory(join(store, profileId(options)));
  return {
    profile: await directory(join(account, 'profile')),
    inbox: await directory(join(account, 'inbox')),
    outbox: await directory(join(account, 'outbox')),
  };
}

export function checkFile(filename, buffer) {
  if (!buffer.length || buffer.length > fileLimit) throw fileError();
  try {
    const type = contentType(filename);
    if (type === 'application/pdf') {
      if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') throw fileError();
    } else {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      if (text.includes('\0')) throw fileError();
      if (type === 'application/json') JSON.parse(text);
    }
  } catch { throw fileError(); }
  return buffer;
}

async function readPrivate(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || !owned(info) || info.nlink !== 1 || (info.mode & 0o077) || info.size > fileLimit) {
      throw fileError();
    }
    const buffer = Buffer.allocUnsafe(fileLimit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > fileLimit) throw fileError();
    return buffer.subarray(0, length);
  } finally { await handle.close(); }
}

export async function uploadFile(paths, operation) {
  try {
    const { filename: name } = operation;
    const buffer = checkFile(name, await readPrivate(join(paths.inbox, name)));
    if (sha256(buffer) !== operation.sha256) throw fileError();
    return { name, mimeType: contentType(name), buffer };
  } catch { throw fileError(); }
}

export async function retainDownload(paths, operation, operationKey, buffer) {
  checkFile(operation.filename, buffer);
  const digest = sha256(buffer);
  if (operation.sha256 !== undefined && operation.sha256 !== digest) throw fileError();
  const saved = `${operationKey}${extname(operation.filename)}`;
  const path = join(paths.outbox, saved);
  const temporary = join(paths.outbox, `.${randomUUID()}`);
  try {
    await writeFile(temporary, buffer, { mode: 0o600, flag: 'wx' });
    try { await link(temporary, path); }
    catch (error) {
      if (error.code !== 'EEXIST' || sha256(await readPrivate(path)) !== digest) throw fileError();
    }
  } finally { await rm(temporary, { force: true }); }
  return { filename: operation.filename, saved, mediaType: contentType(operation.filename), size: buffer.length, sha256: digest };
}
