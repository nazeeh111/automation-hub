// Build a new object from public vocabulary. Never copy arbitrary parameter
// keys or values, even when the native schema calls them strings or numbers.
const httpMethods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const parameterRules = {
  'n8n-nodes-base.httpRequest': {
    method: httpMethods,
    authentication: ['none', 'genericCredentialType', 'predefinedCredentialType'],
    genericAuthType: ['httpHeaderAuth', 'httpBasicAuth', 'httpQueryAuth', 'httpBearerAuth'],
    sendHeaders: [true, false], sendQuery: [true, false], sendBody: [true, false],
    contentType: ['json', 'raw', 'binaryData', 'form-urlencoded', 'multipart-form-data'],
    specifyBody: ['json', 'keypair'],
  },
  'n8n-nodes-base.webhook': {
    httpMethod: httpMethods, responseMode: ['onReceived', 'lastNode', 'responseNode', 'streaming'],
    authentication: ['none', 'basicAuth', 'headerAuth', 'jwtAuth'],
  },
  'n8n-nodes-base.set': { mode: ['manual', 'raw'], includeOtherFields: [true, false] },
  'n8n-nodes-base.merge': { mode: ['append', 'combine', 'chooseBranch', 'combineBySql'] },
  'n8n-nodes-base.code': { mode: ['runOnceForAllItems', 'runOnceForEachItem'], language: ['javaScript', 'pythonNative'] },
};
const settingRules = {
  executionOrder: ['v0', 'v1'],
  saveDataSuccessExecution: ['all', 'none'],
  saveDataErrorExecution: ['all', 'none'],
  saveManualExecutions: [true, false],
  saveExecutionProgress: [true, false],
  timezone: ['UTC', 'Etc/UTC'],
};
const match = (value, choices) => choices?.includes(value);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const allowed = (value, rules) => Object.fromEntries(Object.entries(rules)
  .filter(([key, choices]) => Object.hasOwn(value, key) && match(value[key], choices))
  .map(([key]) => [key, value[key]]));
const hasOther = (original, projected) => Object.keys(original).some(key => !Object.hasOwn(projected, key));
const maxNodes = 25;
const maxPorts = 12;

export function projectStudioSource(source, evidence, installedTypes) {
  const known = new Set(installedTypes);
  const aliases = new Map();
  let currentWorkflow = null;
  let sourceReview = null;
  if (source) {
    const inputNodes = Array.isArray(source.nodes) ? source.nodes : [];
    const omitted = [];
    const nodes = inputNodes.slice(0, maxNodes).map((input, index) => {
      const name = `Node ${index + 1}`;
      if (typeof input?.name === 'string') aliases.set(input.name, name);
      const type = known.has(input?.type) ? input.type : null;
      const version = input?.typeVersion;
      const showVersion = type && typeof version === 'number' && Number.isInteger(version * 10) && version > 0 && version < 100;
      const original = input?.parameters ?? {};
      const parameters = object(original) ? allowed(original, (type && parameterRules[type]) || {}) : {};
      const withheld = [];
      if (!type) withheld.push('node type');
      if (type && version !== undefined && !showVersion) withheld.push('node version');
      if (!object(original) || hasOther(original, parameters)) withheld.push('parameters');
      if (Object.keys(input?.credentials ?? {}).length) withheld.push('credential references');
      if (['onError', 'continueOnFail', 'retryOnFail', 'executeOnce', 'alwaysOutputData'].some(key => input?.[key])) {
        withheld.push('execution overrides');
      }
      if (withheld.length) omitted.push({ node: name, fields: withheld });
      return {
        name, type,
        ...(showVersion && { typeVersion: version }),
        ...(input?.disabled === true && { disabled: true }),
        parameters,
      };
    });
    let omittedConnections = inputNodes.length > maxNodes;
    const connections = [];
    for (const [from, outputs] of Object.entries(source.connections ?? {})) {
      const alias = aliases.get(from);
      if (!alias || !object(outputs) || Object.keys(outputs).some(key => key !== 'main') ||
          (Object.hasOwn(outputs, 'main') && !Array.isArray(outputs.main))) omittedConnections = true;
      if (!alias || !Array.isArray(outputs?.main)) continue;
      if (outputs.main.length > maxPorts) omittedConnections = true;
      outputs.main.slice(0, maxPorts).forEach((group, output) => {
        if (group == null) return;
        if (!Array.isArray(group) || group.length > maxNodes) omittedConnections = true;
        if (!Array.isArray(group)) return;
        for (const edge of group.slice(0, maxNodes)) {
          const to = aliases.get(edge?.node);
          if (!to || edge.type !== 'main' || !Number.isInteger(edge.index) || edge.index < 0 || edge.index >= maxPorts) {
            omittedConnections = true;
            continue;
          }
          connections.push({ from: alias, to, output, input: edge.index });
        }
      });
    }
    const settings = object(source.settings) ? allowed(source.settings, settingRules) : {};
    const workflow = [];
    if (hasOther(source.settings ?? {}, settings)) workflow.push('workflow settings');
    if (omittedConnections) workflow.push('some nodes or connections');
    if (Object.keys(source.pinData ?? {}).length) workflow.push('pinned data');
    if (omitted.length || workflow.length) sourceReview = { nodes: omitted, workflow };
    currentWorkflow = { nodes, connections, settings, withheld: sourceReview };
  }
  const health = ['healthy', 'failing', 'drifted', 'no_executions'].find(value => value === evidence?.health);
  const failureNode = aliases.get(evidence?.failure?.node);
  const monitorEvidence = evidence ? {
    ...(health && { health }),
    drifted: evidence.drifted === true,
    ...(failureNode && { failure: { node: failureNode } }),
  } : null;
  return { currentWorkflow, monitorEvidence, sourceReview };
}
