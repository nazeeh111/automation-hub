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

async function execute({ workflow, fixtureCase, boundaries, maxFixtureRequests, httpQueries }) {
  const { networkInterfaces } = require('node:os');
  if (Object.values(networkInterfaces()).flat().some(address => !address.internal)) {
    throw new Error('Studio test runtime has a non-loopback network interface.');
  }
  const workflowId = randomUUID();
  const fixtureByNode = new Map(fixtureCase.http.map(fixture => [fixture.node, fixture]));
  const routes = new Map();
  const requests = [];
  let requestCaptureError = null;
  const server = http.createServer(async (request, response) => {
    if (requests.length >= maxFixtureRequests) {
      requestCaptureError ??= 'The isolated HTTP request transcript exceeded its limit.';
      response.setHeader('Connection', 'close');
      return response.writeHead(429).end();
    }
    const queryStart = request.url.indexOf('?');
    const route = routes.get(queryStart === -1 ? request.url : request.url.slice(0, queryStart));
    const fixture = route?.fixture;
    // Reserve the receipt on arrival, even if its body finishes out of order or cannot be read.
    const receipt = { node: fixture?.node ?? null, method: request.method };
    requests.push(receipt);
    if (!fixture || request.method !== fixture.method) {
      requestCaptureError ??= 'The isolated runtime received an unexpected HTTP route or method.';
      response.setHeader('Connection', 'close');
      return response.writeHead(404).end();
    }
    const reply = fixture.responses ? fixture.responses[route.arrivals++] : fixture;
    if (!reply) {
      requestCaptureError ??= `${fixture.node}: the HTTP response sequence was exhausted.`;
      response.setHeader('Connection', 'close');
      return response.writeHead(409).end();
    }
    let length = 0;
    const chunks = [];
    try {
      for await (const chunk of request) {
        length += chunk.length;
        if (length > 32_000) {
          requestCaptureError ??= 'An isolated HTTP request body exceeded its size limit.';
          return request.destroy();
        }
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const body = bytes.toString('utf8');
      if (!Buffer.from(body, 'utf8').equals(bytes)) throw new Error('Request body is not UTF-8.');
      const mediaType = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
      receipt.body = body && mediaType === 'application/json' ? JSON.parse(body) : body;
      receipt.query = queryStart === -1 ? '' : request.url.slice(queryStart);
      response.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply.response));
    } catch {
      requestCaptureError ??= 'An isolated HTTP request could not be decoded or completely captured.';
      response.writeHead(400).end();
    }
  });
  server.on('clientError', (_error, socket) => {
    requestCaptureError ??= 'The isolated runtime received an invalid HTTP request.';
    socket.destroy();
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
        routes.set(route, { fixture: fixtureByNode.get(node.name), arrivals: 0 });
        node.parameters = {
          ...node.parameters, url: `http://127.0.0.1:${fixturePort}${route}${httpQueries[node.name]}`, authentication: 'none',
          sendHeaders: false,
          options: {
            response: node.parameters.options?.response,
            queryParameterArrays: node.parameters.options?.queryParameterArrays,
            timeout: 3000,
            redirect: { redirect: { followRedirects: false } },
          },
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
      runData: result?.runData ?? {}, requests, requestCaptureError,
      diagnostic: result?.error?.message?.slice(0, 500) ??
        (result ? null : signal ? 'n8n execution reached its resource or time limit.' :
          `n8n did not return execution data.${stderr ? ` ${stderr.slice(-350)}` : ''}`),
    };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function main({ operation, selected, code, workflow, fixtureCase, boundaries, maxFixtureRequests, httpQueries }) {
  if (operation === 'run') return execute({ workflow, fixtureCase, boundaries, maxFixtureRequests, httpQueries });
  const nodes = inventory();
  if (operation === 'providerCatalog') {
    const entries = {};
    for (const type of selected) {
      const entry = nodes[type];
      if (!entry) continue;
      const { value: version, token } = entry.versions.at(-1);
      const splitDir = path.join(entry.dir, 'v' + token);
      const split = fs.existsSync(path.join(splitDir, 'index.ts'));
      const parts = split
        ? fs.readdirSync(splitDir, { recursive: true }).filter(file => file.endsWith('.ts')).sort()
        : ['index.ts'];
      const definitions = Object.fromEntries(parts.map(part => [part, fs.readFileSync(
        split ? path.join(splitDir, part) : path.join(entry.dir, 'v' + token + '.ts'), 'utf8')]));
      entries[type] = { version, definitions };
    }
    return { engineVersion: fromN8n(root + '/package.json').version, entries };
  }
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
    return { engineVersion: fromN8n(`${root}/package.json`).version };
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
