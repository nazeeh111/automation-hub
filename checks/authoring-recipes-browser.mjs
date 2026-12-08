// Run after npm run build. All publisher, Studio, and project data are fixtures.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { expect } from '@playwright/test';
import { chromium } from 'playwright';
import { createAuthor } from '../hub/author/service.mjs';
import * as observer from '../hub/n8n/service.mjs';
import { startHub } from '../hub/service.mjs';
import { authoringRecipes } from '../hub/ui/authoring-recipes.mjs';

const workflowId = 'project-fixture';
const screenshots = process.env.HUB_STUDIO_SCREENSHOTS;
const versionId = 'project-fixture-version';
const executionId = '101';
const definition = {
  name: 'Report project health fixture',
  nodes: [{ id: 'report', name: 'Summarize tasks', type: 'n8n-nodes-base.set', typeVersion: 3.5, position: [0, 0] }],
  connections: {}, settings: {},
};
const report = {
  status: 'blocked',
  summary: '3 open, 1 blocked, 1 overdue, 1 stale',
  counts: { open: 3, blocked: 1, overdue: 1, stale: 1 },
  attentionIds: ['synthetic-blocked', 'synthetic-overdue', 'synthetic-stale'],
};

test('Studio recipe edits, exact publication approval, and instance-bound project report links', { timeout: 45_000 }, async () => {
  assert.deepEqual(authoringRecipes.map(recipe => recipe.id), [
    'opportunities', 'research', 'inbox', 'newsletters', 'ideas', 'project-monitor',
  ]);
  const originalEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('HUB_')));
  for (const key of Object.keys(originalEnv)) delete process.env[key];
  const root = resolve('.data', 'author-fixture');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'recipes-'));
  let workflow, run, draftInput, browser, hub;
  let binding = 'test-publication-binding';
  const writes = [];
  const engine = createServer((request, response) => {
    assert.equal(request.method, 'GET');
    const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
    const list = data => ({ data, nextCursor: null });
    const runs = run && (!searchParams.has('status') || searchParams.get('status') === run.status)
      && (!searchParams.has('workflowId') || searchParams.get('workflowId') === workflowId) ? [run] : [];
    const records = {
      '/api/v1/workflows': list(workflow ? [workflow] : []),
      '/api/v1/executions': list(runs),
      [`/api/v1/workflows/${workflowId}`]: workflow,
      [`/api/v1/workflows/${workflowId}/versions`]: list(workflow ? [workflow] : []),
      [`/api/v1/workflows/${workflowId}/versions/${versionId}`]: workflow && { ...workflow, workflowId },
      [`/api/v1/executions/${executionId}`]: run,
    };
    const record = records[pathname];
    if (!record) return response.writeHead(404).end();
    if (request.headers['x-n8n-api-key'] !== 'fixture-observer-secret') return response.writeHead(403).end();
    response.setHeader('Content-Type', 'application/json').end(JSON.stringify(record));
  });
  const isolatedInstance = 'b'.repeat(64);
  const author = createAuthor({
    studioCapabilities: () => ({ configured: true }),
    createStudioDraft: input => {
      draftInput = input;
      return { summary: 'Summarize project task snapshots.', workflow: definition, checks: [], cases: [] };
    },
    testStudioDraft: () => ({
      passed: true, instanceId: isolatedInstance, executionId: 'isolated-recipe-1', cases: [{ instanceId: isolatedInstance }],
    }),
  }, async () => ({
    identity: binding, instance: 'a'.repeat(64),
    getOrNull: async () => workflow,
    assertDefinition: async (id, expected) => {
      assert.equal(id, workflowId);
      assert.deepEqual(expected, definition);
      return workflow;
    },
    create: async input => {
      writes.push('create');
      workflow = { ...input, id: workflowId, versionId, active: false, activeVersionId: null };
      return workflow;
    },
    publish: async (id, approvedVersion) => {
      writes.push('publish');
      assert.deepEqual([id, approvedVersion], [workflowId, versionId]);
      workflow = { ...workflow, active: true, activeVersionId: approvedVersion };
    },
    executions: async id => {
      assert.equal(id, workflowId);
      return run ? [run].map(({ id, status, startedAt, stoppedAt }) => ({ id, status, startedAt, stoppedAt })) : [];
    },
  }));

  try {
    await new Promise((done, fail) => engine.once('error', fail).listen(0, '127.0.0.1', done));
    const fixtureOrigin = `http://127.0.0.1:${engine.address().port}`;
    Object.assign(process.env, {
      HUB_DATA_DIR: directory, HUB_PORT: '0',
      HUB_N8N_URL: fixtureOrigin, HUB_N8N_API_KEY: 'fixture-observer-secret',
      HUB_AUTHOR_N8N_URL: fixtureOrigin, HUB_AUTHOR_N8N_API_KEY: 'fixture-author-secret',
      HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-author-recipes-fixture',
    });
    hub = await startHub({ modules: { author, n8n: observer } });
    const [token, reporter] = await Promise.all(['ui', 'reporter'].map(role =>
      readFile(join(directory, `${role}.token`), 'utf8')));
    async function api(path, { method = 'GET', bearer = token, status = 200 } = {}) {
      const response = await fetch(`${hub.origin}/api/${path}`, { method, headers: { Authorization: `Bearer ${bearer}` } });
      const value = await response.json();
      assert.equal(response.status, status, JSON.stringify(value));
      return value;
    }
    const inventory = await api('n8n');
    assert.deepEqual(inventory.workflows, []);
    const instanceId = inventory.connection.instanceId;
    assert.match(instanceId, /^n8n-[a-f0-9]+$/);
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    const errors = [];
    const capabilityReads = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (request.url().endsWith('/api/author?view=capabilities')) capabilityReads.push(request.url());
    });
    await page.goto(`${hub.origin}/#session=${token}`);
    await page.getByRole('link', { name: 'Studio', exact: true }).click();
    await expect(page.getByRole('heading',{name:'Automation requests',exact:true})).toBeVisible();
    assert.equal(capabilityReads.length, 0, 'Browsing saved requests must not probe Docker or publication credentials.');
    await page.getByRole('button', { name: 'New request', exact: true }).click();

    const selector = page.getByLabel('Recipe starter (optional)');
    const request = page.getByLabel('What should the workflow do?');
    const criteria = page.getByLabel('Acceptance criteria');
    const existingId = page.getByLabel('Existing n8n workflow ID (optional)');
    await expect(request).toHaveValue('');
    await expect(criteria).toHaveValue('');
    await expect(selector).toBeHidden();
    await request.fill('When a source record changes, validate the input, deliver the approved result and retain its receipt.');
    await criteria.fill('Retain the original source record.');
    await page.getByText('Add a test case', {exact:true}).click();
    await page.getByLabel('Scenario',{exact:true}).selectOption('Lost write reply');
    await page.getByRole('button',{name:'Add to criteria'}).click();
    await expect(criteria).toHaveValue(/^Retain the original source record\.\nIf the destination commits/);
    await expect(page.getByRole('button',{name:'Already in criteria'})).toBeDisabled();
    if (screenshots) {
      await page.getByText('Add a test case',{exact:true}).click();
      await mkdir(screenshots,{recursive:true});
      await page.screenshot({path:join(screenshots,'studio-request.png')});
    }
    await page.getByText('Use a workflow recipe', {exact:true}).click();
    for (const recipe of authoringRecipes) {
      await selector.selectOption(recipe.id);
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('link', { name: 'Download inactive workflow', exact: true }).click(),
      ]);
      const filename = `hub-recipe-${recipe.id}.json`;
      assert.equal(download.suggestedFilename(), filename);
      const path = join(directory, filename);
      await download.saveAs(path);
      const downloaded = JSON.parse(await readFile(path, 'utf8'));
      const terminal = JSON.parse(execFileSync(process.execPath, ['hub/recipes/materialize.mjs', recipe.id], { encoding: 'utf8' }));
      assert.deepEqual(downloaded, terminal);
      assert.equal(downloaded.active, false);
      assert.equal(Object.hasOwn(downloaded, 'id'), false);
      await page.getByRole('button', { name: /Use starter|Replace request and criteria/ }).click();
      await expect(request).toHaveValue(recipe.request);
      await expect(criteria).toHaveValue(recipe.criteria.join('\n'));
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByText('Export from the terminal', { exact: true }).click();
    await expect(page.getByText(/Resources\/hub\/recipes\/materialize\.mjs.*project-monitor/)).toBeVisible();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByText('Export from the terminal', { exact: true }).click();
    await page.setViewportSize({ width: 1280, height: 840 });
    assert.deepEqual((await api('author?view=library')).requests, [], 'Applying starters creates no request.');
    assert.deepEqual(writes, []);

    const opportunity = authoringRecipes[0];
    await selector.selectOption(opportunity.id);
    await page.getByRole('button', { name: 'Replace request and criteria' }).click();
    await request.fill(opportunity.request.replace('30 days', '10 days'));
    const modifiedCriterion = 'An eligible opportunity due exactly 10 days ahead is included.';
    await criteria.fill(modifiedCriterion);
    await page.getByText('Target a workflow by ID',{exact:true}).click();
    await existingId.fill('existing-fixture');
    await selector.selectOption('research');
    await expect(criteria).toHaveValue(modifiedCriterion);
    await expect(existingId).toHaveValue('existing-fixture');
    await page.getByRole('button', { name: 'Record request', exact: true }).click();
    await page.getByRole('heading', { name: 'Acceptance criteria' }).waitFor();
    await page.reload();
    await expect(page.getByText(modifiedCriterion, { exact: true })).toBeVisible();
    const requested = await api(`author/${new URLSearchParams(page.url().split('?')[1]).get('request')}`);
    assert.match(requested.request, /10 days/);
    assert.equal(requested.workflowId, 'existing-fixture');
    assert.equal(requested.operation, null);
    assert.equal(requested.publication, null);
    await page.getByRole('link',{name:'Reuse brief'}).click();
    await page.reload();
    await expect(request).toHaveValue(requested.request);
    await expect(criteria).toHaveValue(modifiedCriterion);
    await expect(existingId).toHaveValue('');
    await criteria.fill('Use a different acceptance condition.');
    await page.getByRole('button',{name:'Record request'}).click();
    await page.getByRole('heading',{name:'Acceptance criteria'}).waitFor();
    const copyId = new URLSearchParams(page.url().split('?')[1]).get('request');
    assert.notEqual(copyId, requested.id);
    const copy = await api(`author/${copyId}`);
    assert.equal(copy.workflowId, null);
    assert.equal(copy.operation, null);
    assert.deepEqual((await api(`author/${requested.id}?view=brief`)), {request:requested.request,criteria:requested.criteria});

    await page.getByRole('button', { name: 'All requests' }).click();
    await page.getByRole('button', { name: 'New request', exact: true }).click();
    await page.getByText('Use a workflow recipe', {exact:true}).click();
    await selector.selectOption('project-monitor');
    await page.getByRole('button', { name: 'Use starter', exact: true }).click();
    await page.getByRole('button', { name: 'Build and test', exact: true }).click();
    const publish = page.getByRole('button', { name: 'Publish revision', exact: true });
    await expect(publish).toBeEnabled({ timeout: 10_000 });
    const detailUrl = page.url();
    const requestId = new URLSearchParams(detailUrl.split('?')[1]).get('request');
    const monitorRecipe = authoringRecipes.find(recipe => recipe.id === 'project-monitor');
    assert.equal(draftInput.request, monitorRecipe.request);
    assert.deepEqual(draftInput.criteria, monitorRecipe.criteria);
    const tested = await api(`author/${requestId}`);
    assert.equal(tested.test.revision, tested.draft.revision);
    assert.deepEqual(writes, []);
    await publish.click();
    await page.getByRole('group', { name: 'publish confirmation' }).getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.deepEqual(writes, []);
    await publish.click();
    await page.getByRole('button', { name: 'Confirm publication' }).click();
    const evidence = page.getByRole('region', { name: 'Publication evidence' });
    await expect(evidence.getByRole('link', { name: workflowId, exact: true })).toBeVisible();
    assert.deepEqual(writes, ['create', 'publish']);

    const monitor = page.getByRole('button', { name: 'Check published workflow' });
    await monitor.click();
    await expect(evidence.getByText('No executions', { exact: true })).toBeVisible();
    const startedAt = new Date().toISOString();
    run = {
      id: executionId, workflowId, status: 'success', mode: 'trigger', startedAt, stoppedAt: startedAt,
      workflowData: workflow,
      data: { resultData: { lastNodeExecuted: 'Summarize tasks',
        runData: { 'Summarize tasks': [{ data: { main: [[{ json: report }]] } }] } } },
    };
    await monitor.click();
    const executionLink = evidence.getByRole('link', { name: `Execution ${executionId}`, exact: true });
    await expect(executionLink).toBeVisible();
    await expect(evidence.getByText('Healthy', { exact: true })).toBeVisible();

    for (const [link, field, id] of [
      [evidence.getByRole('link', { name: workflowId, exact: true }), null, null],
      [evidence.getByRole('link', { name: versionId, exact: true }), 'version', versionId],
      [executionLink, 'execution', executionId],
    ]) {
      const hash = await link.getAttribute('href');
      const fields = new URLSearchParams(hash.split('?')[1]);
      assert.equal(fields.get('instance'), instanceId);
      assert.equal(fields.get('workflow'), workflowId);
      if (field) assert.equal(fields.get(field), id);
      const path = `n8n/workflows/${workflowId}${field ? `/${field}s/${id}` : ''}`;
      const read = page.waitForResponse(response => response.url() === `${hub.origin}/api/${path}`);
      await link.click();
      assert.equal((await read).status(), 200);
      await expect(page.getByRole('region', { name: 'Workflow diagram; scroll to pan' })).toBeVisible();
      if (!field) {
        await page.getByRole('link', {name:'Propose revision'}).click();
        await expect(existingId).toHaveValue(workflowId);
        assert.equal(await existingId.isEditable(), false);
        await request.fill('Revise the selected graph.');
        await criteria.fill('Leave the original intact.');
        await page.getByRole('button',{name:'Record request'}).click();
        await page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).has('request'));
        const saved = await api(`author/${new URLSearchParams(page.url().split('?')[1]).get('request')}`);
        assert.deepEqual(saved.observedWorkflow, {instanceId,versionId});
      }
      await page.goto(detailUrl);
    }
    const projectedRun = await api(`n8n/workflows/${workflowId}/executions/${executionId}`);
    assert.equal(projectedRun.execution.id, executionId);
    assert.equal(projectedRun.result.nodes[0].name, 'Summarize tasks');
    assert.deepEqual(projectedRun.result.nodes[0].preview, [{ status: report.status, summary: report.summary }]);

    const feed = await api('events', { bearer: reporter });
    assert(feed.events.some(event => event.source === 'author' && event.status === 'published'));
    assert(!JSON.stringify(feed).includes('synthetic-blocked'));
    assert(!JSON.stringify(feed).includes(workflowId));
    await api(`n8n/workflows/${workflowId}/executions/${executionId}`, { bearer: reporter, status: 403 });

    binding = 'replaced-publication-binding';
    await page.reload();
    await expect(evidence.getByText(workflowId, { exact: true })).toBeVisible();
    await expect(evidence.getByRole('link')).toHaveCount(0);
    binding = 'test-publication-binding';
    process.env.HUB_AUTHOR_N8N_URL = 'http://127.0.0.1:1';
    assert.equal((await api(`author/${requestId}`)).publication.instanceId, null);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await hub?.close();
    await new Promise(done => engine.close(done));
    await rm(directory, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (key.startsWith('HUB_')) delete process.env[key];
    Object.assign(process.env, originalEnv);
  }
});
