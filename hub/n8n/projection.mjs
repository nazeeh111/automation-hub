import { fault } from './client.mjs';
import { cleanCron } from './schedule.mjs';

const states = new Set(['canceled', 'crashed', 'error', 'new', 'queued', 'running', 'success', 'unknown', 'waiting']);
const modes = new Set(['agent', 'chat', 'cli', 'error', 'evaluation', 'integrated', 'internal', 'manual', 'retry', 'trigger', 'webhook']);
const triggerTypes = new Set(['n8n-nodes-base.scheduleTrigger', 'n8n-nodes-base.cron', 'n8n-nodes-base.interval']);
const scheduleFields = new Set(['seconds', 'minutes', 'hours', 'days', 'weeks', 'months', 'cronExpression', 'everyMinute', 'everyHour', 'everyDay', 'everyWeek', 'everyMonth', 'everyX', 'custom']);
const scheduleNumbers = ['secondsInterval', 'minutesInterval', 'hoursInterval', 'daysInterval', 'weeksInterval', 'monthsInterval', 'triggerAtDayOfMonth', 'triggerAtHour', 'triggerAtMinute', 'hour', 'minute', 'dayOfMonth', 'weekday', 'value', 'interval'];

export const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
export const text = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 250) : null;
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const type = value => typeof value === 'string' && /^[@./\w-]{1,160}$/.test(value) ? value : 'unknown';

export function workflow(row, config) {
  if (!id(row?.id)) throw fault('N8N_IDENTITY', 'n8n did not supply a valid workflow identity.');
  const archived = typeof row.isArchived === 'boolean' ? row.isArchived : null;
  const activeVersionId = id(row.publicationStatus?.liveVersionId ?? row.activeVersionId ?? row.activeVersion?.versionId);
  const active = row.publicationStatus && 'liveVersionId' in row.publicationStatus
    ? Boolean(activeVersionId) : typeof row.active === 'boolean' ? row.active : null;
  return {
    id: row.id, name: text(row.name) ?? 'Workflow', url: `${config.baseUrl}/workflow/${row.id}`,
    state: archived ? 'archived' : active === true ? 'active' : active === false ? 'inactive' : 'unknown',
    active, archived, createdAt: time(row.createdAt), updatedAt: time(row.updatedAt),
    versionId: id(row.versionId), activeVersionId, latestExecution: null, latestExecutionState: 'unavailable',
    controls: [], scheduleOwner: 'n8n',
  };
}

export function execution(row) {
  const executionId = id(typeof row?.id === 'number' && Number.isSafeInteger(row.id) ? String(row.id) : row?.id);
  if (!executionId || !id(row.workflowId)) throw fault('N8N_IDENTITY', 'n8n did not supply a valid execution identity.');
  return {
    id: executionId, workflowId: row.workflowId, status: states.has(row.status) ? row.status : 'unknown',
    mode: modes.has(row.mode) ? row.mode : 'unknown', startedAt: time(row.startedAt), stoppedAt: time(row.stoppedAt),
    waitTill: time(row.waitTill), retryOf: id(row.retryOf), retrySuccessId: id(row.retrySuccessId),
    versionId: id(row.workflowData?.versionId ?? row.workflowVersionId ?? row.versionId), controls: [],
  };
}

export function version(row, workflowId) {
  if (!id(row?.versionId) || row.workflowId && row.workflowId !== workflowId) {
    throw fault('N8N_IDENTITY', 'The n8n version does not match this workflow.');
  }
  return {
    versionId: row.versionId, workflowId, name: text(row.name),
    createdAt: time(row.createdAt), updatedAt: time(row.updatedAt),
  };
}

export function graph(row) {
  if (!Array.isArray(row?.nodes) || !row.connections || typeof row.connections !== 'object') return null;
  const ids = new Map();
  const nodes = row.nodes.map((node, index) => {
    // Names are useful labels, but edges are represented by n8n node IDs.
    const nodeId = id(node.id) ?? `legacy-${index}`;
    ids.set(node.name, nodeId);
    return {
      id: nodeId, name: text(node.name) ?? 'Node', type: type(node.type),
      typeVersion: Number.isFinite(node.typeVersion) ? node.typeVersion : null,
      position: Array.isArray(node.position) && node.position.length === 2 && node.position.every(Number.isFinite) ? node.position : null,
      disabled: node.disabled === true,
    };
  });
  const edges = [];
  for (const [source, channels] of Object.entries(row.connections)) {
    if (!ids.has(source) || !channels || typeof channels !== 'object') continue;
    for (const [channel, ports] of Object.entries(channels)) {
      if (!Array.isArray(ports)) continue;
      for (const [sourceIndex, connections] of ports.entries()) {
        if (!Array.isArray(connections)) continue;
        for (const connection of connections) {
          if (!ids.has(connection?.node)) continue;
          edges.push({ source: ids.get(source), target: ids.get(connection.node), type: type(channel), sourceIndex,
            targetIndex: Number.isInteger(connection.index) && connection.index >= 0 ? connection.index : null });
        }
      }
    }
  }
  return { nodes, edges };
}

function rules(node) {
  const parameters = node.parameters ?? {};
  const intervals = parameters.rule?.interval ?? parameters.triggerTimes?.item ??
    (node.type === 'n8n-nodes-base.scheduleTrigger' ? [{ field: 'days' }] : [parameters]);
  if (!Array.isArray(intervals)) return [];
  return intervals.slice(0, 50).map(rule => {
    const output = {};
    const field = rule?.field ?? rule?.mode ?? rule?.unit ?? (node.type === 'n8n-nodes-base.scheduleTrigger' ? 'days' : null);
    if (scheduleFields.has(field)) output.field = field;
    for (const name of scheduleNumbers) {
      if (Number.isSafeInteger(rule?.[name])) output[name] = rule[name];
    }
    if (Array.isArray(rule?.triggerAtDay)) output.triggerAtDay = rule.triggerAtDay.filter(day => Number.isInteger(day) && day >= 0 && day <= 6);
    const expression = cleanCron(rule?.expression ?? rule?.cronExpression);
    if (expression) output.expression = expression;
    if (Object.values(rule ?? {}).some(value => typeof value === 'string' && value.startsWith('='))) output.dynamic = true;
    return output;
  });
}

function timezone(value) {
  if (typeof value !== 'string' || value.length > 80 || !/^[A-Za-z0-9_+\-/]+$/.test(value)) return null;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return value; } catch { return null; }
}

export function schedules(row, { active, versionId, timezoneFallback }) {
  const triggers = Array.isArray(row?.nodes) ? row.nodes.flatMap((node, index) =>
    triggerTypes.has(node.type) && node.disabled !== true
      ? [{ nodeId: id(node.id) ?? `legacy-${index}`, name: text(node.name), type: node.type, rules: rules(node) }]
      : []) : [];
  const state = !Array.isArray(row?.nodes) ? 'unknown' : !triggers.length ? 'none'
    : active === true ? 'active' : active === false ? 'inactive' : 'unknown';
  return { owner: 'n8n', state, timezone: timezone(row?.settings?.timezone) ?? timezone(timezoneFallback),
    versionId: id(versionId), triggers };
}

const excludedField = /(?:password|passphrase|secret|token|key|credential|auth|cookie|session|header|body|request|response|payload|binary|data|url|email|phone|address|user.?id|private|sensitive|ssn|content)/i;
const excludedNode = /(?:\.httpRequest|\.webhook|\.respondToWebhook|\.formTrigger|\.chatTrigger|\.mcpTrigger)$/i;
const sensitiveText = /(?:https?:|www\.|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|[\\/]|bearer|password|passphrase|secret|token|credentials?|api[\s_-]*key|authorization|cookie|private[\s_-]*key|-----BEGIN|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|akia|asia|eyJ[A-Za-z0-9]+[.])|\b[a-f0-9]{16,}\b|\d{7,}|\b[A-Za-z0-9_+.-]{24,}\b)/i;
const resultTextFields = /^(?:message|summary|status|state|outcome|result|label|category|severity|type|unit|currency|timestamp|date|time|readable date|readable time|day of week|day of month|year|month|hour|minute|second|timezone)$/i;
const plainText = value => typeof value === 'string' && value.length <= 180 &&
  /^[\p{L}\p{N}\p{Zs}.,:!?()_'%-]+$/u.test(value) && !sensitiveText.test(value) ? value : null;

function safeOutput(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const output = Object.create(null);
  for (const [key, value] of Object.entries(data).slice(0, 25)) {
    if (!/^[A-Za-z][A-Za-z0-9_ -]{0,44}$/.test(key) || excludedField.test(key)) continue;
    if (typeof value === 'boolean' || Number.isFinite(value) || value === null) output[key] = value;
    else if (resultTextFields.test(key)) {
      const safe = plainText(value);
      if (safe !== null) output[key] = safe;
    }
  }
  return Object.keys(output).length ? output : null;
}

function artifact(value, nodeName, mimeType) {
  const name = typeof value?.fileName === 'string' && /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,80}$/.test(value.fileName)
    ? plainText(value.fileName) : null;
  const size = typeof value?.fileSize === 'string' && /^\d+(?:\.\d{1,2})? ?(?:B|[KMGT]B)$/i.test(value.fileSize) ? value.fileSize
    : Number.isSafeInteger(value?.fileSize) && value.fileSize >= 0 ? value.fileSize : null;
  const extension = typeof value?.fileExtension === 'string' && /^[A-Za-z0-9]{1,12}$/.test(value.fileExtension)
    ? value.fileExtension.toLowerCase() : null;
  if (!mimeType && !size && !name && !extension) return null;
  return { nodeName, name, mimeType, size, extension };
}

function errorDetails(error, redacted, fallbackNode) {
  if (!error || typeof error !== 'object') return null;
  const kind = typeof error.name === 'string' && /^(?:[A-Za-z]{1,40})?Error$/.test(error.name) ? error.name : 'Error';
  const statusCode = Number(error.httpCode ?? error.statusCode);
  const httpStatus = Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599 ? statusCode : null;
  const nodeName = text(error.node?.name ?? fallbackNode);
  const message = redacted ? null : plainText(error.message);
  return { kind, httpStatus, nodeName, message, messageOmitted: Boolean(error.message && !message) };
}

export function result(row) {
  const data = row?.data?.resultData;
  const redacted = row?.data?.redactionInfo?.isRedacted === true || row?.redactionInfo?.isRedacted === true;
  const runData = data?.runData;
  const nodes = [];
  const artifacts = [];
  let previewCount = 0;
  const nodeTypes = new Map((Array.isArray(row?.workflowData?.nodes) ? row.workflowData.nodes : []).map(node => [node.name, node.type]));
  const error = errorDetails(data?.error ?? data?.redactedError, redacted, data?.lastNodeExecuted);
  if (!runData || typeof runData !== 'object') return { state: redacted ? 'redacted' : error ? 'available' : 'unavailable', nodes, artifacts, error };
  for (const [name, runs] of Object.entries(runData).slice(0, 100)) {
    if (!Array.isArray(runs)) continue;
    const displayName = text(name);
    const canPreview = !redacted && nodeTypes.has(name) && !excludedNode.test(nodeTypes.get(name));
    let outputItemCount = 0;
    let failed = false;
    const preview = [];
    for (const run of runs) {
      failed ||= Boolean(run?.error || run?.executionStatus === 'error');
      for (const outputs of Object.values(run?.data ?? {})) {
        if (!Array.isArray(outputs)) continue;
        for (const output of outputs) {
          if (!Array.isArray(output)) continue;
          outputItemCount += output.length;
          if (!canPreview) continue;
          for (const item of output.slice(0, 5)) {
            if (preview.length < 3 && previewCount < 20) {
              const safe = safeOutput(item?.json);
              if (safe) { preview.push(safe); previewCount++; }
            }
            if (artifacts.length >= 12 || !item?.binary || typeof item.binary !== 'object') continue;
            for (const value of Object.values(item.binary).slice(0, 12 - artifacts.length)) {
              const mimeType = typeof value?.mimeType === 'string' &&
                /^(?:application|audio|font|image|text|video)\/[A-Za-z0-9.+-]{1,55}$/.test(value.mimeType) ? value.mimeType : null;
              const metadata = artifact(value, displayName, mimeType);
              if (metadata) artifacts.push(metadata);
            }
          }
        }
      }
    }
    nodes.push({ name: displayName, runs: runs.length, outputItemCount: redacted ? null : outputItemCount, failed, preview });
  }
  return { state: redacted ? 'redacted' : 'available', nodes, artifacts, error };
}

// Preserve the local contract even if upstream intentionally echoes the two
// authentication headers in a displayed name or any other string.
export function redact(value, config) {
  if (typeof value === 'string') {
    for (const secret of [config.apiKey, config.mcpToken].filter(Boolean)) value = value.replaceAll(secret, '[redacted]');
    return value;
  }
  if (Array.isArray(value)) return value.map(item => redact(item, config));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key, config), redact(item, config)]));
  return value;
}
