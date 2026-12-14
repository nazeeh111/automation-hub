import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { localDockerSocket, verifiedImage } from '../hub/author/n8n.mjs';

const name = 'hub-model-fixture-' + randomUUID();
const origin = 'http://127.0.0.1:17591';
const socket = await localDockerSocket();
const exec = promisify(execFile);
const { DOCKER_HOST, DOCKER_CONTEXT, ...env } = process.env;
const docker = (...args) => exec('docker', ['--host', socket, ...args], { timeout: 75_000, maxBuffer: 2_000_000, env });
const auth = (id, header, prefix = '') => ({
  id, name: id, type: 'httpHeaderAuth', data: { name: header, value: prefix + randomBytes(16).toString('hex') },
});
const chat = auth('ModelFixtureChat', 'Authorization', 'Bearer ');
const messages = auth('ModelFixtureMessages', 'x-api-key');
const prompt = [{ role: 'user', content: 'Reply with the fixture heartbeat.' }];
const scenarios = ['success', 'rate-limit', 'wrong-key'];

function fixtureServer() {
  const http = require('node:http');
  const [chat, messages] = JSON.parse(require('node:fs').readFileSync('/tmp/model-credentials.json', 'utf8'));
  const prompt = [{ role: 'user', content: 'Reply with the fixture heartbeat.' }];
  const events = {};
  const same = require('node:util').isDeepStrictEqual;
  http.createServer(async (request, response) => {
    const respond = (code, value, extra = {}) => {
      response.writeHead(code, { 'Content-Type': 'application/json', ...extra });
      response.end(JSON.stringify(value));
    };
    if (request.url === '/evidence') return respond(200, events);
    const route = /^\/(success|rate-limit|wrong-key)\/v1\/(chat\/completions|messages)$/.exec(request.url);
    if (!route || request.method !== 'POST') return respond(404, {});
    const [, scenario, protocol] = route;
    const isChat = protocol === 'chat/completions';
    const own = isChat ? chat : messages;
    const other = isChat ? messages : chat;
    const authorized = request.headers[own.data.name.toLowerCase()] === own.data.value
      && !request.headers[other.data.name.toLowerCase()];
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const expected = { model: isChat ? 'fixture-chat' : 'fixture-claude', messages: prompt, ...(isChat ? {} : { max_tokens: 16 }) };
    const valid = same(JSON.parse(raw), expected) && (isChat || request.headers['anthropic-version'] === '2023-06-01');
    const status = !authorized ? 401 : !valid ? 400 : isChat && scenario === 'rate-limit' ? 429 : 200;
    (events[scenario] ??= []).push({ protocol, authorized, valid, status });
    if (status === 401) return respond(401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid fixture credential' } });
    if (status === 400) return respond(400, { error: { type: 'invalid_request_error', message: 'Wrong fixture request shape' } });
    if (status === 429) return respond(429, { error: { type: 'rate_limit_error', message: 'Fixture rate limit' } }, { 'Retry-After': '2' });
    if (isChat) return respond(200, {
      id: 'chatcmpl-fixture', object: 'chat.completion', created: 1, model: expected.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'openai-compatible-ready' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    });
    return respond(200, {
      id: 'msg_fixture', type: 'message', role: 'assistant', model: expected.model,
      content: [{ type: 'text', text: 'anthropic-compatible-ready' }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 8, output_tokens: 4 },
    });
  }).listen(17591, '127.0.0.1');
}

function workflow(scenario) {
  const start = 'Manual Trigger';
  const chatName = 'OpenAI-compatible chat';
  const messagesName = 'Anthropic-compatible messages';
  const http = (name, id, path, x, credential, body, headers = []) => ({
    id, name, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [x, 0],
    credentials: { httpHeaderAuth: { id: credential.id, name: credential.name } },
    parameters: {
      method: 'POST', url: origin + '/' + scenario + path,
      authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth',
      sendHeaders: headers.length > 0, headerParameters: { parameters: headers },
      sendBody: true, specifyBody: 'json', jsonBody: JSON.stringify(body),
      options: { timeout: 3000, redirect: { redirect: { followRedirects: false } }, response: { response: { responseFormat: 'json' } } },
    },
  });
  const edge = node => ({ main: [[{ node, type: 'main', index: 0 }]] });
  return {
    name: 'Model endpoints ' + scenario, active: false,
    nodes: [
      { id: 'start', name: start, type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
      http(chatName, 'chat', '/v1/chat/completions', 220, chat, { model: 'fixture-chat', messages: prompt }),
      http(messagesName, 'messages', '/v1/messages', 440, scenario === 'wrong-key' ? chat : messages,
        { model: 'fixture-claude', max_tokens: 16, messages: prompt }, [{ name: 'anthropic-version', value: '2023-06-01' }]),
    ],
    connections: { [start]: edge(chatName), [chatName]: edge(messagesName) },
    settings: { executionOrder: 'v1' },
  };
}

let container;
try {
  container = (await docker('run', '-d', '--pull=never', '--network=none', '--name', name,
    '-e', 'N8N_DIAGNOSTICS_ENABLED=false', '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
    '-e', 'N8N_TEMPLATES_ENABLED=false', '--entrypoint', 'sh', verifiedImage, '-c', 'sleep 600')).stdout.trim();
  const [inspection] = JSON.parse((await docker('inspect', container)).stdout);
  assert.equal(inspection.Name, '/' + name);
  assert.equal(inspection.Config.Image, verifiedImage);
  assert.equal(inspection.HostConfig.NetworkMode, 'none');
  assert.deepEqual(inspection.Mounts, []);
  assert.deepEqual(Object.keys(inspection.HostConfig.PortBindings ?? {}), []);
  const inside = (...args) => docker('exec', container, ...args);
  async function upload(path, bytes) {
    const transfer = docker('exec', '-i', container, 'node', '-e',
      'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], fs.readFileSync(0), { mode: 0o600 });', path);
    transfer.child.stdin.end(bytes);
    await transfer;
  }
  await upload('/tmp/model-credentials.json', JSON.stringify([chat, messages]));
  await upload('/tmp/model-workflows.json', JSON.stringify(scenarios.map(workflow)));
  await upload('/tmp/model-fixture.cjs', '(' + fixtureServer.toString() + ')()');
  await docker('exec', '-d', container, 'node', '/tmp/model-fixture.cjs');
  const evidence = async () => JSON.parse((await inside('node', '-e', 'fetch(process.argv[1]).then(r=>r.text()).then(console.log)',
    origin + '/evidence')).stdout);
  for (let i = 0; ; i++) {
    try { await evidence(); break; } catch (error) {
      if (i === 19) throw error;
      await delay(250);
    }
  }

  await inside('n8n', 'import:credentials', '--input=/tmp/model-credentials.json');
  await inside('n8n', 'import:workflow', '--input=/tmp/model-workflows.json');
  await inside('n8n', 'export:workflow', '--all', '--output=/tmp/model-imported.json');
  const imported = JSON.parse((await inside('cat', '/tmp/model-imported.json')).stdout);
  assert.equal(imported.length, scenarios.length);
  assert(imported.every(entry => entry.active === false));
  const run = scenario => inside('n8n', 'execute', '--id=' + imported.find(entry => entry.name === workflow(scenario).name).id, '--rawOutput');
  const { stdout } = await run('success');
  assert(!stdout.includes(chat.data.value) && !stdout.includes(messages.data.value), 'A fixture credential leaked into native execution output');
  const execution = JSON.parse(stdout.slice(stdout.search(/^\{\s*$/m), stdout.lastIndexOf('}') + 1));
  assert.equal(execution.status, 'success');
  const steps = execution.data.resultData.runData;
  const output = step => steps[step][0].data.main[0][0].json;
  const readback = {
    chat: output('OpenAI-compatible chat').choices[0].message.content,
    messages: output('Anthropic-compatible messages').content[0].text,
  };
  assert.deepEqual(readback, { chat: 'openai-compatible-ready', messages: 'anthropic-compatible-ready' });
  for (const [scenario, status] of [['rate-limit', 429], ['wrong-key', 401]]) {
    await assert.rejects(run(scenario), error => {
      const native = error.stdout + '\n' + error.stderr;
      assert(!native.includes(chat.data.value) && !native.includes(messages.data.value), 'A failed execution leaked a fixture credential');
      assert.match(native, new RegExp('\\b' + status + '\\b'));
      return true;
    });
  }
  const ok = protocol => ({ protocol, authorized: true, valid: true, status: 200 });
  const transcript = await evidence();
  assert.deepEqual(transcript, {
    success: [ok('chat/completions'), ok('messages')],
    'rate-limit': [{ ...ok('chat/completions'), status: 429 }],
    'wrong-key': [ok('chat/completions'), { ...ok('messages'), authorized: false, status: 401 }],
  });
  console.log(JSON.stringify({ readback, requests: transcript }, null, 2));
} finally {
  if (container) await docker('rm', '-f', '-v', container);
}
