// Runs inside the pinned n8n image. No project files or n8n data are mounted.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const root = '/usr/local/lib/node_modules/n8n';
const fromN8n = createRequire(`${root}/package.json`);
const sdk = fromN8n('@n8n/workflow-sdk');
const prompts = fromN8n(`${root}/node_modules/@n8n/workflow-sdk/dist/prompts`);
const packages = [
  ['n8n-nodes-base', 'n8n-nodes-base'],
  ['@n8n/n8n-nodes-langchain', 'n8n-nodes-langchain'],
];
const definitions = packages.map(([pkg]) => path.join(root, 'node_modules', pkg, 'dist/node-definitions'));
sdk.setSchemaBaseDirs(definitions);

function inventory() {
  const nodes = {};
  for (const [index, [pkg, folder]] of packages.entries()) {
    const known = fromN8n(`${root}/node_modules/${pkg}/dist/known/nodes.json`);
    const nodeRoot = path.join(definitions[index], 'nodes', folder);
    for (const name of Object.keys(known)) {
      const dir = path.join(nodeRoot, name);
      if (!fs.existsSync(dir)) continue;
      const versions = fs.readdirSync(dir).flatMap(file => {
        const flat = /^v(\d+)\.schema\.js$/.exec(file);
        const split = /^v(\d+)$/.exec(file);
        if (!flat && !(split && fs.existsSync(path.join(dir, file, 'index.schema.js')))) return [];
        const token = (flat ?? split)[1];
        const typeFile = flat ? path.join(dir, `v${token}.ts`) : path.join(dir, `v${token}`, 'index.ts');
        if (!fs.existsSync(typeFile)) return [];
        const version = /\bNode - Version ([\d.]+)/.exec(fs.readFileSync(typeFile, 'utf8'));
        return version ? [{ value: Number(version[1]), token }] : [];
      }).sort((left, right) => left.value - right.value);
      if (versions.length) nodes[`${pkg}.${name}`] = { dir, versions };
    }
  }
  return nodes;
}

function reference(entry) {
  const { dir, versions } = entry;
  const { token } = versions.at(-1);
  const flat = path.join(dir, `v${token}.ts`);
  if (fs.existsSync(flat)) return fs.readFileSync(flat, 'utf8');
  const subdir = path.join(dir, `v${token}`);
  const schemaFiles = fs.readdirSync(subdir, { recursive: true })
    .filter(file => file.endsWith('.ts')).sort();
  let text = '';
  for (const file of schemaFiles) {
    const chunk = fs.readFileSync(path.join(subdir, file), 'utf8');
    if (text.length + chunk.length > 15_000) break;
    text += `\n${file}\n${chunk}`;
  }
  return text;
}

function validate(workflow, nodes) {
  for (const node of workflow.nodes ?? []) {
    const entry = nodes[node.type];
    if (!entry?.versions.some(({ value }) => value === node.typeVersion)) {
      throw new Error(`No installed schema for ${node.type} version ${node.typeVersion}.`);
    }
    const result = sdk.validateNodeConfig(node.type, node.typeVersion, { parameters: node.parameters });
    if (!result.valid || result.skipped) {
      throw new Error(`${node.name}: ${result.errors.map(error => error.message).join(' ') || 'Node configuration was not validated.'}`);
    }
  }
}

function runN8n(args) {
  return new Promise((resolve, reject) => {
    // The fixture server and n8n share this namespace, so leave the event loop free.
    const { spawn } = require('node:child_process');
    const child = spawn('/usr/local/bin/n8n', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    function stop() {
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
    }
    const timeout = setTimeout(stop, 55_000);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 2_000_000) stop();
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      clearTimeout(timeout);
      resolve({ stdout, stderr, code, signal });
    });
  });
}

async function execute({ workflow, fixtureCase, boundaries }) {
  const { networkInterfaces } = require('node:os');
  if (Object.values(networkInterfaces()).flat().some(address => !address.internal)) {
    throw new Error('Studio test runtime has a non-loopback network interface.');
  }
  const workflowId = randomUUID();
  const fixtureByNode = new Map(fixtureCase.http.map(fixture => [fixture.node, fixture]));
  const routes = new Map();
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const fixture = routes.get(request.url.split('?')[0]);
    let length = 0;
    const chunks = [];
    try {
      for await (const chunk of request) {
        length += chunk.length;
        if (length > 32_000) return request.destroy();
        chunks.push(chunk);
      }
      if (requests.length >= 40) return response.writeHead(429).end();
      if (!fixture || request.method !== fixture.method) return response.writeHead(404).end();
      const body = Buffer.concat(chunks).toString('utf8');
      const requestBody = body && request.headers['content-type']?.includes('application/json') ?
        JSON.parse(body) : body;
      const query = new URL(request.url, 'http://fixture.invalid').search;
      requests.push({ node: fixture.node, method: request.method, body: requestBody, query });
      response.writeHead(fixture.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(fixture.response));
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  try {
    const fixturePort = server.address().port;
    const testWorkflow = structuredClone(workflow);
    testWorkflow.id = workflowId;
    testWorkflow.active = false;
    testWorkflow.settings = { executionOrder: 'v1', timezone: workflow.settings.timezone };
    const start = testWorkflow.nodes.find(node => node.name === boundaries.trigger);
    const triggerName = 'Hub Studio Fixture Start';
    testWorkflow.nodes.unshift({
      name: triggerName, id: randomUUID(), type: 'n8n-nodes-base.manualTrigger',
      typeVersion: 1, position: [-400, 0], parameters: {},
    });
    testWorkflow.connections[triggerName] = { main: [[{ node: start.name, type: 'main', index: 0 }]] };
    const simulated = new Map(fixtureCase.stubs.map(stub => [stub.node, stub.items]));
    simulated.set(start.name, fixtureCase.input);
    for (const node of testWorkflow.nodes) {
      if (simulated.has(node.name)) {
        node.type = 'n8n-nodes-base.code';
        node.typeVersion = 2;
        node.parameters = {
          mode: 'runOnceForAllItems', language: 'javaScript',
          jsCode: `return JSON.parse(${JSON.stringify(JSON.stringify(simulated.get(node.name).map(json => ({ json }))))});`,
        };
        delete node.webhookId;
      } else if (boundaries.http.includes(node.name)) {
        const route = `/${randomUUID()}`;
        routes.set(route, fixtureByNode.get(node.name));
        node.parameters = {
          ...node.parameters, url: `http://127.0.0.1:${fixturePort}${route}`, authentication: 'none',
          sendHeaders: false,
          options: { response: node.parameters.options?.response, timeout: 3000, redirect: { redirect: { followRedirects: false } } },
        };
      }
    }
    const filename = '/tmp/studio-workflow.json';
    fs.writeFileSync(filename, JSON.stringify([testWorkflow]));
    const imported = spawnSync('/usr/local/bin/n8n', ['import:workflow', `--input=${filename}`], {
      encoding: 'utf8', timeout: 40_000, maxBuffer: 150_000,
    });
    if (imported.status !== 0) throw new Error('n8n could not import the isolated test graph.');
    const { stdout, stderr, signal } = await runN8n(['execute', `--id=${workflowId}`, '--rawOutput']);
    const startOfJson = stdout.search(/^\{\s*$/m);
    let data;
    if (startOfJson >= 0) {
      try { data = JSON.parse(stdout.slice(startOfJson, stdout.lastIndexOf('}') + 1)); }
      catch { /* A stopped execution may have incomplete output. */ }
    }
    const result = data?.data?.resultData;
    const { DatabaseSync } = require('node:sqlite');
    const database = new DatabaseSync('/tmp/.n8n/database.sqlite', { readOnly: true });
    let executionId;
    try {
      executionId = database.prepare('SELECT id FROM execution_entity WHERE workflowId = ? ORDER BY id DESC LIMIT 1')
        .get(workflowId)?.id;
    } finally {
      database.close();
    }
    return {
      workflowId, executionId: executionId == null ? null : String(executionId),
      completed: executionId != null && data?.status === 'success' && !!result?.runData && !result.error,
      runData: result?.runData ?? {}, requests,
      diagnostic: result?.error?.message?.slice(0, 500) ??
        (result ? null : signal ? 'n8n execution reached its resource or time limit.' :
          `n8n did not return execution data.${stderr ? ` ${stderr.slice(-350)}` : ''}`),
    };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function main({ operation, selected, code, workflow, fixtureCase, boundaries }) {
  if (operation === 'run') return execute({ workflow, fixtureCase, boundaries });
  const nodes = inventory();
  if (operation === 'catalog') {
    return {
      engineVersion: fromN8n(`${root}/package.json`).version,
      nodeTypes: Object.keys(nodes),
      reference: selected ? [prompts.WORKFLOW_RULES, prompts.EXPRESSION_REFERENCE, prompts.WORKFLOW_SDK_PATTERNS].join('\n') : null,
      schemas: Object.fromEntries((selected ?? []).filter(type => Object.hasOwn(nodes, type))
        .map(type => [type, reference(nodes[type])])),
    };
  }
  if (operation === 'validate') {
    validate(workflow, nodes);
    return {};
  }
  if (operation === 'compile') {
    const { stripImportStatements } = await import(fromN8n.resolve('@n8n/ai-workflow-builder'));
    const builder = sdk.parseWorkflowCodeToBuilder(stripImportStatements(code));
    const issues = sdk.validateWorkflowBuilder(builder);
    if (!issues.ok) throw new Error(issues.blocking.map(issue => issue.message).join(' '));
    const workflow = builder.toJSON();
    validate(workflow, nodes);
    return { workflow, warnings: issues.informational.map(issue => issue.message) };
  }
  throw new Error('Unknown Studio runtime operation.');
}

main(JSON.parse(fs.readFileSync(0, 'utf8')))
  .then(result => process.stdout.write(JSON.stringify({ result })))
  .catch(error => process.stdout.write(JSON.stringify({ error: String(error.message).slice(0, 600) })));
