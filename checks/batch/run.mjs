import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { automationLink, workerLink } from '../../hub/ui/routes.mjs';
import { eventually, image, startInstance } from './instance.mjs';
import { batchSize, buildWorkflow, headerAuth, triggerPath } from './workflow.mjs';

const runId = `batch-${randomUUID().slice(0, 12)}`;
const size = 320;
const tailSize = size - batchSize;
const prefix = `/runs/${runId}`;
const itemPath = id => `${prefix}/items/${id}`;
const browserText = 'Synthetic browser checkpoint';
const browserAnswer = 'Confirmed in the Hub browser';
const scriptAnswer = 'Operator supplied replacement';
const normalized = index => `synthetic row ${index}`;
const normalItem = index => ({
  id: `row-${String(index).padStart(3, '0')}`, worker: 'script.normalize',
  input: { text: `  synthetic   row ${index}  ` },
});

async function proof() {
  const instance = await startInstance();
  const { worker, n8n } = instance;
  let browser;
  try {
    const items = [
      { id: 'ask-browser', worker: 'browser.review', input: { text: browserText } },
      { id: 'ask-script', worker: 'script.normalize', input: { text: 'Replace this text', review: true } },
      { id: 'api-recorded', worker: 'api.receipt', input: { text: 'Synthetic recorded write', fault: 'after-write' } },
      { id: 'api-absent', worker: 'api.receipt', input: { text: 'Synthetic absent write', fault: 'before-write' } },
      { id: 'api-plain', worker: 'api.receipt', input: { text: 'Synthetic normal write' } },
      normalItem(0), normalItem(1),
      instance.codex
        ? { id: 'codex', worker: 'codex.fixture', input: { text: 'Synthetic CLI input' } }
        : normalItem(2),
      { id: 'cli-failure', worker: 'codex.fixture', input: { text: 'Synthetic terminal failure' } },
      ...Array.from({ length: tailSize - 1 }, (_, index) => normalItem(index + 3)),
    ];
    assert.equal(new Set(items.map(item => item.id)).size, size);
    const payload = { runId, items };
    const credentialId = await instance.createRuntimeCredential(headerAuth.name);
    const workflow = await n8n('/api/v1/workflows', {
      method: 'POST', body: buildWorkflow({ hubOrigin: instance.dockerHubOrigin, credentialId }),
    });
    const published = await n8n(`/api/v1/workflows/${workflow.id}/publish`, {
      method: 'POST', body: { versionId: workflow.versionId },
    });
    assert.equal(published.active, true, 'n8n reports the fixture workflow active');
    assert.ok(published.activeVersionId, 'n8n assigned an active version to the fixture');
    const trigger = published.nodes.find(node => node.name === 'Receive batch');
    assert.equal(trigger.parameters.path, triggerPath);
    assert.ok(trigger.webhookId, 'The active trigger retains its registered path');

    const executions = status => n8n(`/api/v1/executions?${new URLSearchParams({
      workflowId: workflow.id, ...(status ? { status } : {}),
    })}`);
    const execution = id => n8n(`/api/v1/executions/${id}?includeData=true`);
    const runData = detail => detail.data.resultData.runData;
    const output = (detail, name, index = 0) =>
      runData(detail)[name][index].data.main[0].map(item => item.json);
    async function observe(id, status, lastNode, timeout) {
      return eventually(`${id}: ${status} at ${lastNode}`, async () => {
        const row = (await executions()).data.find(row => row.id === id);
        if (!row) return null;
        if (['error', 'crashed', 'canceled'].includes(row.status)) {
          const detail = await execution(id);
          const node = detail.data?.resultData?.lastNodeExecuted ?? 'unknown node';
          const code = detail.data?.resultData?.error?.httpCode ?? detail.data?.resultData?.error?.code;
          const safeCode = /^[a-zA-Z0-9_-]{1,40}$/.test(String(code)) ? ` (${code})` : '';
          throw new Error(`n8n execution ${id} ended ${row.status} at ${node}${safeCode}`);
        }
        if (row.status !== status) return null;
        const detail = await execution(id);
        return detail.data?.resultData?.lastNodeExecuted === lastNode ? detail : null;
      }, timeout, 1_000);
    }
    async function launch(phase, known = []) {
      await eventually('published n8n webhook registration', async () => {
        try {
          await n8n(`/webhook/${triggerPath}`, { method: 'POST', body: { ...payload, phase } });
          return true;
        } catch (error) {
          // Only retry a definitive "not registered"; never retry an uncertain admission.
          if (!error.unregistered) throw error;
          return false;
        }
      }, 5_000);
      const unseen = row => !known.includes(row.id);
      // The default list omits running executions. Check it second in case the run has already left that state.
      const row = await eventually(`${phase}: n8n admitted webhook execution`, async () =>
        (await executions('running')).data.find(unseen) ?? (await executions()).data.find(unseen));
      return row.id;
    }
    const post = (route, body, role = 'ui', status = 200) => worker(route, { method: 'POST', body, role, status });
    const read = async id => (await worker(itemPath(id), { role: 'runtime' })).item;
    const readRun = async () => (await worker(`${prefix}?limit=1`)).run;

    const began = await launch('begin');
    const firstWait = await observe(began, 'waiting', 'Wait for operator answers', 60_000);
    assert.equal(output(firstWait, 'Split item identities').length, size);
    assert.equal(output(firstWait, 'Step exact item').length, batchSize);
    assert.ok(Date.parse(firstWait.waitTill) > Date.now(), 'n8n persisted the timed wait');
    const initial = await readRun();
    assert.deepEqual(initial.counts,
      { completed: 4, waiting_input: 2, needs_reconciliation: 2, queued: tailSize });
    const { instanceId } = initial.provider;
    assert.deepEqual(initial.provider, { instanceId, workflowId: workflow.id, executionId: began, evidence: 'runtime_reported' });
    const scope = (fields = {}, options) => worker(`/scoped?${new URLSearchParams({ instanceId, workflowId: workflow.id, ...fields })}`, options);
    const limited = await scope({ executionId: began, verify: '1' });
    assert.deepEqual(limited.counts, initial.counts);
    assert.deepEqual(limited.attention.map(item => item.itemId), ['api-absent', 'api-recorded', 'ask-browser', 'ask-script']);
    assert.deepEqual(limited.runs[0].participation, ['origin']);
    assert.equal(limited.nativeExecution.state, 'verified');
    assert.equal(limited.nativeExecution.executionId, began);
    if (limited.nativeExecution.versionId) assert.equal(limited.nativeExecution.versionId, published.activeVersionId);
    await scope({ executionId: began, verify: '1' }, { role: 'runtime', status: 403 });
    assert.deepEqual((await scope({ instanceId: 'another-instance', executionId: began })).runs, []);
    assert.deepEqual((await scope({ workflowId: 'another-workflow', executionId: began })).runs, []);

    const duplicateItems = { runId: `${runId}-duplicate`, items: [items[0], items[0]] };
    await post('/runs', duplicateItems, 'runtime', 400);
    assert.deepEqual((await worker('/runs')).runs.map(run => run.id), [runId]);
    const changedItems = [{ ...items[0], input: { text: 'Different synthetic input' } }, ...items.slice(1)];
    const provider = { workflowId: workflow.id, executionId: began };
    await post('/runs', { runId, items: changedItems, provider }, 'runtime', 409);
    await post('/runs', { ...payload, provider: { ...provider, executionId: 'different' } }, 'runtime', 409);
    await post('/runs', { ...payload, provider }, 'runtime');
    assert.deepEqual(await readRun(), initial);

    const handoffRoute = id => `${itemPath(id)}/handoff`;
    const requests = await Promise.all(['ask-browser', 'ask-script'].map(id => worker(handoffRoute(id))));
    const savedEffects = await Promise.all(['api-recorded', 'api-absent'].map(read));
    await instance.restartHub();
    assert.deepEqual(await readRun(), initial);
    assert.deepEqual(await Promise.all(['api-recorded', 'api-absent'].map(read)), savedEffects);
    assert.deepEqual(await Promise.all(['ask-browser', 'ask-script'].map(id => worker(handoffRoute(id)))), requests);
    const stillWaiting = await observe(began, 'waiting', 'Wait for operator answers');
    assert.equal(stillWaiting.waitTill, firstWait.waitTill);

    const [browserRequest, scriptRequest] = requests;
    assert.equal(browserRequest.request.kind, 'browser');
    assert.deepEqual(browserRequest.request.screen, { title: 'Review text', text: browserText });
    assert.equal(scriptRequest.request.kind, 'input');
    const answer = (checkpoint, value) => ({ revision: checkpoint.revision, requestId: checkpoint.request.id, answer: value });
    await post(`${itemPath('ask-script')}/input`, answer(browserRequest, browserAnswer), 'ui', 409);
    await post(`${itemPath('ask-browser')}/input`, answer(browserRequest, browserAnswer), 'runtime', 403);
    assert.equal((await read('ask-browser')).status, 'waiting_input');
    assert.equal((await read('ask-script')).status, 'waiting_input');

    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10_000);
    await instance.openOperator(page);
    const rail = page.getByRole('complementary', { name: 'Automation index', exact: true });
    await rail.getByRole('link', { name: workflow.name, exact: true }).click();
    const [railBox, mainBox] = await Promise.all([rail.boundingBox(), page.getByRole('main').boundingBox()]);
    assert.ok(railBox && mainBox && railBox.x < mainBox.x, 'The desktop workflow rail is to the left of the main view');
    assert.equal(await page.getByRole('link', { name: /^(Calendar|Passwords)$/ }).count(), 0);
    const batch = page.getByRole('region', { name: 'Related worker batches' });
    const details = batch.getByText('Worker batch details', { exact: true });
    await details.click();
    await batch.getByText('Runtime-reported correlation.', { exact: false }).waitFor();
    assert.equal(await batch.getByText(/verified in n8n/).count(), 0, 'The workflow view does not claim execution verification');
    const executionLink = automationLink(null, { workflow: workflow.id, execution: began, instance: instanceId });
    await page.evaluate(hash => { location.hash = hash; }, executionLink);
    await batch.getByText(/verified in n8n/).waitFor({ state: 'attached' });
    await details.click();
    await batch.getByText(/verified in n8n/).waitFor();
    assert.equal(new URL(page.url()).hash, executionLink);
    const exactBrowser = batch.getByRole('link', { name: new RegExp(`${runId} / ask-browser$`) });
    assert.equal(await exactBrowser.getAttribute('href'), workerLink(runId, 'ask-browser'));
    const inbox = page.getByRole('region', { name: 'Needs you' });
    async function openInbox() {
      await rail.getByRole('link', { name: /^Needs you(?:\s*\d+\+?)?$/ }).click();
      await page.getByRole('heading', { name: 'Needs you', level: 1, exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, automationLink('attention'));
    }
    await openInbox();
    const scriptRow = inbox.getByRole('listitem').filter({ hasText: `${runId} / ask-script` });
    await scriptRow.getByRole('button', { name: 'Answer here', exact: true }).click();
    await scriptRow.getByRole('textbox', { name: scriptRequest.request.prompt, exact: true }).fill(scriptAnswer);
    await scriptRow.getByRole('button', { name: 'Record answer', exact: true }).click();
    await inbox.getByText(`${runId} / ask-script: Answer recorded.`, { exact: true }).waitFor();
    const recordedRow = inbox.getByRole('listitem').filter({ hasText: `${runId} / api-recorded` });
    await recordedRow.getByRole('button', { name: 'Check durable receipt', exact: true }).click();
    await inbox.getByText(`${runId} / api-recorded: Matching receipt found.`, { exact: true }).waitFor();
    async function answerFromInbox(id, checkpoint, value, expectedText) {
      await inbox.getByRole('link').filter({ hasText: `${runId} / ${id}` }).click();
      await page.getByRole('heading', { name: checkpoint.request.kind === 'browser' ? 'Review browser checkpoint' : 'Review requested input', exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, workerLink(runId, id));
      if (expectedText) await page.getByText(expectedText, { exact: true }).waitFor();
      await page.getByRole('textbox', { name: checkpoint.request.prompt, exact: true }).fill(value);
      await page.getByRole('button', { name: 'Record answer', exact: true }).click();
      await page.getByText('Answer recorded.', { exact: true }).waitFor();
    }
    const waitingBrowser = await read('ask-browser');
    assert.equal(waitingBrowser.status, 'waiting_input', 'The script answer did not resolve the browser checkpoint');
    const queuedScript = await read('ask-script');
    assert.equal(queuedScript.status, 'queued');
    assert.equal(queuedScript.attempt, 1);
    await answerFromInbox('ask-browser', browserRequest, browserAnswer, browserText);
    const queuedBrowser = await read('ask-browser');
    assert.equal(queuedBrowser.status, 'queued');
    assert.equal(queuedBrowser.attempt, 1);
    assert.deepEqual(await read('ask-script'), queuedScript, 'The browser answer changed only its exact item');
    assert.equal((await observe(began, 'waiting', 'Wait for operator answers')).waitTill, firstWait.waitTill);

    // Only observe after the UI answers; n8n's own timed Wait and exact GETs
    // advance this execution. The driver never calls a handoff resume URL.
    const secondWait = await observe(began, 'waiting', 'Wait for cancellation action', 145_000);
    assert.ok(secondWait.waitTill, 'n8n persisted the separate cancellation wait');
    const captured = new URL(output(secondWait, 'Capture cancellation resume URL')[0].resumeUrl);
    assert.equal(captured.pathname, `/webhook-waiting/${began}`);
    const poll = output(secondWait, 'Observe answered item').map(({ item }) => [item.id, item.status]);
    assert.deepEqual(poll, [['ask-browser', 'queued'], ['ask-script', 'queued']]);
    const browserDone = await read('ask-browser');
    const scriptDone = await read('ask-script');
    assert.deepEqual(browserDone.result, { confirmedText: browserAnswer });
    assert.deepEqual(scriptDone.result, { normalized: scriptAnswer });
    assert.ok([browserDone, scriptDone].every(item => item.status === 'completed' && item.attempt === 2));
    const recorded = output(secondWait, 'Observe recorded receipt item')[0].item;
    const absent = output(secondWait, 'Reconcile absent receipt')[0].item;
    const repeated = output(secondWait, 'Repeat only proven absent write')[0].item;
    assert.equal(recorded.status, 'completed');
    assert.equal(recorded.attempt, 1);
    assert.equal(recorded.result.text, items[2].input.text);
    assert.equal(absent.status, 'retryable');
    assert.equal(absent.error.code, 'WORKER_RECEIPT_ABSENT');
    assert.equal(absent.attempt, 1);
    assert.equal(repeated.status, 'completed');
    assert.equal(repeated.attempt, 2);
    assert.equal(repeated.result.text, items[3].input.text);
    const retained = await Promise.all(items.slice(0, batchSize).map(item => read(item.id)));
    assert.deepEqual((await readRun()).counts, { completed: batchSize, queued: tailSize });
    const lastId = items.at(-1).id;
    assert.equal((await read(lastId)).attempt, 0);

    async function operateRun(action, confirmation, notice) {
      await page.getByRole('heading', { name: `Worker run: ${runId}`, exact: true }).waitFor();
      await page.getByRole('button', { name: action, exact: true }).click();
      await page.getByRole('button', { name: confirmation, exact: true }).click();
      await page.getByText(notice, { exact: true }).waitFor();
    }
    await page.getByRole('button', { name: 'Back to worker run', exact: true }).click();
    await operateRun('Cancel run', 'Confirm cancellation', 'Run status: canceled.');
    const canceled = await readRun();
    assert.equal(canceled.status, 'canceled');
    assert.deepEqual(canceled.counts, { completed: batchSize, canceled: tailSize });
    await n8n(`${captured.pathname}/cancellation${captured.search}`, { method: 'POST', body: {} });
    const ended = await observe(began, 'success', 'Observe canceled run');
    assert.equal(output(ended, 'Observe canceled run')[0].run.status, 'canceled');
    assert.equal(runData(ended)['Step exact item'].length, 1);
    assert.equal((await read(lastId)).attempt, 0);

    await operateRun('Restart run', 'Confirm restart', 'Run status: active.');
    const reopened = await readRun();
    assert.deepEqual(reopened.counts, { completed: batchSize, queued: tailSize });
    assert.deepEqual(await Promise.all(items.slice(0, batchSize).map(item => read(item.id))), retained);
    const continued = await launch('continue', [began]);
    const finalExecution = await observe(continued, 'success', 'Observe completed batch run', 180_000);
    assert.equal(output(finalExecution, 'Register exact run')[0].run.id, runId);
    assert.equal(output(finalExecution, 'Register exact run')[0].run.createdAt, initial.createdAt);
    const finalBranches = runData(finalExecution)['Step exact item'];
    assert.equal(finalBranches.length, size / batchSize);
    assert.ok(finalBranches.every(task => task.data.main[0].length === batchSize));
    assert.equal(output(finalExecution, 'Observe completed batch run')[0].run.status, 'finished');
    assert.deepEqual(await Promise.all(items.slice(0, batchSize).map(item => read(item.id))), retained);
    const final = await readRun();
    assert.deepEqual(final.counts, { completed: size - 1, failed: 1 });
    const participation = await scope();
    assert.deepEqual(participation.runs.map(run => [run.id, run.participation]), [[runId, ['origin', 'resume']]]);
    assert.deepEqual(participation.counts, final.counts);
    const resumedScope = await scope({ executionId: continued, verify: '1' });
    assert.deepEqual(resumedScope.runs[0].participation, ['resume']);
    assert.equal(resumedScope.nativeExecution.state, 'verified');
    assert.equal(resumedScope.nativeExecution.executionId, continued);

    let nextCursor = null;
    const rows = [];
    do {
      const query = new URLSearchParams({ limit: '100' });
      if (nextCursor) query.set('after', nextCursor);
      const batch = await worker(`${prefix}?${query}`, { role: 'runtime' });
      rows.push(...batch.items);
      nextCursor = batch.nextCursor;
    } while (nextCursor);
    assert.deepEqual(rows.map(item => item.id), items.map(item => item.id).sort());
    for (const row of rows) {
      if (row.id.startsWith('row-')) {
        assert.deepEqual(row.result, { normalized: normalized(Number(row.id.slice(4))) });
        assert.equal(row.attempt, 1);
      }
    }
    const failure = rows.find(row => row.id === 'cli-failure');
    assert.equal(failure.status, 'failed');
    assert.equal(failure.attempt, 1);
    assert.equal(failure.result, null);
    assert.equal(failure.error.code, 'CODEX_EXEC_FAILED');
    if (instance.codex) {
      assert.deepEqual(rows.find(row => row.id === 'codex').result,
        { label: 'fixture-reviewed', provider: 'local-responses-fixture' });
    }
    assert.deepEqual(await worker('/needs-you'), { items: [], nextCursor: null });
    const ledger = (await worker('/runs')).runs;
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].id, runId);

    await instance.restartHub();
    assert.deepEqual(await readRun(), final);
    assert.deepEqual(await read('cli-failure'), failure);
    assert.deepEqual(await Promise.all(items.slice(0, batchSize).map(item => read(item.id))), retained);
    assert.deepEqual((await scope()).runs.map(run => [run.id, run.participation]), [[runId, ['origin', 'resume']]]);
    const failedItemLink = workerLink(runId, 'cli-failure');
    await page.goto(`${instance.hubOrigin}/${failedItemLink}`);
    await page.getByRole('heading', { name: 'Worker step failed', exact: true }).waitFor();
    await page.getByText(failure.error.message, { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Queue retry', exact: true }).count(), 0);

    return {
      proof: 'mixed-worker-batch',
      recordedAt: new Date().toISOString(),
      source: {
        n8n: 'native disposable Docker instance, public execution API with native node run data',
        hub: 'real macOS Hub service, scoped worker API and rendered UI in Chromium',
        ...(process.platform === 'linux' ? { dockerToHost: 'Linux loopback with runtime Header Auth' }
          : { dockerToMac: 'direct host.docker.internal with runtime Header Auth' }),
        image,
      },
      workflowId: workflow.id,
      publishedVersionId: published.activeVersionId,
      hubRunId: runId,
      items: size,
      initialExecution: {
        id: began, status: ended.status, loopBatches: 1,
        nativeWaits: ['timed operator status check', 'independent cancellation webhook'],
      },
      resumedBatch: { id: continued, status: finalExecution.status, loopBatches: finalBranches.length, batchSize },
      canceledCounts: canceled.counts,
      finalCounts: final.counts,
      hubProcessRestartedDuringNativeWait: true,
      duplicateIdentities: { duplicateItemRejected: true, changedRunRejected: true, sameRunReused: true },
      correlation: {
        exactNativeIds: true, unrelatedScopesEmpty: true, reportedAndVerifiedLabelsInUi: true,
        originAndContinuationDeduplicated: true, durableAcrossHubRestart: true,
      },
      handoffs: {
        browserUi: 1, scriptUi: 1, browserAnswerCompletedHandoffWithoutCallback: true,
        operatorPath: 'Automation index → Needs you → inline script answer, inline receipt check, exact browser worker item',
        desktopRailLeftOfMain: true,
        wrongItemRejected: true, runtimeInputRejected: true,
      },
      receipts: { recordedWriteAttempts: recorded.attempt, initiallyAbsentWriteAttempts: repeated.attempt },
      retainedWithoutRerun: retained.length,
      terminalFailures: { [failure.error.code]: 1 },
      terminalFailureRetainedAcrossHubRestart: true,
      terminalFailureVisibleInUi: true,
      codex: instance.codex ? 'real local CLI, synthetic Responses provider' : 'skipped: executable unavailable',
    };
  } finally {
    try {
      await browser?.close();
    } finally {
      await instance.stop();
    }
  }
}

try {
  console.log(JSON.stringify(await proof(), null, 2));
} catch (error) {
  // Never print child output, credentials, response bodies, or full execution data.
  const frame = error.stack?.match(/\/checks\/batch\/([a-z.]+:\d+:\d+)/)?.[1];
  console.error(`Batch proof failed${frame ? ` (${frame})` : ''}: ${error.message.split('\n')[0]}`);
  process.exitCode = 1;
}
