import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { inspectUpload, maxBytes, resumeUpload, TransferHold } from './resumable.mjs';
import { lookupPublic } from '../workers/network.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const itemId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const hash = /^[a-f0-9]{64}$/;
const bearer = /^[A-Za-z0-9._~+/-]{1,2048}=*$/;
const approvalFields = ['version', 'runId', 'itemId', 'origin', 'accountId', 'objectId', 'receiptId', 'length', 'hash'];
const effectPrefix = 'transfer:';
export const isTransfer = item => item.effect_key?.startsWith(effectPrefix);
export const transferOperationId = (ledgerId, runId, itemId) =>
  digest(JSON.stringify(['hub-transfer-v1', ledgerId, runId, itemId]));
export const transferEffectKey = (ledgerId, runId, itemId) => effectPrefix + transferOperationId(ledgerId, runId, itemId);

function privateDirectory(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o777n) !== 0o700n) {
    throw new Error('Transfer requires an owner-only directory');
  }
  return [stat.dev, stat.ino].map(String);
}

export function transferPolicy(directory, workerId, hosts, { readPrivate, endpoint }) {
  const base = join(realpathSync(directory), 'transfer-approvals');
  const folder = join(base, workerId);
  const checkpointDir = join(folder, 'checkpoints');
  privateDirectory(base);
  privateDirectory(folder);
  const checkpointState = privateDirectory(checkpointDir);
  const approval = JSON.parse(readPrivate(join(folder, 'approval.json'), 8192));
  if (!approval || Object.keys(approval).length !== approvalFields.length ||
      !approvalFields.every(field => Object.hasOwn(approval, field)) ||
      approval.version !== 1 || ![approval.runId, approval.itemId, approval.accountId, approval.objectId, approval.receiptId]
        .every(value => typeof value === 'string' && itemId.test(value)) ||
      !Number.isSafeInteger(approval.length) || approval.length < 1 || approval.length > maxBytes ||
      typeof approval.hash !== 'string' || !hash.test(approval.hash)) {
    throw new Error('Invalid transfer approval');
  }
  const origin = new URL(approval.origin);
  const loopback = process.env.HUB_WORKER_TRANSFER_LOOPBACK_FIXTURE === '1' && origin.protocol === 'http:'
    && origin.hostname === '127.0.0.1' && Boolean(origin.port);
  if (origin.origin !== approval.origin || !loopback && endpoint(origin.href, hosts) !== origin.href) {
    throw new Error('Invalid transfer origin');
  }
  const filePath = join(folder, 'artifact.bin');
  const file = lstatSync(filePath, { bigint: true });
  if (!file.isFile() || file.nlink !== 1n || file.uid !== BigInt(process.getuid()) ||
      (file.mode & 0o077n) !== 0n || file.size !== BigInt(approval.length)) {
    throw new Error('Transfer artifact must be an exact owner-only file');
  }
  const credentialPath = join(folder, 'destination.token');
  const token = readPrivate(credentialPath, 2049).trim();
  if (token.length > 2048 || !bearer.test(token)) throw new Error('Invalid transfer credential');
  return {
    ...Object.fromEntries(approvalFields.map(field => [field, approval[field]])),
    filePath, fileState: [file.dev, file.ino, file.mtimeNs, file.ctimeNs].map(String),
    checkpointDir, checkpointState, credentialPath, credentialHash: digest(token), loopback,
  };
}

export async function runTransfer(item, worker, { signal, guard, readPrivate, writable }) {
  try {
    guard();
    const { credentialPath, credentialHash, loopback, ...approval } = worker.options;
    const token = readPrivate(credentialPath, 2049).trim();
    if (credentialHash !== digest(token)) throw new TransferHold('POLICY_CHANGED', 'The transfer credential changed.');
    const execute = writable ? resumeUpload : inspectUpload;
    const result = await execute({
      ...approval, operationId: item.effect_key.slice(effectPrefix.length), bearer: token,
      signal, guard, allowInsecureLoopback: loopback, lookup: loopback ? undefined : lookupPublic,
    });
    guard();
    return result.status === 'verified' ? { status: 'verified', bytes: result.length } : result;
  } catch (error) {
    if (error instanceof TransferHold) error.code = `TRANSFER_${error.code}`;
    throw error;
  }
}
