import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {chmod,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import test from 'node:test';
import {startHub} from '../hub/service.mjs';
import * as n8n from '../hub/n8n/service.mjs';
import * as workers from '../hub/workers/service.mjs';
import {readReport} from '../hub/reporting/client.mjs';
import {runGrokbot} from '../hub/reporting/grokbot.mjs';

const exec = promisify(execFile);
const json = (res, value) => res.setHeader('Content-Type','application/json').end(JSON.stringify(value));

async function fixture(t) {
  const work = fileURLToPath(new URL('../.work/',import.meta.url));
  await mkdir(work,{recursive:true,mode:0o700});
  const directory = await mkdtemp(join(work,'grokbot-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  return directory;
}

async function listen(t, handle) {
  const server = createServer(handle);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function setEnv(t, values) {
  for (const [key,value] of Object.entries(values)) {
    const old = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(()=>{ if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
}

test('real observer emits replayable approved aliases and exact routes without upstream names or data', async t=>{
  const directory = await fixture(t);
  const workflows = [{id:'approved',name:'@[private](https://unsafe.invalid)',active:true},
    {id:'links-only',name:'Private links workflow',active:true},
    {id:'unlisted',name:'Private other workflow',active:false}];
  const runs = [{id:'42',workflowId:'approved',status:'success'}, {id:'43',workflowId:'unlisted',status:'success'}];
  const provider = `${await listen(t,(req,res)=>{
    const path = new URL(req.url,'http://127.0.0.1');
    if (path.pathname === '/n8n/api/v1/discover') return json(res,{data:{scopes:[],resources:{}}});
    if (path.pathname === '/n8n/api/v1/workflows') return json(res,{data:workflows});
    if (path.pathname === '/n8n/api/v1/executions') return json(res,{data:path.searchParams.has('status') ? [] : runs});
    res.writeHead(404).end();
  })}/n8n`;
  setEnv(t,{
    HUB_N8N_URL:provider,
    HUB_N8N_API_KEY:'fake-n8n-credential',
    HUB_N8N_MCP_TOKEN:undefined,
    HUB_N8N_INSTANCE_ID:'grokbot-fixture',
    HUB_GROKBOT_WORKFLOWS:JSON.stringify({approved:'Daily reports','links-only':null}),
    HUB_GROKBOT_WORKER_RUNS:undefined,
  });
  const options = {directory,port:0,modules:{n8n}};
  let hub = await startHub(options);
  t.after(()=>hub?.close());
  const tokens = Object.fromEntries(await Promise.all(['ui','reporter','runtime'].map(async role=>
    [role,(await readFile(join(directory,`${role}.token`),'utf8')).trim()])));
  const headers = role => ({Authorization:`Bearer ${tokens[role]}`});
  const request = (path,role,method='GET') => fetch(hub.origin+path,{method,headers:role ? headers(role) : {}});
  const refresh = async () => {
    const res = await request('/api/n8n/refresh','ui','POST');
    assert.equal(res.status,200);
    return (await res.json()).connection.instanceId;
  };
  const instance = await refresh();
  const pagePath = '/api/events?view=grokbot';
  assert.equal((await request(pagePath)).status,401);
  assert.equal((await request(pagePath,'runtime')).status,403);
  assert.equal((await request('/api/n8n/workflows/approved','reporter')).status,403);
  const regular = await readReport(directory,'/api/events');
  assert.doesNotMatch(JSON.stringify(regular),/context|grokbot|approved|private|credential|http/i);
  const enriched = await readReport(directory,pagePath);
  const preview = fileURLToPath(new URL('../hub/report.mjs',import.meta.url));
  const output = await exec(process.execPath,[preview,'grokbot'],{env:{...process.env,HUB_DATA_DIR:directory}});
  assert.deepEqual(JSON.parse(output.stdout),enriched);
  const runLink = `/#automations?workflow=approved&instance=${instance}&execution=42`;
  assert.deepEqual(enriched.events.filter(event=>event.context).map(({kind,context})=>[kind,context]),[
    ['workflow',{name:'Daily reports',hubUrl:`/#automations?workflow=approved&instance=${instance}`,n8nUrl:`${provider}/workflow/approved`}],
    ['workflow',{name:null,hubUrl:`/#automations?workflow=links-only&instance=${instance}`,n8nUrl:`${provider}/workflow/links-only`}],
    ['execution',{name:'Daily reports',hubUrl:runLink,n8nUrl:`${provider}/workflow/approved/executions/42`}],
  ]);
  assert.doesNotMatch(JSON.stringify(enriched),/unsafe\.invalid|private|unlisted|credential/i);
  const first = await readReport(directory,`${pagePath}&limit=2`);
  const next = await readReport(directory,`${pagePath}&after=${first.nextCursor}&feed=${first.feed}&anchor=${first.nextAnchor}`);
  assert.deepEqual([...first.events,...next.events],enriched.events);

  await hub.close();
  hub = null;
  hub = await startHub(options);
  await refresh();
  const replay = await readReport(directory,pagePath);
  assert.deepEqual(replay.events.filter(event=>event.context),enriched.events.filter(event=>event.context));
  await hub.close();
  hub = null;
  delete process.env.HUB_GROKBOT_WORKFLOWS;
  runs.push({id:'44',workflowId:'approved',status:'success'});
  hub = await startHub(options);
  await refresh();
  const redacted = await readReport(directory,pagePath);
  assert.ok(redacted.events.some(event=>event.kind === 'execution' && event.cursor > replay.nextCursor));
  assert.doesNotMatch(JSON.stringify(redacted),/Daily reports|approved|links-only/);
  const click = new URL(runLink,hub.origin);
  assert.equal(click.pathname,'/');
  assert.equal(new URLSearchParams(click.hash.split('?')[1]).get('execution'),'42');
});

test('invalid alias configuration disables the enriched view and keeps the redacted feed available',async t=>{
  const directory = await fixture(t);
  setEnv(t,{HUB_N8N_URL:'https://fixture.invalid',HUB_GROKBOT_WORKFLOWS:'{"fixture":"@everyone\\nInjected"}'});
  const hub = await startHub({directory,port:0,modules:{}});
  t.after(()=>hub.close());
  assert.deepEqual((await readReport(directory,'/api/events')).events,[]);
  await assert.rejects(readReport(directory,'/api/events?view=grokbot'),/HTTP 503/);
});

test('exact scoped worker items replay through the receiver with bounded progress and effect evidence',async t=>{
  const directory = await fixture(t);
  const hubDir = join(directory,'hub');
  const runId = 'private-run';
  const itemId = 'private-receipt-item';
  const heldId = 'private-held-item';
  const hiddenId = 'private-unknown-item';
  const workerGrants = JSON.stringify({[runId]:{name:'Batch review',items:{
    [itemId]:'Receipt check',[heldId]:'Operator review',
  }}});
  setEnv(t,{
    HUB_WORKER_FIXTURES:'1',HUB_N8N_URL:'http://127.0.0.1:14851/editor',HUB_N8N_API_KEY:undefined,
    HUB_N8N_MCP_TOKEN:undefined,HUB_N8N_INSTANCE_ID:'grokbot-worker-fixture',
    HUB_GROKBOT_WORKFLOWS:'{"native-origin":"Intake workflow"}',HUB_GROKBOT_WORKER_RUNS:workerGrants,
  });
  const options = {directory:hubDir,port:0,modules:{workers}};
  let hub = await startHub(options);
  t.after(()=>hub?.close());
  const runtime = await readFile(join(hubDir,'runtime.token'),'utf8');
  const worker = async (path,body) => {
    const response = await fetch(`${hub.origin}/api/workers${path}`,{method:'POST',
      headers:{Authorization:`Bearer ${runtime.trim()}`,'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,200);
    return response.json();
  };
  await worker('/runs',{runId,provider:{workflowId:'native-origin',executionId:'77'},items:[
    {id:itemId,worker:'api.receipt',input:{text:'private receipt payload',fault:'after-write'}},
    {id:heldId,worker:'script.normalize',input:{text:'private review contents',review:true}},
    {id:hiddenId,worker:'script.normalize',input:{text:'private unlisted payload'}},
  ]});
  const base = `/runs/${runId}/items`;
  const pending = (await worker(`${base}/${itemId}/step`,{revision:0})).item;
  await worker(`${base}/${itemId}/reconcile`,{revision:pending.revision});
  await worker(`${base}/${heldId}/step`,{revision:0});
  await worker(`${base}/${hiddenId}/step`,{revision:0});
  await worker('/runs',{runId:'private-other-run',items:[
    {id:itemId,worker:'script.normalize',input:{text:'private other run contents'}},
  ]});
  await worker(`/runs/private-other-run/items/${itemId}/step`,{revision:0});

  const pagePath = '/api/events?view=grokbot';
  const page = await readReport(hubDir,pagePath);
  const regular = await readReport(hubDir,'/api/events');
  assert.doesNotMatch(JSON.stringify(regular),/private-|Batch review|context|evidence/);
  const link = `/#automations?view=workers&run=${runId}&item=${itemId}`;
  const runLink = `/#automations?view=workers&run=${runId}`;
  const uncertain = page.events.find(event=>event.context?.hubUrl === link && event.status === 'needs_reconciliation');
  assert.equal(uncertain.context.blocker,'receipt_reconciliation_required');
  assert.equal(uncertain.context.progress.needs_reconciliation,1);
  assert.deepEqual(uncertain.evidence,{observed:'worker_ledger',effect:'uncertain'});
  const completed = page.events.find(event=>event.context?.hubUrl === link && event.status === 'completed');
  assert.equal(completed.context.name,'Receipt check');
  assert.equal(completed.context.runName,'Batch review');
  assert.equal(completed.context.runUrl,runLink);
  assert.equal(completed.context.progress.total,3);
  assert.equal(completed.context.progress.completed,1);
  assert.equal(completed.context.origin.relation,'runtime_reported_origin');
  assert.equal(completed.context.origin.n8nUrl,'http://127.0.0.1:14851/editor/workflow/native-origin/executions/77');
  assert.match(completed.context.origin.workflowUrl,/workflow=native-origin&instance=n8n-[a-f0-9]+$/);
  assert.deepEqual(completed.evidence,{observed:'worker_ledger',effect:'worker_receipt_recorded'});
  const waiting = page.events.find(event=>event.context?.name === 'Operator review' && event.status === 'waiting_input');
  assert.equal(waiting.context.blocker,'operator_input_required');
  assert.equal(waiting.context.progress.waiting_input,1);
  assert.deepEqual(waiting.evidence,{observed:'worker_ledger',effect:'not_verified'});
  assert.doesNotMatch(JSON.stringify(page),/private-(?:unknown|other)|private (?:review|receipt|unlisted|other)|operationId|receiptId|effect_key/);
  const anonymous = page.events.filter(event=>!event.context && event.status === 'completed');
  assert.equal(anonymous.length,2);
  for (const event of anonymous) {
    const base = regular.events.find(row=>row.reference === event.reference);
    assert.ok(event.subject && base.subject);
    assert.notEqual(event.subject,base.subject);
  }

  const inbox = new DatabaseSync(join(directory,'worker-inbox.sqlite'));
  t.after(()=>inbox.close());
  inbox.exec('CREATE TABLE inbox (key TEXT PRIMARY KEY, event TEXT NOT NULL)');
  const insert = inbox.prepare('INSERT OR IGNORE INTO inbox VALUES (?,?)');
  const deliveries = [];
  const receiver = await listen(t,async(req,res)=>{
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const {event,key} = JSON.parse(Buffer.concat(chunks));
    const {changes} = insert.run(key,JSON.stringify(event));
    deliveries.push({event,key});
    if (event.reference === completed.reference && changes) return req.socket.destroy();
    json(res,{key,status:changes ? 'accepted' : 'duplicate'});
  });
  const configFile = join(directory,'bridge.env');
  await writeFile(configFile,[
    `HUB_DATA_DIR="${hubDir}"`,
    `GROKBOT_STATE_DIR="${join(directory,'bridge state')}"`,
    `GROKBOT_OUTBOUND_URL=${receiver}/ingest`,
    'GROKBOT_OUTBOUND_TOKEN=synthetic-bridge-token',
  ].join('\n'),{mode:0o600});
  const script = fileURLToPath(new URL('../hub/reporting/grokbot.mjs',import.meta.url));
  const send = () => exec(process.execPath,[script,'once',configFile],{timeout:15_000});
  await chmod(configFile,0o644);
  await assert.rejects(send(),/Unsafe permissions/);
  assert.equal(deliveries.length,0);
  await chmod(configFile,0o600);
  await assert.rejects(send(),/receiver is temporarily unreachable/);
  await hub.close();
  hub = null;
  hub = await startHub(options);
  await send();
  const replayed = deliveries.filter(({event})=>event.reference === completed.reference);
  assert.equal(replayed.length,2);
  assert.deepEqual(replayed[0],replayed[1]);
  assert.deepEqual(replayed[0].event,completed);
  const click = new URL(replayed[1].event.context.hubUrl,hub.origin);
  const itemRoute = new URLSearchParams(click.hash.split('?')[1]);
  assert.equal(itemRoute.get('run'),runId);
  assert.equal(itemRoute.get('item'),itemId);
  const saved = await fetch(`${hub.origin}/api/workers/runs/${itemRoute.get('run')}/items/${itemRoute.get('item')}`,
    {headers:{Authorization:`Bearer ${runtime.trim()}`}});
  assert.equal((await saved.json()).item.id,itemId);

  await hub.close();
  hub = null;
  delete process.env.HUB_GROKBOT_WORKFLOWS;
  hub = await startHub(options);
  const withoutOrigin = await readReport(hubDir,pagePath);
  assert.ok(withoutOrigin.events.some(event=>event.context?.hubUrl === link));
  assert.doesNotMatch(JSON.stringify(withoutOrigin),/native-origin|Intake workflow/);
  await hub.close();
  hub = null;
  process.env.HUB_GROKBOT_WORKER_RUNS = JSON.stringify({[runId]:{name:'Batch review'}});
  hub = await startHub(options);
  const revoked = await readReport(hubDir,pagePath);
  assert.ok(revoked.events.some(event=>event.context?.hubUrl === runLink));
  assert.doesNotMatch(JSON.stringify(revoked),new RegExp(`${itemId}|${heldId}|Receipt check|Operator review`));
  const redacted = revoked.events.find(event=>event.reference === completed.reference);
  assert.equal(redacted.cursor,completed.cursor);
  assert.deepEqual(redacted.evidence,{observed:'worker_ledger',effect:'not_verified'});
});

test('outbound CLI resumes a paginated checkpoint after lost receipt and Hub reconnect', async t=>{
  const directory = await fixture(t);
  const hubDir = join(directory,'hub');
  const otherDir = join(directory,'other-hub');
  let emit;
  const modules = {n8n:{startObserver({emit:publish}) { emit=publish; return ()=>{}; }}};
  let hub = await startHub({directory:hubDir,port:0,modules});
  t.after(()=>hub?.close());
  for (let i=0;i<103;i++) emit({key:`logical-${i}`,type:'execution',status:'success',message:'private body'});
  emit({key:'logical-102',type:'execution',status:'success'});
  const inbox = new DatabaseSync(join(directory,'fixture-inbox.sqlite'));
  t.after(()=>inbox.close());
  inbox.exec('CREATE TABLE inbox (key TEXT PRIMARY KEY,payload TEXT NOT NULL)');
  const record = inbox.prepare('INSERT OR IGNORE INTO inbox VALUES (?,?)');
  const records = inbox.prepare('SELECT payload FROM inbox');
  const attempts = [];
  const outboundToken = 'fake-dedicated-receiver-token';
  let disconnected = false;
  const receiver = await listen(t,async(req,res)=>{
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const event = JSON.parse(Buffer.concat(chunks));
    attempts.push({key:event.key,headers:req.headers});
    if (req.method !== 'POST' || req.url !== '/ingest' || req.headers['idempotency-key'] !== event.key ||
        req.headers.authorization !== `Bearer ${outboundToken}`) return res.writeHead(400).end();
    const {changes} = record.run(event.key,JSON.stringify(event));
    if (event.event.cursor === 102 && !disconnected) {
      disconnected = true;
      req.socket.destroy();
      return;
    }
    json(res,{key:event.key,status:changes ? 'accepted' : 'duplicate'});
  });
  const env = {...process.env,HUB_DATA_DIR:hubDir,GROKBOT_STATE_DIR:join(directory,'bridge'),
    GROKBOT_OUTBOUND_URL:`${receiver}/ingest`,GROKBOT_OUTBOUND_TOKEN:outboundToken};
  const script = fileURLToPath(new URL('../hub/reporting/grokbot.mjs',import.meta.url));
  const run = () => exec(process.execPath,[script,'once'],{env,timeout:15_000});
  await assert.rejects(run(),/Grokbot receiver is temporarily unreachable/);
  assert.equal(records.all().length,102);
  assert.equal(attempts.length,102);
  await hub.close();
  hub = null;
  const reporter = await readFile(join(hubDir,'reporter.token'),'utf8');
  hub = await startHub({directory:hubDir,port:0,modules});
  await run();
  assert.equal(records.all().length,103);
  assert.equal(attempts.length,105); // Two replays from the incomplete page, then the next observation.
  assert.equal(attempts[101].key,attempts[103].key);
  assert.doesNotMatch(JSON.stringify(records.all()),/private body|logical-/);
  assert.ok(attempts.every(({headers})=>!JSON.stringify(headers).includes(reporter.trim())));
  await run();
  assert.equal(attempts.length,105);

  await assert.rejects(runGrokbot({env:{...env,GROKBOT_OUTBOUND_URL:`${receiver}/other`}}),/another receiver/);
  const other = await startHub({directory:otherDir,port:0,modules:{}});
  try {
    await assert.rejects(runGrokbot({env:{...env,HUB_DATA_DIR:otherDir}}),/checkpoint does not match/);
    assert.equal(attempts.length,105);
  } finally { await other.close(); }
});

test('a watching bridge reconnects from an unavailable Hub and rejects a redirected receiver',{timeout:10_000},async t=>{
  const directory = await fixture(t);
  const hubDir = join(directory,'hub');
  let attempted;
  const receipt = new Promise(resolve=>{ attempted=resolve; });
  let redirected = false;
  const receiver = await listen(t,async(req,res)=>{
    if (req.url === '/redirected') {
      redirected = true;
      res.writeHead(200).end();
      return;
    }
    const chunks = [];
    for await (const part of req) chunks.push(part);
    attempted(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(307,{Location:'/redirected'}).end();
  });
  const configFile = join(directory,'watch.env');
  await writeFile(configFile,[
    `HUB_DATA_DIR="${hubDir}"`,
    `GROKBOT_STATE_DIR="${join(directory,'bridge')}"`,
    `GROKBOT_OUTBOUND_URL=${receiver}/ingest`,
    'GROKBOT_OUTBOUND_TOKEN=fake-outbound-secret',
  ].join('\n'),{mode:0o600});
  const script = fileURLToPath(new URL('../hub/reporting/grokbot.mjs',import.meta.url));
  const child = spawn(process.execPath,[script,'watch',configFile],{stdio:['ignore','ignore','pipe']});
  t.after(()=>{ if (child.exitCode === null) child.kill(); });
  const exited = once(child,'exit');
  let stderr = '';
  await new Promise(resolve=>{
    child.stderr.on('data',chunk=>{
      stderr += chunk;
      if (stderr.includes('local Hub endpoint is unavailable')) resolve();
    });
    child.once('exit',resolve);
  });
  assert.match(stderr,/local Hub endpoint is unavailable/);
  const modules = {n8n:{startObserver({emit}) { emit({key:'fresh-event',type:'execution',status:'success'}); }}};
  const hub = await startHub({directory:hubDir,port:0,modules});
  t.after(()=>hub.close());
  const event = await Promise.race([receipt,exited.then(()=>null)]);
  assert.equal(event?.event.status,'success');
  assert.deepEqual(await exited,[1,null]);
  assert.match(stderr,/Grokbot receiver returned HTTP 307/);
  assert.equal(redirected,false);
});
