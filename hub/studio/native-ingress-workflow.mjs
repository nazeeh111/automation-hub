import { randomUUID } from 'node:crypto';
import { canonical, fingerprint } from '../author/support.mjs';

const placeholders = {
  ingress: { id: 'fixture-ingress', name: 'Fixture ingress' },
  callback: { id: 'fixture-callback', name: 'Fixture callback' },
  tableId: 'fixture-terminal-effects',
};
const roles = {
  json: ['webhook', 2.1, 'Receive JSON'],
  acknowledge: ['respondToWebhook', 1.4, 'Acknowledge and capture callback'],
  wait: ['wait', 1.1, 'Await callback'],
  effect: ['dataTable', 1, 'Append terminal receipt'],
  multipart: ['webhook', 2.1, 'Receive multipart'],
  readback: ['respondToWebhook', 1.4, 'Read back binary'],
};
const links = [['json', 'acknowledge'], ['acknowledge', 'wait'], ['wait', 'effect'], ['multipart', 'readback']];
const settings = { executionOrder: 'v1', saveDataSuccessExecution: 'all', saveDataErrorExecution: 'all' };
const slug = /^[a-z][a-z0-9-]{0,63}$/;
const nodeName = /^[A-Za-z][A-Za-z0-9 _-]{0,63}$/;
const nodeId = /^[a-zA-Z0-9-]{1,80}$/;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function graph(name, byRole, paths, bindings, binaryField) {
  const initial = {
    httpMethod: 'POST', authentication: 'headerAuth', responseMode: 'responseNode', options: {},
  };
  const parameters = {
    json: { ...initial, path: paths.json },
    multipart: { ...initial, path: paths.multipart },
    acknowledge: {
      respondWith: 'json', options: { responseCode: 202 },
      responseBody: '={{ { fixture: $json.body.fixture, executionId: String($execution.id), resumeUrl: $execution.resumeUrl } }}',
    },
    wait: { resume: 'webhook', httpMethod: 'POST', incomingAuthentication: 'headerAuth', responseMode: 'onReceived', options: {} },
    effect: {
      resource: 'row', operation: 'insert', dataTableId: { __rl: true, mode: 'id', value: bindings.tableId },
      columns: {
        mappingMode: 'defineBelow',
        value: {
          executionId: '={{ String($execution.id) }}',
          requestMarker: `={{ $(${JSON.stringify(byRole.json.name)}).first().json.body.fixture }}`,
          callbackMarker: '={{ $json.body.fixture }}',
        },
      },
      options: {},
    },
    readback: { respondWith: 'binary', responseDataSource: 'set', inputFieldName: binaryField, options: {} },
  };
  const credentials = { json: bindings.ingress, multipart: bindings.ingress, wait: bindings.callback };
  const nodes = Object.entries(roles).map(([role, [type, typeVersion]]) => ({
    ...byRole[role], type: `n8n-nodes-base.${type}`, typeVersion, parameters: parameters[role],
    ...(credentials[role] ? { credentials: { httpHeaderAuth: { ...credentials[role] } } } : {}),
  }));
  const connections = Object.fromEntries(links.map(([source, destination]) => [
    byRole[source].name, { main: [[{ node: byRole[destination].name, type: 'main', index: 0 }]] },
  ]));
  return { name, nodes, connections, settings: { ...settings } };
}

export function nativeIngressTemplate() {
  const byRole = Object.fromEntries(Object.entries(roles).map(([role, [, , name]], index) => [
    role, {
      name, id: randomUUID(), position: [(index % 4) * 250, index < 4 ? 0 : 250],
      ...(['json', 'multipart', 'wait'].includes(role) ? { webhookId: randomUUID() } : {}),
    },
  ]));
  return graph('Native ingress and durable callback', byRole, { json: 'accept-json', multipart: 'accept-upload' },
    placeholders, 'upload');
}

function requireShape(condition, detail) {
  if (!condition) throw new Error(`Unsupported native ingress workflow: ${detail}.`);
}

export function nativeIngressRevision(workflow) {
  requireShape(isRecord(workflow) && typeof workflow.name === 'string' && nodeName.test(workflow.name) &&
    Array.isArray(workflow.nodes) && workflow.nodes.length === Object.keys(roles).length &&
    isRecord(workflow.connections), 'expected the six-node workflow body from --template');
  const nodes = workflow.nodes;
  requireShape(nodes.every(node => isRecord(node) && typeof node.name === 'string' && nodeName.test(node.name) &&
    typeof node.id === 'string' && nodeId.test(node.id) && Array.isArray(node.position) &&
    node.position.length === 2 && node.position.every(Number.isFinite)), 'invalid node identity or position');
  requireShape(new Set(nodes.map(node => node.name)).size === nodes.length &&
    new Set(nodes.map(node => node.id)).size === nodes.length, 'node names and IDs must be unique');
  const byRole = {};
  for (const [role, [type]] of Object.entries(roles)) {
    if (type === 'webhook') continue;
    const matches = nodes.filter(node => node.type === `n8n-nodes-base.${type}` &&
      (type !== 'respondToWebhook' || node.parameters?.respondWith === (role === 'readback' ? 'binary' : 'json')));
    requireShape(matches.length === 1, `expected exactly one ${role} node`);
    byRole[role] = matches[0];
  }
  for (const [role, receiver] of [['json', 'acknowledge'], ['multipart', 'readback']]) {
    const matches = nodes.filter(node => node.type === 'n8n-nodes-base.webhook' &&
      workflow.connections[node.name]?.main?.[0]?.[0]?.node === byRole[receiver].name);
    requireShape(matches.length === 1, `expected exactly one ${role} ingress`);
    byRole[role] = matches[0];
  }
  const paths = { json: byRole.json.parameters?.path, multipart: byRole.multipart.parameters?.path };
  const binaryField = byRole.readback.parameters?.inputFieldName;
  requireShape(Object.values(paths).every(path => typeof path === 'string' && slug.test(path)) &&
    paths.json !== paths.multipart, 'expected distinct literal, single-segment webhook paths');
  requireShape(typeof binaryField === 'string' && slug.test(binaryField), 'invalid multipart file field');
  const webhooks = ['json', 'wait', 'multipart'].map(role => byRole[role].webhookId);
  requireShape(webhooks.every(id => typeof id === 'string' && nodeId.test(id)) &&
    new Set(webhooks).size === webhooks.length, 'invalid or repeated webhook ID');
  const identities = Object.fromEntries(Object.entries(byRole).map(([role, { id, name, position, webhookId }]) => [
    role, { id, name, position, ...(webhooks.includes(webhookId) ? { webhookId } : {}) },
  ]));
  function definition(bindings) {
    const expected = graph(workflow.name, identities, paths, bindings, binaryField);
    const ordered = new Map(expected.nodes.map(node => [node.id, node]));
    return { ...expected, nodes: nodes.map(node => ordered.get(node.id)) };
  }
  requireShape(canonical(workflow) === canonical(definition(placeholders)),
    'graph, parameters, or bindings differ from the constrained template');
  return {
    revision: fingerprint(workflow), paths, binaryField,
    names: Object.fromEntries(Object.entries(byRole).map(([role, node]) => [role, node.name])),
    bind: definition,
  };
}
