import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {join} from 'node:path';

export const unavailable = message => Object.assign(new Error(message), {retryable:true});

export async function privateRead(directory, name, maxBytes) {
  let file;
  try {
    file = await open(join(directory,name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await file.stat();
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600 || st.size > maxBytes)
      throw new Error(`Unsafe permissions on ${name}.`);
    return await file.readFile('utf8');
  } catch (error) {
    if (name === 'endpoint.json' && error.code === 'ENOENT') throw unavailable('The local Hub endpoint is unavailable.');
    throw error;
  } finally { await file?.close(); }
}

export async function requestJson(url, options, label, maxBytes) {
  let response;
  try {
    const timeout = AbortSignal.timeout(5000);
    const signal = options.signal ? AbortSignal.any([options.signal,timeout]) : timeout;
    response = await fetch(url, {...options, redirect:'manual', signal});
  } catch { throw unavailable(`${label} is temporarily unreachable.`); }
  if (!response.ok) {
    await response.body?.cancel();
    const message = `${label} returned HTTP ${response.status}.`;
    if (response.status === 429 || response.status >= 500) throw unavailable(message);
    throw Object.assign(new Error(message), {status:response.status});
  }
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > maxBytes) break;
      chunks.push(chunk);
    }
  } catch { throw unavailable(`${label} response was interrupted.`); }
  if (size > maxBytes) throw new Error(`${label} returned an oversized response.`);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error(`${label} returned invalid JSON.`); }
}

export async function readReport(directory, path) {
  const {origin} = JSON.parse(await privateRead(directory,'endpoint.json',256));
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
    throw new Error('Expected the local Hub endpoint.');
  const token = (await privateRead(directory,'reporter.token',128)).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid reporter credential.');
  const challenge = randomBytes(32).toString('hex');
  const label = 'Local reporting feed';
  const identity = await requestJson(`${origin}/api/identity?role=reporter&challenge=${challenge}`, {}, label, 256);
  const expected = createHmac('sha256',token).update(`hub-v1:${origin}:${challenge}`).digest();
  if (typeof identity?.proof !== 'string' || !/^[a-f0-9]{64}$/.test(identity.proof) ||
      !timingSafeEqual(expected,Buffer.from(identity.proof,'hex'))) throw new Error('Local service identity did not match.');
  try {
    return await requestJson(origin+path, {headers:{Authorization:`Bearer ${token}`}}, label, 1024*1024);
  } catch (error) {
    if (error.status === 409) throw new Error('The reporting checkpoint does not match this feed. Reconcile the Hub workspace before resuming.');
    throw error;
  }
}
