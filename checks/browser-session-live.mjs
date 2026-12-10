import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { startHub } from '../hub/service.mjs';
import { workerLink } from '../hub/ui/routes.mjs';
import * as workers from '../hub/workers/service.mjs';
import { sessionPaths } from '../hub/workers/browser-session/files.mjs';
import { sha256 } from '../hub/workers/browser-session/policy.mjs';
import { beginSession, closeRunBrowserSessions } from '../hub/workers/browser-session/session.mjs';
import { takeoverIdentity } from '../hub/workers/browser-session/worker.mjs';

const account = 'browser-proof@example.invalid';
const password = 'synthetic-password-local-only';
const otp = '391024';
const upload = 'Bounded production worker proof file.\n';
const downloaded = 'Owner-authorized browser download.\n';

async function portal(t) {
  let submissions = 0;
  let nativeSubmissions = 0;
  let nativeMode = 'success';
  let requestsToBlockedPath = 0;
  let receiptMode = 'missing';
  let receipt;
  let loginCount = 0;
  let mfaCount = 0;
  let largeDownload = false;
  let destination = account;
  let scripts = 0;
  let blockedAsset = 0;
  const site = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    const cookies = request.headers.cookie ?? '';
    const signedIn = cookies.includes('proofsession=synthetic-session');
    const html = body => response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
    const redirect = (location, cookie) => response.writeHead(303, {
      location, ...(cookie && { 'set-cookie': cookie }),
    }).end();
    const body = async () => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      return Buffer.concat(chunks).toString('utf8');
    };
    if (path === '/ready') return signedIn
      ? html(`<p id="account">${account}</p><a href="/blocked">Blocked path</a>`) : redirect('/login');
    if (path === '/login') {
      if (request.method === 'GET') return html(`<form method="POST">
        <label>Account <input name="account"></label><label>Password <input name="password" type="password"></label>
        <button>Sign in</button></form>`);
      const fields = new URLSearchParams(await body());
      if (fields.get('account') !== account || fields.get('password') !== password) return response.writeHead(403).end();
      loginCount++;
      return redirect('/mfa', 'challenge=synthetic-challenge; Path=/; HttpOnly; Max-Age=300');
    }
    if (path === '/mfa') {
      if (!cookies.includes('challenge=synthetic-challenge')) return response.writeHead(403).end();
      if (request.method === 'GET') return html(`<form method="POST"><label>Code <input name="code"></label>
        <button id="verify" disabled>Verify code</button></form>
        <script src="/workflow.js"></script><script src="/unapproved.js"></script>`);
      if (new URLSearchParams(await body()).get('code') !== otp) return response.writeHead(403).end();
      mfaCount++;
      return redirect('/ready', 'proofsession=synthetic-session; Path=/; HttpOnly; Max-Age=3600');
    }
    if (path === '/workflow.js') {
      scripts++;
      return response.writeHead(200, { 'content-type': 'text/javascript' })
        .end("document.querySelector('#verify').disabled = false; fetch('/unapproved.js').catch(() => {});");
    }
    if (path === '/unapproved.js') {
      blockedAsset++;
      return response.writeHead(403).end();
    }
    if (path === '/blocked') {
      requestsToBlockedPath++;
      return response.writeHead(403).end();
    }
    if (!signedIn) return redirect('/login');
    if (path === '/upload') return html(`<p id="account">${destination}</p><form method="POST" enctype="multipart/form-data" action="/store">
      <input id="file" name="attachment" type="file"><input id="operation" name="operation" type="hidden">
      <input id="csrf" name="csrf" type="hidden" value="scoped-fixture-csrf">
      <button id="submit">Upload</button></form>`);
    if (path === '/documents/new') return html(`<p id="account">${account}</p>
      <form method="POST" enctype="multipart/form-data" action="/documents">
        <input id="file" name="document" type="file">
        <input id="csrf" name="csrf" type="hidden" value="document-csrf">
        <button id="submit">Store document</button>
      </form>`);
    if (path === '/documents' && request.method === 'POST') {
      const multipart = await body();
      if (!multipart.includes('name="document"; filename="source.txt"') || !multipart.includes(upload)
          || !multipart.includes('name="csrf"\r\n\r\ndocument-csrf') || multipart.includes('name="operation"')) {
        return response.writeHead(400).end();
      }
      nativeSubmissions++;
      const result = JSON.stringify({ document: {
        reference: `doc-${nativeSubmissions}`, metadata: {
          checksum: nativeMode === 'mismatch' ? sha256('other bytes') : sha256(upload), owner: account,
        },
      } });
      response.writeHead(nativeMode === 'pending' ? 202 : 201, { 'content-type': 'application/json',
        'content-length': Buffer.byteLength(result) });
      if (nativeMode === 'interrupted') {
        response.write(result.slice(0, 20));
        return setImmediate(() => response.destroy());
      }
      return response.end(result);
    }
    if (path === '/store' && request.method === 'POST') {
      const multipart = await body();
      const operation = /name="operation"\r\n\r\n([a-f0-9]{64})\r\n/.exec(multipart)?.[1];
      if (!operation || !multipart.includes('name="csrf"\r\n\r\nscoped-fixture-csrf\r\n')
          || !multipart.includes('filename="source.txt"') || !multipart.includes(upload)) {
        return response.writeHead(400).end();
      }
      submissions++;
      receipt = { receiptId: 'authorized-portal-receipt', operation, account, sha256: sha256(upload) };
      return response.destroy(); // Site committed; Chromium did not see an acknowledgement.
    }
    if (path === '/receipts' && receipt && new URL(request.url, 'http://127.0.0.1').searchParams.get('operation') === receipt.operation) {
      if (receiptMode === 'missing') return response.writeHead(404).end();
      const data = receiptMode === 'mismatch' ? { ...receipt, account: 'wrong-account@example.invalid' } : receipt;
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    }
    if (path === '/export') return response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      .end(largeDownload ? 'x'.repeat(1024 * 1024 + 1) : downloaded);
    return response.writeHead(404).end();
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => new Promise(resolve => {
    site.close(resolve);
    site.closeAllConnections();
  }));
  return {
    origin: `http://127.0.0.1:${site.address().port}`,
    counts: () => ({ submissions, requestsToBlockedPath, loginCount, mfaCount, scripts, blockedAsset }),
    setReceipt: mode => { receiptMode = mode; },
    setNativeMode: mode => { nativeMode = mode; },
    nativeSubmissions: () => nativeSubmissions,
    setLargeDownload: value => { largeDownload = value; },
    setDestination: value => { destination = value; },
  };
}

test('installed production policy drives headed login and MFA, exact upload reconciliation, and private download', { timeout: 90_000 }, async t => {
  assert.notEqual(process.env.HUB_WORKER_FIXTURES, '1', 'Run this proof with fixture mode disabled.');
  const directory = await realpath(await mkdtemp(join(process.env.WORKER_PROOF_TMP ?? tmpdir(), 'browser-session-proof-')));
  const folder = join(directory, 'worker-runtime');
  const site = await portal(t);
  const session = { origin: site.origin, loopback: true, account, login: '/login', mfa: '/mfa', ready: '/ready',
    accountElement: 'account', scriptRoutes: ['/workflow.js'] };
  const uploadOption = {
    ...session, operation: { type: 'upload', filename: 'source.txt', sha256: sha256(upload), page: '/upload',
      post: '/store', receipt: '/receipts', fileElement: 'file', keyElement: 'operation', submitElement: 'submit',
      hiddenElements: ['csrf'] },
  };
  const nativeUpload = {
    ...session, approval: 'standing', operation: {
      type: 'upload', filename: 'source.txt', sha256: sha256(upload), page: '/documents/new', post: '/documents',
      fileElement: 'file', submitElement: 'submit', hiddenElements: ['csrf'],
      responseReceipt: { id: ['document', 'reference'], sha256: ['document', 'metadata', 'checksum'],
        account: ['document', 'metadata', 'owner'] },
    },
  };
  const downloadOption = { ...session, operation: { type: 'download', filename: 'copy.txt', path: '/export' } };
  const standingDownload = { ...downloadOption, approval: 'standing',
    operation: { ...downloadOption.operation, sha256: sha256(downloaded) } };
  const definitions = [
    { id: 'portal.upload', kind: 'browser-session', description: 'Authorized document upload', session: uploadOption },
    { id: 'portal.download', kind: 'browser-session', description: 'Authorized document download', session: downloadOption },
    { id: 'portal.native-upload', kind: 'browser-session', description: 'Document upload with a native receipt', session: nativeUpload },
    { id: 'portal.standing-upload', kind: 'browser-session', description: 'Pre-approved same-account upload',
      session: { ...uploadOption, approval: 'standing' } },
    { id: 'portal.standing-download', kind: 'browser-session', description: 'Pre-approved same-account download',
      session: standingDownload },
    { id: 'portal.held', kind: 'browser-session', description: 'Separate local account with no login',
      session: { ...standingDownload, account: 'held@example.invalid' } },
  ];
  const install = definitions => writeFile(join(directory, 'workers-policy.json'),
    JSON.stringify({ version: 1, hosts: [], workers: definitions }), { mode: 0o600 });
  let hub;
  let browser;
  t.after(async () => {
    await browser?.close();
    await closeRunBrowserSessions(directory, 'production-browser');
    await hub?.close();
    await rm(directory, { recursive: true, force: true });
  });
  await install(definitions);
  hub = await startHub({ directory, port: 0, modules: { workers } });
  const { inbox, outbox, profile } = await sessionPaths(directory, uploadOption);
  await writeFile(join(inbox, 'source.txt'), upload, { mode: 0o600 });
  assert.equal((await stat(profile)).mode & 0o777, 0o700);
  assert.notEqual((await sessionPaths(directory, { ...session, account: 'other@example.invalid' })).profile, profile);
  const token = async role => (await readFile(join(directory, `${role}.token`), 'utf8')).trim();
  const credentials = { ui: await token('ui'), runtime: await token('runtime') };
  const api = async (path, body, role = 'ui', status = 200) => {
    const response = await fetch(`${hub.origin}/api/workers${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${credentials[role]}`, 'content-type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    const data = await response.json();
    assert.equal(response.status, status, `${path}: ${data.error ?? ''}`);
    return data;
  };
  assert.equal((await api('/catalog')).mode, 'production');
  assert.deepEqual((await api('/catalog')).workers.map(worker => [worker.kind, worker.setup]),
    definitions.map(() => ['browser-session', 'ready']));
  const runId = 'production-browser';
  await api('/runs', { runId, items: [
    { id: 'upload', worker: 'portal.upload', input: {} },
    { id: 'download', worker: 'portal.download', input: {} },
    ...['native-success', 'native-mismatch', 'native-pending', 'native-interrupted']
      .map(id => ({ id, worker: 'portal.native-upload', input: {} })),
    { id: 'oversize', worker: 'portal.download', input: {} },
    { id: 'standing-upload', worker: 'portal.standing-upload', input: {} },
    { id: 'standing-download', worker: 'portal.standing-download', input: {} },
    { id: 'wrong-destination', worker: 'portal.standing-upload', input: {} },
    { id: 'held', worker: 'portal.held', input: {} },
  ] }, 'runtime');
  await api('/runs', { runId: 'invalid', items: [
    { id: 'upload', worker: 'portal.upload', input: { url: site.origin, filename: 'personal.txt' } },
  ] }, 'runtime', 400);
  const path = id => `/runs/${runId}/items/${id}`;
  const get = async id => (await api(path(id))).item;
  const step = async (id, revision = 0) => (await api(`${path(id)}/step`, { revision }, 'runtime')).item;
  const handoff = async id => api(`${path(id)}/handoff`);
  const waiting = await step('upload');
  const waitingDownload = await step('download');
  assert.deepEqual([waiting.status, waiting.attempt], ['waiting_input', 1]);
  const checkpoint = await handoff('upload');
  const exact = { revision: checkpoint.revision, requestId: checkpoint.request.id };
  await api(`${path('upload')}/takeover`, exact, 'runtime', 403);
  await api(`${path('upload')}/input`, { ...exact, answer: 'RESUME LOCAL BROWSER' }, 'ui', 409);
  await api(`${path('download')}/takeover`, exact, 'ui', 409);
  assert.equal(site.counts().submissions, 0);

  browser = await chromium.launch();
  const ui = await browser.newPage();
  ui.on('request', request => {
    const payload = request.postData() ?? '';
    assert.ok(!payload.includes(password) && !payload.includes(otp), 'The Hub UI must not transmit login or MFA.');
  });
  await ui.addInitScript(uiToken => sessionStorage.setItem('automation-hub-session', uiToken), credentials.ui);
  await ui.goto(`${hub.origin}/${workerLink(runId, 'upload')}`);
  const takeover = ui.getByRole('region', { name: 'Local browser takeover' });
  const approve = takeover.getByRole('button', { name: 'Verify sign-in and approve upload source.txt' });
  await approve.click();
  await ui.getByText('Finish sign-in as the configured account in the local Chromium window first.', { exact: true }).waitFor();
  assert.equal(await takeover.getByRole('textbox').count(), 0);
  const identity = (item, requestId) => takeoverIdentity({
    run_id: runId, id: item.id, revision: item.revision, attempt: item.attempt, requestId,
  });
  const [opened] = await Promise.all([
    ui.waitForResponse(response => response.url().endsWith('/upload/takeover')),
    takeover.getByRole('button', { name: 'Open local Chromium' }).click(),
  ]);
  if (!opened.ok()) await beginSession(directory, uploadOption, identity(waiting, exact.requestId), 'takeover');
  assert.equal(opened.status(), 200, JSON.stringify(await opened.json()));
  await ui.getByText('Local Chromium opened. Enter login and MFA there.', { exact: true }).waitFor();
  const { page } = await (await beginSession(directory, uploadOption, identity(waiting, exact.requestId), 'takeover')).browser;
  await page.getByRole('textbox', { name: 'Account' }).fill(account);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Code').fill(otp);
  await page.getByRole('button', { name: 'Verify code' }).click();
  await page.getByText(account, { exact: true }).waitFor();
  await assert.rejects(page.goto(`${site.origin}/blocked`));
  assert.equal(site.counts().requestsToBlockedPath, 0);
  await page.waitForURL('chrome-error://chromewebdata/', { timeout: 3000 });
  await page.goto(`${site.origin}/ready`);
  await approve.click();
  await ui.getByText('Local sign-in verified. Item approved for n8n.', { exact: true }).waitFor();
  const queued = await get('upload');
  assert.deepEqual([queued.status, queued.attempt, site.counts().submissions], ['queued', 1, 0]);
  assert.deepEqual((await api(`${path('upload')}/browser-resume`, exact)).item, queued);
  assert.deepEqual(await get('download'), waitingDownload);
  assert.equal((await step('upload', waiting.revision)).attempt, 1);
  const pending = await step('upload', queued.revision);
  assert.deepEqual([pending.status, pending.attempt, site.counts().submissions], ['needs_reconciliation', 2, 1]);
  assert.equal((await step('upload', pending.revision)).status, 'needs_reconciliation');
  await api(`${path('upload')}/retry`, { revision: pending.revision }, 'runtime', 409);
  const reconcile = async () => (await api(`${path('upload')}/reconcile`, { revision: pending.revision })).item;
  assert.equal((await reconcile()).status, 'needs_reconciliation');
  site.setReceipt('mismatch');
  assert.equal((await reconcile()).status, 'needs_reconciliation');
  site.setReceipt('match');
  const completed = await reconcile();
  assert.equal(completed.status, 'completed');
  assert.equal(completed.result.receiptId, 'authorized-portal-receipt');
  assert.equal(completed.result.sha256, sha256(upload));
  assert.equal(site.counts().submissions, 1);

  async function authorize(id) {
    const { request, revision } = await handoff(id);
    await api(`${path(id)}/takeover`, { revision, requestId: request.id });
    return (await api(`${path(id)}/browser-resume`, { revision, requestId: request.id })).item;
  }
  await browser.close();
  browser = undefined;
  await hub.close();
  hub = await startHub({ directory, port: 0, modules: { workers } });
  const output = (await step('download', (await authorize('download')).revision)).result;
  assert.equal(output.sha256, sha256(downloaded));
  assert.equal(await readFile(join(outbox, output.saved), 'utf8'), downloaded);
  assert.equal((await stat(join(outbox, output.saved))).mode & 0o777, 0o600);
  assert.deepEqual(site.counts(), { submissions: 1, requestsToBlockedPath: 0, loginCount: 1, mfaCount: 1, scripts: 1, blockedAsset: 0 });
  site.setLargeDownload(true);
  await step('oversize');
  const oversized = await step('oversize', (await authorize('oversize')).revision);
  assert.equal(oversized.status, 'retryable');
  assert.equal(oversized.result, null);
  site.setLargeDownload(false);

  const automaticDownload = await step('standing-download');
  assert.deepEqual([automaticDownload.status, automaticDownload.attempt], ['completed', 1]);
  assert.equal(automaticDownload.result.sha256, sha256(downloaded));
  assert.deepEqual(await step('standing-download'), automaticDownload);
  const held = await step('held');
  assert.equal(held.status, 'waiting_input');
  assert.equal((await handoff('held')).request.browserSession.standing, true);
  assert.equal((await handoff('held')).request.browserSession.account, 'held@example.invalid');
  await api(`${path('held')}/browser-resume`, {
    revision: held.revision, requestId: held.request.id,
  }, 'ui', 409);
  assert.deepEqual(await get('held'), held);
  site.setDestination('wrong-destination@example.invalid');
  assert.equal((await step('wrong-destination')).status, 'waiting_input');
  assert.equal(site.counts().submissions, 1);
  site.setDestination(account);

  site.setReceipt('missing');
  const automaticUpload = await step('standing-upload');
  assert.deepEqual([automaticUpload.status, automaticUpload.attempt, site.counts().submissions], ['needs_reconciliation', 1, 2]);
  assert.equal((await get('standing-upload')).browserSession, true);
  assert.deepEqual(await step('standing-upload'), automaticUpload);
  const automaticReceipt = async () => (await api(`${path('standing-upload')}/reconcile`, { revision: automaticUpload.revision })).item;
  assert.equal((await automaticReceipt()).status, 'needs_reconciliation');
  site.setReceipt('match');
  assert.equal((await automaticReceipt()).result.account, account);
  assert.deepEqual(site.counts(), { submissions: 2, requestsToBlockedPath: 0, loginCount: 1, mfaCount: 1, scripts: 1, blockedAsset: 0 });
  const nativeResult = await step('native-success');
  assert.equal(nativeResult.status, 'completed');
  assert.equal(nativeResult.result.receiptId, 'doc-1');
  assert.equal(nativeResult.result.source, 'upload-response');
  assert.equal(nativeResult.result.sha256, sha256(upload));
  assert.equal(nativeResult.result.account, account);
  assert.deepEqual(await step('native-success', nativeResult.revision), nativeResult);
  assert.equal(site.nativeSubmissions(), 1);

  const uncertain = [];
  for (const outcome of ['mismatch', 'pending', 'interrupted']) {
    site.setNativeMode(outcome);
    const id = `native-${outcome}`;
    const item = await step(id);
    assert.equal(item.status, 'needs_reconciliation');
    assert.equal(item.result, null);
    uncertain.push(item);
  }
  await hub.close();
  hub = await startHub({ directory, port: 0, modules: { workers } });
  site.setNativeMode('success');
  for (const item of uncertain) {
    assert.deepEqual(await step(item.id, item.revision), item);
    await api(`${path(item.id)}/retry`, { revision: item.revision }, 'runtime', 409);
    assert.deepEqual((await api(`${path(item.id)}/reconcile`, { revision: item.revision })).item, item);
  }
  assert.deepEqual(await get('native-success'), nativeResult);
  assert.equal(site.nativeSubmissions(), 4);
  const ledger = await readFile(join(folder, 'ledger.sqlite'));
  assert.ok(!ledger.includes(password) && !ledger.includes(otp));
  t.diagnostic(`Site observed ${site.counts().submissions} authorized multipart POSTs across two items; no POST was replayed. ` +
     `Receipt ${completed.result.receiptId}; download SHA-256 ${output.sha256}.`);
});
