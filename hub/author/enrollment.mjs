import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { privateRead } from '../reporting/client.mjs';
import { enrolledProviders, providerIdPattern, providerRolePrefix, requireProviderFields } from './providers.mjs';
import { fail } from './support.mjs';

export const conventionalAuthorDirectory = () => join(homedir(), 'Library', 'Application Support', 'Automation Hub Authors');

async function privateDirectory(directory) {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) {
    fail(409, 'provider_directory_unsafe', 'Author tokens need a private owner-only folder (mode 0700).');
  }
}

export async function enrollAuthor({ directory, id, tokenPath }) {
  if (typeof id !== 'string' || !providerIdPattern.test(id)) {
    fail(400, 'invalid_provider_id', 'Use a lowercase name starting with a letter, with up to 48 letters, digits or hyphens.');
  }
  const registry = join(directory, 'author-providers.json');
  if (resolve(tokenPath) === registry) throw new Error('Choose a separate provider token file.');
  await privateDirectory(directory);
  await privateDirectory(dirname(tokenPath));

  const lockPath = join(directory, 'author-providers.lock');
  const temporary = join(directory, `author-providers-${randomUUID()}.tmp`);
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') fail(409, 'provider_registry_busy', 'Another provider enrollment or grant change is in progress.');
    throw error;
  }

  let output;
  let committed = false;
  try {
    const existing = await enrolledProviders(directory);
    if (existing.has(providerRolePrefix + id)) fail(409, 'provider_already_enrolled', 'This author client is already enrolled.');
    if (existing.size >= 64) fail(409, 'provider_registry_full', 'The provider registry is full.');
    const entries = [...existing.values()].map(item => ({ ...item, workflows: [...item.workflows] }));
    const token = randomBytes(32).toString('hex');
    entries.push({ id, token, workflows: [] });
    const serialized = JSON.stringify(entries, null, 2);
    if (Buffer.byteLength(serialized) > 65_536) fail(409, 'provider_registry_full', 'The provider registry is full.');
    await writeFile(temporary, serialized, { flag: 'wx', mode: 0o600 });
    try { output = await open(tokenPath, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') fail(409, 'provider_token_exists', 'The author token file already exists. It was preserved.');
      throw error;
    }
    await output.writeFile(token + '\n');
    await output.close();
    await rename(temporary, registry);
    committed = true;
  } finally {
    await output?.close();
    if (output && !committed) await rm(tokenPath, { force: true });
    await rm(temporary, { force: true });
    await lock.close();
    await rm(lockPath, { force: true });
  }
}

export async function authorEnrollmentRoute({ method, role, directory, body, tokenDirectory, origin }) {
  if (role !== 'ui') fail(403, 'provider_operator_only', 'Author enrollment requires the operator session.');
  if (method === 'POST') {
    requireProviderFields(body, ['id']);
    if (typeof body.id !== 'string' || !providerIdPattern.test(body.id)) {
      fail(400, 'invalid_provider_id', 'Use a lowercase name starting with a letter, with up to 48 letters, digits or hyphens.');
    }
    await mkdir(tokenDirectory, { recursive: true, mode: 0o700 });
    await enrollAuthor({ directory, id: body.id, tokenPath: join(tokenDirectory, body.id + '.token') });
  } else if (method !== 'GET') fail(405, 'method_not_allowed', 'Use GET or POST for author enrollment.');

  const providers = await enrolledProviders(directory);
  const clients = await Promise.all([...providers.values()].map(async ({ id, token, bindings }) => {
    const file = id + '.token';
    const conventionalToken = await privateRead(tokenDirectory, file, 128).then(value => value.trim() === token, () => false);
    return { id, conventionalToken, workflowCount: Object.keys(bindings).length };
  }));
  return { clients, origin };
}
