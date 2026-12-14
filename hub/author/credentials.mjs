import { fail, fingerprint, nativeDefinitionRevision } from './support.mjs';

const http = 'n8n-nodes-base.httpRequest';
const stubs = new Set(['gmail', 'slack', 'notion', 'googleSheets', 'postgres'].map(type => `n8n-nodes-base.${type}`));
const supportedAuth = new Set(['httpHeaderAuth', 'httpBasicAuth', 'httpQueryAuth']);
const supportedVersions = new Set([3, 4, 4.1, 4.2, 4.3, 4.4, 4.5]);

export function withoutCredentials(node) {
  const { credentials, ...rest } = node;
  return rest;
}

function usesCredential(node) {
  const parameters = node.parameters ?? {};
  return Object.keys(node.credentials ?? {}).length > 0 || stubs.has(node.type) ||
    (parameters.authentication != null && parameters.authentication !== 'none') ||
    (node.type === http && ((parameters.provideSslCertificates != null && parameters.provideSslCertificates !== false) ||
      hasInlineHttpAuth(parameters))) ||
    /\$(?:credentials|secrets|env)\b/.test(JSON.stringify(parameters));
}

function hasInlineHttpAuth(parameters) {
  const { url, sendHeaders, headerParameters, jsonHeaders, sendQuery, queryParameters, jsonQuery } = parameters;
  const credentialHeader = /\b(?:authorization|proxy-authorization|cookie|(?:x-)?api[-_]?key|x-auth-token)\b/i;
  const credentialQuery = /\b(?:api[-_]?key|access_token|auth_token)\b/i;
  return (sendHeaders && credentialHeader.test(JSON.stringify([headerParameters, jsonHeaders]))) ||
    (sendQuery && credentialQuery.test(JSON.stringify([queryParameters, jsonQuery]))) ||
    (typeof url === 'string' && (/https?:\/\/[^/\s'"{}]+@/i.test(url) ||
      /[?&](?:api[-_]?key|access_token|auth_token)=/i.test(url)));
}

function bindingType(node) {
  const { authentication, genericAuthType, provideSslCertificates } = node.parameters ?? {};
  return node.type === http && supportedVersions.has(node.typeVersion) &&
    authentication === 'genericCredentialType' && supportedAuth.has(genericAuthType) &&
    (provideSslCertificates == null || provideSslCertificates === false) &&
    !hasInlineHttpAuth(node.parameters) &&
    !/\$(?:credentials|secrets|env)\b/.test(JSON.stringify(node.parameters))
    ? genericAuthType : null;
}

export function sourceCredentials(nodes) {
  return nodes.filter(usesCredential).map(node => ({ name: node.name, type: node.type, credentialType: bindingType(node) }));
}

export function credentialPlan(record, source = record.credentialSource ?? sourceCredentials(
  [...record.diff?.changed ?? [], ...record.diff?.removed ?? []].filter(row => row.path.startsWith('nodes/')).map(row => row.before),
)) {
  if (!record.draft) return null;
  const boundaries = record.draft.boundaries;
  const marked = new Set([...boundaries?.credentialSetup ?? [], ...boundaries?.stubs ?? []]);
  const requirements = [];
  const held = [];
  for (const node of record.draft.workflow.nodes) {
    if (!usesCredential(node) && !marked.has(node.name)) continue;
    const type = bindingType(node);
    if (type && !node.credentials && !boundaries?.stubs?.includes(node.name)) {
      requirements.push({ node: node.name, nodeId: node.id, type });
    } else {
      held.push({ node: node.name, reason: 'Studio cannot verify a credential binding for this node.' });
    }
    marked.delete(node.name);
  }
  for (const name of marked) held.push({ node: name, reason: 'The isolated test boundary has no matching node.' });
  for (const entry of source) {
    if (entry.type !== http || !entry.credentialType ||
        !requirements.some(binding => binding.node === entry.name && binding.type === entry.credentialType)) {
      if (held.some(item => item.node === entry.name)) continue;
      held.push({ node: entry.name, reason: 'The original credential dependency cannot be matched to a supported binding in this draft.' });
    }
  }
  return requirements.length || held.length ? { requirements, held } : null;
}

// Compare the staged definition, including native metadata omitted from Studio's
// graph, allowing only the current version ID and node credential references to differ.
export function unboundNativeRevision(workflow) {
  return fingerprint({
    definition: nativeDefinitionRevision({ ...workflow, versionId: null, nodes: workflow.nodes.map(withoutCredentials) }),
    folder: workflow.parentFolder?.id ?? null,
    projects: workflow.shared?.map(({ projectId, role }) => [projectId, role]).sort(),
  });
}

export function boundNativeRevision(workflow) {
  return fingerprint({ unbound: unboundNativeRevision(workflow), definition: nativeDefinitionRevision(workflow) });
}

function bindingConflict(message) {
  fail(409, 'credential_binding_conflict', message);
}

export async function verifyCredentialBindings(workflow, stage, plan, native) {
  if (workflow.id !== stage.workflowId || !workflow.versionId || workflow.versionId === stage.nativeVersionId ||
      unboundNativeRevision(workflow) !== stage.definitionRevision) {
    bindingConflict('The staged n8n version must change only by adding the reviewed credential references. Restore the staged definition in n8n or start a fresh request.');
  }
  const needs = new Map(plan.requirements.map(binding => [binding.nodeId, binding.type]));
  const metadata = new Map();
  for (const node of workflow.nodes) {
    const type = needs.get(node.id);
    const keys = Object.keys(node.credentials ?? {});
    if (!type && !Object.hasOwn(node, 'credentials')) continue;
    const reference = type && node.credentials?.[type];
    if (!type || keys.length !== 1 || !reference || Object.keys(reference).sort().join(',') !== 'id,name' ||
        typeof reference.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(reference.id) ||
        typeof reference.name !== 'string' || !reference.name.trim() || reference.name.startsWith('=')) {
      bindingConflict('Use the native credential picker on each listed node. An expected credential reference is missing, invalid, or accompanied by an extra binding.');
    }
    const credential = metadata.get(reference.id) ?? await native.credentialMetadata?.(reference.id);
    if (credential?.id !== reference.id || credential.type !== type || credential.name !== reference.name ||
        credential.isResolvable !== false || !Number.isFinite(Date.parse(credential.updatedAt))) {
      bindingConflict('The publication engine could not confirm a matching fixed credential for a listed node. Check its type and access in n8n.');
    }
    metadata.set(reference.id, credential);
  }
  const definitionRevision = boundNativeRevision(workflow);
  return {
    definitionRevision,
    revision: fingerprint({ stage: stage.operationId, definitionRevision,
      metadata: [...metadata.values()].map(({ id, type, updatedAt }) => ({ id, type, updatedAt })) }),
  };
}
