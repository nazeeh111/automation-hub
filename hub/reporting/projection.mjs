import {createHash} from 'node:crypto';
import {configuration} from '../n8n/client.mjs';
import {id} from '../n8n/projection.mjs';
import {automationLink,workerLink} from '../ui/routes.mjs';

export const grokbotView = 'grokbot-v1';
const safeName = value => typeof value === 'string' && value.length <= 64 &&
  /^[A-Za-z0-9]+(?:[ -][A-Za-z0-9]+)*$/.test(value);
const workerId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value);
const scopeKey = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const itemStates = ['queued','running','waiting_input','needs_reconciliation','completed','failed','retryable','canceled'];
const blockers = new Map([
  ['waiting_input','operator_input_required'],
  ['needs_reconciliation','receipt_reconciliation_required'],
  ['retryable','retry_available'],
]);

function readPolicies(env) {
  const native = JSON.parse(env.HUB_GROKBOT_WORKFLOWS ?? '{}');
  const worker = JSON.parse(env.HUB_GROKBOT_WORKER_RUNS ?? '{}');
  if (!object(native) || !object(worker)) throw new Error();
  const names = new Map(Object.entries(native));
  if (names.size > 500 || [...names].some(([key,name]) => !id(key) || (name !== null && !safeName(name))))
    throw new Error();
  const runs = new Map();
  const scopes = new Set();
  for (const [runId,grant] of Object.entries(worker)) {
    if (!workerId(runId) || !object(grant) || !safeName(grant.name) ||
        Object.keys(grant).some(key => key !== 'name' && key !== 'items') ||
        (Object.hasOwn(grant,'items') && !object(grant.items))) throw new Error();
    const scope = scopeKey(runId,grant.name);
    const items = new Map();
    scopes.add(scope);
    for (const [itemId,name] of Object.entries(grant.items ?? {})) {
      if (!workerId(itemId) || !safeName(name)) throw new Error();
      const itemScope = scopeKey(scope,itemId,name);
      scopes.add(itemScope);
      items.set(itemId,{name,scope:itemScope});
    }
    runs.set(runId,{name:grant.name,scope,items});
  }
  if (runs.size > 100 || scopes.size - runs.size > 1000) throw new Error();
  return {names,runs,scopes};
}

function runProgress(counts) {
  if (!object(counts)) return undefined;
  const entries = itemStates.map(status => [status,counts[status] ?? 0]);
  if (entries.some(([,count]) => !Number.isSafeInteger(count) || count < 0 || count > 1000)) return undefined;
  const total = entries.reduce((sum,[,count]) => sum+count,0);
  return total > 0 && total <= 1000 ? {total, ...Object.fromEntries(entries)} : undefined;
}

// Only explicit grants may expose private identifiers and operator aliases.
export function grokbotProjection(env) {
  let policy, config;
  try {
    policy = readPolicies(env);
    if (policy.names.size) {
      config = configuration(env);
      if (!config) throw new Error();
    }
  } catch {
    return {invalid:true,capture:() => null};
  }
  const {names,runs,scopes} = policy;
  const secrets = [env.HUB_N8N_API_KEY,env.HUB_N8N_MCP_TOKEN].filter(Boolean);
  const hasSecret = (...fields) => secrets.some(secret => fields.some(field => field?.includes(secret)));
  const workflowUrl = (workflowId,instanceId,execution) =>
    '/' + automationLink(null,{source:'live',workflow:workflowId,instance:instanceId,execution});

  function native({instanceId,workflowId,executionId},type) {
    if (!config || config.instanceId !== instanceId || !names.has(workflowId)) return null;
    if (type !== 'workflow' && type !== 'execution') return null;
    if (type === 'execution' && !id(executionId)) return null;
    const execution = type === 'execution' ? executionId : null;
    const hubUrl = workflowUrl(workflowId,instanceId,execution);
    const n8nUrl = `${config.baseUrl}/workflow/${workflowId}${execution ? `/executions/${execution}` : ''}`;
    const name = names.get(workflowId);
    if (hasSecret(name,hubUrl,n8nUrl)) return null;
    return {name,hubUrl,n8nUrl};
  }

  const nativeScope = workflowId => scopeKey(config.instanceId,config.baseUrl,workflowId,names.get(workflowId));
  const nativeScopes = new Set([...names.keys()].map(nativeScope));

  function worker(event) {
    if (event.type !== 'workers.changed') return null;
    const grant = runs.get(event.runId);
    if (!grant) return null;
    const item = grant.items.get(event.itemId);
    if (event.itemId != null && !item) return null;
    const runUrl = '/' + workerLink(event.runId);
    const hubUrl = item ? '/' + workerLink(event.runId,event.itemId) : runUrl;
    if (hasSecret(grant.name,item?.name,hubUrl)) return null;
    const progress = runProgress(event.counts);
    const blocker = blockers.get(event.status);
    const origin = event.provider && native(event.provider,'execution');
    return {
      scope:item?.scope ?? grant.scope, name:item?.name ?? grant.name, runName:grant.name, hubUrl, runUrl,
      ...(progress ? {progress} : {}), ...(blocker ? {blocker} : {}),
      ...(item && event.status === 'completed' && event.receiptRecorded === true ? {receiptRecorded:true} : {}),
      ...(origin ? {originScope:nativeScope(event.provider.workflowId),origin:{
        ...origin, workflowUrl:workflowUrl(event.provider.workflowId,event.provider.instanceId), relation:'runtime_reported_origin',
      }} : {}),
    };
  }

  return {
    invalid:false,
    capture(source,event) {
      if (source === 'n8n') {
        const context = native(event,event.type);
        return context && {...context,scope:nativeScope(event.workflowId)};
      }
      if (source === 'workers') return worker(event);
      return null;
    },
    render({grokbot,...row}) {
      const {scope,originScope,origin,receiptRecorded,...saved} = grokbot ? JSON.parse(grokbot) : {};
      const permitted = row.source === 'workers' ? scopes.has(scope) : nativeScopes.has(scope);
      const context = permitted
        ? {...saved,...(origin && nativeScopes.has(originScope) ? {origin} : {})} : null;
      const nativeObservation = row.source === 'n8n' && ['workflow','execution'].includes(row.kind);
      const observed = row.source === 'workers' ? 'worker_ledger' : nativeObservation ? 'n8n_reported' : 'hub_ledger';
      const uncertain = row.status === 'uncertain' || row.status === 'needs_reconciliation';
      const effect = uncertain ? 'uncertain' : context && receiptRecorded ? 'worker_receipt_recorded' : 'not_verified';
      return {...row,evidence:{observed,effect},...(context ? {context} : {})};
    },
  };
}
