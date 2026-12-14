import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { createDeploymentRoute, localDeploymentRoute } from '../hub/connect/deployment.mjs';
import { startHub } from '../hub/service.mjs';
import { verifyReporting } from './reporting-browser.mjs';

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
    assert.equal(await page.getByRole('combobox',{name:'Snapshot'}).inputValue(), `run:${executionId}`);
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
  let configured = false;
  let observerLoaded = false;
  let publicationLoaded = false;
  let mcpLoaded = false;
  let mcpSaves = 0;
  let observerStatusChecks = 0;
  let publicationStatusChecks = 0;
  let refreshed = 0;
  let workerChecks = 0;
  let authorChecks = 0;
  let deploymentRoute = localDeploymentRoute;
  try {
    const start = port => startHub({
      directory, port,
      modules: {
        deployment: { deploymentRoute: args => deploymentRoute(args) },
        n8n: {
          n8nRoute({ path, method }) {
            if (path === '/api/n8n/refresh') {
              assert.equal(method, 'POST');
              refreshed += 1;
            }
            if (path.startsWith('/api/n8n/runs')) return { runs: [] };
            if (!configured) return { connection: { state: 'unconfigured' }, workflows: [] };
            return {
              connection: { state: refreshed ? 'ready' : 'unavailable', baseUrl: editorUrl, reason: refreshed ? null : 'N8N_AUTH' },
              capabilities: {
                api: refreshed ? { state: 'ready', operations: ['getWorkflows'] } : { state: 'unavailable', operations: [] },
                mcp: { state: 'unconfigured', tools: [] },
              },
              coverage: { executions: 'unavailable' },
              workflows: [],
            };
          },
        },
        workers: {
          workerRoute({ path, method }) {
            assert.equal(method, 'GET');
            if (path === '/api/workers/needs-you') return { items: [] };
            assert.equal(path, '/api/workers/catalog');
            workerChecks += 1;
            return workerChecks === 1
              ? { mode: 'production', setup: 'missing_policy', workers: [] }
              : { mode: 'production', setup: 'ready', workers: [
                { id: 'fixture.review', kind: 'browser', setup: 'chromium_setup_required' },
                { id: 'fixture.summarize', kind: 'codex', setup: 'codex_budget_setup_required' },
              ] };
          },
        },
        author: {
          authorRoute({ path, method, query }) {
            assert.equal(path, '/api/author');
            assert.equal(method, 'GET');
            assert.equal(query.get('view'), 'capabilities');
            authorChecks += 1;
            return { capabilities: {
              configured: authorChecks >= 3,
              studioReady: authorChecks !== 2,
              localDraftReady: authorChecks === 1,
              publicationReady: authorChecks >= 2,
              cutoverReady: authorChecks >= 3,
              controlAccess: authorChecks === 2 ? 'without-stop' : 'enabled',
              additionalScopeCount: authorChecks === 2 ? 112 : 0,
              publicationTarget: authorChecks >= 2 ? 'fixture' : null,
              publicationReason: authorChecks === 1 ? 'Configure the dedicated loopback n8n publication engine.' : null,
            } };
          },
        },
        connect: {
          connectRoute({ path, body, role, method }) {
            assert.equal(role, 'ui');
            if (path === '/api/connect/mcp') {
              if (method === 'GET') return { state: mcpLoaded ? 'configured' : 'ready', canReplace: mcpLoaded, editorUrl, revision };
              assert.equal(method, 'POST');
              assert.deepEqual(body, { revision, mcpToken: 'disposable-native-mcp-token' });
              mcpSaves += 1;
              return { state: 'restart_required' };
            }
            if (path === '/api/connect/publication') {
              if (method === 'GET') {
                publicationStatusChecks += 1;
                return { state: publicationLoaded ? 'configured' : 'ready', editorUrl, revision };
              }
              assert.equal(method, 'POST');
              assert.deepEqual(body, { revision, publicationKey: 'studio-fixture' });
              return { state: 'restart_required', restartRequired: true };
            }
            if (path.endsWith('/status')) {
              observerStatusChecks += 1;
              if (observerLoaded) return { state: 'configured', revision, canReplace: true, editorUrl };
              return engineRunning ? { state: 'ready', editorUrl, revision } : { state: 'unavailable', revision };
            }
            assert.deepEqual(Object.keys(body).sort(), ['readKey', 'revision']);
            if (body.readKey === 'fixture-all-scopes') {
              throw Object.assign(new Error('n8n accepted this key. Clear every scope outside the four listed for the read key. The Hub has not saved it.'), { status: 422, code: 'connect_read_scopes' });
            }
            assert.ok(body.revision === revision && body.readKey === fixtureKey);
            submissions += 1;
            return { state: 'restart_required', restartRequired: true };
          },
        },
      },
    });
    hub = await start(0);
    async function restart(applySettings) {
      const port = Number(new URL(hub.origin).port);
      await hub.close();
      hub = null;
      applySettings();
      hub = await start(port);
    }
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
    assert.equal(await wizard.getByRole('link', { name: 'Open n8n API settings' }).count(), 0);
    await wizard.getByText('Advanced setup', { exact: true }).click();
    await wizard.getByText('docker compose -p automation-hub-engine-local -f engine/compose.yaml up -d --wait').waitFor();
    engineRunning = true;
    await checkAgain.click();
    await wizard.getByText('Local engine verified', { exact: true }).waitFor();
    await page.setViewportSize({ width: 320, height: 740 });
    assert.equal(await wizard.getByRole('link', { name: 'Open n8n API settings' }).getAttribute('href'), `${editorUrl}/settings/api`);
    const masked = wizard.getByLabel('n8n API read key', { exact: true });
    assert.equal(await masked.getAttribute('type'), 'password');
    assert.equal(await wizard.locator('input').count(), 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'wizard fits a 320px viewport');
    await masked.fill('fixture-all-scopes');
    await wizard.getByRole('button', { name: 'Verify and save' }).click();
    await wizard.getByRole('alert').filter({ hasText: 'The Hub has not saved it.' }).waitFor();
    assert.equal(submissions, 0);
    await masked.fill(fixtureKey);
    await wizard.getByRole('button', { name: 'Verify and save' }).click();
    await wizard.getByText('Settings saved. Restart the Hub to connect.', { exact: true }).waitFor();
    assert.equal(submissions, 1);
    assert.equal(await masked.count(), 0);
    assert.ok((await wizard.innerText()).includes('Restart Background Service'));

    await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
    const inventoryRead = page.waitForResponse(response => new URL(response.url()).pathname === '/api/n8n');
    await restart(() => { observerLoaded = true; });
    await wizard.getByText(/n8n settings are already configured/).waitFor({ timeout: 9000 });
    assert.equal((await inventoryRead).status(), 200);
    const observerSettled = observerStatusChecks;

    // The observer still had a stale value when setup confirmed the save.
    // Settings re-entry must refresh that parent even with visibility polls off.
    await page.getByRole('link', { name: 'Workflows', exact: true }).click();
    await sidebar.waitFor();
    configured = true;
    await sidebar.getByRole('link', { name: 'Connection settings', exact: true }).click();
    const workspace = page.getByRole('region', { name: 'n8n workspace' });
    await workspace.getByText(/n8n denied the inventory read/).waitFor();
    await wizard.waitFor({ state: 'detached' });
    assert.ok(observerStatusChecks <= observerSettled + 1, 'Settings entry may confirm once, but stops polling');
    assert.equal(await workspace.getByRole('link', { name: 'Open n8n editor' }).getAttribute('href'), `${editorUrl}/`);
    await workspace.getByText('Replace the n8n read key', { exact: true }).click();
    await workspace.getByRole('button', { name: 'Check read connection' }).click();
    const replacement = workspace.getByLabel('n8n API read key', { exact: true });
    await replacement.waitFor();
    assert.equal(await replacement.inputValue(), '', 'the current key is never displayed');
    await replacement.fill('fixture-canceled-change');
    await workspace.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await replacement.count(), 0);
    assert.equal(submissions, 1);
    await workspace.getByText('Review or change private settings', { exact: true }).click();
    await workspace.getByText('HUB_N8N_API_KEY', { exact: true }).waitFor();
    await workspace.getByRole('button', { name: 'Refresh n8n' }).click();
    await workspace.getByText('Connected', { exact: true }).waitFor();
    assert.equal(refreshed, 1);
    await workspace.getByText('Observer scope diagnostics', { exact: true }).click();
    await workspace.getByText('Read operation reported', { exact: true }).waitFor();
    assert.equal(await workspace.getByText('Read operation not reported. Review this scope in n8n.', { exact: true }).count(), 3);
    assert.equal(workerChecks, 0);
    const workers = page.getByRole('region', { name: 'Worker setup' });
    await workers.getByRole('button', { name: 'Check worker setup', exact: true }).click();
    await workers.getByText(/To install workers, create workers-policy.json/).waitFor();
    await workers.getByRole('button', { name: 'Check worker setup again' }).click();
    await workers.getByText(/Install the project’s Chromium/).waitFor();
    await workers.getByText(/Review the pinned model, price expiry, and per-item and daily spending limits/).waitFor();
    assert.equal(workerChecks, 2);
    assert.equal(await page.locator('input[type=password]').count(), 0);

    assert.equal(authorChecks, 0);
    const studio = page.getByRole('region', { name: 'Studio and publication' });
    await studio.getByRole('button', { name: 'Check authoring setup', exact: true }).click();
    await studio.getByText('Isolated runtime verified', { exact: true }).waitFor();
    await studio.getByText(/New requests without a workflow target can build and test locally/).waitFor();
    await studio.getByText('Configure the dedicated loopback n8n publication engine.', { exact: false }).waitFor();
    await studio.getByText('Set up the publication connection', { exact: true }).click();
    await studio.getByRole('button', { name: 'Check publication connection' }).click();
    const publicationKey = studio.getByLabel('n8n API publication key');
    assert.equal(await studio.getByRole('link', { name: 'n8n API settings' }).getAttribute('href'), `${editorUrl}/settings/api`);
    assert.equal(await publicationKey.getAttribute('type'), 'password');
    await publicationKey.fill('studio-fixture');
    await studio.getByRole('button', { name: 'Verify and save Studio key' }).click();
    await studio.getByRole('status').filter({ hasText: 'Studio settings saved' }).waitFor();
    assert.equal(await publicationKey.count(), 0);
    await workspace.getByText('Set up continuous cloud execution', { exact: true }).click();
    await workspace.getByLabel('SSH config alias').fill('-oProxyCommand');
    await workspace.getByRole('alert').filter({ hasText: 'Use an alias' }).waitFor();
    await workspace.getByLabel('SSH config alias').fill('test-hub');
    await workspace.getByLabel('Workflow timezone').fill('europe/london');
    await workspace.getByText(/cloud\/connect setup test-hub Europe\/London/).waitFor();
    await workspace.getByLabel('Workflow timezone').fill('Etc/UTC');
    await workspace.getByText(/cloud\/connect setup test-hub Etc\/UTC/).waitFor();
    await workspace.getByText('Connect an agent to n8n', { exact: true }).click();
    assert.equal(await workspace.getByLabel('Server URL for this workspace').inputValue(), editorUrl + '/mcp-server/http');
    await workspace.getByText(/A hosted agent needs a reachable/).waitFor();
    await workspace.getByLabel('Client', { exact: true }).selectOption('codex');
    assert.ok((await workspace.getByLabel('Codex configuration').inputValue()).includes('bearer_token_env_var = "HUB_N8N_MCP_TOKEN"'));
    const hostedMcp = workspace.getByLabel('Hosted MCP server URL (optional)', { exact: true });
    await hostedMcp.fill('http://test.invalid/mcp-server/http');
    await workspace.getByRole('alert').filter({ hasText: 'Enter the HTTPS server URL' }).waitFor();
    await hostedMcp.fill('https://agent.example.invalid/mcp-server/http');
    assert.ok((await workspace.getByLabel('Codex configuration').inputValue()).includes('https://agent.example.invalid/mcp-server/http'));
    await workspace.getByText('Set up native n8n MCP', { exact: true }).click();
    const mcpToken = workspace.getByLabel('n8n MCP access token');
    assert.equal(await workspace.getByRole('link', { name: 'n8n Instance-level MCP settings' }).getAttribute('href'), `${editorUrl}/settings/mcp`);
    assert.equal(await mcpToken.getAttribute('type'), 'password');
    await mcpToken.fill('disposable-native-mcp-token');
    await workspace.getByRole('button', { name: 'Verify and save MCP token' }).click();
    await workspace.getByRole('status').filter({ hasText: 'MCP token saved' }).waitFor();
    assert.equal(await mcpToken.count(), 0);
    assert.equal(mcpSaves, 1);
    await restart(() => { publicationLoaded = true; mcpLoaded = true; });
    await workspace.getByText(/A native MCP token is configured/).waitFor();
    await workspace.getByRole('button', { name: 'Replace MCP token' }).click();
    await mcpToken.waitFor();
    await workspace.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await mcpToken.count(), 0);
    await studio.getByText(/The publication target is already configured/).waitFor({ timeout: 9000 });
    const publicationSettled = publicationStatusChecks;
    await studio.getByText('Set up Build and test', { exact: true }).click();
    await studio.getByRole('link', { name: 'Open Studio' }).waitFor();
    const checkAuthor = studio.getByRole('button', { name: 'Check authoring setup again' });
    await checkAuthor.click();
    await studio.getByText('Verified fixture target', { exact: true }).waitFor();
    await studio.getByText(/Replacing live triggers requires a planned change/).waitFor();
    await studio.getByText(/112 additional permissions/).waitFor();
    await studio.getByText(/Stop requires/).waitFor();
    await studio.getByText('Unavailable', { exact: true }).waitFor();
    await checkAuthor.click();
    await studio.getByText('Isolated runtime verified', { exact: true }).waitFor();
    await studio.getByText('Synchronous trigger cutover available', { exact: true }).waitFor();
    assert.equal(await studio.getByText(/112 additional permissions/).count(), 0);
    await studio.getByText(/The Studio key supports Stop/).waitFor();
    assert.equal(authorChecks, 3);
    await page.waitForTimeout(3000);
    assert.equal(publicationStatusChecks, publicationSettled, 'Publication status stops refreshing after configuration');
    assert.ok(observerStatusChecks <= observerSettled + 2, 'Observer status stops refreshing after configuration');

    const backup = page.getByRole('region', { name: 'Backup and restore' });
    await backup.getByText(/Back up Hub state and the n8n engine separately/).waitFor();
    await backup.getByText('Back up and rehearse a Hub restore', { exact: true }).click();
    await backup.getByText('bash mac/hub backup', { exact: true }).waitFor();
    await backup.getByText(/restore-hub "\$SNAPSHOT" "\$REHEARSAL"/).waitFor();
    await backup.getByText('Back up and rehearse an n8n restore', { exact: true }).click();
    await backup.getByText(/restore-n8n "\$SNAPSHOT"/).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'configured settings fit a 320px viewport');

    const workerOrigin = () => 'https://workers.example.test:8443';
    deploymentRoute = createDeploymentRoute({ workerOrigin });
    configured = false;
    await page.reload();
    const deployment = page.getByRole('region', { name: 'Remote deployment' });
    await deployment.getByText('Listening on the remote host', { exact: true }).waitFor();
    await deployment.getByText(workerOrigin(), { exact: true }).waitFor();
    await deployment.getByText('Unknown', { exact: true }).waitFor();
    assert.ok(await deployment.locator('time').getAttribute('datetime'));
    assert.equal(await wizard.count(), 0);
    assert.equal(await studio.count(), 0);
    await workspace.getByText('Use an existing n8n workspace', { exact: true }).click();
    await workspace.getByText('/etc/automation-hub-remote/service.env', { exact: true }).waitFor();
    deploymentRoute = createDeploymentRoute({ workerOrigin, amount: '12.50', currency: 'USD' });
    await deployment.getByRole('button', { name: 'Refresh deployment status' }).click();
    await deployment.getByText('USD 12.50 / month', { exact: true }).waitFor();
    await deployment.getByText(/no billing data from a provider/).waitFor();
    const reporting = page.getByRole('region', { name: 'Reporting bridge' });
    await reporting.getByText('Separate reporting process', { exact: true }).click();
    await reporting.getByText('systemctl is-active automation-hub-grokbot', { exact: true }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'remote settings fit a 320px viewport');
    let discovered = 'https://gateway.example.test/mcp-server/http';
    deploymentRoute = createDeploymentRoute({ workerOrigin, managedSetup: true, discoverMcp: async () => discovered });
    observerLoaded = false;
    publicationLoaded = false;
    mcpLoaded = false;
    await page.reload();
    await workspace.getByText('Connect an agent to n8n', { exact: true }).click();
    await workspace.getByText(/running cloud gateway is configured/).waitFor();
    assert.equal(await hostedMcp.inputValue(), discovered);
    assert.equal(await workspace.getByLabel('Server URL for this workspace').inputValue(), discovered);
    await hostedMcp.fill('https://custom.example.test/mcp-server/http');
    discovered = null;
    await deployment.getByRole('button', { name: 'Refresh deployment status' }).click();
    assert.equal(await hostedMcp.inputValue(), 'https://custom.example.test/mcp-server/http');
    const cloudWizard = page.getByRole('region', { name: 'Connect cloud n8n' });
    await cloudWizard.getByText('Cloud engine verified', { exact: true }).waitFor();
    await cloudWizard.getByLabel('n8n API read key', { exact: true }).fill(fixtureKey);
    await cloudWizard.getByRole('button', { name: 'Verify and save' }).click();
    await cloudWizard.getByText('sudo systemctl restart automation-hub-remote').waitFor();
    assert.equal(await cloudWizard.getByText(/on this Mac/).count(), 0);
    await studio.getByText('Set up the publication connection', { exact: true }).click();
    await studio.getByRole('button', { name: 'Check publication connection' }).click();
    await studio.getByLabel('n8n API publication key').fill('studio-fixture');
    await studio.getByRole('button', { name: 'Verify and save Studio key' }).click();
    await studio.getByRole('status').getByText('sudo systemctl restart automation-hub-remote').waitFor();
    await workspace.getByText('Set up native n8n MCP', { exact: true }).click();
    await workspace.getByLabel('n8n MCP access token').fill('disposable-native-mcp-token');
    await workspace.getByRole('button', { name: 'Verify and save MCP token' }).click();
    await workspace.getByRole('status').getByText('sudo systemctl restart automation-hub-remote').waitFor();
    assert.equal(await workspace.getByText('Restart Background Service').count(), 0);
    console.log('Built visualizer: connection onboarding, diagnostics, recovery, and remote estimate and reporting handoff at 320px passed.');
  } finally {
    await browser?.close();
    await hub?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await verifyWizard();
  await verifyReporting();
}
