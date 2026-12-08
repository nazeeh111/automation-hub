import { randomUUID } from 'node:crypto';

export const headerAuth = { name: 'Disposable Hub runtime' };
export const batchSize = 8;
export const triggerPath = 'hub-mixed-batch';

// This fixture contains only native nodes. Expressions project fields, build
// exact item URLs, and choose a path; n8n owns the loop and both persisted waits.
export function buildWorkflow({ hubOrigin, credentialId }) {
  const base = `${hubOrigin}/api/workers/runs`;
  const request = "$('Receive batch').first().json.body";
  const run = `(${JSON.stringify(base)} + '/' + ${request}.runId)`;
  const item = id => `(${run} + '/items/' + ${id})`;
  const revision = '={{ JSON.stringify({revision: $json.item.revision}) }}';
  const expr = value => `={{ ${value} }}`;
  const nodes = [];
  const connections = {};
  function add(name, type, typeVersion, position, parameters, extra = {}) {
    nodes.push({ id: randomUUID(), name, type: `n8n-nodes-base.${type}`,
      typeVersion, position, parameters, ...extra });
  }
  function link(from, ...destinations) {
    connections[from] = { main: destinations.map(node => node ? [{ node, type: 'main', index: 0 }] : []) };
  }
  function chain(...names) {
    names.slice(0, -1).forEach((name, index) => link(name, names[index + 1]));
  }
  function http(name, position, method, url, jsonBody) {
    add(name, 'httpRequest', 4.2, position, {
      method, url: expr(url), authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth',
      ...(jsonBody ? { sendBody: true, specifyBody: 'json', jsonBody } : {}),
      options: { batching: { batch: { batchSize: 4, batchInterval: 30 } }, timeout: 20_000 },
    }, {
      credentials: { httpHeaderAuth: { id: credentialId, ...headerAuth } },
      // Native transport retries reuse the same run payload or item revision.
      retryOnFail: true, maxTries: 3, waitBetweenTries: 1_000,
    });
  }
  function set(name, position, source) {
    add(name, 'set', 3.4, position, { mode: 'raw', jsonOutput: expr(`JSON.stringify(${source})`), options: {} });
  }
  function split(name, position) {
    add(name, 'splitOut', 1, position, { fieldToSplitOut: 'itemId', options: {} });
  }
  function wait(name, position, webhookSuffix) {
    add(name, 'wait', 1.1, position, {
      resume: 'webhook', httpMethod: 'POST', authentication: 'none', responseMode: 'onReceived',
      options: { webhookSuffix },
    },
      { webhookId: randomUUID() });
  }
  function condition(name, position, test) {
    add(name, 'if', 2.2, position, {
      conditions: {
        options: { caseSensitive: true, typeValidation: 'strict', version: 2 },
        conditions: [{ id: randomUUID(), leftValue: expr(test),
          rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
        combinator: 'and',
      },
      options: {},
    });
  }

  add('Receive batch', 'webhook', 1, [0, 0],
    { path: triggerPath, httpMethod: 'POST', authentication: 'none', responseMode: 'onReceived', options: {} },
    { webhookId: randomUUID() });
  const origin = `${request}.phase === 'begin'`;
  const provider = '{ workflowId: String($workflow.id), executionId: String($execution.id) }';
  http('Register exact run', [240, 0], 'POST', `${origin} ? ${JSON.stringify(base)} : ${run} + '/resume'`,
    expr(`JSON.stringify(${origin} ? { runId: ${request}.runId, items: ${request}.items, provider: ${provider} } : { provider: ${provider} })`));
  set('Project item identities', [480, 0], `{ itemId: ${request}.items.map(item => item.id) }`);
  split('Split item identities', [720, 0]);
  add('Loop over batches', 'splitInBatches', 3, [960, 0], { batchSize, options: {} });
  http('Observe exact item', [1200, 180], 'GET', item('$json.itemId'));
  http('Step exact item', [1440, 180], 'POST', `${item('$json.item.id')} + '/step'`, revision);
  condition('Pause first execution', [1680, 180], `${request}.phase === 'begin'`);
  add('One execution checkpoint', 'limit', 1, [1920, 180], { maxItems: 1 });
  // Keep the interval long enough for this n8n version to persist the wait.
  add('Wait for operator answers', 'wait', 1.1, [2160, 180],
    { resume: 'timeInterval', amount: 65, unit: 'seconds' });
  set('Project answered identities', [2400, 180], "{ itemId: ['ask-browser', 'ask-script'] }");
  split('Split answered identities', [2640, 180]);
  http('Observe answered item', [2880, 180], 'GET', item('$json.itemId'));
  condition('Both exact answers queued', [3120, 180],
    "$input.all().length === 2 && $input.all().every(entry => entry.json.item.status === 'queued')");
  add('One poll checkpoint', 'limit', 1, [3360, 380], { maxItems: 1 });
  http('Resume exact answered item', [3360, 180], 'POST', `${item('$json.item.id')} + '/step'`, revision);
  add('One receipt check branch', 'limit', 1, [3600, 180], { maxItems: 1 });
  http('Observe recorded receipt item', [3840, 180], 'GET', item("'api-recorded'"));
  http('Observe absent receipt item', [4320, 180], 'GET', item("'api-absent'"));
  http('Reconcile absent receipt', [4560, 180], 'POST', `${item('$json.item.id')} + '/reconcile'`, revision);
  http('Queue only proven absent receipt', [4800, 180], 'POST', `${item('$json.item.id')} + '/retry'`, revision);
  http('Repeat only proven absent write', [5040, 180], 'POST', `${item('$json.item.id')} + '/step'`, revision);
  set('Capture cancellation resume URL', [5280, 180], '{ resumeUrl: $execution.resumeUrl }');
  wait('Wait for cancellation action', [5520, 180], 'cancellation');
  http('Observe canceled run', [5760, 180], 'GET', `${run} + '?limit=1'`);
  add('One final run read', 'limit', 1, [1200, -120], { maxItems: 1 });
  http('Observe completed batch run', [1440, -120], 'GET', `${run} + '?limit=1'`);

  chain('Receive batch', 'Register exact run', 'Project item identities', 'Split item identities', 'Loop over batches');
  link('Loop over batches', 'One final run read', 'Observe exact item');
  chain('One final run read', 'Observe completed batch run');
  chain('Observe exact item', 'Step exact item', 'Pause first execution');
  link('Pause first execution', 'One execution checkpoint', 'Loop over batches');
  chain('One execution checkpoint', 'Wait for operator answers', 'Project answered identities',
    'Split answered identities', 'Observe answered item', 'Both exact answers queued');
  link('Both exact answers queued', 'Resume exact answered item', 'One poll checkpoint');
  link('One poll checkpoint', 'Wait for operator answers');
  chain('Resume exact answered item', 'One receipt check branch',
    'Observe recorded receipt item', 'Observe absent receipt item',
    'Reconcile absent receipt', 'Queue only proven absent receipt', 'Repeat only proven absent write',
    'Capture cancellation resume URL', 'Wait for cancellation action', 'Observe canceled run');

  return {
    name: 'Mixed worker batch | isolated proof', nodes, connections,
    settings: { executionOrder: 'v1', saveDataSuccessExecution: 'all', saveDataErrorExecution: 'all' },
  };
}
