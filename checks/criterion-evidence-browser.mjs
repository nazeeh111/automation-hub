// Run after npm run build. The Author endpoint serves disposable Studio fixtures.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { expect } from '@playwright/test';
import { chromium } from 'playwright';
import { startHub } from '../hub/service.mjs';
import { invocationEvidenceVersion } from '../hub/studio/invocations.mjs';

const criteria = [
  'The normalized record has an identifier.',
  'Both fixture inputs retain their category.',
  'Confirm the configured trigger cadence.',
  'The output contains a timestamp.',
  'The record excludes empty values.',
  'The result has the expected total.',
];
const check = (criterion, fixture, field, expected) => ({
  criterion, case: fixture, node: 'Normalize', field: [field], expected, output: 0, item: 0,
});
const identifier = check(1, 'standard input', 'id', 'record-1');
const categoryA = check(2, 'standard input', 'category', 'A');
const categoryB = check(2, 'alternate input', 'category', 'B');
const emptyValues = check(5, 'standard input', 'emptyValues', []);
const total = { ...check(6, 'standard input', 'total', 2), invocation: 1 };
const result = (assertion, passed = true, actual = assertion.expected) => ({ ...assertion, passed, actual });
const draft = {
  revision: 2, summary: 'Normalize a fixture record.',
  checks: [identifier, categoryA, categoryB, emptyValues, total],
  untestedCriteria: [{ criterion: 3, text: 'Draft paraphrase of trigger cadence.' }],
};
const passed = {
  revision: 2, passed: true, executionId: 'current-fixture', invocationEvidenceVersion,
  checks: [result(categoryA), result(identifier), result({ ...categoryB, expected: 'unplanned expectation' }),
    result({ ...emptyValues, item: 1 }), result(total)],
};
const pending = { action: 'publish', operationId: 'pending-operation', revision: draft.revision, message: 'Pending native publication.' };
const fixtures = [
  { id: 'current', request: 'Current fixture', status: 'tested', test: passed },
  { id: 'failed', request: 'Failed fixture', status: 'test_failed', test: {
    ...passed, passed: false, checks: [...passed.checks.filter(row => row.criterion !== 6), result(total, false, 1)],
  } },
  { id: 'stale', request: 'Stale fixture', status: 'drafted', test: {
    ...passed, revision: 1, executionId: 'stale-fixture', checks: draft.checks.map(assertion => result(assertion)),
  } },
  { id: 'legacy', request: 'Legacy fixture', status: 'tested', evidenceRetest: 'invocation',
    draft: { ...draft, workflow: { connections: {
      Left: { main: [[{ node: 'Normalize' }]] }, Right: { main: [[{ node: 'Normalize' }]] },
    } } },
    test: { revision: 2, passed: true, checks: [result(identifier)] },
  },
  { id: 'http-recovery', request: 'HTTP recovery fixture', status: 'recovery_required', evidenceRetest: 'http',
    recovery: { ...pending, phase: 'create', canRetest: true }, test: passed },
  { id: 'invocation-recovery', request: 'Invocation recovery fixture', status: 'recovery_required', evidenceRetest: 'invocation',
    recovery: { ...pending, phase: 'pause-original', canRetest: true }, test: passed },
  { id: 'activation-recovery', request: 'Activation recovery fixture', status: 'recovery_required', evidenceRetest: 'http',
    recovery: { ...pending, phase: 'publish' }, test: passed },
  { id: 'stage-retry', request: 'Failed staged retest', status: 'test_failed', test: {...passed, passed:false},
    credentialReadiness: {stage:{workflowId:'staged',nativeVersionId:'unbound',operationId:'create-once'},
      requirements:[],held:[],reviews:[]} },
  { id: 'blocked-cutover', request: 'Blocked cutover fixture', status: 'tested', test: passed,
    workflowId: 'source', sourceEditorUrl: 'http://127.0.0.1:15972/workflow/source',
    draft: { ...draft, publicationMode: 'sibling', baselineActive: true, cutover: { versionId: 'observed-version' } } },
  { id: 'projected-source', request: 'Projected source fixture', status: 'tested', test: passed,
    draft: { ...draft, sourceReview: { nodes: [{ node: 'Node 2', fields: ['parameters'] }], workflow: [] } },
    sourceEditorUrl: 'http://127.0.0.1:15972/workflow/fixture' },
];

test('Studio binds each criterion to matching assertions from the exact draft revision', { timeout: 30_000 }, async () => {
  const root = resolve('.data', 'author-fixture');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'criteria-'));
  const writes = [];
  const retested = new Set();
  let hub, browser;
  try {
    hub = await startHub({ directory, port: 0, modules: { author: {
      authorRoute({ method, path, query, body }) {
        if (method !== 'GET') {
          writes.push({ method, path, body });
          const fixture = fixtures.find(({ id }) => path === `/api/author/${id}/test`);
          if (fixture?.recovery?.canRetest && body.revision === draft.revision) {
            retested.add(fixture.id);
            return { id: fixture.id };
          }
          return;
        }
        if (path === '/api/author' && query.get('view') === 'capabilities') {
          return { capabilities: { configured: true, publicationReady: false, isolated: true } };
        }
        if (path === '/api/author' && query.get('view') === 'library') {
          return { requests: fixtures.map(({ id, request, status }) => ({ id, request, status })), nextCursor: null };
        }
        const fixture = fixtures.find(({ id }) => path === `/api/author/${id}`);
        if (fixture) {
          const result = { criteria, draft, ...fixture };
          if (retested.has(fixture.id)) {
            delete result.evidenceRetest;
            result.recovery = { ...fixture.recovery, canRetest: false };
          }
          return result;
        }
      },
    } } });
    const token = await readFile(join(directory, 'ui.token'), 'utf8');
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${hub.origin}/#session=${token}`);
    await page.getByRole('main').getByRole('link', { name: 'Workflows', exact: true }).click();
    await page.getByRole('link', { name: 'Studio', exact: true }).click();

    const evidence = page.getByRole('region', { name: 'Draft and test evidence' });
    const coverage = evidence.getByRole('region', { name: 'Acceptance criteria evidence' });
    const rows = coverage.getByRole('listitem');
    const row = criterion => rows.filter({ has: page.getByText(criterion, { exact: true }) });
    async function open(name) {
      await page.getByRole('button', { name: new RegExp(`^${name}`) }).click();
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    }
    async function expectStates(states) {
      for (const [index, state] of states.entries()) {
        await expect(row(criteria[index]).getByText(state, { exact: true })).toBeVisible();
      }
    }

    await open('Current fixture');
    await expect(rows).toHaveCount(criteria.length);
    for (const [index, text] of criteria.entries()) {
      await expect(rows.nth(index).getByText(text, { exact: true })).toBeVisible();
      await expect(page.getByText(text, { exact: true })).toHaveCount(1);
    }
    await expectStates(['Assertions passed', 'Partial evidence', 'Manual review needed',
      'No assertion planned', 'Not tested', 'Assertions passed']);
    await expect(evidence.getByText('Isolated run passed', { exact: true })).toBeVisible();
    await expect(coverage.getByText(/production behavior is unverified/)).toBeVisible();
    await expect(coverage.getByText('Draft paraphrase of trigger cadence.')).toHaveCount(0);
    if (process.env.HUB_STUDIO_SCREENSHOTS) {
      await mkdir(process.env.HUB_STUDIO_SCREENSHOTS,{recursive:true});
      await coverage.screenshot({path:join(process.env.HUB_STUDIO_SCREENSHOTS,'studio-criterion-evidence.png')});
    }
    await row(criteria[1]).getByText('Review 2 assertions', { exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(row(criteria[1]).getByText(/standard input · Normalize · category/)).toBeVisible();
    await expect(row(criteria[1]).getByText('Observed', { exact: false })).toHaveCount(1);
    await expect(row(criteria[1]).getByText('Passed', { exact: true })).toBeVisible();
    await expect(row(criteria[1]).getByText('No result', { exact: true })).toBeVisible();
    await expect(coverage.getByText('unplanned expectation', { exact: false })).toHaveCount(0);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    await page.getByRole('button', { name: 'All requests' }).click();
    await open('Failed fixture');
    await expect(evidence.getByText('Isolated run failed', { exact: true })).toBeVisible();
    await expect(row(criteria[0]).getByText('Assertions passed', { exact: true })).toBeVisible();
    await expect(row(criteria[5]).getByText('Assertion failed', { exact: true })).toBeVisible();
    await row(criteria[5]).getByText('Review 1 assertion', { exact: true }).click();
    await expect(row(criteria[5]).getByText('Failed', { exact: true })).toBeVisible();
    await expect(row(criteria[5]).getByText(/invocation 2, output 1, item 1/)).toBeVisible();
    await expect(row(criteria[5]).getByText('Expected 2 · Observed 1', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'All requests' }).click();
    await open('Stale fixture');
    await expectStates(['Not tested', 'Not tested', 'Manual review needed',
      'No assertion planned', 'Not tested', 'Not tested']);
    await expect(evidence.getByText('The recorded test is for a different revision.')).toBeVisible();
    await expect(evidence.getByText(/stale-fixture|Isolated run passed|Assertions passed/)).toHaveCount(0);
    await row(criteria[0]).getByText('Review 1 assertion', { exact: true }).click();
    await expect(row(criteria[0]).getByText('Expected "record-1"', { exact: true })).toBeVisible();
    await expect(row(criteria[0]).getByText('Observed', { exact: false })).toHaveCount(0);

    await page.getByRole('button', { name: 'All requests' }).click();
    await open('Legacy fixture');
    await expect(row(criteria[0]).getByText('Not tested', { exact: true })).toBeVisible();
    await expect(evidence.getByText('Invocation evidence needs a retest', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retest reviewed draft' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publish revision' })).toHaveCount(0);

    for (const name of ['HTTP recovery fixture', 'Invocation recovery fixture']) {
      await page.getByRole('button', { name: 'All requests' }).click();
      await open(name);
      const retest = page.getByRole('button', { name: 'Retest reviewed draft' });
      await retest.click();
      await expect(retest).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Review reconciliation' })).toBeVisible();
    }
    await page.getByRole('button', { name: 'All requests' }).click();
    await open('Activation recovery fixture');
    await expect(page.getByRole('button', { name: 'Retest reviewed draft' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Review reconciliation' })).toBeVisible();

    await page.getByRole('button', { name: 'All requests' }).click();
    await open('Failed staged retest');
    await expect(page.getByRole('button', {name:'Retest reviewed draft'})).toBeEnabled();
    await expect(page.getByRole('button', {name:'Build and test'})).toHaveCount(0);

    await page.getByRole('button', { name: 'All requests' }).click();
    await open('Blocked cutover fixture');
    await expect(page.getByRole('button', { name: 'Review cutover' })).toBeDisabled();
    await expect(page.getByRole('link', { name: 'Edit the original workflow in n8n' }))
      .toHaveAttribute('href', 'http://127.0.0.1:15972/workflow/source');
    await expect(page.getByText('observed-version', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'All requests' }).click();
    await open('Projected source fixture');
    await expect(evidence.getByText('Source configuration withheld from Codex')).toBeVisible();
    await expect(evidence.getByText('Node 2 (source order): parameters')).toBeVisible();
    await expect(evidence.getByText(/do not verify that withheld behavior was preserved/)).toBeVisible();
    await expect(evidence.getByRole('link', { name: 'Open source workflow in n8n' }))
      .toHaveAttribute('href', 'http://127.0.0.1:15972/workflow/fixture');
    await expect(evidence.getByText('Isolated run passed', { exact: true })).toBeVisible();
    assert.deepEqual(writes, ['http-recovery', 'invocation-recovery'].map(id => ({
      method: 'POST', path: `/api/author/${id}/test`, body: { revision: draft.revision },
    })));
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await hub?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
