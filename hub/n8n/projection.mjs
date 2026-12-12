import { fault } from './client.mjs';
import { cleanCron } from './schedule.mjs';

const states = new Set(['canceled', 'crashed', 'error', 'new', 'queued', 'running', 'success', 'unknown', 'waiting']);
export const activeRunStatuses = ['running', 'new', 'waiting'];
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
  const hasLiveVersion = row.publicationStatus != null && Object.hasOwn(row.publicationStatus, 'liveVersionId');
  const activeVersionId = id(hasLiveVersion ? row.publicationStatus.liveVersionId : row.activeVersionId ?? row.activeVersion?.versionId);
  const active = hasLiveVersion
    ? Boolean(activeVersionId) : typeof row.active === 'boolean' ? row.active : null;
  const publication = row.publicationStatus?.status;
  const tags = Array.isArray(row.tags) ? [...new Set(row.tags.slice(0, 100)
    .map(tag => text(typeof tag === 'string' ? tag : tag?.name)?.trim()).filter(Boolean))].sort() : [];
  return {
    id: row.id, name: text(row.name) ?? 'Workflow', tags, url: `${config.baseUrl}/workflow/${row.id}`,
    state: archived ? 'archived' : active === true ? 'active' : active === false ? 'inactive' : 'unknown',
    active, archived, createdAt: time(row.createdAt), updatedAt: time(row.updatedAt),
    versionId: id(row.versionId), activeVersionId, latestExecution: null, latestExecutionState: 'unavailable',
    controls: [], scheduleOwner: 'n8n',
    ...(['in_progress', 'failed', 'partial'].includes(publication) && { publication }),
  };
}

export function execution(row) {
  const executionId = id(typeof row?.id === 'number' && Number.isSafeInteger(row.id) ? String(row.id) : row?.id);
  if (!executionId || !id(row.workflowId)) throw fault('N8N_IDENTITY', 'n8n did not supply a valid execution identity.');
  return {
    id: executionId, workflowId: row.workflowId, status: states.has(row.status) ? row.status : 'unknown',
    mode: modes.has(row.mode) ? row.mode : 'unknown', createdAt: time(row.createdAt), startedAt: time(row.startedAt), stoppedAt: time(row.stoppedAt),
    waitTill: time(row.waitTill), retryOf: id(row.retryOf), retrySuccessId: id(row.retrySuccessId),
    versionId: id(row.workflowVersionId) ?? id(row.workflowData?.versionId) ?? id(row.versionId), controls: [],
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

export function executionGraph(row) {
  const snapshot = row?.workflowData;
  if (!snapshot || !id(row.workflowId)) return null;
  const executedVersion = id(row.workflowVersionId ?? row.versionId);
  if (snapshot.id != null && snapshot.id !== row.workflowId) return null;
  if (snapshot.versionId != null && executedVersion && snapshot.versionId !== executedVersion) return null;
  if (snapshot.id !== row.workflowId && !(executedVersion && snapshot.versionId === executedVersion)) return null;
  return graph(snapshot);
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
      else if (rule?.[name] != null) output.invalid = true;
    }
    if (rule?.triggerAtDay != null) {
      if (Array.isArray(rule.triggerAtDay) &&
          rule.triggerAtDay.every(day => Number.isInteger(day) && day >= 0 && day <= 6)) output.triggerAtDay = rule.triggerAtDay;
      else output.invalid = true;
    }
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
  return { owner: 'n8n', state, timezone: timezone(row?.settings?.timezone || timezoneFallback),
    versionId: id(versionId), triggers };
}

const excludedField = /(?:password|passphrase|secret|token|key|credential|auth|cookie|session|header|body|request|response|payload|binary|data|url|email|phone|address|user.?id|private|sensitive|ssn|content|account|routing|bank|iban|card|(?:^|[^a-z])pin(?:$|[^a-z]))/i;
const excludedNode = /(?:\.httpRequest|\.webhook|\.respondToWebhook|\.formTrigger|\.chatTrigger|\.mcpTrigger)$/i;
const sensitiveText = /(?:https?:|www\.|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|[\\/]|bearer|password|passphrase|secret|token|credentials?|api[\s_-]*key|authorization|cookie|private[\s_-]*key|-----BEGIN|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|akia|asia|eyJ[A-Za-z0-9]+[.])|\b[a-f0-9]{16,}\b|\d{7,}|\b[A-Za-z0-9_+.-]{24,}\b)/i;
const resultTextFields = /^(?:message|summary|status|state|outcome|result|label|category|severity|type|unit|currency|timestamp|date|time|readable date|readable time|day of week|day of month|year|month|hour|minute|second|timezone)$/i;
const resultNumberFields = /^(?:count|(?:item|row|record|match)[_ -]?count|quantity|duration[_ -]?ms|elapsed[_ -]?ms|year|month|day of month|hour|minute|second)$/i;
const plainText = value => typeof value === 'string' && value.length <= 180 &&
  /^[\p{L}\p{N}\p{Zs}.,:!?()_'%-]+$/u.test(value) && !sensitiveText.test(value) ? value : null;
const permitsPreview = node => Boolean(node?.id && node.type !== 'unknown' && !excludedNode.test(node.type));

function safeOutput(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const output = Object.create(null);
  for (const [key, value] of Object.entries(data).slice(0, 25)) {
    if (!/^[A-Za-z][A-Za-z0-9_ -]{0,44}$/.test(key) || excludedField.test(key)) continue;
    if (typeof value === 'boolean' || value === null || (Number.isFinite(value) && resultNumberFields.test(key))) output[key] = value;
    else if (resultTextFields.test(key)) {
      const safe = plainText(value);
      if (safe !== null) output[key] = safe;
    }
  }
  return Object.keys(output).length ? output : null;
}

function reportRows(rows) {
  if (!Array.isArray(rows)) rows = [rows];
  return rows.slice(0, 3).flatMap(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
    const fields = Object.entries(row).filter(([key, value]) =>
      (resultNumberFields.test(key) && Number.isFinite(value)) ||
      (key === 'status' && ['completed','pending','failed','blocked','healthy','needs_attention','no_data'].includes(value)));
    return fields.length ? [Object.fromEntries(fields.slice(0, 8))] : [];
  });
}

function artifact(value, nodeName, mimeType) {
  const name = typeof value?.fileName === 'string' && /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,80}$/.test(value.fileName)
    ? plainText(value.fileName) : null;
  const size = typeof value?.fileSize === 'string' && /^\d+(?:\.\d{1,2})? ?(?:B|[KMGT]B)$/i.test(value.fileSize) ? value.fileSize
    : Number.isSafeInteger(value?.fileSize) && value.fileSize >= 0 ? value.fileSize : null;
  const extension = typeof value?.fileExtension === 'string' && /^[A-Za-z0-9]{1,12}$/.test(value.fileExtension)
    ? value.fileExtension.toLowerCase() : null;
  if (!mimeType && !size && !name && !extension) return null;
  const metadata = { nodeName, name, mimeType, size, extension };
  // Project only small inline JSON reports. Never resolve a filesystem or object-store reference.
  if (process.env.HUB_N8N_ARTIFACT_PREVIEWS === '1' && mimeType === 'application/json' &&
      typeof value.data === 'string' && value.data.length <= 16_384 && /^[a-zA-Z0-9+/]+={0,2}$/.test(value.data)) {
    try {
      const rows = reportRows(JSON.parse(Buffer.from(value.data, 'base64').toString('utf8')));
      if (rows.length) metadata.preview = rows;
    } catch { /* Unrecognized contents retain metadata only. */ }
  }
  return metadata;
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

const nonnegative = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const maxAttempts = 150;
const maxOutputs = 24;
const edgeKey = ({ source, target, type, sourceIndex, targetIndex }) => JSON.stringify([source, target, type, sourceIndex, targetIndex]);

export function result(row) {
  const snapshot = executionGraph(row);
  const data = row?.data?.resultData;
  const redacted = row?.data?.redactionInfo?.isRedacted === true || row?.redactionInfo?.isRedacted === true;
  const runData = data?.runData;
  const nodes = [];
  const artifacts = [];
  let previewCount = 0;
  let attemptCount = 0;
  const definitions = new Map(snapshot ? row.workflowData.nodes.map((node, index) => [node.name, snapshot.nodes[index]]) : []);
  const graphEdges = new Map((snapshot?.edges ?? []).map(edge => [edgeKey(edge), edge]));
  const observedEdges = new Map();
  const error = errorDetails(data?.error ?? data?.redactedError, redacted || Boolean(data?.redactedError), data?.lastNodeExecuted);
  const hasRunData = runData && typeof runData === 'object' && !Array.isArray(runData);
  const entries = hasRunData ? Object.entries(runData) : [];
  let bounded = entries.length > 100;
  for (const [name, runs] of data?.failedBeforeStart ? [] : entries.slice(0, 100)) {
    if (!Array.isArray(runs) || !runs.length) continue;
    if (attemptCount >= maxAttempts) { bounded = true; break; }
    const displayName = text(name);
    const node = definitions.get(name);
    const canPreview = !redacted && permitsPreview(node);
    let outputItemCount = 0;
    const preview = [];
    const attempts = [];
    const captured = runs.slice(0, maxAttempts - attemptCount);
    const attemptsTruncated = captured.length !== runs.length;
    bounded ||= attemptsTruncated;
    let hasOutputCounts = false;
    for (const [index, run] of captured.entries()) {
      if (!run || typeof run !== 'object' || Array.isArray(run)) continue;
      const attempt = {
        index, executionIndex: nonnegative(run.executionIndex), startTime: nonnegative(run.startTime),
        executionTime: nonnegative(run.executionTime), status: states.has(run.executionStatus) ? run.executionStatus : null,
        outputPorts: [], error: errorDetails(run.error ?? run.redactedError, redacted || Boolean(run.redactedError), displayName),
      };
      attempts.push(attempt);
      attemptCount++;
      if (node?.id && Array.isArray(run.source)) {
        for (const [targetIndex, origin] of run.source.entries()) {
          const upstream = definitions.get(origin?.previousNode);
          const sourceIndex = nonnegative(origin?.previousNodeOutput ?? 0);
          const upstreamIndex = nonnegative(origin?.previousNodeRun ?? 0);
          const upstreamRuns = Object.hasOwn(runData, origin?.previousNode) && runData[origin.previousNode];
          if (!upstream?.id || sourceIndex === null || upstreamIndex === null || !Array.isArray(upstreamRuns)) continue;
          const upstreamAttempt = upstreamRuns[upstreamIndex];
          if (!upstreamAttempt || typeof upstreamAttempt !== 'object') continue;
          const key = edgeKey({ source: upstream.id, target: node.id, type: 'main', sourceIndex, targetIndex });
          if (graphEdges.has(key)) observedEdges.set(key, graphEdges.get(key));
        }
      }
      for (const [channel, outputs] of Object.entries(run.data ?? {})) {
        if (!Array.isArray(outputs)) continue;
        for (const [port, output] of outputs.entries()) {
          if (!Array.isArray(output)) continue;
          hasOutputCounts = true;
          outputItemCount += output.length;
          if (attempt.outputPorts.length < maxOutputs) {
            attempt.outputPorts.push({ type: type(channel), index: port, count: redacted ? null : output.length });
          } else {
            bounded = true;
          }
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
    if (!attempts.length) continue;
    const starts = attempts.flatMap(attempt => attempt.startTime === null ? [] : [attempt.startTime]);
    const completeAttempts = attempts.length === runs.length;
    nodes.push({
      nodeId: node?.id ?? null, name: displayName, runs: runs.length,
      startTime: starts.length ? Math.min(...starts) : null,
      executionTime: completeAttempts && attempts.every(attempt => attempt.executionTime !== null)
        ? attempts.reduce((total, attempt) => total + attempt.executionTime, 0) : null,
      attempts, outputItemCount: !redacted && completeAttempts && hasOutputCounts ? outputItemCount : null,
      failed: attempts.some(attempt => Boolean(attempt.error) || attempt.status === 'error'), preview,
    });
  }
  const active = activeRunStatuses.includes(row?.status) || row?.status === 'queued';
  const state = redacted ? 'redacted' : hasRunData || error ? 'available' : 'unavailable';
  const evidenceState = !nodes.length ? 'unavailable' : active || bounded || !snapshot ? 'partial' : 'available';
  const evidenceReason = !nodes.length ? row?.dataTooLargeToDisplay ? 'size_limit' : redacted ? 'redacted' : 'not_saved'
    : !snapshot ? 'unbound_snapshot' : bounded ? 'bounded' : active ? 'active' : null;
  return { state, evidenceState, evidenceReason, nodes, edges: [...observedEdges.values()], artifacts, error };
}

export function safeCachedExecution(key, record, { legacy = false } = {}) {
  const [, workflowId, executionId] = key.split(':');
  if (record?.execution?.workflowId !== workflowId || record.execution.id !== executionId) return null;
  if (!record.result) return record;
  const { result: evidence } = record;
  const graphNodes = new Map((record.graphSource === 'execution' ? record.graph?.nodes ?? [] : []).map(node => [node.id, node]));
  const previewNames = new Set();
  const nodes = (evidence.nodes ?? []).map(node => {
    if (!graphNodes.size) return { ...node, nodeId: null, preview: [] };
    const definition = graphNodes.get(node.nodeId);
    if (legacy || evidence.state === 'redacted' || !permitsPreview(definition) || definition.name !== node.name) return { ...node, preview: [] };
    previewNames.add(node.name);
    return { ...node, preview: (node.preview ?? []).map(safeOutput).filter(Boolean) };
  });
  const artifacts = (evidence.artifacts ?? []).filter(item => previewNames.has(item.nodeName)).map(({preview, ...item}) => {
    const rows = process.env.HUB_N8N_ARTIFACT_PREVIEWS === '1' && item.mimeType === 'application/json' ? reportRows(preview) : [];
    return rows.length ? {...item, preview:rows} : item;
  });
  const provenance = graphNodes.size > 0;
  return { ...record, result: { ...evidence, nodes, artifacts, edges: provenance ? evidence.edges ?? [] : [],
    ...(!provenance && evidence.evidenceState && nodes.length && { evidenceState: 'partial', evidenceReason: 'unbound_snapshot' }) } };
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
