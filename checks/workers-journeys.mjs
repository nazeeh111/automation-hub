import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { workerWorkflow, credentialName } from '../hub/workers/n8n-workflow.mjs';
import { automationLink, workerLink } from '../hub/ui/routes.mjs';
import { eventually, image, startInstance } from './batch/instance.mjs';

const applicationText = 'Synthetic candidate <for testing only>\nNo real employer or account';
const items = [
  { id: 'application', worker: 'browser.application', input: { text: applicationText, fault: 'after-write' } },
  { id: 'document', worker: 'script.document', input: { text: '  Synthetic   handoff summary.  ' } },
];
const instance = await startInstance();
const { n8n, worker } = instance;
let browser;

try {
  const credentialId = await instance.createRuntimeCredential(credentialName);
  async function publish(phase, options) {
    const path = `hub-worker-journey-${phase}`;
    const { nodes, connections, settings } = workerWorkflow({
      origin: instance.dockerHubOrigin,
      ...(options.resumeItemIds ? { pollSeconds: 1 } : { pollSeconds: 600, maxPasses: 2 }),
      ...options,
    });
    Object.assign(nodes[0], {
      name: 'Receive fixture', type: 'n8n-nodes-base.webhook', webhookId: randomUUID(),
      parameters: { path, httpMethod: 'POST', authentication: 'none', responseMode: 'onReceived', options: {} },
    });
    connections['Receive fixture'] = connections['Manual Trigger'];
    delete connections['Manual Trigger'];
    for (const node of nodes.filter(node => node.credentials)) {
      node.credentials.httpHeaderAuth = { id: credentialId, name: credentialName };
    }
    const draft = await n8n('/api/v1/workflows', {
      method: 'POST', body: {
        name: `Worker journey | ${phase}`, nodes, connections,
        settings: { ...settings, saveDataSuccessExecution: 'all', saveDataErrorExecution: 'all' },
      },
    });
    const published = await n8n(`/api/v1/workflows/${draft.id}/publish`, {
      method: 'POST', body: { versionId: draft.versionId },
    });
    assert.ok(published.active && published.activeVersionId);
    return { id: draft.id, versionId: published.activeVersionId, path };
  }
  async function start(flow) {
    await eventually(`admit ${flow.path}`, async () => {
      try {
        await n8n(`/webhook/${flow.path}`, { method: 'POST', body: {} });
        return true;
      } catch (error) {
        if (!error.unregistered) throw error;
        return false;
      }
    });
    return eventually(`${flow.path} execution`, async () =>
      (await n8n(`/api/v1/executions?workflowId=${flow.id}`)).data[0]);
  }
  function observe(flow, id, expected) {
    return eventually(`${flow.path} ${id}: ${expected}`, async () => {
      const execution = await n8n(`/api/v1/executions/${id}?includeData=true`);
      assert.equal(execution.workflowId, flow.id);
      const last = execution.data?.resultData?.lastNodeExecuted;
      assert.ok(!['error', 'canceled', 'crashed'].includes(execution.status),
        `${flow.path} ended ${execution.status} at ${last}`);
      return execution.status === expected && execution;
    });
  }
  const output = (execution, name) =>
    execution.data.resultData.runData[name].flatMap(attempt => attempt.data.main[0].map(entry => entry.json));
  function versions(execution, { versionId: publishedVersionId }) {
    const executedVersionId = execution.workflowVersionId ?? execution.workflowData?.versionId ?? execution.versionId ?? null;
    if (executedVersionId) assert.equal(executedVersionId, publishedVersionId);
    return { publishedVersionId, executedVersionId };
  }

  const previewFlow = await publish('preview', { items, runPrefix: 'journey' });
  const { id: originId } = await start(previewFlow);
  const origin = await observe(previewFlow, originId, 'waiting');
  assert.equal(origin.data.resultData.lastNodeExecuted, 'Wait for next pass');
  assert.ok(Date.parse(origin.waitTill) > Date.now());
  const [{ id: runId, provider }] = (await worker('/runs')).runs;
  assert.equal(provider.workflowId, previewFlow.id);
  assert.equal(provider.executionId, originId);
  const base = `/runs/${runId}/items`;
  const read = async id => (await worker(`${base}/${id}`, { role: 'runtime' })).item;
  const checkpoint = id => worker(`${base}/${id}/handoff`);
  const [application, document, firstApp, firstDoc] = await Promise.all([
    checkpoint('application'), checkpoint('document'), read('application'), read('document'),
  ]);
  assert.deepEqual([firstApp.status, firstDoc.status], ['waiting_input', 'waiting_input']);
  assert.deepEqual([firstApp.result, firstDoc.result], [null, null]);
  assert.equal(application.request.screen.text, applicationText);

  await instance.restartHub();
  assert.deepEqual(await checkpoint('application'), application);
  assert.deepEqual(await checkpoint('document'), document);
  assert.equal((await observe(previewFlow, originId, 'waiting')).waitTill, origin.waitTill);

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  await instance.openOperator(page);
  await page.evaluate(hash => { location.hash = hash; },
    automationLink(null, { workflow: previewFlow.id, execution: originId, instance: provider.instanceId }));
  const batch = page.getByRole('region', { name: 'Related worker batches' });
  const summary = batch.getByText('Worker batch details', { exact: true });
  await summary.click();
  await batch.getByText(/verified in n8n/).waitFor();
  const link = batch.getByRole('link', { name: new RegExp(`${runId} / application`) });
  assert.equal(await link.getAttribute('href'), workerLink(runId, 'application'));
  await link.click();
  await page.getByRole('heading', { name: 'Review browser checkpoint', exact: true }).waitFor();
  await page.getByText('Application to Automation Hub test site', { exact: true }).waitFor();
  const approval = page.getByRole('textbox', { name: application.request.prompt, exact: true });
  if (process.env.HUB_UI_SCREENSHOTS) await page.screenshot({path: join(process.env.HUB_UI_SCREENSHOTS,'application-checkpoint.png')});
  await approval.fill('approve');
  await page.getByRole('button', { name: 'Record answer', exact: true }).click();
  await page.getByText('Enter the exact approval phrase displayed on this checkpoint.', { exact: true }).waitFor();
  assert.deepEqual(await read('application'), firstApp);
  await approval.fill('SUBMIT TO TEST SITE');
  await page.getByRole('button', { name: 'Record answer', exact: true }).click();
  await page.getByText('Answer recorded.', { exact: true }).waitFor();
  const queued = await read('application');
  assert.equal(queued.status, 'queued');
  assert.equal(queued.attempt, 1);
  assert.equal(queued.result, null);
  assert.deepEqual(await read('document'), firstDoc);

  async function resume(id) {
    const flow = await publish(id, { resumeRunId: runId, resumeItemIds: [id] });
    const { id: executionId } = await start(flow);
    const done = await observe(flow, executionId, 'success');
    assert.deepEqual(output(done, 'Expand run items'), [{ runId, itemId: id }]);
    assert.equal(output(done, 'Create run')[0].run.id, runId);
    const query = new URLSearchParams({ instanceId: provider.instanceId, workflowId: flow.id, executionId, verify: '1' });
    const scoped = await worker(`/scoped?${query}`);
    assert.deepEqual(scoped.runs.map(run => [run.id, run.participation]), [[runId, ['resume']]]);
    assert.equal(scoped.nativeExecution.state, 'verified');
    return { done, workflowId: flow.id, executionId, ...versions(done, flow) };
  }
  const { done: submitted, ...applicationExecution } = await resume('application');
  const applicationPasses = output(submitted, 'Run exact action').filter(row => row.item).map(row => row.item);
  assert.deepEqual(applicationPasses.map(item => [item.id, item.status, item.attempt]), [
    ['application', 'needs_reconciliation', 2], ['application', 'completed', 2],
  ]);
  const receipt = (await read('application')).result;
  assert.equal(receipt.operationId, `${runId}/application`);
  assert.equal(receipt.submittedText, applicationText);
  assert.match(receipt.receiptId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(await read('document'), firstDoc);
  await page.getByText('Result details', { exact: true }).click();
  await page.getByText(receipt.receiptId, { exact: false }).waitFor();

  await page.evaluate(hash => { location.hash = hash; }, workerLink(runId, 'document'));
  await page.getByRole('heading', { name: 'Review requested input', exact: true }).waitFor();
  await page.getByRole('textbox', { name: document.request.prompt, exact: true }).fill('APPROVE DOCUMENT');
  await page.getByRole('button', { name: 'Record answer', exact: true }).click();
  await page.getByText('Answer recorded.', { exact: true }).waitFor();
  const { done: finalized, ...documentExecution } = await resume('document');
  const [{ item: finalizedItem }] = output(finalized, 'Run exact action').filter(row => row.item);
  assert.equal(finalizedItem.attempt, 2);
  assert.equal(finalizedItem.status, 'completed');
  const { result } = finalizedItem;
  assert.equal(result.content, document.request.screen.text);
  assert.equal(result.sha256, createHash('sha256').update(result.content).digest('hex'));
  assert.deepEqual((await read('application')).result, receipt);
  const preview = page.getByRole('region', {name:'Recorded result'});
  await preview.getByText(result.content, {exact:true}).waitFor();
  await preview.getByText('Result details', {exact:true}).click();
  await preview.getByText(result.sha256, { exact: false }).waitFor();

  console.log(JSON.stringify({
    proof: 'isolated worker journeys', image, runId,
    origin: { workflowId: previewFlow.id, executionId: originId, ...versions(origin, previewFlow), observed: 'waiting' },
    application: { ...applicationExecution, receiptId: receipt.receiptId, attempt: 2, reconciled: true },
    document: { ...documentExecution, filename: result.filename, sha256: result.sha256, attempt: 2 },
  }, null, 2));
} finally {
  await browser?.close();
  await instance.stop();
}
