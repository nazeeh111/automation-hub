import { automationLink, workerLink } from './routes.mjs';

const tasks = {
  recovery_required: 'Check publication', credentials: 'Connect credentials', interrupted: 'Review interruption',
  failed: 'Review build', test_failed: 'Review failed test', tested: 'Review test',
  building: 'Building draft', testing: 'Testing draft',
};
const newest = (a, b) => (b.at ?? '').localeCompare(a.at ?? '');

// Everything links to the original request, checkpoint or exact execution.
// Cached failures stay in history instead of becoming new alerts.
export function activityRows(inventory, attention) {
  const instance = inventory?.connection?.instanceId;
  const workflows = new Map((inventory?.workflows ?? []).map(item => [item.id, item]));
  const receipts = (inventory?.unresolved ?? []).map(item => ({
    key: 'command/' + item.commandId, title: workflows.get(item.workflowId)?.name ?? item.workflowId,
    detail: item.sourceId ? 'Retry of execution ' + item.sourceId : 'Run request', at: item.requestedAt,
    href: automationLink(null, { workflow: item.workflowId, instance, execution: item.sourceId }),
    status: 'needs_reconciliation', action: 'Check receipt',
  }));
  const checks = [];
  const recent = [];
  for (const item of workflows.values()) {
    if (item.archived) continue;
    const run = item.latestExecution;
    const observed = inventory.observationState === 'observed' && item.latestExecutionState === 'observed';
    if (inventory.observationState === 'observed' && ['failed', 'partial'].includes(item.publication)) {
      checks.push({ key: 'publication/' + item.id, title: item.name, detail: 'n8n publication', at: item.updatedAt,
        href: automationLink(null, { workflow: item.id, instance }), status: item.publication, action: 'Check triggers' });
    }
    if (!run || !observed) continue;
    const row = { key: 'execution/' + run.id, title: item.name, detail: 'Execution ' + run.id,
      href: automationLink(null, { workflow: item.id, execution: run.id, instance }), at: run.stoppedAt ?? run.startedAt,
      status: run.status };
    if (['error', 'crashed', 'failed'].includes(run.status)) checks.push({ ...row, action: 'Inspect failure' });
    else if (['success', 'canceled'].includes(run.status)) recent.push(row);
  }
  const builds = [];
  const reviews = [];
  for (const request of attention?.requests ?? []) {
    const { id, title, status, updatedAt } = request;
    const row = { key: 'studio/' + id, title, detail: 'Studio', status, at: updatedAt,
      href: automationLink('authoring', { request: id }), action: tasks[status] };
    if (status === 'building' || status === 'testing') builds.push(row);
    else if (status === 'tested') reviews.push(row);
    else checks.push(row);
  }
  const workers = (attention?.items ?? []).map(item => ({
    key: 'worker/' + item.runId + '/' + item.id, title: item.request?.prompt || 'Verify a pending receipt',
    detail: item.worker, at: item.updatedAt, status: item.status, href: workerLink(item.runId, item.id),
    action: item.status === 'waiting_input' ? 'Answer' : 'Check receipt',
  }));
  const decisions = [...receipts, ...checks.sort(newest), ...reviews];
  const count = decisions.length + workers.length;
  return { decisions, builds, workers, recent: recent.sort(newest),
    count: count && (attention?.nextCursor || attention?.truncated || receipts.length >= 100) ? count + '+' : count };
}
