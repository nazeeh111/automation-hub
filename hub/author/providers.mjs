import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fail, fingerprint } from './support.mjs';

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
    for (const { id, token, workflows, bindings = {}, grantsRevision = null, enrollmentId = null } of entries) {
      const role = providerRolePrefix + id;
      if (typeof id !== 'string' || !providerIdPattern.test(id) || providers.has(role) ||
          typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) ||
          !Array.isArray(workflows) || workflows.length > 100 ||
          workflows.some(value => typeof value !== 'string' || !workflowIdPattern.test(value)) ||
          (enrollmentId !== null && (typeof enrollmentId !== 'string' || !/^[a-f0-9-]{36}$/.test(enrollmentId))) ||
          (grantsRevision !== null && (typeof grantsRevision !== 'string' || !/^[a-f0-9-]{36}$/.test(grantsRevision))) ||
          !bindings || typeof bindings !== 'object' || Array.isArray(bindings) ||
          Object.entries(bindings).some(([workflow, binding]) => !workflows.includes(workflow) ||
            !binding || typeof binding.instance !== 'string' || !/^[a-f0-9]{64}$/.test(binding.instance) ||
            (binding.control !== undefined && (
              typeof binding.control?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(binding.control.id) ||
              typeof binding.control?.definition !== 'string' || !/^[a-f0-9]{64}$/.test(binding.control.definition))) ||
            typeof binding.versionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(binding.versionId))) {
        throw new Error('Invalid author provider enrollment.');
      }
      providers.set(role, { id, token, workflows: new Set(workflows), bindings, grantsRevision, enrollmentId });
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

export function workflowGrants(providers, workflowId, instance, versionId) {
  const entries = [...providers.values()];
  return {
    revision: fingerprint({ workflowId, instance, versionId, grants: entries.map(provider => [
      provider.id, provider.enrollmentId, provider.grantsRevision, provider.workflows.has(workflowId), Object.hasOwn(provider.bindings, workflowId) ? provider.bindings[workflowId] : null,
    ]) }),
    providers: entries.map(provider => {
      const granted = provider.workflows.has(workflowId);
      const binding = Object.hasOwn(provider.bindings, workflowId) ? provider.bindings[workflowId] : null;
      const current = granted && binding?.instance === instance && binding.versionId === versionId;
      return { id: provider.id, granted, current, ...(current && binding.control && { controls: true }) };
    }),
  };
}

export async function updateWorkflowGrant(directory, { workflowId, providerId, granted, expectedRevision, controls = false, attest }) {
  const lockPath = join(directory, 'author-providers.lock');
  const draft = join(directory, `author-providers-${randomUUID()}.tmp`);
  let lock;
  try {
    lock = await open(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') fail(409, 'provider_grants_busy', 'Another provider enrollment or grant change is in progress.');
    throw error;
  }
  try {
    const providers = await enrolledProviders(directory);
    const { instance, versionId, definition } = await attest();
    const current = workflowGrants(providers, workflowId, instance, versionId);
    if (current.revision !== expectedRevision) {
      fail(409, 'provider_grants_stale', 'Provider access changed. Refresh and review the current workflow.');
    }
    const provider = providers.get(providerRolePrefix + providerId);
    if (!provider) fail(404, 'provider_not_enrolled', 'This author provider is not enrolled.');
    if (granted) {
      if (provider.workflows.size >= 100 && !provider.workflows.has(workflowId)) {
        fail(409, 'provider_grants_full', 'This provider has reached its workflow grant limit.');
      }
      const binding = { instance, versionId };
      if (controls) {
        const prior = current.providers.find(item => item.id === providerId);
        if (!prior?.current || prior.controls || !definition) {
          fail(409, 'provider_controls_not_ready', 'Grant the current published version before allowing live controls.');
        }
        binding.control = { id: randomUUID(), definition };
      }
      provider.workflows.add(workflowId);
      Object.defineProperty(provider.bindings, workflowId, { value: binding, enumerable: true,
        configurable: true, writable: true });
    } else {
      provider.workflows.delete(workflowId);
      delete provider.bindings[workflowId];
    }
    provider.grantsRevision = randomUUID();
    const entries = [...providers.values()].map(item => ({ ...item, workflows: [...item.workflows] }));
    const content = JSON.stringify(entries, null, 2);
    if (Buffer.byteLength(content) > 65_536) fail(409, 'provider_grants_full', 'The provider registry is full.');
    await writeFile(draft, content, { flag: 'wx', mode: 0o600 });
    await rename(draft, join(directory, 'author-providers.json'));
    return workflowGrants(providers, workflowId, instance, versionId);
  } finally {
    await rm(draft, { force: true });
    await lock.close();
    await rm(lockPath, { force: true });
  }
}
