import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const workflowId = 'HubScopedWorkers';
export const credentialId = 'HubScopedRuntime';
export const credentialName = 'Automation Hub Worker Runtime';

export function workerWorkflow({
  origin, items, resumeRunId, resumeItemIds, id = workflowId, runPrefix = `workers-${id}`,
  pollSeconds = 65, maxPasses = 45, linkNative = true,
}) {
  const target = new URL(origin);
  if (target.protocol !== 'http:' || !['127.0.0.1', 'host.docker.internal'].includes(target.hostname)
      || !target.port || target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('Use the exact private Hub origin and port.');
  }
  const base = `${target.origin}/api/workers`;
  const workerAuth = { httpHeaderAuth: { id: credentialId, name: credentialName } };
  const nodes = [];
  const add = (name, type, typeVersion, position, parameters, more = {}) => nodes.push({
    id: name.toLowerCase().replaceAll(' ', '-'), name,
    type: `n8n-nodes-base.${type}`, typeVersion, position, parameters, ...more,
  });
  const code = (name, position, jsCode) => add(name, 'code', 2, position, { jsCode });
  const http = (name, position, method, url, jsonBody, sendBody = true) => add(
    name, 'httpRequest', 4.2, position, {
      method, url, authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth',
      sendBody, specifyBody: 'json', jsonBody,
      options: { batching: { batch: { batchSize: 4, batchInterval: 50 } }, timeout: 18_000 },
    }, { credentials: workerAuth, retryOnFail: true, maxTries: 3, waitBetweenTries: 1000 },
  );
  const provider = linkNative ? ', provider: {workflowId: String($workflow.id), executionId: String($execution.id)}' : '';
  add('Manual Trigger', 'manualTrigger', 1, [0, 0], {});
  code('Build run', [220, 0], resumeRunId ? `
 return [{json: {runId: ${JSON.stringify(resumeRunId)}, itemIds: ${JSON.stringify(resumeItemIds)}${provider}}}];
  `.trim() : `
const items = ${JSON.stringify(items)};
 return [{json: {runId: ${JSON.stringify(`${runPrefix}-`)} + $execution.id, items${provider}}}];
  `.trim());
  http('Create run', [440, 0], resumeRunId && !linkNative ? 'GET' : 'POST',
    resumeRunId ? `={{ "${base}/runs/" + $json.runId + "${linkNative ? '/resume' : '?limit=1'}" }}` : `${base}/runs`,
    resumeRunId ? '={{ JSON.stringify({provider: $json.provider}) }}' : '={{ JSON.stringify($json) }}',
    !resumeRunId || linkNative);
  code('Expand run items', [660, 0], `
const runId = $input.first().json.run.id;
const {items, itemIds} = $('Build run').first().json;
return (itemIds ?? items.map(item => item.id)).map(itemId => ({json:{runId, itemId}}));
  `.trim());
  add('Loop over items', 'splitInBatches', 3, [880, 0], { batchSize: 8, options: {} });
  http('Initial step', [1100, 180], resumeRunId ? 'GET' : 'POST',
    `={{ "${base}/runs/" + $json.runId + "/items/" + $json.itemId${resumeRunId ? '' : ' + "/step"'} }}`,
    '{"revision":0}', !resumeRunId);
  code('Plan exact item actions', [1100, -100], `
if ($runIndex >= ${maxPasses}) throw Error('Worker wait budget exhausted; reopen the exact run to resume.');
const responses = $input.all().map(entry => entry.json);
if (responses[0]?.run) {
  if (!${Boolean(resumeRunId)} && !['finished', 'canceled'].includes(responses[0].run.status)) throw Error('Some work remains open.');
  return [];
}
const runId = $('Create run').first().json.run.id;
const actions = [];
for (const {item} of responses) {
  const route = '/runs/' + runId + '/items/' + item.id;
  if (item.status === 'failed') throw Error('Worker ' + item.id + ' failed: ' + item.error?.code);
  if (item.status === 'completed' || item.status === 'canceled') continue;
  if (item.status === 'retryable' && item.attempt >= 3) throw Error('Attempt budget exhausted for ' + item.id);
  const action = {
    queued:'step', retryable:'retry', needs_reconciliation:'reconcile',
    waiting_input:null, running:null,
  }[item.status];
  if (action === undefined) throw Error('Unrecognized worker state: ' + item.status);
  actions.push({json:{
    method: action ? 'POST' : 'GET',
    route: action ? route + '/' + action : route,
    revision: item.revision,
  }});
}
return actions.length ? actions : [{json:{method:'GET', route:'/runs/' + runId + '?limit=1'}}];
  `.trim());
  add('Wait for next pass', 'wait', 1.1, [1320, -100], {
    resume: 'timeInterval', amount: pollSeconds, unit: 'seconds',
  }, { webhookId: `${id}-wait` });
  // Keep JSON mode enabled for POST actions; the local Hub ignores the body on reads.
  http('Run exact action', [1540, -100], '={{ $json.method }}',
    `={{ "${base}" + $json.route }}`, '={{ JSON.stringify({revision: $json.revision ?? 0}) }}');
  const next = node => ({ node, type: 'main', index: 0 });
  return {
    id, name: 'Scoped workers: batch, wait and resume',
    active: false, settings: { executionOrder: 'v1', executionTimeout: Math.max(180, pollSeconds * maxPasses + 90) }, nodes,
    connections: {
      'Manual Trigger': { main: [[next('Build run')]] },
      'Build run': { main: [[next('Create run')]] },
      'Create run': { main: [[next('Expand run items')]] },
      'Expand run items': { main: [[next('Loop over items')]] },
      'Loop over items': { main: [[next('Plan exact item actions')], [next('Initial step')]] },
      'Initial step': { main: [[next('Loop over items')]] },
      'Plan exact item actions': { main: [[next('Wait for next pass')]] },
      'Wait for next pass': { main: [[next('Run exact action')]] },
      'Run exact action': { main: [[next('Plan exact item actions')]] },
    },
  };
}

export function fixtureItems() {
  return [
    ...Array.from({ length: 315 }, (_, index) => ({
      id: `row-${String(index).padStart(3, '0')}`,
      worker: 'script.normalize', input: { text: `   synthetic  row  ${index}  ` },
    })),
    { id: 'ask-script', worker: 'script.normalize', input: { text: 'Replace this text', review: true } },
    { id: 'ask-browser', worker: 'browser.review', input: { text: 'Synthetic browser checkpoint' } },
    { id: 'api-absent', worker: 'api.receipt', input: { text: 'Prove absence', fault: 'before-write' } },
    { id: 'api-recorded', worker: 'api.receipt', input: { text: 'Prove matching receipt', fault: 'after-write' } },
    { id: 'codex', worker: 'codex.fixture', input: { text: 'Synthetic text for offline Codex' } },
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [origin, ...args] = process.argv.slice(2);
  const linkNative = args[0] !== '--unlinked';
  const [worker, text, ...ids] = linkNative ? args : args.slice(1);
  const validId = value => /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value ?? '');
  if (!origin || !worker || (worker === '--resume' && (!validId(text) || ids.length === 0 || !ids.every(validId)))) {
    console.error('Usage: node hub/workers/n8n-workflow.mjs HUB_ORIGIN [--unlinked] (WORKER_ID [TEXT] | --fixtures | --resume RUN_ID ITEM_ID [...])');
    process.exitCode = 1;
  } else {
    const options = worker === '--resume'
      ? { resumeRunId: text, resumeItemIds: [...new Set(ids)] }
      : worker === '--fixtures' ? { items: fixtureItems(), pollSeconds: 1, maxPasses: 45 } : {
        items: [{ id: 'one', worker, input: text === undefined ? {} : { text } }],
      };
    console.log(JSON.stringify(workerWorkflow({
      origin, id: randomBytes(8).toString('hex'), linkNative, ...options,
    }), null, 2));
  }
}
