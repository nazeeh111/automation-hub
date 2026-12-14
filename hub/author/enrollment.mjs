import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { privateRead } from '../reporting/client.mjs';
import { enrolledProviders, providerIdPattern, providerRolePrefix, requireProviderFields } from './providers.mjs';
import { fail, fingerprint } from './support.mjs';

export const conventionalAuthorDirectory = () => join(homedir(), 'Library', 'Application Support', 'Automation Hub Authors');

async function privateDirectory(directory) {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) {
    fail(409, 'provider_directory_unsafe', 'Author tokens need a private owner-only folder (mode 0700).');
  }
}

const clientRevision = ({ id, enrollmentId, token }) => enrollmentId ?? fingerprint(['author-enrollment', id, token]);

async function withRegistryLock(directory, operation) {
  await privateDirectory(directory);
  const lockPath = join(directory, 'author-providers.lock');
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') fail(409, 'provider_registry_busy', 'Another provider enrollment or grant change is in progress.');
    throw error;
  }
  const temporary = join(directory, `author-providers-${randomUUID()}.tmp`);
  try {
    return await operation(temporary);
  } finally {
    await rm(temporary, { force: true });
    await lock.close();
    await rm(lockPath, { force: true });
  }
}

export async function enrollAuthor({ directory, id, tokenPath }) {
  if (typeof id !== 'string' || !providerIdPattern.test(id)) {
    fail(400, 'invalid_provider_id', 'Use a lowercase name starting with a letter, with up to 48 letters, digits or hyphens.');
  }
  const registry = join(directory, 'author-providers.json');
  if (resolve(tokenPath) === registry) throw new Error('Choose a separate provider token file.');
  await privateDirectory(dirname(tokenPath));

  return withRegistryLock(directory, async temporary => {
    let output;
    let committed = false;
    try {
      const existing = await enrolledProviders(directory);
      if (existing.has(providerRolePrefix + id)) fail(409, 'provider_already_enrolled', 'This author client is already enrolled.');
      if (existing.size >= 64) fail(409, 'provider_registry_full', 'The provider registry is full.');
      const entries = [...existing.values()].map(item => ({ ...item, workflows: [...item.workflows] }));
      const token = randomBytes(32).toString('hex');
      entries.push({ id, token, workflows: [], enrollmentId: randomUUID() });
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
    }
  });
}

async function revokeAuthor({ directory, tokenDirectory, id, expectedRevision }) {
  return withRegistryLock(directory, async temporary => {
    const providers = await enrolledProviders(directory);
    const provider = providers.get(providerRolePrefix + id);
    if (!provider || clientRevision(provider) !== expectedRevision) {
      fail(409, 'provider_enrollment_stale', 'Author enrollment changed. Refresh and confirm the current client.');
    }
    providers.delete(providerRolePrefix + id);
    const entries = [...providers.values()].map(item => ({ ...item, workflows: [...item.workflows] }));
    await writeFile(temporary, JSON.stringify(entries, null, 2), { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(directory, 'author-providers.json'));

    const file = id + '.token';
    const matches = await privateRead(tokenDirectory, file, 128).then(value => value.trim() === provider.token, () => false);
    if (!matches) return { id };
    try {
      await rm(join(tokenDirectory, file), { force: true });
      return { id };
    } catch {
      return { id, tokenFileRetained: true };
    }
  });
}

export async function authorEnrollmentRoute({ method, role, directory, body, tokenDirectory, origin }) {
  if (role !== 'ui') fail(403, 'provider_operator_only', 'Author enrollment requires the operator session.');
  let revoked;
  if (method === 'POST' || method === 'DELETE') {
    requireProviderFields(body, method === 'POST' ? ['id'] : ['id', 'expectedRevision']);
    if (typeof body.id !== 'string' || !providerIdPattern.test(body.id)) {
      fail(400, 'invalid_provider_id', 'Use a lowercase name starting with a letter, with up to 48 letters, digits or hyphens.');
    }
    if (method === 'POST') {
      await mkdir(tokenDirectory, { recursive: true, mode: 0o700 });
      await enrollAuthor({ directory, id: body.id, tokenPath: join(tokenDirectory, body.id + '.token') });
    } else {
      if (typeof body.expectedRevision !== 'string' || !/^(?:[a-f0-9-]{36}|[a-f0-9]{64})$/.test(body.expectedRevision)) {
        fail(400, 'invalid_provider_request', 'Review the current author client before revoking it.');
      }
      revoked = await revokeAuthor({ directory, tokenDirectory, id: body.id, expectedRevision: body.expectedRevision });
    }
  } else if (method !== 'GET') fail(405, 'method_not_allowed', 'Use GET, POST or DELETE for author enrollment.');

  const providers = await enrolledProviders(directory);
  const clients = await Promise.all([...providers.values()].map(async provider => {
    const { id, token, bindings } = provider;
    const file = id + '.token';
    const conventionalToken = await privateRead(tokenDirectory, file, 128).then(value => value.trim() === token, () => false);
    return { id, revision: clientRevision(provider), conventionalToken, workflowCount: Object.keys(bindings).length };
  }));
  return { clients, origin, ...(revoked && { revoked }) };
}
