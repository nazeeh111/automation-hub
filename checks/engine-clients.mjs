import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const engine = fileURLToPath(new URL('../engine/', import.meta.url));
const serverName = 'automation_hub_n8n';
const router = 'using-n8n-skills-official';
const lifecycle = 'n8n-workflow-lifecycle-official';
const secret = () => randomBytes(24).toString('hex');

async function withProcess(command, args, cwd, env, inspect) {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const started = once(child, 'spawn');
  const closed = once(child, 'close').catch(() => {});
  const lines = createInterface({ input: child.stdout });
  const reader = lines[Symbol.asyncIterator]();
  const timer = setTimeout(() => child.kill('SIGKILL'), 45_000).unref();
  try {
    await started;
    await inspect(child.stdin, async () => {
      const line = await reader.next();
      assert.ok(!line.done, `${command} stopped before returning a response`);
      return line.value;
    });
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
    await closed;
    clearTimeout(timer);
  }
}

async function codexCatalog(cwd, env) {
  let catalog;
  await withProcess('codex', ['app-server', '--stdio'], cwd, env, async (stdin, next) => {
    let id = 0;
    const send = value => stdin.write(`${JSON.stringify(value)}\n`);
    const call = async (method, params) => {
      const request = ++id;
      send({ id: request, method, params });
      for (;;) {
        const message = JSON.parse(await next());
        if (message.id !== request) continue;
        assert.ok(!message.error, `Codex ${method} failed: ${message.error?.code}`);
        return message.result;
      }
    };
    await call('initialize', { clientInfo: { name: 'hub-engine-check', version: '1.0.0' } });
    send({ method: 'initialized' });
    const { data } = await call('skills/list', { cwds: [cwd] });
    const { thread } = await call('thread/start', { cwd, ephemeral: true });
    const { data: servers } = await call('mcpServerStatus/list', { threadId: thread.id, serverName, detail: 'toolsAndAuthOnly' });
    catalog = { skills: data.flatMap(entry => entry.skills), server: servers.find(server => server.name === serverName) };
  });
  return catalog;
}

async function waitFor(check) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(150);
  }
  assert.fail('OpenCode did not finish loading the fixture location');
}

async function withOpenCode(cwd, env, inspect) {
  await withProcess('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'], cwd, env, async (_, next) => {
    const listening = (await next()).match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/);
    assert.ok(listening, 'OpenCode did not report a private loopback address');
    const server = listening[1];
    const cli = directory => exec('opencode', ['mcp', 'list', '--server', server], {
      cwd: directory, env, timeout: 5_000,
    }).then(({ stdout }) => stdout);
    const skills = async directory => {
      const query = new URLSearchParams({ 'location[directory]': directory });
      const response = await fetch(`${server}/api/skill?${query}`, {
        headers: { Authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_PASSWORD}`).toString('base64')}` },
        signal: AbortSignal.timeout(5_000),
      });
      assert.ok(response.ok, `OpenCode skill list returned ${response.status}`);
      return (await response.json()).data;
    };
    await inspect(cli, skills);
  });
}

export async function verifyEngineClients(port, token, { codexOnly = false } = {}) {
  const scratch = await realpath(await mkdtemp(join(engine, '.authoring-bootstrap-check-')));
  try {
    const workspace = join(scratch, 'project');
    const home = join(scratch, 'home');
    const outside = join(scratch, 'unconfigured');
    const env = {
      PATH: process.env.PATH, HOME: home, TMPDIR: scratch, CODEX_HOME: join(home, 'codex'),
      XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
      XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state'),
      HUB_N8N_MCP_TOKEN: token, OPENCODE_PASSWORD: secret(), NO_COLOR: '1',
    };
    await mkdir(env.CODEX_HOME, { recursive: true, mode: 0o700 });
    await mkdir(outside, { mode: 0o700 });
    const bootstrap = path => exec(process.execPath, [
      join(engine, 'bootstrap-clients.mjs'), path, String(port),
    ], { cwd: scratch, env, timeout: 75_000 });
    assert.match((await bootstrap(workspace)).stdout, /Installed Codex and OpenCode/);
    const files = ['.codex/config.toml', '.opencode/opencode.jsonc', '.n8n-client-workspace.json'];
    const state = () => Promise.all(files.map(async file => {
      const path = join(workspace, file);
      return { text: await readFile(path, 'utf8'), modified: (await stat(path)).mtimeMs };
    }));
    const initial = await state();
    assert.ok(initial.every(({ text }) => !text.includes(token)), 'No fixture credential belongs in project files');
    assert.match((await bootstrap(workspace)).stdout, /Verified existing authoring workspace/);
    assert.deepEqual(await state(), initial);
    assert.deepEqual(await readdir(home), ['codex']);
    assert.deepEqual(await readdir(env.CODEX_HOME), []);
    await writeFile(join(outside, 'owner-file'), 'keep');
    await assert.rejects(bootstrap(outside), /was not created by this bootstrap/);
    assert.deepEqual(await readdir(outside), ['owner-file']);
    assert.equal(await readFile(join(outside, 'owner-file'), 'utf8'), 'keep');

    // Give only the private fixture home permission to load its Codex project.
    await writeFile(join(env.CODEX_HOME, 'config.toml'),
      `[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`, { mode: 0o600 });
    const wrongEnv = { ...env, HUB_N8N_MCP_TOKEN: secret() };
    const checkSkills = (skills, field, client) => {
      for (const name of [router, lifecycle]) {
        const path = join(workspace, '.agents', 'skills', name, 'SKILL.md');
        assert.ok(skills.some(skill => skill[field] === name && skill.path === path),
          `${client} did not discover project skill ${name}`);
      }
    };
    const codex = await codexCatalog(workspace, env);
    checkSkills(codex.skills, 'name', 'Codex');
    assert.ok(codex.server?.tools?.search_workflows,
      `Codex did not discover native n8n tools (auth: ${codex.server?.authStatus ?? 'server missing'})`);
    const unconfigured = await codexCatalog(outside, env);
    assert.ok(!unconfigured.server && !unconfigured.skills.some(skill => skill.name === router));
    const rejected = await codexCatalog(workspace, wrongEnv);
    assert.ok(rejected.server && !rejected.server.tools?.search_workflows, 'Codex discovered tools using the wrong bearer');

    if (codexOnly) {
      console.log('Codex discovered the pinned project skills and native n8n MCP tools, and rejected an invalid bearer.');
      return;
    }
    const status = cli => waitFor(async () => {
      const listing = await cli(workspace);
      return /automation_hub_n8n\s+(?:connected|failed|needs authentication)/.test(listing) && listing;
    });
    await withOpenCode(workspace, env, async (cli, skills) => {
      assert.match(await status(cli), /automation_hub_n8n\s+connected/);
      checkSkills(await waitFor(async () => {
        const items = await skills(workspace);
        return items.some(skill => skill.id === router) && items;
      }), 'id', 'OpenCode');
      // Built-in skills appearing confirms that this location has finished loading.
      const outsideSkills = await waitFor(async () => {
        const items = await skills(outside);
        return items.length > 0 && items;
      });
      assert.ok(!outsideSkills.some(skill => skill.id === router));
      assert.doesNotMatch(await cli(outside), /automation_hub_n8n/);
    });
    await withOpenCode(workspace, wrongEnv, async cli => {
      assert.match(await status(cli), /automation_hub_n8n\s+(?:failed|needs authentication)/);
    });
    console.log('Verified idempotent bootstrap, project-only skill and MCP discovery, and native n8n bearer acceptance and rejection from Codex and OpenCode.');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
