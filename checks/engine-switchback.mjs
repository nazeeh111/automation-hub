import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backupN8n, restoreN8n } from '../maintenance/n8n.mjs';

const image = 'docker.n8n.io/n8nio/n8n:2.50.9@sha256:04712e5f2308a6c102ac7ae8eaa733eafae2ef4270fc2333593da615ec4cc573';
const home = '/home/node/.n8n';
const prefix = 'hub-switch-' + randomUUID();
const network = prefix;
const sink = prefix + '-destination';
const workflowId = 'SwitchbackReceipt';
const credential = { name: 'Switchback destination', id: 'SwitchbackHeader' };
const secret = randomBytes(32).toString('hex');
const scratch = fileURLToPath(new URL('../.work/', import.meta.url));
await mkdir(scratch, { recursive: true, mode: 0o700 });
const root = await mkdtemp(join(scratch, 'switchback-'));
const containers = new Set();
const volumes = new Set();
let createdNetwork = false;

function docker(args, input) {
  // A failed CLI command might include its private fixture arguments.
  try {
    return execFileSync('docker', args, { input, encoding: 'utf8', timeout: 180_000,
      stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    throw new Error('Docker ' + args[0] + ' failed: ' + String(error.stderr ?? '').replaceAll(secret, '[redacted]').slice(-1600));
  }
}
const runOptions = ['--pull=never', '--log-driver=none'];
const offline = ['--rm', ...runOptions, '--network=none'];
const privateSettings = ['-e', 'N8N_DIAGNOSTICS_ENABLED=false', '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
  '-e', 'N8N_TEMPLATES_ENABLED=false', '-e', 'N8N_PERSONALIZATION_ENABLED=false'];
const mount = volume => ['--mount', 'type=volume,source=' + volume + ',target=' + home];
const workflow = {
  id: workflowId, name: 'Switchback receipt', active: false, settings: {},
  nodes: [
    { id: 'trigger', name: 'Receive marker', type: 'n8n-nodes-base.webhook', typeVersion: 2,
      webhookId: randomUUID(), position: [0, 0], parameters: { path: 'switchback', httpMethod: 'POST',
        responseMode: 'lastNode', options: {} } },
    { id: 'send', name: 'Record marker', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2,
      position: [240, 0], credentials: { httpHeaderAuth: credential },
      parameters: { method: 'POST', url: '=http://destination:8080/receipt/{{ $json.body.marker }}',
        authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth', options: {} } },
  ],
  connections: { 'Receive marker': { main: [[{ node: 'Record marker', type: 'main', index: 0 }]] } },
};

function seed(volume) {
  const data = { workflows: [workflow], credentials: [{ ...credential, type: 'httpHeaderAuth',
    data: { name: 'X-Rehearsal', value: secret } }] };
  const script = [
    'umask 077',
    'node -e \'const fs=require("node:fs");const data=JSON.parse(fs.readFileSync(0));for(const [kind,rows] of Object.entries(data)) fs.writeFileSync("/tmp/"+kind+".json",JSON.stringify(rows));\'',
    'n8n import:credentials --input=/tmp/credentials.json >/dev/null',
    'n8n import:workflow --input=/tmp/workflows.json >/dev/null',
    'n8n publish:workflow --id=' + workflowId + ' >/dev/null',
  ].join('\n');
  docker(['run', '-i', ...offline, ...privateSettings, ...mount(volume), '--entrypoint=/bin/sh', image, '-ec', script], JSON.stringify(data));
}

function ownedEngines() {
  return docker(['ps', '--filter', 'label=switchback-engine=' + prefix, '--format', '{{.Names}}']).split('\n').filter(Boolean);
}

function startEngine(name, volume) {
  assert.deepEqual(ownedEngines(), [], 'retire the current trigger owner before boot');
  containers.add(name);
  docker(['run', '-d', '--name', name, ...runOptions, ...privateSettings, '--network', network,
    '--network-alias', 'owner', '--label', 'switchback-engine=' + prefix, ...mount(volume), image]);
  docker(['exec', name, 'node', '-e', `
    (async()=>{for(let i=0;i<240;i++){
      const methods=await fetch('http://127.0.0.1:5678/webhook/switchback',{method:'OPTIONS',
        headers:{origin:'http://destination:8080','access-control-request-method':'POST'}})
        .then(r=>r.ok && r.headers.get('access-control-allow-methods'),()=>null);
      if(methods && methods.split(',').some(m=>m.trim()==='POST'))return;
      await new Promise(r=>setTimeout(r,500));
    }throw Error('webhook registration timed out')})()`]);
  assert.deepEqual(ownedEngines(), [name]);
}

const receiver = `
  const receipts=[];
  const auth=require('node:fs').readFileSync('/tmp/fixture-auth','utf8');
  require('node:http').createServer((q,r)=>{
    if(q.method==='POST' && q.url==='/drop-reply'){
      // The caller loses its connection after the engine receives this one request.
      // On an upstream network error also disconnect. Only the sink can confirm the effect.
      fetch('http://owner:5678/webhook/switchback',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({marker:'cloud'}),signal:AbortSignal.timeout(30000)})
        .then(reply=>reply.arrayBuffer()).catch(()=>{}).finally(()=>r.destroy());
      return;
    }
    if(q.method==='GET' && q.url==='/receipts'){
      r.setHeader('Content-Type','application/json'); r.end(JSON.stringify(receipts)); return;
    }
    const marker=/^\\/receipt\\/(local|cloud|returned)$/.exec(q.url)?.[1];
    if(!marker || q.method!=='POST' || q.headers['x-rehearsal']!==auth){r.writeHead(403);r.end();return;}
    receipts.push(marker);
    r.setHeader('Content-Type','application/json');r.end(JSON.stringify({marker}));
  }).listen(8080,'0.0.0.0');`;

function sendOnce(name, marker) {
  if (marker === 'cloud') {
    const outcome = docker(['exec', sink, 'node', '-e', `
      fetch('http://127.0.0.1:8080/drop-reply',{method:'POST',signal:AbortSignal.timeout(40000)})
        .then(()=>{throw Error('expected the relay to drop its reply')},e=>console.log(e.cause?.code));`]);
    assert.match(outcome, /^(UND_ERR_SOCKET|ECONNRESET)$/);
  } else {
    const response = docker(['exec', name, 'node', '-e', `
      fetch('http://127.0.0.1:5678/webhook/switchback',{method:'POST',
        headers:{'content-type':'application/json'},body:JSON.stringify({marker:process.argv[1]}),
        signal:AbortSignal.timeout(30000)}).then(async r=>{
        if (!r.ok) throw Error('webhook HTTP '+r.status);
        console.log(await r.text());
      });`, marker]);
    assert.equal(JSON.parse(response).marker, marker);
  }
  // Read the independent ledger after every dispatch, including the lost reply.
  // The destination records every POST and deliberately does no deduplication.
  const recorded = docker(['exec', sink, 'node', '-e',
    'fetch("http://127.0.0.1:8080/receipts").then(r=>r.text()).then(console.log)']);
  assert.deepEqual(JSON.parse(recorded), ['local', 'cloud', 'returned'].slice(0, ['local', 'cloud', 'returned'].indexOf(marker) + 1));
}

async function transfer(name, direction, expectedRuns) {
  docker(['stop', '-t', '30', name]);
  const snapshot = join(root, direction);
  await backupN8n(name, snapshot);
  const restored = await restoreN8n(snapshot, { portable: true });
  containers.add(restored.name);
  for (const volume of restored.volumes) volumes.add(volume);
  assert.equal(restored.workflows, 1);
  assert.equal(restored.credentials, 1);
  assert.equal(restored.volumes.length, 1);
  const [volume] = restored.volumes;
  const history = docker(['run', ...offline, ...mount(volume), '--entrypoint=node', image, '--disable-warning=ExperimentalWarning', '-e', `
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync('/home/node/.n8n/database.sqlite',{readOnly:true});
    console.log(JSON.stringify(db.prepare('SELECT id,status FROM execution_entity WHERE workflowId=? ORDER BY id').all(process.argv[1])));
    db.close();`, workflowId]);
  assert.deepEqual(JSON.parse(history).map(row => [Number(row.id), row.status]),
    Array.from({ length: expectedRuns }, (_, i) => [i + 1, 'success']));
  docker(['rm', name]);
  containers.delete(name);
  assert.deepEqual(ownedEngines(), []);
  return volume;
}

try {
  docker(['network', 'create', '--internal', network]);
  createdNetwork = true;
  const volume = docker(['volume', 'create', prefix + '-source']);
  volumes.add(volume);
  docker(['run', ...offline, '--user=0', ...mount(volume), '--entrypoint=chown', image, '1000:1000', home]);
  seed(volume);
  containers.add(sink);
  docker(['run', '-d', ...runOptions, '--network', network, '--network-alias', 'destination', '--name', sink,
    '--entrypoint=/bin/sh', image, '-c', 'exec sleep infinity']);
  docker(['exec', '-i', sink, '/bin/sh', '-ec', 'umask 077; cat >/tmp/fixture-auth'], secret);
  docker(['exec', '-d', sink, 'node', '-e', receiver]);

  const local = prefix + '-local', cloud = prefix + '-cloud', returned = prefix + '-returned';
  startEngine(local, volume);
  sendOnce(local, 'local');
  const cloudVolume = await transfer(local, 'to-cloud', 1);
  startEngine(cloud, cloudVolume);
  sendOnce(cloud, 'cloud');
  const returnedVolume = await transfer(cloud, 'back-to-local', 2);
  assert.equal(new Set([volume, cloudVolume, returnedVolume]).size, 3);
  startEngine(returned, returnedVolume);
  sendOnce(returned, 'returned');
  console.log(JSON.stringify({ result: 'passed', topology: 'one Docker daemon, internal Linux network',
    portableRestores: 2, lostReplyReconciledWithoutRetry: true, credentialVerifiedByDestination: true, receipts: ['local', 'cloud', 'returned'],
    successfulExecutionsRestored: [1, 2], runningOwnersAtEachActivation: 1 }));
} finally {
  for (const name of [...containers].reverse()) {
    if (docker(['container', 'ls', '-aq', '--filter', 'name=^/' + name + '$'])) docker(['rm', '-f', name]);
  }
  for (const volume of volumes) docker(['volume', 'rm', volume]);
  if (createdNetwork) docker(['network', 'rm', network]);
  await rm(root, { recursive: true, force: true });
}
