import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir } from 'node:fs/promises';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { join, resolve } from 'node:path';

export const chunkBytes = 1024 * 1024;
export const maxBytes = 32 * chunkBytes;
const maxWrites = 64;
const maxMarkers = 256;
const version = '1.0.0';
const id = /^[a-zA-Z0-9_-]{1,80}$/;
const sha256 = /^[a-f0-9]{64}$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export class TransferHold extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TransferHold';
    this.code = code;
  }
}

function hold(code, message) {
  throw new TransferHold(code, message);
}

async function readSource(path, length, hash) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== length) hold('SOURCE_MISMATCH', 'Staged source size or type differs');
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await file.read(bytes, offset, length - offset, offset);
      if (!bytesRead) hold('SOURCE_MISMATCH', 'Staged source ended early');
      offset += bytesRead;
    }
    if ((await file.stat()).size !== length || digest(bytes) !== hash) {
      hold('SOURCE_MISMATCH', 'Staged source fingerprint differs');
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function syncDirectory(path) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function privateDirectory(path) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid()) {
    hold('JOURNAL_UNSAFE', 'Checkpoint directory must be owned by this user and have mode 0700');
  }
}

async function journalBounds(path, length) {
  let confirmed = 0;
  let offered = 0;
  let count = 0;
  const directory = await opendir(path);
  for await (const entry of directory) {
    if (++count > maxMarkers) hold('JOURNAL_LIMIT', 'Checkpoint count exceeds the transfer budget');
    const marker = /^(confirmed|offered)-(0|[1-9][0-9]{0,7})$/.exec(entry.name);
    if (!entry.isFile() || !marker || Number(marker[2]) > length) {
      hold('JOURNAL_UNSAFE', 'Checkpoint contains an invalid marker');
    }
    if (marker[1] === 'confirmed') confirmed = Math.max(confirmed, Number(marker[2]));
    else offered = Math.max(offered, Number(marker[2]));
  }
  return { confirmed, offered, count };
}

async function record(path, kind, offset) {
  // Each marker is an immutable fact; concurrent calls cannot replace a higher checkpoint with a lower one.
  const file = await open(join(path, `${kind}-${offset}`), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(path);
}

function headerNumber(headers, name) {
  const value = headers[name];
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,7})$/.test(value) ? Number(value) : NaN;
}

function exchange(url, method, headers, body, { deadline, signal, guard, lookup }) {
  signal?.throwIfAborted();
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) hold('TIME_LIMIT', 'Transfer time budget reached; reconcile before resuming');
  guard?.();
  const timeout = AbortSignal.timeout(Math.min(5000, remaining));
  return new Promise((done, fail) => {
    const request = url.protocol === 'https:' ? https : http;
    const req = request(url, {
      method, headers, agent: false, maxHeaderSize: 8192,
      ...(lookup && { lookup, family: 4 }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }, response => {
      // The contract uses headers only. Do not buffer or follow a response body or Location.
      done({ status: response.statusCode, headers: response.headers });
      response.destroy();
    });
    req.once('error', () => fail(new TransferHold(
      method === 'PATCH' ? 'OUTCOME_UNKNOWN' : 'DESTINATION_UNAVAILABLE',
      method === 'PATCH' ? 'Chunk outcome is unknown; reconcile before resuming' : 'Destination read failed',
    )));
    req.end(body);
  });
}

/**
 * Resume one pre-provisioned upload under the profile in README.md.
 * A thrown TransferHold stops all writes for this invocation. Passing the same
 * approval and checkpoint path again always begins with destination reconciliation.
 */
export const resumeUpload = options => transfer(options, true);
export const inspectUpload = options => transfer(options, false);

async function transfer({
  filePath, checkpointDir, origin, operationId, accountId, objectId, receiptId, length, hash, bearer,
  allowInsecureLoopback = false, signal, guard, lookup,
}, writable) {
  const deadline = performance.now() + 60_000;
  let destination;
  try {
    destination = new URL(origin);
  } catch {
    hold('INVALID_APPROVAL', 'An exact destination origin is required');
  }
  const loopback = allowInsecureLoopback && destination.hostname === '127.0.0.1';
  if (typeof origin !== 'string' || origin !== destination.origin ||
      (destination.protocol !== 'https:' && !(destination.protocol === 'http:' && loopback)) ||
      ![operationId, accountId, objectId, receiptId].every(value => typeof value === 'string' && id.test(value)) ||
      !Number.isSafeInteger(length) || length < 1 || length > maxBytes ||
      typeof hash !== 'string' || !sha256.test(hash) ||
      typeof bearer !== 'string' || !/^[A-Za-z0-9._~+/-]{1,2048}=*$/.test(bearer) || bearer.length > 2048) {
    hold('INVALID_APPROVAL', 'Invalid origin, binding, source fingerprint, or credential');
  }

  signal?.throwIfAborted();
  const source = await readSource(filePath, length, hash);
  const requestOptions = { deadline, signal, guard, lookup };
  const root = resolve(checkpointDir);
  await privateDirectory(root);
  const checkpoint = join(root, digest(JSON.stringify([origin, operationId, accountId, objectId, receiptId, length, hash])));
  try {
    await mkdir(checkpoint, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await privateDirectory(checkpoint);
  await syncDirectory(root);

  const upload = new URL(`/uploads/${operationId}`, destination);
  const receipt = new URL(`${upload.pathname}/receipt`, destination);
  const binding = { 'upload-operation': operationId, 'upload-account': accountId, 'upload-object': objectId };
  const headers = { authorization: `Bearer ${bearer}`, 'tus-resumable': version, ...binding };
  const matchesBinding = values => Object.entries(binding).every(([name, value]) => values[name] === value);

  for (let write = 0; write <= maxWrites; write++) {
    const state = await exchange(upload, 'HEAD', headers, undefined, requestOptions);
    if (state.status !== 200 && state.status !== 204) hold('STATUS_REJECTED', 'Upload status was not available');
    if (!matchesBinding(state.headers) || state.headers['tus-resumable'] !== version ||
        headerNumber(state.headers, 'upload-length') !== length ||
        !state.headers['cache-control']?.split(',').some(value => value.trim().toLowerCase() === 'no-store')) {
      hold('BINDING_MISMATCH', 'Upload status does not match the approved session');
    }
    const offset = headerNumber(state.headers, 'upload-offset');
    const { confirmed, offered, count } = await journalBounds(checkpoint, length);
    if (!Number.isSafeInteger(offset) || offset < confirmed || offset > offered ||
        state.headers['upload-prefix-sha256'] !== digest(source.subarray(0, offset))) {
      hold('OFFSET_MISMATCH', 'Destination offset or committed bytes disagree with the checkpoint');
    }
    if (offset > confirmed) {
      if (count >= maxMarkers) hold('JOURNAL_LIMIT', 'Checkpoint count exceeds the transfer budget');
      await record(checkpoint, 'confirmed', offset);
    }
    if (offset === length) {
      const result = await exchange(receipt, 'GET', headers, undefined, requestOptions);
      if (result.status !== 204 || !matchesBinding(result.headers) ||
          result.headers['upload-receipt'] !== receiptId ||
          headerNumber(result.headers, 'upload-length') !== length || result.headers['upload-sha256'] !== hash ||
          !result.headers['cache-control']?.split(',').some(value => value.trim().toLowerCase() === 'no-store')) {
        hold('RECEIPT_MISMATCH', 'Destination receipt does not verify the approved completed object');
      }
      return { status: 'verified', operationId, accountId, objectId, receiptId, length, hash };
    }
    if (!writable) return { status: 'incomplete' };
    if (write === maxWrites || count > maxMarkers - 3) hold('WRITE_LIMIT', 'Transfer write budget reached');
    const end = Math.min(offset + chunkBytes, length);
    if (end > offered) await record(checkpoint, 'offered', end);
    const result = await exchange(upload, 'PATCH', {
      ...headers,
      'upload-offset': String(offset),
      'content-type': 'application/offset+octet-stream',
      'content-length': end - offset,
    }, source.subarray(offset, end), requestOptions);
    if (result.status !== 204 || result.headers['tus-resumable'] !== version ||
        headerNumber(result.headers, 'upload-offset') !== end) {
      hold('CHUNK_UNCONFIRMED', 'Chunk acknowledgement cannot be verified; reconcile before resuming');
    }
    await record(checkpoint, 'confirmed', end);
  }
}
