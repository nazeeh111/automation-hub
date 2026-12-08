import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export function fail(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const fields = Object.keys(value).filter(key => value[key] !== undefined).sort();
    return `{${fields.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function fingerprint(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function workflowBody(workflow) {
  return {
    name: workflow.name, nodes: workflow.nodes, connections: workflow.connections,
    settings: workflow.settings ?? {},
  };
}

export function nativeRevision(workflow) {
  return fingerprint({
    id: workflow.id, versionId: workflow.versionId, activeVersionId: workflow.activeVersionId,
    active: workflow.active, isArchived: workflow.isArchived, workflow: workflowBody(workflow),
    pinData: workflow.pinData ?? {}, tags: (workflow.tags ?? []).map(tag => tag.id).sort(),
    description: workflow.description, parentFolderId: workflow.parentFolderId,
    nodeGroups: workflow.nodeGroups ?? [], versionCounter: workflow.versionCounter,
  });
}

export async function run(binary, args, options) {
  const { stdout } = await execute(binary, args, {
    timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 2_000_000, ...options,
  });
  return stdout;
}
