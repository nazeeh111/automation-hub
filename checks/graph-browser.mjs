import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';

const stamp = '2026-12-07T23:55:00.000Z';
const graphName = 'Daily queue digest';
const makeNode = (name, type, x, y, extra) => ({
  id: name, name, type: `n8n-nodes-base.${type}`, typeVersion: 1, position: [x, y], ...extra,
});
const routeTo = (node, index = 0) => ({ node, index, type: 'main' });
const links = (...outputs) => ({ main: outputs });
const makeWorkflow = (id, name, nodes, connections, versionId = 'v1') => ({
  id, name, nodes, connections, versionId, activeVersionId: versionId, active: true, updatedAt: stamp,
  settings: { timezone: 'Etc/UTC' },
});
const makeRun = (id, workflow, status, resultData, extra) => ({
  id, workflowId: workflow.id, status, mode: 'trigger', startedAt: stamp, stoppedAt: stamp,
  workflowData: workflow, ...(resultData && { data: { resultData } }), ...extra,
});

function fixtures() {
  const schedule = makeNode('Every weekday', 'scheduleTrigger', 0, 90, {
    parameters: { rule: { interval: [{ field: 'cronExpression', expression: '0 9 * * 1-5' }] } },
  });
  const summary = makeNode('Queue summary', 'set', 264, 90);
  const prior = makeWorkflow('queue', graphName, [schedule, summary], { [schedule.name]: links([routeTo(summary.name)]) });
  const current = makeWorkflow('queue', graphName, [schedule, makeNode('Current draft summary', 'set', 264, 90)],
    { [schedule.name]: links([routeTo('Current draft summary')]) }, 'v2');
  current.activeVersionId = 'v1';

  const branchName = 'Route incoming tickets';
  const branch = makeWorkflow('tickets', branchName, [
    makeNode('Receive tickets', 'manualTrigger', 0, 110),
    makeNode('Requires review', 'if', 248, 110),
    makeNode('Prepare review', 'set', 496, 22),
    makeNode('Log routine ticket', 'set', 496, 198, { disabled: true }),
    makeNode('Review receipt', 'merge', 744, 110),
  ], {
    'Receive tickets': links([routeTo('Requires review')]),
    'Requires review': links([routeTo('Prepare review')], [routeTo('Log routine ticket')]),
    'Prepare review': links([routeTo('Review receipt')]),
    'Log routine ticket': links([routeTo('Review receipt', 1)]),
    'Review receipt': links([routeTo('Requires review'), routeTo('Review receipt')]),
  });
  const manyNodes = Array.from({ length: 360 }, (_, index) =>
    makeNode(`Batch stage ${String(index + 1).padStart(3, '0')}`, 'set', (index % 18) * 224, Math.floor(index / 18) * 108));
  const large = makeWorkflow('batch', 'Batch review', manyNodes,
    Object.fromEntries(manyNodes.slice(0, -1).map((node, index) => [node.name, links([routeTo(manyNodes[index + 1].name)])])));
  const runs = [
    makeRun('42', prior, 'success', {
      runData: { 'Queue summary': [{ data: { main: [[{ json: { count: 7, message: 'Queue checked' } }]] } }] },
    }),
    makeRun('43', branch, 'error', {
      runData: {
        'Receive tickets': [{ data: { main: [[{ json: { count: 4 } }]] } }],
        'Requires review': [{ source: [{ previousNode: 'Receive tickets' }], data: { main: [[], []] } }],
        'Prepare review': [{ executionStatus: 'error', source: [{ previousNode: 'Requires review' }], data: { main: [[{
          binary: {
            report: { fileName: 'review.txt', mimeType: 'text/plain', fileSize: 7, fileExtension: 'txt' },
            counts: { fileName: 'totals.json', mimeType: 'application/json', fileExtension: 'json',
              data: Buffer.from(JSON.stringify({count: 84, status:'blocked', note:'fixture-private-note'})).toString('base64') },
          },
        }]] } }],
      },
      error: { name: 'ApplicationError', node: { name: 'Prepare review' }, message: 'Review field is required', httpCode: 422 },
    }),
    makeRun('44', branch, 'success', {
      runData: { 'Receive tickets': [{ data: { main: [[{ json: { count: 4 } }]] } }] },
    }, { redactionInfo: { isRedacted: true } }),
    makeRun('45', branch, 'error'),
    makeRun('46', branch, 'running'),
  ];
  return { workflows: [current, branch, large], runs, prior };
}

const viewport = page => page.getByRole('region', { name: 'Workflow diagram; scroll to pan' });
const nodeButton = (page, name) => viewport(page).getByRole('button', { name: new RegExp(`^${name},`) });
const inspector = page => page.locator('.hub-graph-inspector');
const exact = (scope, text) => scope.getByText(text, { exact: true });

async function setTheme(page, theme) {
  await page.emulateMedia({ colorScheme: theme });
  await page.waitForFunction(theme => getComputedStyle(document.documentElement).colorScheme === theme, theme);
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map(animation => animation.finished)));
}

async function verifyContrast(page) {
  const samples = await page.evaluate(() => {
    function luminance(color) {
      const channels = color.match(/\d+(?:\.\d+)?/g).slice(0, 3).map(Number).map(value => {
        const channel = value / 255;
        return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
      });
      return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
    }
    function measure(element, property, backdrop, minimum) {
      const colors = [getComputedStyle(element)[property], getComputedStyle(backdrop).backgroundColor];
      const values = colors.map(luminance);
      const ratio = (Math.max(...values) + .05) / (Math.min(...values) + .05);
      return { selector: element.tagName, colors, ratio, minimum };
    }
    const samples = [];
    for (const node of document.querySelectorAll('.hub-graph-node')) {
      samples.push(measure(node.querySelector('strong'), 'color', node, 4.5));
      samples.push(measure(node.querySelector('small'), 'color', node, 4.5));
      samples.push(measure(node, 'borderTopColor', node.closest('.hub-graph-viewport'), 3));
      if (node.matches(':focus-visible')) samples.push(measure(node, 'outlineColor', node.closest('.hub-graph-viewport'), 3));
      for (const port of node.querySelectorAll('.hub-graph-port')) {
        samples.push(measure(port, 'borderTopColor', node, 3));
      }
    }
    for (const path of document.querySelectorAll('.hub-graph-edges > path')) {
      samples.push(measure(path, 'stroke', path.closest('.hub-graph-viewport'), 3));
    }
    for (const cell of document.querySelectorAll('.hub-graph-inspector :is(dt, dd), .hub-graph-inspector header p')) {
      samples.push(measure(cell, 'color', cell.closest('.hub-graph-output, .hub-graph-inspector'), 4.5));
    }
    for (const text of document.querySelectorAll('.run-pair :is(strong, span, small)')) {
      // File names are nested in a transparent metadata line. The card
      // paints the background for the line and its child text alike.
      const card = text.closest('.run-pair > div');
      if (!/^rgb\(/.test(getComputedStyle(card).backgroundColor)) throw new Error('Expected an opaque run card');
      samples.push(measure(text, 'color', card, 4.5));
    }
    return samples.filter(sample => sample.ratio < sample.minimum);
  });
  return samples;
}

test('the production graph preserves execution topology, safe node evidence, and responsive navigation', { timeout: 60000 }, async () => {
  const { workflows, runs, prior } = fixtures();
  const root = resolve('test-results/graph');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'private-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('HUB_')));
  Object.keys(env).forEach(key => { delete process.env[key]; });
  const engine = createServer((request, response) => {
    const { pathname: path, searchParams } = new URL(request.url, 'http://127.0.0.1');
    const workflowId = searchParams.get('workflowId');
    const status = searchParams.get('status');
    const records = {
      '/api/v1/workflows': { data: workflows, nextCursor: null },
      '/api/v1/executions': { data: runs.filter(run => (!workflowId || run.workflowId === workflowId) &&
        (!status || run.status === status)), nextCursor: null },
      '/api/v1/workflows/queue/versions': { data: [prior], nextCursor: null },
      '/api/v1/workflows/queue/versions/v1': { ...prior, workflowId: 'queue' },
      ...Object.fromEntries(workflows.map(item => [`/api/v1/workflows/${item.id}`, item])),
      ...Object.fromEntries(runs.map(item => [`/api/v1/executions/${item.id}`, item])),
    };
    if (!Object.hasOwn(records, path)) return response.writeHead(404).end();
    response.setHeader('Content-Type', 'application/json').end(JSON.stringify(records[path]));
  });
  let browser, hub;
  const capture = process.env.GRAPH_CAPTURE === '1' ? async (page, title) =>
    page.screenshot({ path: join(root, `${title}.png`) }) : async () => {};

  try {
    await new Promise(done => engine.listen(0, '127.0.0.1', done));
    process.env.HUB_DATA_DIR = directory;
    process.env.HUB_PORT = '0';
    process.env.HUB_N8N_URL = `http://127.0.0.1:${engine.address().port}`;
    process.env.HUB_N8N_API_KEY = 'browser-fixture-key';
    process.env.HUB_N8N_ARTIFACT_PREVIEWS = '1';
    process.env.HUB_WORKER_FIXTURES = '1';
    process.env.HUB_N8N_INSTANCE_ID = 'graph-fixture';
    const { startHub } = await import('../hub/service.mjs');
    hub = await startHub();
    const token = (await readFile(join(directory, 'ui.token'), 'utf8')).trim();
    // Seed the attention inbox before the sidebar's first observation. Hash navigation
    // keeps that sidebar mounted, and its next poll is as long as the locator timeout.
    const runtime = (await readFile(join(directory, 'runtime.token'), 'utf8')).trim();
    async function report(path, body) {
      const result = await fetch(`${hub.origin}/api/workers${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${runtime}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.ok(result.ok, await result.text());
    }
    await report('/runs', {
      runId: 'queue-fixture',
      provider: { workflowId: 'queue', executionId: '42' },
      items: ['first', 'second'].map(id => ({
        id, worker: 'script.normalize', input: { text: `Review queue digest, batch item ${id}`, review: true },
      })),
    });
    await report('/runs/queue-fixture/items/second/step', { revision: 0 });

    const route = (workflow, id) => `${hub.origin}/#automations?workflow=${workflow}${id ? `&execution=${id}` : ''}`;
    browser = await chromium.launch(env.HUB_UI_CHANNEL ? { channel: env.HUB_UI_CHANNEL } : {});
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
    const page = await context.newPage();
    await page.clock.install();
    const pageErrors = [];
    const contrastErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.setDefaultTimeout(5000);
    await page.goto(`${hub.origin}/#session=${encodeURIComponent(token)}`);
    const rail = page.getByRole('complementary', { name: 'Automation index' });
    const graphWorkflow = rail.getByRole('link', { name: graphName, exact: true });
    await graphWorkflow.waitFor();
    await page.getByRole('heading', { name: 'Workflow library' }).waitFor();
    const inbox = rail.getByRole('link', { name: 'Needs you 2', exact: true });
    await capture(page, 'automation-hub-library');
    await inbox.click();
    const failed = page.getByRole('link', { name: /Route incoming tickets.*Inspect failure/ });
    assert.match(await failed.getAttribute('href'), /workflow=tickets&execution=43&instance=n8n-/);
    await failed.click();
    await page.getByRole('heading', { name: 'Route incoming tickets', exact: true }).waitFor();
    assert.match(page.url(), /execution=43/);
    await rail.getByRole('link', { name: 'Automation Hub', exact: true }).click();
    await rail.getByRole('button', { name: `Favorite ${graphName}` }).click();
    await rail.getByRole('button', { name: `Unfavorite ${graphName}` }).waitFor();
    await page.reload();
    await rail.getByRole('button', { name: `Unfavorite ${graphName}` }).waitFor();

    await page.goto(route('queue', '42'));
    await exact(inspector(page), 'Queue checked').waitFor();
    assert.equal(await nodeButton(page, 'Queue summary').getAttribute('aria-pressed'), 'true');
    assert.match(await inspector(page).textContent(), /Execution 42 · Version v1/);
    assert.equal(await page.getByRole('group', { name: 'Recorded execution trace' }).count(), 0);
    assert.equal(await viewport(page).getByText('Current draft summary').count(), 0);
    assert.equal(await viewport(page).locator('svg.hub-graph-edges > path[data-incident="true"]').count(), 1);

    const progress = page.getByRole('region', { name: 'Related worker batches' });
    await progress.getByRole('heading', { name: 'Needs you' }).waitFor();
    await exact(page.getByRole('region', { name: 'Automation summary' }), 'Projected from n8n schedule').waitFor();
    await inbox.waitFor();
    const action = progress.getByRole('link', { name: /queue-fixture \/ second/ });
    assert.equal(await action.getAttribute('href'), '#automations?view=workers&run=queue-fixture&item=second');
    await setTheme(page, 'light');
    await capture(page, 'automation-hub-needs-you');
    await action.click();
    await page.getByRole('heading', { name: 'Review requested input' }).waitFor();
    assert.match(page.url(), /run=queue-fixture&item=second$/);
    await page.goto(route('queue', '42'));
    await exact(inspector(page), 'Queue checked').waitFor();

    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      await nodeButton(page, 'Queue summary').focus();
      contrastErrors.push(...(await verifyContrast(page)).map(sample => ({ theme, ...sample })));
      await capture(page, `execution-42-${theme}`);
      await page.keyboard.press('ArrowLeft');
      assert.equal(await nodeButton(page, 'Every weekday').evaluate(node => document.activeElement === node), true);
      await page.keyboard.press('Enter');
      await exact(inspector(page), 'No evidence was returned for this node.').waitFor();
      await page.keyboard.press('i');
      assert.equal(await inspector(page).getByRole('heading', { name: 'Every weekday' }).evaluate(heading =>
        document.activeElement === heading), true);
      await page.keyboard.press('Escape');
      assert.equal(await viewport(page).locator('button[aria-pressed="true"]').count(), 0);
      assert.equal(await nodeButton(page, 'Every weekday').evaluate(node => document.activeElement === node), true);
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Space');
      await exact(inspector(page), 'Queue checked').waitFor();
    }

    await page.goto(route('queue'));
    await nodeButton(page, 'Current draft summary').waitFor();
    assert.equal(await inspector(page).getByText('Queue checked').count(), 0);
    await page.getByLabel('Snapshot', { exact: true }).selectOption('version:v1');
    await exact(page, 'Published version').waitFor();
    await nodeButton(page, 'Queue summary').waitFor();
    assert.equal(await viewport(page).getByText('Current draft summary').count(), 0);

    await page.goto(route('tickets', '43'));
    await exact(inspector(page), 'Review field is required').waitFor();
    const failedBrief = page.getByRole('region', { name: 'Automation summary' });
    await exact(failedBrief, 'Error in n8n').waitFor();
    await exact(failedBrief, 'External effect unverified').waitFor();
    assert.match(await inspector(page).textContent(), /HTTP 422/);
    await exact(inspector(page), 'review.txt').waitFor();
    await exact(inspector(page), 'Report preview').waitFor();
    await exact(inspector(page), '84').waitFor();
    assert.doesNotMatch(await inspector(page).innerText(), /fixture-private-note/);
    assert.equal(await viewport(page).locator('svg.hub-graph-edges > path').count(), 7);
    assert.equal(await viewport(page).locator('svg.hub-graph-edges > path[data-observed="true"]').count(), 2);
    assert.equal(await viewport(page).locator('.hub-graph-node[data-failed="true"]').count(), 1);
    assert.equal(await viewport(page).locator('.hub-graph-node[data-disabled="true"]').count(), 1);
    await page.getByRole('button', { name: 'Fit graph', exact: true }).click();
    await capture(page, 'branched-failure-dark');
    await setTheme(page, 'light');
    await capture(page, 'branched-failure-light');
    await exact(page, 'Nodes and connections in text').click();
    await exact(page, 'Connects to Log routine ticket · Output 2').waitFor();
    await page.locator('.hub-graph-text').getByRole('button', { name: 'Requires review', exact: true }).click();
    await exact(inspector(page), '0').waitFor();
    await page.locator('.hub-graph-text').getByRole('button', { name: 'View selected node details' }).click();
    assert.equal(await inspector(page).getByRole('heading', { name: 'Requires review' }).evaluate(heading =>
      document.activeElement === heading), true);

    await page.goto(route('tickets', '44'));
    await exact(inspector(page), 'n8n redacted execution data').waitFor();
    assert.equal(await exact(inspector(page), 'Output items').count(), 0);
    const reads = [];
    const countDetails = req => {
      const path = new URL(req.url()).pathname;
      if (path.startsWith('/api/n8n/workflows/tickets')) reads.push(path);
    };
    page.on('request', countDetails);
    const tick = page.waitForResponse(response => new URL(response.url()).pathname === '/api/n8n');
    await page.clock.fastForward(11_000);
    await tick;
    assert.deepEqual(reads, [], 'A finished execution and its workflow history should stay idle between refreshes');
    const manual = page.waitForResponse(res => res.url().endsWith('/executions/44'));
    await page.getByRole('button', { name: 'Refresh snapshot' }).click();
    await manual;
    assert.equal(reads.length, 1, 'Manual refresh reads just the selected snapshot');
    page.off('request', countDetails);
    await page.goto(route('tickets', '45'));
    await exact(inspector(page), 'Execution evidence is unavailable.').waitFor();
    await page.goto(route('tickets', '46'));
    await exact(page.locator('.hub-graph-toolbar-meta'), 'Running in n8n').waitFor();
    await exact(inspector(page), 'n8n has not supplied progress for this node.').waitFor();
    assert.equal(await viewport(page).locator('.hub-graph-node[data-active="true"]').count(), 0);

    const activeRefresh = page.waitForResponse(res => res.url().endsWith('/executions/46'));
    await page.clock.fastForward(5_500);
    assert.ok((await activeRefresh).ok(), 'Running executions still refresh on the fast interval');

    await page.goto(route('batch'));
    await nodeButton(page, 'Batch stage 001').waitFor();
    assert.equal(await viewport(page).locator('.hub-graph-node').count(), 360);
    assert.equal(await viewport(page).locator('.hub-graph-node[tabindex="0"]').count(), 1);
    const width = () => viewport(page).evaluate(element => [element.scrollWidth, element.clientWidth]);
    const [scrollWidth, clientWidth] = await width();
    assert.ok(scrollWidth > clientWidth * 3);
    await nodeButton(page, 'Batch stage 001').press('Shift+ArrowRight');
    assert.ok(await viewport(page).evaluate(element => element.scrollLeft >= 60));
    const frame = await viewport(page).boundingBox();
    const dragX = frame.x + Math.min(frame.width - 18, 280);
    await page.mouse.move(dragX, frame.y + 20);
    await page.mouse.down();
    await page.mouse.move(dragX - 144, frame.y + 20, { steps: 4 });
    await page.mouse.up();
    assert.ok(await viewport(page).evaluate(element => element.scrollLeft >= 200));
    const map = page.getByRole('button', { name: /^Graph overview map/ });
    await map.press('ArrowRight');
    assert.ok(await viewport(page).evaluate(element => element.scrollLeft >= 350));
    await map.click({ position: { x: 10, y: 40 } });
    assert.ok(await viewport(page).evaluate(element => element.scrollLeft <= 200));
    await nodeButton(page, 'Batch stage 001').press('0');
    const [fitWidth, frameWidth] = await width();
    assert.ok(fitWidth <= frameWidth + 1);
    await capture(page, 'large-fitted');
    await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
    const [zoomWidth, zoomFrame] = await width();
    assert.ok(zoomWidth > zoomFrame);
    await page.getByLabel('Jump to node').selectOption('Batch stage 360');
    await inspector(page).getByRole('heading', {name: 'Batch stage 360'}).waitFor();
    await assertNodesInFrame(page, ['Batch stage 360']);
    await viewport(page).evaluate(canvas => canvas.closest('.hub-graph-graphic').scrollIntoView({block:'center'}));
    await capture(page, 'large-selected');
    await assertFittedPage(page);
    assert.deepEqual(pageErrors, []);

    const sample = JSON.parse(await readFile(resolve('hub/sample/evidence.json'), 'utf8'));
    const recorded = sample.workflows.find(({ workflow }) => workflow.id === sample.defaultWorkflowId)
      .executions.find(({ execution }) => execution.id === sample.defaultExecutionId);
    await page.goto(`${hub.origin}/#automations?source=sample`);
    await nodeButton(page, 'Summarize release').waitFor();
    assert.equal(await nodeButton(page, 'Summarize release').getAttribute('aria-pressed'), 'true');
    assert.equal(await viewport(page).locator('svg.hub-graph-edges > path[data-observed="true"]').count(), recorded.result.edges.length);
    await assertNodesInFrame(page, ['Receipt matches\\?', 'Summarize release', 'Count short receipts']);
    const trace = page.getByRole('group', { name: 'Recorded execution trace' });
    const timed = recorded.result.nodes.flatMap(node => node.attempts).filter(attempt => Number.isFinite(attempt.startTime)).length;
    assert.equal(await trace.locator('[data-trace-index]').count(), timed);
    for (const theme of ['light', 'dark']) {
      await setTheme(page, theme);
      contrastErrors.push(...(await verifyContrast(page)).map(sample => ({ theme, source: 'recorded', ...sample })));
      await capture(page, `recorded-execution-${theme}`);
    }
    await trace.getByRole('button', { name: 'Previous recorded attempt' }).click();
    await inspector(page).getByRole('heading', { name: 'Build release CSV' }).waitFor();
    await exact(inspector(page), 'Attempt 1').first().waitFor();
    assert.equal(await nodeButton(page, 'Build release CSV').getAttribute('aria-pressed'), 'true');
    await capture(page, 'recorded-execution-trace');
    await trace.getByRole('button', { name: 'Next recorded attempt' }).click();
    await inspector(page).getByRole('heading', { name: 'Summarize release' }).waitFor();
    const point = await trace.locator('[data-trace-index="4"]').evaluate(line => {
      const x = (Number(line.getAttribute('x1')) + Number(line.getAttribute('x2'))) / 2;
      const y = Number(line.getAttribute('y1'));
      const point = new DOMPoint(x, y).matrixTransform(line.getScreenCTM());
      return [point.x, point.y];
    });
    await page.mouse.click(...point);
    await inspector(page).getByRole('heading', { name: 'Total pieces by depot' }).waitFor();
    await trace.getByRole('button', { name: /^Recorded attempt timeline/ }).press('End');
    await inspector(page).getByRole('heading', { name: 'Prepare recheck queue' }).waitFor();

    {
      // This second execution belongs to the archived sample. Its operator
      // outcome differs even though both n8n statuses are successful.
      const pair = page.getByRole('region', { name: 'Compare executions' });
      const pick = pair.getByRole('combobox', { name: 'Compare with' });
      const reads = [];
      const inspect = request => {
        if (new URL(request.url()).pathname === '/api/sample/n8n/workflows/sample-dispatch/executions/2') {
          reads.push(request.method());
        }
      };
      page.on('request', inspect);
      await pick.focus();
      await pick.press('ArrowDown');
      await pair.getByText(/2 splits with different port counts/).waitFor();
      assert.deepEqual(reads, ['GET']);
      page.off('request', inspect);
      assert(await pick.evaluate(node => node === document.activeElement));
      const first = pair.locator('tbody tr').first();
      assert.match(await first.innerText(), /Receipt matches\?/);
      assert.deepEqual(await first.locator('td').allTextContents(), ['P1 = 6 · P2 = 2', 'P1 = 0 · P2 = 6']);
      assert.match(await pair.innerText(), /Released · Recheck queued/);
      await pair.getByText('Held', { exact: true }).waitFor();
      await pair.getByText('dispatch-release.csv', {exact: true}).waitFor();
      const more = pair.getByRole('button', { name: 'Show all 9 rows' });
      for (const theme of ['light', 'dark']) {
        await setTheme(page, theme);
        await pair.evaluate(node => node.scrollIntoView({ block: 'start' }));
        contrastErrors.push(...(await verifyContrast(page)).map(sample => ({ theme, source: 'compare', ...sample })));
        await capture(page, 'automation-hub-compare-' + theme);
      }
      await more.press('Enter');
      assert.equal(await pair.locator('tbody tr').count(), 9);
      assert.match(await pair.innerText(), /No recorded attempt/);
      await pick.selectOption('');
      assert.equal(await pair.locator('table').count(), 0);
      console.log('Recorded comparison passed. One extra GET, two changed splits, nine differences or gaps.');
      // Model a refresh that retains only the current run. The selection must
      // clear, explain what's missing and stay cleared when history recovers.
      const path = '/api/sample/n8n/workflows/sample-dispatch';
      const { sampleRoute } = await import('../hub/sample/service.mjs');
      const reduced = sampleRoute({ method: 'GET', path });
      reduced.coverage.executions = 'partial';
      reduced.executions = reduced.executions.filter(item => item.id === '1');
      await pick.selectOption('2');
      await pair.getByText('Held', {exact: true}).waitFor();
      await page.route(hub.origin + path, route => route.fulfill({json: reduced}));
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await pair.getByText(/Partial coverage/).waitFor();
      await pair.getByText(/no longer listed/).waitFor();
      assert.equal(await pair.locator('table').count(), 0);
      await page.unroute(hub.origin + path);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await pick.waitFor();
      assert.equal(await pick.inputValue(), '');
      assert.equal(await pair.locator('table').count(), 0);
      console.log('Partial history cleared comparison until explicit reselection.');
    }

    for (const width of [768, 390, 320]) {
      const mobile = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: 'dark', hasTouch: true });
      const touch = await mobile.newPage();
      touch.setDefaultTimeout(5000);
      const authorized = touch.waitForRequest(request => new URL(request.url()).pathname === '/api/n8n');
      await touch.goto(`${hub.origin}/#session=${encodeURIComponent(token)}`);
      await authorized;
      await touch.goto(route('queue', '42'));
      await exact(inspector(touch), 'Queue checked').waitFor();
      if (width < 720) {
        assert.equal(await viewport(touch).isVisible(), false);
        await touch.getByRole('button', { name: 'Workflow graph', exact: true }).tap();
      }
      const canvas = viewport(touch);
      await canvas.waitFor();
      await capture(touch, `execution-42-touch-${width}`);
      await nodeButton(touch, 'Every weekday').tap();
      await exact(inspector(touch), 'No evidence was returned for this node.').waitFor();
      await assertFittedPage(touch);
      await touch.goto(`${hub.origin}/#automations?source=sample`);
      const panel = touch.getByRole('region', { name: 'Compare executions' });
      await panel.getByLabel('Compare with').selectOption('2');
      await panel.getByText('Held', {exact: true}).waitFor();
      await panel.evaluate(node => node.scrollIntoView({ block: 'start' }));
      assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      await assertFittedPage(touch);
      await capture(touch, 'automation-hub-compare-' + width);
      await panel.getByLabel('Compare with').selectOption('');
      if (width === 390) {
        await touch.goto(`${hub.origin}/#automations?source=sample`);
        await touch.getByRole('button', { name: 'Workflow graph', exact: true }).tap();
        await nodeButton(touch, 'Summarize release').waitFor();
        await touch.waitForFunction(() => {
          const button = document.querySelector('.hub-graph-node[aria-pressed="true"]');
          if (!button) return false;
          const frame = button.closest('.hub-graph-viewport').getBoundingClientRect();
          const node = button.getBoundingClientRect();
          return node.left >= frame.left && node.right <= frame.right;
        });
        await capture(touch, 'recorded-execution-touch-390');
        await assertFittedPage(touch);
      }
      await mobile.close();
    }
    assert.deepEqual(contrastErrors, []);
  } finally {
    await browser?.close();
    await hub?.close();
    if (engine.listening) await new Promise(done => engine.close(done));
    await rm(directory, { force: true, recursive: true });
    for (const key of Object.keys(process.env).filter(key => key.startsWith('HUB_'))) delete process.env[key];
    Object.assign(process.env, env);
  }
});

async function assertFittedPage(page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
}

async function assertNodesInFrame(page, names) {
  const frame = await viewport(page).boundingBox();
  for (const name of names) {
    const node = await nodeButton(page, name).boundingBox();
    assert.ok(node.x >= frame.x - 2 && node.x + node.width <= frame.x + frame.width + 2 &&
      node.y >= frame.y - 2 && node.y + node.height <= frame.y + frame.height + 2,
    `${name} is outside the opening diagram view`);
  }
}
