import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuredEndpoint, keys, modelKey, validText } from './policy.mjs';
import { scopedResponse, workerFailure } from './network.mjs';
import { runSandboxedScript } from './sandbox.mjs';

const script = fileURLToPath(new URL('./normalize.mjs', import.meta.url));
const text = validText;

export const fixtureWorkers = Object.freeze({
  'script.normalize': {
    kind: 'script',
    description: 'Normalize a text value with the bundled script; optionally request a replacement value.',
    valid: input => keys(input, ['text', 'review']) && text(input.text)
      && (input.review === undefined || typeof input.review === 'boolean'),
  },
  'api.receipt': {
    kind: 'api',
    description: 'Create a receipt on a private local HTTP fixture, with optional reply-loss simulation.',
    effect: true,
    valid: input => keys(input, ['text', 'fault']) && text(input.text)
      && (input.fault === undefined || ['before-write', 'after-write'].includes(input.fault)),
  },
  'browser.review': {
    kind: 'browser',
    description: 'Read a page in an isolated browser, hand it to the operator, and continue with their answer.',
    valid: input => keys(input, ['text']) && text(input.text),
  },
  'codex.fixture': {
    kind: 'codex',
    description: 'Run isolated Codex exec through a deterministic local Responses fixture.',
    valid: input => keys(input, ['text']) && text(input.text),
  },
});

async function subprocess(executable, args, { cwd, env, input, signal, code }) {
  signal.throwIfAborted();
  const detached = process.platform !== 'win32';
  const child = spawn(executable, args, { cwd, env, detached, stdio: ['pipe', 'pipe', 'pipe'] });
  let size = 0;
  const chunks = [];
  child.stdin.on('error', () => {});
  const abort = () => {
    try {
      if (detached && child.pid) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {}
  };
  signal.addEventListener('abort', abort, { once: true });
  child.stderr.on('data', chunk => {
    size += chunk.length;
    if (size > 64 * 1024) abort();
  });
  child.stdout.on('data', chunk => {
    size += chunk.length;
    if (size > 64 * 1024) {
      abort();
      return;
    }
    chunks.push(chunk);
  });
  child.stdin.end(input);
  try {
    const [status] = await once(child, 'close');
    signal.throwIfAborted();
    if (status !== 0 || size > 64 * 1024) throw new Error('Subprocess failed');
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    signal.throwIfAborted();
    throw workerFailure(code, 'The fixed worker subprocess did not finish successfully.');
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function loopback(handler, invoke) {
  const server = createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch(() => response.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    return await invoke(`http://127.0.0.1:${server.address().port}`);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

async function apiReceipt(item, { signal, commitReceipt }) {
  const fault = item.attempt === 1 ? item.input.fault : undefined;
  const receipt = await loopback((request, response) => {
    if (request.method !== 'POST' || request.url !== '/receipt'
        || request.headers['idempotency-key'] !== item.effectKey) {
      response.writeHead(404).end();
      return;
    }
    if (fault === 'before-write') {
      response.destroy();
      return;
    }
    const saved = commitReceipt({ receiptId: item.effectKey, text: item.input.text });
    if (fault === 'after-write') {
      response.destroy();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(saved));
  }, async origin => {
    const response = await fetch(`${origin}/receipt`, {
      method: 'POST',
      headers: { 'idempotency-key': item.effectKey },
      redirect: 'error',
      signal,
    });
    if (!response.ok) throw new Error('Receipt response was unsuccessful');
    return response.json();
  });
  return { result: receipt };
}

function escapeHTML(value) {
  return value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

export async function browserInstalled() {
  try {
    const { chromium } = await import('playwright');
    const { access } = await import('node:fs/promises');
    await access(chromium.executablePath());
    return true;
  } catch {
    return false;
  }
}

async function browserPage({ signal, directory }, inspect) {
  let browser;
  const stop = () => { void browser?.close().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const { chromium } = await import('playwright');
    signal.throwIfAborted();
    browser = await chromium.launch({
      headless: true,
      timeout: 8_000,
      env: { TMPDIR: directory, PATH: '/usr/bin:/bin' },
      args: ['--disable-background-networking'],
    });
    signal.throwIfAborted();
    const context = await browser.newContext({
      serviceWorkers: 'block', offline: true, javaScriptEnabled: false,
    });
    await context.route('**/*', route => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(2_000);
    return await inspect(page);
  } catch {
    signal.throwIfAborted();
    throw workerFailure('BROWSER_UNAVAILABLE', 'The isolated Chromium step did not finish successfully.');
  } finally {
    signal.removeEventListener('abort', stop);
    await browser?.close().catch(() => {});
  }
}

async function browserReview(item, context) {
  return browserPage(context, async page => {
    const content = escapeHTML(item.answer ?? item.input.text);
    await page.setContent(`<main><h1>Review text</h1><pre id="value">${content}</pre></main>`);
    const observed = await page.locator('#value').textContent();
    if (item.answer !== null) return { result: { confirmedText: observed } };
    return {
      question: {
        kind: 'browser',
        prompt: 'Review the browser text and enter the exact text to confirm.',
        screen: { title: await page.locator('h1').textContent(), text: observed },
      },
    };
  });
}

async function codexExec({ executable, instruction, resolveAnswer }, item, { signal, directory }) {
  const home = await mkdtemp(join(directory, 'codex-'));
  const brokerKey = randomBytes(32).toString('hex');
  let approvedText;
  let invoked = false;
  let modelError;
  try {
    const work = join(home, 'work');
    await mkdir(work, { mode: 0o700 });
    const output = await loopback(async (request, response) => {
      if (request.method !== 'POST' || request.url !== '/v1/responses'
          || request.headers.authorization !== `Bearer ${brokerKey}` || invoked) {
        response.writeHead(404).end();
        return;
      }
      invoked = true;
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 512 * 1024) return response.destroy();
      }
      try {
        // A fresh text-only request. No Codex-origin tool, instruction, environment, or file data crosses the broker.
        approvedText = await resolveAnswer();
      } catch (error) {
        modelError = error;
        response.writeHead(502).end();
        return;
      }
      const stream = [
        { type: 'response.created', response: { id: 'fixture-response' } },
        {
          type: 'response.output_item.done',
          item: {
            type: 'message', id: 'fixture-message', role: 'assistant',
            content: [{ type: 'output_text', text: approvedText }],
          },
        },
        { type: 'response.completed', response: { id: 'fixture-response' } },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(stream);
    }, async origin => {
      await writeFile(join(home, 'config.toml'), [
        'model = "gpt-5.1-codex-mini"',
        'model_provider = "fixture"',
        'approval_policy = "never"',
        '[features]',
        'shell_tool = false',
        '[model_providers.fixture]',
        'name = "Scoped worker Responses broker"',
        `base_url = "${origin}/v1"`,
        'env_key = "WORKER_CODEX_BROKER_KEY"',
        'wire_api = "responses"',
        'request_max_retries = 0',
        'stream_max_retries = 0',
      ].join('\n'), { mode: 0o600 });
      return subprocess(executable, [
        'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ignore-rules',
        '--ephemeral', '--json', '-',
      ], {
        cwd: work,
        env: { HOME: home, CODEX_HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', WORKER_CODEX_BROKER_KEY: brokerKey },
        input: `${instruction}\nInput data: ${JSON.stringify(item.input.text)}`,
        signal,
        code: 'CODEX_EXEC_FAILED',
      });
    }).catch(error => { throw modelError ?? error; });
    let events;
    try {
      events = output.trim().split('\n').map(line => JSON.parse(line));
    } catch {
      throw workerFailure('CODEX_BAD_RESULT', 'Codex did not emit a valid bounded event stream.');
    }
    if (typeof approvedText !== 'string' || !events.some(event => event.type === 'item.completed'
        && event.item?.type === 'agent_message' && event.item.text === approvedText)
        || !events.some(event => event.type === 'turn.completed')) {
      throw workerFailure('CODEX_BAD_RESULT', 'Codex did not return the approved broker result.');
    }
    return approvedText;
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

async function executeFixture(item, context) {
  switch (item.worker) {
    case 'script.normalize': {
      if (item.input.review && item.answer === null) {
        return { question: { kind: 'input', prompt: 'Enter replacement text to normalize.' } };
      }
      const output = await subprocess(process.execPath, [script], {
        cwd: context.directory,
        env: {},
        input: JSON.stringify({ text: item.answer ?? item.input.text }),
        signal: context.signal,
        code: 'SCRIPT_FAILED',
      });
      return { result: JSON.parse(output) };
    }
    case 'api.receipt': return apiReceipt(item, context);
    case 'browser.review': return browserReview(item, context);
    case 'codex.fixture': {
      const executable = process.env.HUB_WORKER_CODEX_EXECUTABLE;
      if (!executable || !isAbsolute(executable)) {
        throw workerFailure('CODEX_UNCONFIGURED', 'Set HUB_WORKER_CODEX_EXECUTABLE to a trusted absolute executable path.');
      }
      const label = await codexExec({
        executable,
        instruction: 'Return the fixture label.',
        resolveAnswer: () => 'fixture-reviewed',
      }, item, context);
      return { result: { label, provider: 'local-responses-fixture' } };
    }
  }
}

export async function executeStep(item, context, worker) {
  if (!worker.options) return executeFixture(item, context);
  const { options } = worker;
  switch (worker.kind) {
    case 'script':
      return runSandboxedScript(options, item, context, subprocess);
    case 'api': {
      const output = await scopedResponse(options.url, {
        signal: context.signal, types: ['application/json'], headers: { accept: 'application/json' },
      });
      return { result: { data: JSON.parse(output) } };
    }
    case 'browser': {
      if (item.answer !== null) {
        return { result: { source: options.url, snapshot: item.checkpoint.screen, answer: item.answer } };
      }
      const html = await scopedResponse(options.url, {
        signal: context.signal, types: ['text/html'], headers: { accept: 'text/html' }, limit: 256 * 1024,
      });
      return browserPage(context, async page => {
        const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">`;
        await page.setContent(csp + html, { waitUntil: 'domcontentloaded', timeout: 2000 });
        const title = (await page.title()).trim().slice(0, 200) || new URL(options.url).hostname;
        const text = (await page.locator('body').innerText()).trim().slice(0, 4000);
        return {
          question: {
            kind: 'browser',
            prompt: 'Review the captured text and record your decision.',
            screen: { title, text, source: options.url },
          },
        };
      });
    }
    case 'codex': {
      const endpoint = configuredEndpoint('https://api.openai.com/v1/responses', ['api.openai.com']);
      const result = await codexExec({
        ...options,
        async resolveAnswer() {
          const response = await scopedResponse(endpoint, {
            signal: context.signal,
            types: ['application/json'],
            headers: { 'content-type': 'application/json', authorization: `Bearer ${modelKey(options.keyFile)}` },
            body: JSON.stringify({
              model: options.model, instructions: options.instruction, input: item.input.text,
              max_output_tokens: options.maxOutputTokens, store: false, tools: [],
            }),
          });
          const parsed = JSON.parse(response);
          const value = (parsed.output ?? []).filter(entry => entry.type === 'message' && entry.role === 'assistant')
            .flatMap(entry => entry.content.filter(content => content.type === 'output_text'))
            .map(content => content.text).join('\n');
          if (parsed.status !== 'completed' || !value || value.length > 8_000) {
            throw workerFailure('CODEX_MODEL_RESULT', 'The opted-in model did not return a bounded completed result.');
          }
          return value;
        },
      }, item, context);
      return { result: { text: result, model: options.model } };
    }
  }
}
