import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const working = mkdtempSync(join(tmpdir(), 'hub-mac-webview-'));
const bundle = join(working, 'Automation Hub Native Check.app');
const directory = join(working, 'data');
const probe = join(working, 'mac-window');
const source = join(homedir(), 'Applications', 'Automation Hub Next.app');
const token = randomBytes(32).toString('hex');
let authenticatedHealth = 0;
let acceptedSession = 0;
let identities = 0;
let loads = 0;
let wrongProof = true;
let origin;

const server = createServer((request, response) => {
  assert.notEqual(origin, undefined);
  const url = new URL(request.url, origin);
  const authenticated = request.headers.authorization === `Bearer ${token}`;
  const json = (status, value) => {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  if (url.pathname === '/api/identity') {
    assert.equal(request.headers.authorization, undefined, 'Identity request must not contain credentials');
    const challenge = url.searchParams.get('challenge');
    assert.match(challenge, /^[a-f0-9]{64}$/);
    identities++;
    const proof = createHmac('sha256', token).update(`hub-v1:${origin}:${challenge}`).digest('hex');
    return json(200, { proof: wrongProof ? '0'.repeat(64) : proof });
  }
  if (url.pathname === '/api/health') {
    if (authenticated) authenticatedHealth++;
    return json(authenticated ? 200 : 401, { status: 'online' });
  }
  if (url.pathname === '/api/rendered') {
    if (authenticated) acceptedSession++;
    return json(authenticated ? 200 : 401, {});
  }
  if (url.pathname === '/') {
    loads++;
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(`<html><head><title>Native workspace check</title></head><body>
      <h1>Native workspace check</h1>
      <script>
        const token = new URLSearchParams(location.hash.slice(1)).get('session');
        history.replaceState(null, '', '/');
        fetch('/api/rendered', { headers: { Authorization: 'Bearer ' + token } });
      </script>
    </body></html>`);
    return;
  }
  json(404, {});
});

function command(file, args) {
  execFileSync(file, args, { stdio: 'pipe' });
}

async function waitFor(check, description) {
  const deadline = Date.now() + 25_000;
  do {
    if (check()) return;
    await setTimeout(250);
  } while (Date.now() < deadline);
  assert.fail(description);
}

function windowIs(state) {
  try {
    command(probe, [state, bundle]);
    return true;
  } catch {
    return false;
  }
}

try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, 'endpoint.json'), JSON.stringify({ origin }), { mode: 0o600 });
  writeFileSync(join(directory, 'ui.token'), token, { mode: 0o600 });
  cpSync(source, bundle, { recursive: true, verbatimSymlinks: true });
  const info = join(bundle, 'Contents', 'Info.plist');
  command('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', 'local.automationhub.next.check', info]);
  command('/usr/bin/plutil', ['-replace', 'HubDataDirectory', '-string', directory, info]);
  command('/usr/bin/codesign', ['--force', '--sign', '-', bundle]);
  command('/usr/bin/swiftc', [fileURLToPath(new URL('./mac-window.swift', import.meta.url)), '-o', probe]);
  command('/usr/bin/open', ['-a', bundle]);
  await waitFor(() => identities >= 2 && windowIs('visible'), 'Native window did not reach the wrong-proof fixture');
  assert.equal(authenticatedHealth, 0, 'Native app authenticated a listener with the wrong proof');
  assert.equal(loads, 0, 'Native app opened the wrong listener');
  wrongProof = false;
  await waitFor(() => acceptedSession === 1, 'WKWebView did not render with its verified session');
  assert.equal(authenticatedHealth, 1);
  assert.equal(loads, 1);
  console.log('Verified native WKWebView rendering and credential isolation before server identity is established.');
} finally {
  if (windowIs('quit')) await waitFor(() => windowIs('gone'), 'Native fixture window did not quit');
  await new Promise(resolve => server.close(resolve));
  rmSync(working, { recursive: true, force: true });
}
