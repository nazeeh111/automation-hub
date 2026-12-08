import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startHub } from '../hub/service.mjs';

const screenshotFolder = process.env.HUB_UI_SCREENSHOTS && resolve(process.env.HUB_UI_SCREENSHOTS);
const title = (page, name) => page.getByRole('heading', { level: 1, name, exact: true });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const view = (page, name) => page.getByRole('navigation', { name: 'Automation views' }).getByRole('link', { name, exact: true });
const workflowRequest = 'Set the processing window after a local schedule trigger';
const calendarEvent = 'Review scheduled runs';
const shortcutLabel = 'Sandbox vault item';
const shortcutURL = 'https://vault.bitwarden.com/#/vault?itemId=12345678-1234-4123-8123-123456789abc';

async function screenshot(page, filename) {
  if (screenshotFolder) await page.screenshot({ path: join(screenshotFolder, `${filename}.png`), fullPage: true });
}

async function assertFits(page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
}

test('the built Hub opens all three destinations and operates on its local records', { timeout: 90_000 }, async () => {
  const parent = resolve('.taste-skill/ui');
  await mkdir(parent, { recursive: true });
  if (screenshotFolder) await mkdir(screenshotFolder, { recursive: true });
  const directory = await mkdtemp(join(parent, 'state-'));
  const mode = process.env.HUB_WORKER_FIXTURES;
  process.env.HUB_WORKER_FIXTURES = '1';
  let hub, browser;
  try {
    hub = await startHub({ directory, port: 0 });
    const token = (await readFile(join(directory, 'ui.token'), 'utf8')).trim();
    const runtime = (await readFile(join(directory, 'runtime.token'), 'utf8')).trim();
    async function worker(path, body) {
      const response = await fetch(`${hub.origin}/api/workers${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${runtime}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      assert.equal(response.status, 200, `Worker fixture operation failed: ${path} (${result.error ?? 'no details'})`);
      return result;
    }
    await worker('/runs', {
      runId: 'daily-review',
      items: [{ id: 'normalize-note', worker: 'script.normalize', input: { text: '  review   queued work  ', review: true } }],
    });
    const checkpoint = await worker('/runs/daily-review/items/normalize-note/step', { revision: 0 });
    assert.equal(checkpoint.item.status, 'waiting_input');
    browser = await chromium.launch(process.env.HUB_UI_CHANNEL ? { channel: process.env.HUB_UI_CHANNEL } : {});
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const page = await desktop.newPage();
    page.setDefaultTimeout(7000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    const inventoryRequest = page.waitForRequest(request => new URL(request.url()).pathname === '/api/n8n');
    await page.goto(`${hub.origin}/#session=${encodeURIComponent(token)}`);
    const firstRequest = await inventoryRequest;
    assert.equal(await firstRequest.headerValue('authorization') === `Bearer ${token}`, true);
    assert.equal(firstRequest.url().includes(token), false);
    await title(page, 'Automations').waitFor();
    assert.equal(page.url(), `${hub.origin}/`);
    assert.equal(await page.evaluate(() => localStorage.length), 0);
    const navigation = page.getByRole('navigation', { name: 'Workspace' });
    assert.deepEqual(await navigation.getByRole('link').allTextContents(), ['Automations', 'Calendar', 'Passwords']);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Skip to content');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'hub-main');
    await page.getByRole('heading', { name: 'Workflow inventory' }).waitFor();
    await page.getByText('Reading workflow inventory…').waitFor({ state: 'hidden' });
    const inbox = page.getByRole('region', { name: 'Needs you' });
    const attentionLink = inbox.getByRole('link', { name: /daily-review \/ normalize-note/ });
    await attentionLink.waitFor();
    await assertFits(page);
    await screenshot(page, 'automations-desktop');
    await attentionLink.click();
    await page.getByRole('heading', { name: 'Worker item: normalize-note', exact: true }).waitFor();
    const checkpointUrl = `${hub.origin}/#automations?view=workers&run=daily-review&item=normalize-note`;
    assert.equal(page.url(), checkpointUrl);
    await page.reload();
    const answer = page.getByRole('textbox', { name: checkpoint.item.request.prompt });
    await answer.waitFor();
    assert.equal(page.url(), checkpointUrl);

    await page.getByRole('link', { name: 'New automation', exact: true }).click();
    await page.getByLabel('What should the workflow do?').fill(workflowRequest);
    await page.getByLabel('Acceptance criteria').fill('The trigger sets the processing window');
    await button(page, 'Record request').click();
    await page.getByText(workflowRequest, { exact: true }).waitFor();
    await page.getByRole('heading', { name: 'Automation request', exact: true }).waitFor();
    await screenshot(page, 'authoring-desktop');

    await page.goto(checkpointUrl);
    await answer.fill('review queued work');
    await screenshot(page, 'worker-handoff-desktop');
    await button(page, 'Record answer').click();
    await page.getByText('Answer recorded.', { exact: true }).waitFor();
    await button(page, 'Back to worker run').click();
    await button(page, 'Cancel run').click();
    await button(page, 'Confirm cancellation').click();
    await page.getByText('Run status: canceled.', { exact: true }).waitFor();
    await button(page, 'Restart run').click();
    await button(page, 'Confirm restart').click();
    await page.getByText('Run status: active.', { exact: true }).waitFor();

    await view(page, 'Activity').click();
    await page.getByRole('list', { name: 'Recorded changes' }).waitFor();
    await screenshot(page, 'activity-desktop');
    await navigation.getByRole('link', { name: 'Calendar' }).click();
    await title(page, 'Calendar').waitFor();
    await button(page, 'New event').click();
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill(calendarEvent);
    await page.getByRole('checkbox', { name: 'All day' }).check();
    await button(page, 'Save event').click();
    await page.getByRole('button', { name: new RegExp(calendarEvent) }).waitFor();
    await assertFits(page);
    await screenshot(page, 'calendar-desktop');

    await navigation.getByRole('link', { name: 'Passwords' }).click();
    await title(page, 'Passwords').waitFor();
    await button(page, 'Add shortcut').click();
    await page.getByLabel('Shortcut label').fill(shortcutLabel);
    await page.getByLabel('Bitwarden item link').fill(shortcutURL);
    await button(page, 'Save shortcut').click();
    const shortcut = page.getByRole('link', { name: shortcutLabel, exact: true });
    await shortcut.waitFor();
    assert.equal(await shortcut.getAttribute('href'), shortcutURL);
    await page.reload();
    await shortcut.waitFor();
    assert.equal(page.url(), `${hub.origin}/#passwords`);
    await screenshot(page, 'passwords-desktop');
    await page.goBack();
    await title(page, 'Calendar').waitFor();
    assert.equal(await navigation.getByRole('link', { name: 'Calendar' }).getAttribute('aria-current'), 'page');
    assert.deepEqual(pageErrors, []);

    for (const viewport of [{ width: 768, height: 1024 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport, hasTouch: true, reducedMotion: 'reduce' });
      const mobile = await context.newPage();
      await mobile.goto(`${hub.origin}/#session=${encodeURIComponent(token)}`);
      for (const name of ['Automations', 'Calendar', 'Passwords']) {
        await mobile.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name }).click();
        await title(mobile, name).waitFor();
        await mobile.getByText(/^(Reading workflow inventory|Loading events|Loading shortcuts)…$/).waitFor({ state: 'hidden' });
        await assertFits(mobile);
        await screenshot(mobile, `${name.toLowerCase()}-${viewport.width}`);
      }
      await context.close();
    }
    const signedOut = await browser.newPage();
    await signedOut.goto(hub.origin);
    await signedOut.getByText('Open Automation Hub from its launcher to start a local session.').waitFor();
  } finally {
    await browser?.close();
    await hub?.close();
    await rm(directory, { force: true, recursive: true });
    if (mode === undefined) delete process.env.HUB_WORKER_FIXTURES;
    else process.env.HUB_WORKER_FIXTURES = mode;
  }
});
