import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { startHub } from '../hub/service.mjs';

async function openWorkspace(browser, origin, token) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
  // The launcher opens the workspace root with only a session fragment.
  await page.goto(`${origin}/#session=${token}`);
  return page;
}

export async function verifyVisualizer(origin, token, workflowName, executionId) {
  const browser = await chromium.launch();
  try {
    const page = await openWorkspace(browser, origin, token);
    const sidebar = page.getByRole('complementary', { name: /index/ });
    await sidebar.getByRole('link', { name: workflowName, exact: true }).click();
    await page.getByRole('heading', { name: workflowName, exact: true }).waitFor();
    const diagram = page.getByRole('region', { name: /workflow diagram/i });
    await diagram.getByRole('button', { name: /^Review,/ }).waitFor();
    await sidebar.getByRole('link', { name: 'Run monitor', exact: true }).click();
    await page.getByRole('button', { name: 'Recent runs', exact: true }).click();
    await page.getByRole('main').getByRole('link', { name: new RegExp(`Execution ${executionId}(?: |$)`) }).click();
    await page.getByRole('heading', { name: 'Execution graph', exact: true }).waitFor();
    await page.getByText(`Execution ${executionId}`, { exact: true }).waitFor();
    await diagram.getByRole('button', { name: /^Review,/ }).click();
    const evidence = page.getByRole('complementary', { name: 'Review', exact: true });
    await evidence.getByText('Output items', { exact: true }).waitFor();
    await page.getByRole('link', { name: /open in n8n/i }).waitFor();
    console.log('Built visualizer: sidebar workflow graph, recent run, node output, and native link passed.');
  } finally {
    await browser.close();
  }
}

async function verifyWizard() {
  const directory = await mkdtemp(fileURLToPath(new URL('./.connect-ui-', import.meta.url)));
  const editorUrl = 'http://127.0.0.1:5678';
  const revision = 'local-fixture-revision';
  const fixtureKey = 'disposable-browser-fixture';
  let hub, browser, submissions = 0;
  let engineRunning = false;
  try {
    hub = await startHub({
      directory, port: 0,
      modules: {
        n8n: { n8nRoute: () => ({ connection: { state: 'unconfigured' }, workflows: [] }) },
        connect: {
          connectRoute({ path, body, role }) {
            assert.equal(role, 'ui');
            if (path.endsWith('/status')) {
              return engineRunning ? { state: 'ready', editorUrl, revision } : { state: 'unavailable', revision };
            }
            assert.deepEqual(Object.keys(body).sort(), ['readKey', 'revision']);
            assert.ok(body.revision === revision && body.readKey === fixtureKey);
            submissions += 1;
            return { state: 'restart_required', restartRequired: true };
          },
        },
      },
    });
    const token = await readFile(join(directory, 'ui.token'), 'utf8');
    browser = await chromium.launch();
    const page = await openWorkspace(browser, hub.origin, token);
    const sidebar = page.getByRole('complementary', { name: /index/ });
    await sidebar.getByRole('link', { name: 'Connection settings', exact: true }).click();
    const wizard = page.getByRole('region', { name: 'Connect local n8n' });
    const entry = page.getByText('Set up connection', { exact: true });
    if (await entry.isVisible()) await entry.click();
    const checkAgain = wizard.getByRole('button', { name: 'Check again' });
    await checkAgain.waitFor();
    assert.equal(await wizard.getByRole('link', { name: 'Open n8n editor' }).count(), 0);
    await wizard.getByText('Advanced setup', { exact: true }).click();
    await wizard.getByText('docker compose -p automation-hub-engine-local -f engine/compose.yaml up -d --wait').waitFor();
    engineRunning = true;
    await checkAgain.click();
    await wizard.getByText('Local engine verified', { exact: true }).waitFor();
    await page.setViewportSize({ width: 320, height: 740 });
    assert.equal(await wizard.getByRole('link', { name: 'Open n8n editor' }).getAttribute('href'), editorUrl);
    const masked = wizard.getByLabel('Read key', { exact: true });
    assert.equal(await masked.getAttribute('type'), 'password');
    assert.equal(await wizard.locator('input').count(), 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'wizard fits a 320px viewport');
    await masked.fill(fixtureKey);
    await wizard.getByRole('button', { name: 'Verify and save' }).click();
    await wizard.getByText('Settings saved. Restart the Hub to connect.', { exact: true }).waitFor();
    assert.equal(submissions, 1);
    assert.equal(await masked.count(), 0);
    assert.ok((await wizard.innerText()).includes('bash mac/hub stop'));
    console.log('Built visualizer: fresh launch, sidebar setup, engine retry, and a single masked read-key save at 320px passed.');
  } finally {
    await browser?.close();
    await hub?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await verifyWizard();
