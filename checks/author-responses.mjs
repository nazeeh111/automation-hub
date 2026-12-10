import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

export async function installResponsesFixture(directory, { untargeted = false } = {}) {
  const executable = process.env.HUB_AUTHOR_CODEX_BIN || 'codex';
  const key = randomBytes(32).toString('hex');
  let requests = 0;
  const server = createServer(async (request, response) => {
    const match = /^\/(initial|repair)\/v1\/responses$/.exec(request.url);
    if (request.method !== 'POST' || !match || request.headers.authorization !== `Bearer ${key}`) {
      response.writeHead(404).end();
      return;
    }
    let length = 0;
    for await (const chunk of request) {
      length += chunk.length;
      if (length > 2_000_000) return response.destroy();
    }
    const repair = match[1] === 'repair';
    const text = JSON.stringify(proposal(repair));
    const id = `author-fixture-${++requests}`;
    const events = [
      { type: 'response.created', response: { id } },
      {
        type: 'response.output_item.done',
        item: { type: 'message', id: `${id}-message`, role: 'assistant', content: [{ type: 'output_text', text }] },
      },
      { type: 'response.completed', response: { id } },
    ];
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const close = () => new Promise(resolve => server.close(resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const wrapper = join(directory, 'codex-responses-fixture.mjs');
    await writeFile(wrapper, `#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
for (const flag of ['--ephemeral', '--ignore-user-config', 'read-only', 'shell_tool', 'browser_use', 'hooks']) {
  assert(args.includes(flag), flag);
}
assert.equal(process.env.HUB_AUTHOR_N8N_API_KEY, undefined);
assert.equal(args.pop(), '-');
const input = readFileSync(0, 'utf8');
const context = JSON.parse(input.slice(input.lastIndexOf('\\n') + 1));
assert(context.reference.includes('workflow('));
if (${JSON.stringify(untargeted)}) {
  assert.equal(context.currentWorkflow, null);
  assert.equal(context.monitorEvidence, null);
}
const mode = context.criteria.length > 3 ? 'repair' : 'initial';
const home = mkdtempSync(join(${JSON.stringify(directory)}, 'fixture-home-'));
const fixtureOrigin = ${JSON.stringify(origin)} + '/' + mode + '/v1';
const settings = [
  'model="gpt-5.1-codex-mini"', 'model_provider="hub_fixture"',
  'model_providers.hub_fixture.name="Author proof fixture"',
  'model_providers.hub_fixture.base_url=' + JSON.stringify(fixtureOrigin),
  'model_providers.hub_fixture.wire_api="responses"',
  'model_providers.hub_fixture.env_key="HUB_AUTHOR_PROOF_BROKER_KEY"',
  'model_providers.hub_fixture.request_max_retries=0',
  'model_providers.hub_fixture.stream_max_retries=0',
];
let status = 1;
try {
  const result = spawnSync(${JSON.stringify(executable)}, [...args, ...settings.flatMap(value => ['-c', value]), '-'], {
    input, stdio: ['pipe', 'inherit', 'inherit'],
    env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, TMPDIR: home,
      HUB_AUTHOR_PROOF_BROKER_KEY: ${JSON.stringify(key)} },
  });
  status = result.status ?? 1;
  if (result.error) console.error(result.error.message);
} finally {
  rmSync(home, { recursive: true, force: true });
}
process.exitCode = status;
`, { mode: 0o700 });
    process.env.HUB_AUTHOR_CODEX_BIN = wrapper;
    return { close, count: () => requests };
  } catch (error) {
    await close();
    throw error;
  }
}

function proposal(repair) {
  const extra = repair ? ', repaired: true' : '';
  const sdkCode = `import { workflow, trigger, node, expr } from '@n8n/workflow-sdk';
const start = trigger({ type: 'n8n-nodes-base.scheduleTrigger', version: 1.3, config: {
  name: 'Run every five seconds', parameters: { rule: { interval: [{ field: 'seconds', secondsInterval: 5 }] } },
} });
const heartbeat = node({ type: 'n8n-nodes-base.set', version: 3.5, config: {
  name: 'Emit heartbeat', parameters: {
    mode: 'raw', jsonOutput: expr('={{ JSON.stringify({ status: $json.timestamp ? "ready" : "missing", code: 42${extra} }) }}'), options: {},
  },
} });
export default workflow('hub_author_heartbeat', 'Emit authoring proof heartbeat').add(start).to(heartbeat);`;
  const output = { node: 'Emit heartbeat', item: 0, output: 0 };
  const cases = [
    { name: 'Scheduled input', input: [{ timestamp: '2026-12-08T04:00:00Z' }], http: [], stubs: [] },
    { name: 'Missing timestamp', input: [{}], http: [], stubs: [] },
  ];
  const checks = [
    { ...output, criterion: 1, case: 'Scheduled input', field: ['status'], expected: 'ready' },
    { ...output, criterion: 1, case: 'Missing timestamp', field: ['status'], expected: 'missing' },
    { ...output, criterion: 2, case: 'Scheduled input', field: ['code'], expected: 42 },
  ];
  if (repair) checks.push({ ...output, criterion: 4, case: 'Scheduled input', field: ['repaired'], expected: true });
  return { summary: 'Emit a heartbeat for the isolated Hub authoring proof.',
    unsupported: null, sdkCode, fixturePlanJson: JSON.stringify({ cases, checks }) };
}
