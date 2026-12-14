import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { privateRead, requestJson } from './reporting/client.mjs';
import { conventionalAuthorDirectory } from './author/enrollment.mjs';
import { providerIdPattern, providerRolePrefix } from './author/providers.mjs';

const usage = `Usage: node hub/author-client.mjs <provider> <command> [id]
  catalog | describe <node-type> [definition-part]
  list [next-cursor] | grants | workflow <native-id> | inspect <request-id>
  controls <native-id> [execution-id] | control <native-id>
  create | draft <request-id> | test <request-id> | monitor <request-id> | repair <request-id>
Mutation commands read one JSON object from stdin.
HUB_AUTHOR_TOKEN_FILE overrides the default private credential file in
~/Library/Application Support/Automation Hub Authors/<provider>.token.
Set HUB_AUTHOR_ORIGIN to the loopback Hub origin or use HUB_DATA_DIR for endpoint discovery.`;

const commands = {
  catalog: { path: '?view=catalog' },
  describe: { path: '?view=catalog' },
  list: { path: '?view=library' },
  grants: { path: '?view=grants' },
  workflow: { path: '/workflows/', id: true },
  controls: { path: '/controls/', id: true },
  control: { path: '/controls/', id: true, write: true },
  inspect: { path: '/', id: true },
  create: { path: '', write: true },
  draft: { path: '/', id: true, action: 'draft', write: true },
  test: { path: '/', id: true, action: 'test', write: true },
  monitor: { path: '/', id: true, action: 'monitor', write: true },
  repair: { path: '/', id: true, action: 'repair', write: true },
};

async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new Error('Provider input exceeds 4 MiB.');
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
    throw new Error('Provide a JSON object on stdin.');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Provide a JSON object on stdin.');
  return JSON.stringify(input);
}

async function main([id, command, target, ...extra]) {
  if (id === '--help' || !id) return console.log(usage);
  const operation = Object.hasOwn(commands, command) && commands[command];
  if (!providerIdPattern.test(id) || !operation) throw new Error(usage);
  const describe = command === 'describe';
  const paging = command === 'list' && target !== undefined;
  const lookup = command === 'controls' && extra.length === 1 && /^[A-Za-z0-9_-]{1,128}$/.test(extra[0]);
  if (paging) {
    if (extra.length || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,1023}$/.test(target)) throw new Error(usage);
  } else if (describe) {
    if (!/^n8n-nodes-base\.[a-zA-Z0-9]+$/.test(target ?? '') || extra.length > 1) throw new Error(usage);
  } else {
    const validTarget = operation.id ? /^[A-Za-z0-9_-]{1,36}$/.test(target ?? '') : target === undefined;
    if (!validTarget || (extra.length && !lookup)) throw new Error(usage);
  }
  const tokenPath = resolve(process.env.HUB_AUTHOR_TOKEN_FILE ||
    join(conventionalAuthorDirectory(), id + '.token'));
  const token = (await privateRead(dirname(tokenPath), basename(tokenPath), 128)).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid author provider credential.');
  const directory = process.env.HUB_DATA_DIR || join(homedir(), 'Library', 'Application Support', 'Automation Hub Next');
  const origin = process.env.HUB_AUTHOR_ORIGIN ?? JSON.parse(await privateRead(directory, 'endpoint.json', 256)).origin;
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin)) {
    throw new Error('Expected the Hub loopback origin.');
  }
  const body = operation.write ? await readInput() : undefined;
  const challenge = randomBytes(32).toString('hex');
  const identityQuery = new URLSearchParams({ role: providerRolePrefix + id, challenge });
  const identity = await requestJson(`${origin}/api/identity?${identityQuery}`, {}, 'Local author provider', 256);
  const expected = createHmac('sha256', token).update(`hub-v1:${origin}:${challenge}`).digest();
  if (typeof identity?.proof !== 'string' || !/^[a-f0-9]{64}$/.test(identity.proof) ||
      !timingSafeEqual(expected, Buffer.from(identity.proof, 'hex'))) {
    throw new Error('Local service identity did not match the enrolled provider.');
  }
  const detail = paging ? '&' + new URLSearchParams({ cursor: target }) :
    describe ? '&' + new URLSearchParams({ type: target, ...(extra.length ? { part: extra[0] } : {}) }) : target ?? '';
  const path = '/api/author' + operation.path + detail + (operation.action ? '/' + operation.action : '') +
    (lookup ? '?' + new URLSearchParams({ executionId: extra[0] }) : '');
  const response = await fetch(origin + path, {
    method: operation.write ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(900_000),
    headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) }, body,
  });
  const result = await response.json();
  if (!response.ok) {
    console.error(JSON.stringify({ status: response.status, ...result }));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(result, null, 2));
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
