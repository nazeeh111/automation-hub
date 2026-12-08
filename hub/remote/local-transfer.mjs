import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { workerWorkflow } from '../workers/n8n-workflow.mjs';

const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value);
const loopback = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/;
const hex = /^[a-f0-9]{64}$/;
const prefix = '/api/workers';

async function privateFile(path, maxBytes) {
  if (!path || !isAbsolute(path)) throw new Error('Use an absolute path to a private file.');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) || st.size > maxBytes) {
      throw new Error('Transfer files must be owner-private regular files within their size limits.');
    }
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

async function session(origin, role, tokenFile) {
  if (typeof origin !== 'string' || !loopback.test(origin) || Number(new URL(origin).port) < 1) {
    throw new Error('Use the exact loopback Hub origin or the SSH-forwarded operator port.');
  }
  const token = (await privateFile(tokenFile, 128)).trim();
  if (!hex.test(token)) throw new Error('Invalid Hub token.');
  const challenge = randomBytes(32).toString('hex');
  const identity = await fetch(`${origin}/api/identity?role=${role}&challenge=${challenge}`, {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  const proof = identity.ok && (await identity.json()).proof;
  const expected = createHmac('sha256', token).update(`hub-v1:${origin}:${challenge}`).digest();
  if (!hex.test(proof || '') || !timingSafeEqual(expected, Buffer.from(proof, 'hex'))) {
    throw new Error('The Hub identity did not match the selected token.');
  }
  return async (path, body) => {
    const response = await fetch(`${origin}${prefix}${path}`, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(`Hub ${response.status}: ${result.error ?? 'The action did not finish.'}`);
    return result;
  };
}

export async function localTransfer({ mode, runId, itemId, revision, inputFile, env = process.env }) {
  if (!['prepare', 'record'].includes(mode) || !validId(runId) || !validId(itemId)
      || (mode === 'prepare' && (!Number.isSafeInteger(revision) || revision < 0 || !inputFile))) {
    throw new Error('Use prepare RUN_ID ITEM_ID REVISION INPUT_FILE or record RUN_ID ITEM_ID.');
  }
  const directory = env.HUB_DATA_DIR || join(homedir(), 'Library', 'Application Support', 'Automation Hub Next');
  const { origin } = JSON.parse(await privateFile(join(directory, 'endpoint.json'), 256));
  const localEngineOrigin = env.HUB_LOCAL_N8N_WORKER_ORIGIN || origin;
  const dockerOrigin = typeof origin === 'string' && origin.replace('127.0.0.1', 'host.docker.internal');
  if (localEngineOrigin !== origin && localEngineOrigin !== dockerOrigin) {
    throw new Error('The local n8n worker origin must use this local Hub port.');
  }
  const [remote, local] = await Promise.all([
    session(env.HUB_REMOTE_OPERATOR_ORIGIN, 'ui', env.HUB_REMOTE_OPERATOR_TOKEN_FILE),
    session(origin, 'ui', join(directory, 'ui.token')),
  ]);
  const { id: localHubId } = await local('/local-identity');
  const path = `/runs/${runId}/items/${itemId}`;
  if (mode === 'prepare') {
    const source = await privateFile(inputFile, 4096);
    let input;
    try { input = JSON.parse(source); } catch { throw new Error('Use a JSON worker input object.'); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Use a JSON worker input object.');
    const runtime = await session(origin, 'runtime', join(directory, 'runtime.token'));
    const { transfer, item } = await remote(`${path}/local-transfer`, { revision, localHubId });
    if (item.status !== 'queued') throw new Error('The remote item is no longer queued. Review its exact record.');
    await runtime('/runs', { runId: transfer.runId, items: [{ id: itemId, worker: transfer.worker, input }] });
    const workflow = workerWorkflow({
      origin: localEngineOrigin, id: transfer.runId.slice(-12), resumeRunId: transfer.runId, resumeItemIds: [itemId],
      linkNative: false, retryLimit: 1,
    });
    return { ...workflow, name: 'Continue one held local worker item' };
  }
  const { transfer, item } = await remote(`${path}/local-transfer`);
  if (transfer.localHubId !== localHubId) throw new Error('This hold is assigned to a different local Hub.');
  const { item: localItem } = await local(`/runs/${transfer.runId}/items/${itemId}`);
  if (localItem.status !== 'completed' || localItem.worker !== transfer.worker) {
    throw new Error('The exact local item has no completed result. Review it before retrying.');
  }
  return remote(`${path}/local-result`, {
    revision: item.revision, localHubId, localRunId: transfer.runId,
    localRevision: localItem.revision, localAttempt: localItem.attempt,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [mode, runId, itemId, rawRevision, inputFile, ...extras] = process.argv.slice(2);
    if (extras.length || (mode === 'record' && rawRevision !== undefined)
        || (mode === 'prepare' && !/^(0|[1-9]\d*)$/.test(rawRevision ?? ''))) {
      throw new Error('Use prepare RUN_ID ITEM_ID REVISION INPUT_FILE or record RUN_ID ITEM_ID.');
    }
    console.log(JSON.stringify(await localTransfer({ mode, runId, itemId, revision: Number(rawRevision), inputFile }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
