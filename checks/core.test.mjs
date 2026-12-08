import assert from 'node:assert/strict';
import {createHmac,randomBytes} from 'node:crypto';
import {chmod,copyFile,mkdtemp,readFile,rm,stat} from 'node:fs/promises';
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
});

test('local service authenticates each role, rejects a second owner and proves endpoint possession',async t=>{
  const f=await fixture(t);
  await assert.rejects(startHub({directory:f.directory,modules:f.modules,port:0}),/lock/i);
  assert.equal((await f.request(null,'/api/events')).status,401);
  for (const role of ['reporter','runtime'])
    assert.equal((await f.request(role,'/api/passwords')).status,403);
  assert.equal((await f.request('reporter','/api/events',{method:'POST'})).status,403);
  assert.equal((await f.request('ui','/api/health',{headers:{Origin:'https://elsewhere.invalid'}})).status,403);
  const challenge = randomBytes(32).toString('hex');
  const tokenPath = join(f.directory,'ui.token');
  const expected = createHmac('sha256',await readFile(tokenPath)).update(`hub-v1:${f.origin()}:${challenge}`).digest('hex');
  assert.equal((await (await f.request(null,`/api/identity?challenge=${challenge}`)).json()).proof,expected);
  assert.equal((await stat(tokenPath)).mode & 0o777,0o600);
});

test('vault links persist; duplicate, Send, foreign and credential-bearing URLs are rejected',async t=>{
  const f=await fixture(t);
  const url='https://vault.bitwarden.eu/#/vault?itemId=44fb4564-15cc-4dd3-bfff-a748c747d63d';
  const save=url=>f.request('ui','/api/passwords',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({label:'Test item',url})});
  const first=await save(url);assert.equal(first.status,200);
  const item=await first.json();
  assert.equal((await save(url)).status,409);
  for(const other of [url.replace('vault.bitwarden.eu','elsewhere.invalid'),url.replace('#/vault','#/send'),url.replace('https://','https://user:password@')])
    assert.equal((await save(other)).status,400);
  await f.restart();
  assert.deepEqual((await (await f.request('ui','/api/passwords')).json()).shortcuts,[item]);
  assert.equal((await f.request('ui',`/api/passwords/${item.id}`,{method:'DELETE'})).status,200);
  assert.deepEqual((await (await f.request('ui','/api/passwords')).json()).shortcuts,[]);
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
