import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const launcher = fileURLToPath(new URL('../cloud/connect', import.meta.url));
const token = 'ab'.repeat(32);

for (const platform of ['darwin', 'linux']) {
  for (const scenario of ['invalid session', 'failed browser', 'keep connected']) {
    test(`cloud open on ${platform} handles ${scenario}`, { timeout: 8000 }, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'hub-test-open-'));
      const file = (name) => join(dir, name);
      writeFileSync(file('ssh'), `#!/bin/sh
echo $$ > "$FIXTURE/ssh.pid"
printf '%s\\n' "$HANDOFF"
exec sleep 30
`, { mode: 0o700 });
      // Exercise both launcher protocols without invoking a desktop or opening any URL.
      writeFileSync(file('browser.cjs'), `
const fs = require('node:fs');
const dir = process.env.FIXTURE;
let session;
if (process.argv[2]) {
  const path = process.argv[2];
  if ((fs.statSync(path).mode & 0o777) !== 0o600) process.exit(4);
  if (!path.startsWith(dir + '/')) process.exit(5);
  fs.writeFileSync(dir + '/redirect.path', path);
  session = fs.readFileSync(path, 'utf8');
} else {
  session = fs.readFileSync(0, 'utf8');
}
if (!session.includes('http://127.0.0.1:4322/#session=' + process.env.HANDOFF)) process.exit(6);
fs.writeFileSync(dir + '/browser.receipt', 'ok');
process.exit(process.env.FAIL_BROWSER === '1' ? 9 : 0);
`);
      writeFileSync(file('intercept.mjs'), `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
Object.defineProperty(process, 'platform', { value: process.env.TEST_PLATFORM });
const original = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (command === 'ssh') return original(command, args, options);
  assert.equal(command, process.platform === 'darwin' ? '/usr/bin/osascript' : 'xdg-open');
  const argv = Array.isArray(args) ? args : [];
  assert.ok(!argv.some(arg => arg.includes(process.env.HANDOFF)));
  return original(process.execPath, [process.env.FIXTURE + '/browser.cjs', ...argv], {
    ...(Array.isArray(args) ? options : args), env: { ...process.env, NODE_OPTIONS: '' }
  });
};
syncBuiltinESMExports();
`);
      const child = spawn(launcher, ['open', 'fixture-vps'], {
        env: { ...process.env, FIXTURE: dir, TMPDIR: dir, TEST_PLATFORM: platform,
          HANDOFF: scenario === 'invalid session' ? 'incorrect-private-token' : token,
          FAIL_BROWSER: scenario === 'failed browser' ? '1' : '0',
          NODE_OPTIONS: '--import=' + pathToFileURL(file('intercept.mjs')).href,
          PATH: dir + ':' + process.env.PATH },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const closed = once(child, 'close');
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          await closed;
        }
        rmSync(dir, { recursive: true, force: true });
      });
      let output = '';
      for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
      if (scenario === 'keep connected') {
        for (let i = 0; i < 100 && !existsSync(file('browser.receipt')) && child.exitCode === null; i++) await delay(25);
        assert.ok(existsSync(file('browser.receipt')), output);
        await delay(75);
        assert.equal(child.exitCode, null);
        assert.equal(child.kill('SIGTERM'), true);
      }
      const [status, signal] = await closed;
      assert.equal(signal, null);
      assert.equal(status, scenario === 'keep connected' ? 143 : 1, output);
      if (scenario === 'invalid session') assert.match(output, /invalid session/);
      if (scenario === 'failed browser') assert.match(output, /could not open.*browser/i);
      assert.doesNotMatch(output, /incorrect-private-token/);
      assert.ok(!output.includes(token));
      assert.throws(() => process.kill(Number(readFileSync(file('ssh.pid'))), 0), { code: 'ESRCH' });
      if (existsSync(file('redirect.path'))) assert.ok(!existsSync(readFileSync(file('redirect.path'), 'utf8')));
    });
  }
}
