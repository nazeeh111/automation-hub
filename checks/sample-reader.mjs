import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

test('the recording opens from a file offline and only reads its four saved runs', async () => {
  const file = resolve('Automation-Hub-sample.html');
  assert((await stat(file)).size < 600 * 1024);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ offline: true, reducedMotion: 'reduce', colorScheme: 'light',
      viewport: { width: 1440, height: 1060 }, locale: 'en-US', timezoneId: 'UTC' });
    page.setDefaultTimeout(5000);
    const faults = [];
    page.on('request', request => {
      if (!request.url().startsWith('file:')) faults.push(request.url());
    });
    page.on('pageerror', error => faults.push(error.message));
    await page.goto(pathToFileURL(file).href);
    const nav = page.getByRole('navigation', { name: 'Recorded workflows' });
    const panel = page.getByRole('region', { name: 'Compare executions' });
    const choice = panel.getByLabel('Compare with');
    await page.getByText('Reported files', { exact: true }).waitFor();
    const files = page.getByRole('region', { name: 'Automation summary' }).getByText('Reported files').locator('..');
    assert.match(await files.innerText(), /dispatch-release\.csv/);
    if (process.env.GRAPH_CAPTURE) {
      await mkdir('test-results/graph', { recursive: true });
      const node = page.getByRole('complementary', { name: 'Summarize release' });
      await node.getByText('Recorded attempts (1)').click();
      await node.getByText('Attempt 1', { exact: true }).first().waitFor();
      await page.mouse.move(0, 0);
      for (const colorScheme of ['dark', 'light']) {
        await page.emulateMedia({ colorScheme });
        await page.locator('.hub-graph-section').screenshot({
          path: `test-results/graph/automation-hub-dispatch-${colorScheme}.png`,
        });
      }
      await page.setViewportSize({ width: 1280, height: 840 });
    }
    await choice.selectOption('2');
    await panel.getByText('Held', { exact: true }).waitFor();
    await panel.getByText('dispatch-release.csv', { exact: true }).waitFor();
    assert.match(await panel.innerText(), /73 B · Build release CSV · text\/csv · \.csv/);
    assert.equal(await nav.getByRole('link').count(), 3);
    if (process.env.GRAPH_CAPTURE) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: 'test-results/graph/automation-hub-offline.png' });
    }
    await panel.getByRole('button', { name: 'Show all 9 rows' }).press('Enter');
    assert.equal(await panel.locator('tbody tr').count(), 9);
    await page.getByLabel('Snapshot', { exact: true }).selectOption('run:2');
    await page.getByRole('region', { name: 'Automation summary' }).getByText('Terminal output: Held').waitFor();
    assert.equal(await panel.locator('table').count(), 0);
    assert.match(await files.innerText(), /No file metadata/);
    await page.reload();
    await page.getByText('Terminal output: Held', { exact: true }).waitFor();
    await choice.selectOption('1');
    await panel.getByText('dispatch-release.csv', { exact: true }).waitFor();
    for (const width of [768, 390, 320]) {
      await page.setViewportSize({ width, height: 720 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      assert(await nav.getByRole('link').evaluateAll(links => links.every(a => a.clientHeight >= 44)));
    }
    for (const name of ['Build shelf replenishment list', 'Audit transfer ledger']) {
      await nav.getByRole('link', { name }).press('Enter');
      await page.getByRole('heading', { name, level: 1 }).waitFor();
      await page.getByRole('region', { name: 'Automation summary' }).waitFor();
      assert.equal(await panel.count(), 0);
      if (name === 'Build shelf replenishment list') {
        await page.getByRole('button', { name: 'Workflow graph', exact: true }).click();
        await page.getByRole('button', { name: /^Calculate restock quantities/ }).first().click();
        const output = page.getByRole('complementary', { name: 'Calculate restock quantities' });
        for (const aisle of ['Packing', 'Fasteners', 'Safety']) await output.getByText(aisle, { exact: true }).waitFor();
      } else {
        const failure = page.getByRole('complementary', { name: 'Reject ledger close' });
        await failure.getByText('Transfer debits and credits do not balance.', { exact: true }).first().waitFor();
      }
      assert.equal(await page.getByRole('button', { name: /^(Run|Publish|Stop|Retry)$/ }).count(), 0);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    assert.deepEqual(faults, []);
    console.log('Portable dispatch, shelf and ledger reader passed offline. No external requests.');
  } finally {
    await browser.close();
  }
});
