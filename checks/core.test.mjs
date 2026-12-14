import assert from 'node:assert/strict';
import {createHmac,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmod,copyFile,mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {connect} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {startHub} from '../hub/service.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(),'hub-check-'));
  let hub;
  const modules = {n8n:{startObserver({emit}) {
    emit({key:'workflow:private-name:42:version',status:'created',message:'private payload',title:'secret'});
    emit({key:'workflow:private-name:42:version',status:'created'});
    emit({key:'execution:private-name:43',status:'private detail'});
    return ()=>{};
  }}};
  async function start(){ hub=await startHub({directory,modules,port:0}); }
  await start();
  t.after(async()=>{await hub.close();await rm(directory,{recursive:true});});
  async function request(role,path,options={}) {
    const token = role ? await readFile(join(directory,`${role}.token`),'utf8') : '';
    return fetch(hub.origin+path,{...options,headers:{Authorization:`Bearer ${token}`,...options.headers}});
  }
  return {request,directory,modules,restart:async()=>{await hub.close();await start();},origin:()=>hub.origin};
}

test('reporter replays two deduplicated records across service restart, without payloads',async t=>{
  const f=await fixture(t);
  const events=async(path)=> (await f.request('reporter',path)).json();
  const page=await events('/api/events?limit=1');
  assert.equal(page.more,true);assert.equal(page.events.length,1);
  assert.equal(page.events[0].status,'created');
  await f.restart();
  const next=await events(`/api/events?after=${page.nextCursor}`);
  assert.equal(next.events.length,1);assert.equal(next.events[0].status,'updated');
  assert.equal(next.more,false);
  const replay=await events('/api/events');
  assert.deepEqual(replay.events,[...page.events,...next.events]);
  assert.doesNotMatch(JSON.stringify(replay),/private|payload|secret/);
  assert.equal((await events('/api/summary')).through,next.nextCursor);
  assert.equal((await f.request('reporter','/api/events?after=-1')).status,400);
  assert.equal((await f.request('reporter',`/api/events?after=${page.nextCursor}&feed=${page.feed}&anchor=${page.nextAnchor}`)).status,200);
  assert.equal((await f.request('reporter',`/api/events?after=${page.nextCursor}&feed=${page.feed}&anchor=other-origin`)).status,409);
});

test('local service authenticates each role, rejects a second owner and proves endpoint possession',async t=>{
  const f=await fixture(t);
  await assert.rejects(startHub({directory:f.directory,modules:f.modules,port:0}),/lock/i);
  assert.equal((await f.request(null,'/api/events')).status,401);
  assert.equal((await f.request('reporter','/api/n8n')).status,403);
  assert.equal((await f.request('reporter','/api/events',{method:'POST'})).status,403);
  assert.equal((await f.request('ui','/api/health',{headers:{Origin:'https://elsewhere.invalid'}})).status,403);
  const challenge = randomBytes(32).toString('hex');
  const tokenPath = join(f.directory,'ui.token');
  const expected = createHmac('sha256',await readFile(tokenPath)).update(`hub-v1:${f.origin()}:${challenge}`).digest('hex');
  assert.equal((await (await f.request(null,`/api/identity?challenge=${challenge}`)).json()).proof,expected);
  assert.equal((await stat(tokenPath)).mode & 0o777,0o600);
});

test('service shutdown releases idle preconnections and lets accepted work finish', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hub-shutdown-check-'));
  const began = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const modules = { n8n: { async n8nRoute() {
    began.resolve();
    await finish.promise;
    return { completed: true };
  } } };
  let hub = await startHub({ directory, modules, port: 0 });
  let closing;
  const port = Number(new URL(hub.origin).port);
  const spare = connect({ host: '127.0.0.1', port });
  t.after(async () => {
    finish.resolve();
    spare.destroy();
    await (closing ?? hub.close());
    await rm(directory, { recursive: true, force: true });
  });
  await once(spare, 'connect', { signal: AbortSignal.timeout(2000) });
  const token = (await readFile(join(directory, 'ui.token'), 'utf8')).trim();
  const authorization = { Authorization: `Bearer ${token}` };
  const health = await fetch(hub.origin + '/api/health', { headers: authorization });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('connection'), 'keep-alive');
  await health.json();
  const started = fetch(hub.origin + '/api/n8n', { headers: authorization, signal: AbortSignal.timeout(8000) });
  await Promise.race([began.promise, started.then(() => assert.fail('The held operation returned early'))]);

  const idleClosed = once(spare, 'close', { signal: AbortSignal.timeout(2000) });
  closing = hub.close();
  await idleClosed;
  await assert.rejects(readFile(join(directory, 'endpoint.json')), { code: 'ENOENT' });
  const arriving = connect({ host: '127.0.0.1', port });
  try {
    await assert.rejects(once(arriving, 'connect', { signal: AbortSignal.timeout(2000) }), { code: 'ECONNREFUSED' });
  } finally {
    arriving.destroy();
  }
  finish.resolve();
  const completed = await started;
  assert.equal(completed.headers.get('connection'), 'close');
  assert.deepEqual(await completed.json(), { completed: true });
  await closing;

  hub = await startHub({ directory, modules, port });
  closing = null;
  assert.equal((await fetch(hub.origin + '/api/health', { headers: authorization })).status, 200);
});

test('misconfigured token files fail closed before binding the listener',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'hub-role-check-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const args={directory,port:0,modules:{}};
  const hub=await startHub(args);
  await hub.close();
  const ui=join(directory,'ui.token');
  await chmod(ui,0o400);
  await assert.rejects(startHub(args),/permissions/);
  await chmod(ui,0o600);
  await copyFile(ui,join(directory,'reporter.token'));
  await assert.rejects(startHub(args),/distinct/);
});

test('workspace appearance and independent favorites survive restart and stale-window edits',async t=>{
  const f=await fixture(t);
  const put=body=>f.request('ui','/api/preferences',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const favorite={kind:'workflow',instanceId:'local-engine',id:'wf123',enabled:true};
  const other={...favorite,instanceId:'secondary-engine'};
  await Promise.all([put({favorite}),put({favorite:other}),put({theme:'dark',sidebarCollapsed:true,group:{name:'Reporting',collapsed:true}})]);
  await put({favorite});
  await f.restart();
  const saved=await (await f.request('ui','/api/preferences')).json();
  assert.equal(saved.theme,'dark');assert.equal(saved.sidebarCollapsed,true);
  assert.deepEqual(saved.collapsedGroups,['Reporting']);assert.equal(saved.favorites.length,2);
  assert.equal((await put({favorite:{...favorite,enabled:false},theme:'invalid'})).status,400);
  const next=await (await put({favorite:{...favorite,enabled:false}})).json();
  assert.equal(next.favorites.length,1);assert.equal(next.favorites[0].instanceId,'secondary-engine');
  assert.equal((await f.request('reporter','/api/preferences')).status,403);
});
