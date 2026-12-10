import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { fail } from './support.mjs';

export const providerIdPattern = /^[a-z][a-z0-9-]{0,47}$/;
export const workflowIdPattern = /^[A-Za-z0-9_-]{1,36}$/;
export const providerRolePrefix = 'provider:';

export async function enrolledProviders(directory) {
  const path = join(directory, 'author-providers.json');
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600 || stat.size > 65_536) {
      throw new Error('Unsafe author provider enrollment file.');
    }
    const entries = JSON.parse(await file.readFile('utf8'));
    if (!Array.isArray(entries) || entries.length > 64) throw new Error('Invalid author provider enrollments.');
    const providers = new Map();
    for (const { id, token, workflows } of entries) {
      const role = providerRolePrefix + id;
      if (typeof id !== 'string' || !providerIdPattern.test(id) || providers.has(role) ||
          typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) ||
          !Array.isArray(workflows) || workflows.length > 100 ||
          workflows.some(value => typeof value !== 'string' || !workflowIdPattern.test(value))) {
        throw new Error('Invalid author provider enrollment.');
      }
      providers.set(role, { id, token, workflows: new Set(workflows) });
    }
    return providers;
  } finally {
    await file.close();
  }
}

export function requireProviderFields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) {
    fail(400, 'invalid_provider_request', 'Use only fields accepted by this provider action.');
  }
}

export function providerDetail(detail) {
  // Before-values, links, and binding reviews belong to the operator UI.
  const { diff, credentialReadiness, sourceEditorUrl, ...result } = detail;
  return result;
}
