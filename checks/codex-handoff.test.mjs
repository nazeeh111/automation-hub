import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { enrollAuthor, authorEnrollmentRoute } from '../hub/author/enrollment.mjs';
import { enrolledProviders, updateWorkflowGrant, workflowGrants } from '../hub/author/providers.mjs';
import { createAuthor } from '../hub/author/service.mjs';
import { configuration } from '../hub/n8n/client.mjs';
import { createDeploymentRoute } from '../hub/connect/deployment.mjs';
import { startHub } from '../hub/service.mjs';
import { codexProposal, desktopChat, sameAssignment, pendingAssignment, reserveAssignment, confirmAssignment, workspaceTarget } from '../hub/ui/codex-brief.mjs';

const route='/api/author/codex-handoff';
const proposal=()=>({id:randomUUID(),request:'Return a fixture count.',criteria:['Count is two.']});
for (const key of Object.keys(process.env)) if (key.startsWith('HUB_')) delete process.env[key];

async function setup(t,native,studio={}) {
  const home=await realpath(await mkdtemp(join(tmpdir(),'desktop-author-')));
  const directory=join(home,'hub');
  const tokenDirectory=join(home,'authors');
  for (const path of [directory,tokenDirectory]) await mkdir(path,{recursive:true,mode:0o700});
  t.after(()=>rm(home,{force:true,recursive:true}));
  const enroll=id=>enrollAuthor({id,directory,tokenPath:join(tokenDirectory,id+'.token')});
  const author=createAuthor(studio,async()=>native);
  const call=(path,body,role='ui')=>author.authorRoute({path,role,method:body?'POST':'GET',body,directory});
  const provider=async id=>{
    const entry=(await enrolledProviders(directory)).get('provider:'+id);
    const {workflows,bindings,enrollmentId}=entry;
    return {workflows,bindings,enrollmentId,id};
  };
  const inspect=(id,requestId)=>author.authorRoute({method:'GET',path:'/api/author/'+requestId,directory,
    role:'provider:'+id,provider:()=>provider(id)});
  return {home,directory,tokenDirectory,author,enroll,call,inspect};
}

test('native Desktop messages contain only the selected workspace and request ID as variable data',async()=>{
  for (const target of ['local','remote']) {
    const input={...proposal(),target,workflowId:'example',baseVersion:'private-version'};
    const body=codexProposal(input);
    const {href,prompt}=desktopChat(target,input.id);
    const link=new URL(href);
    assert.equal(link.protocol,'codex:');
    assert.equal(link.host,'new');
    assert.deepEqual([...link.searchParams],[['prompt',prompt]]);
    assert.ok(prompt.includes('selected '+target+' Hub workspace. Check grants then inspect '+input.id) && !prompt.includes(body.request) &&
      !prompt.includes(input.workflowId) && !prompt.includes(body.nativeVersionId) && !prompt.includes(body.criteria[0]));
  }
  for (const id of ['-'.repeat(36),randomUUID()+'&path=/tmp',randomUUID()+'\nextra',undefined]) {
    assert.equal(desktopChat('local',id),null);
  }
  assert.equal(desktopChat('other',randomUUID()),null);
  for (const patch of [{request:null},{criteria:['  ']},{criteria:undefined},{criteria:[]},{workflowId:'a'}]) {
    assert.equal(codexProposal({...proposal(),target:'local',...patch}),null);
  }
});

test('operator sharing is explicit, repeatable and bound to one enrollment without an automatic build',async t=>{
  const {call,inspect,directory,tokenDirectory,enroll}=await setup(t);
  const body=proposal();
  assert.deepEqual(await call(route),{enrolled:false});
  await assert.rejects(call(route,body),{status:409});
  await enroll('codex');
  await enroll('reviewer');
  const current=await call(route);
  assert.deepEqual(Object.keys(current).sort(),['enrolled','revision']);
  const shared={...body,expectedEnrollment:current.revision};
  for (const role of ['reporter','runtime','provider:codex','provider:reviewer',null]) {
    await assert.rejects(call(route,shared,role),{status:403});
  }
  for (const patch of [{provider:'reviewer'},{build:{}},{assignedBy:'operator'},{criteria:[]}]) {
    await assert.rejects(call(route,{...shared,...patch}),{status:400});
  }
  const responses=await Promise.all([call(route,shared),call(route,shared)]);
  for (const reply of responses) assert.deepEqual(reply,{id:body.id,provider:'codex',assignedBy:'operator'});
  await assert.rejects(call(route,{...shared,request:'Different request'}),{status:409});
  const assignment=await call('/api/author/'+body.id);
  assert.equal(assignment.assignedBy,'operator');
  assert.equal(assignment.assignmentActive,true);
  await assert.rejects(call('/api/author',{...body,build:{operationId:randomUUID()}}),{status:409});
  const own=await inspect('codex',body.id);
  assert.equal(own.operation,null);
  assert.equal(own.draft,null);
  assert.equal(own.publication,null);
  await assert.rejects(inspect('reviewer',body.id),{status:404});
  const base={directory,tokenDirectory,role:'ui',origin:'http://127.0.0.1:1'};
  const clients=await authorEnrollmentRoute({...base,method:'GET'});
  await authorEnrollmentRoute({...base,method:'DELETE',body:{id:'codex',
    expectedRevision:clients.clients.find(c=>c.id==='codex').revision}});
  await enroll('codex');
  await assert.rejects(call(route,{...shared,id:randomUUID()}),{status:409});
  await assert.rejects(inspect('codex',body.id),{status:404});
  assert.equal((await call('/api/author/'+body.id)).assignmentActive,false);
});

test('Desktop revisions require the same Studio engine, current workflow version and matching grant',async t=>{
  const native={identity:'d'.repeat(64),get:async id=>({id,versionId:'v1',connections:{},nodes:[],name:'Fixture'})};
  const {directory,call,enroll,inspect}=await setup(t,native);
  await enroll('codex');
  Object.assign(process.env,{HUB_N8N_URL:'http://127.0.0.1:1',HUB_N8N_API_KEY:randomUUID(),
    HUB_AUTHOR_N8N_URL:'http://127.0.0.1:1',HUB_AUTHOR_N8N_API_KEY:randomUUID(),
    HUB_AUTHOR_N8N_CONTAINER:'automation-hub-author-test'});
  t.after(()=>{for(const key of Object.keys(process.env)) if(key.startsWith('HUB_'))delete process.env[key];});
  const {instanceId}=configuration(process.env);
  const body={...proposal(),workflowId:'a',nativeVersionId:'v1',instanceId,expectedEnrollment:(await call(route)).revision};
  await assert.rejects(call(route,body),{status:404});
  const grant=async granted=>{
    const prior=workflowGrants(await enrolledProviders(directory),'a',native.identity,'v1');
    await updateWorkflowGrant(directory,{workflowId:'a',providerId:'codex',granted,expectedRevision:prior.revision,
      attest:async()=>({instance:native.identity,versionId:'v1'})});
  };
  await grant(true);
  await assert.rejects(call(route,body),{status:409});
  body.expectedEnrollment=(await call(route)).revision;
  for(const patch of [{instanceId:undefined},{instanceId:'n8n-'+'e'.repeat(24)},{nativeVersionId:'v2'}]) {
    await assert.rejects(call(route,{...body,...patch}),{status:409});
  }
  await call(route,body);
  const receipt=await inspect('codex',body.id);
  assert.equal(receipt.sourceNativeVersionId,'v1');
  assert.equal(receipt.providerSource,undefined);
  assert.ok(sameAssignment(receipt,body));
  for (const patch of [{id:randomUUID()},{nativeVersionId:'v2'},{workflowId:'other'},{criteria:[]}]) {
    assert.ok(!sameAssignment(receipt,{...body,...patch}));
  }
  await grant(false);
  await assert.rejects(inspect('codex',body.id),{status:404});
  assert.equal((await call('/api/author/'+body.id)).assignmentActive,false);
});

test('the enrolled client can resume a shared request and page its library across a Hub restart',async t=>{
  const {directory,home,author,enroll,tokenDirectory}=await setup(t);
  await enroll('codex');
  await enroll('reviewer');
  const start=()=>startHub({directory,port:0,modules:{author},providerTokenDirectory:null});
  let hub=await start();
  try {
    const ui=(await readFile(join(directory,'ui.token'),'utf8')).trim();
    const request=async (token,method,body)=>{
      const res=await fetch(hub.origin+route,{method,redirect:'error',headers:{Authorization:'Bearer '+token,
        'Content-Type':'application/json'},body:body && JSON.stringify(body)});
      return {status:res.status,body:await res.json()};
    };
    const result=await request(ui,'GET');
    assert.equal(result.status,200);
    const data={...proposal(),expectedEnrollment:result.body.revision};
    for (const id of ['codex','reviewer']) {
      const own=(await readFile(join(tokenDirectory,id+'.token'),'utf8')).trim();
      assert.equal((await request(own,'POST',data)).status,403);
    }
    assert.equal((await request(ui,'POST',data)).status,200);
    await hub.close();
    hub=await start();
    const invoke=promisify(execFile);
    const cli=async (...args) => JSON.parse((await invoke(process.execPath,
      [fileURLToPath(new URL('../hub/author-client.mjs',import.meta.url)),'codex',...args],
      {env:{HOME:home,HUB_DATA_DIR:directory,HUB_AUTHOR_TOKEN_FILE:join(tokenDirectory,'codex.token')}})).stdout);
    const item=await cli('inspect',data.id);
    assert.equal(item.id,data.id);
    assert.equal(item.provider,'codex');
    assert.equal(item.request,data.request);
    assert.equal(item.assignedBy,'operator');
    const expected=[item.id];
    for(let n=0;n<31;n++){
      const next={...data,id:randomUUID()};
      assert.equal((await request(ui,'POST',next)).status,200);
      expected.push(next.id);
    }
    const page=await cli('list');
    assert.equal(page.requests.length,30);
    assert.ok(page.nextCursor);
    const later={...data,id:randomUUID()};
    assert.equal((await request(ui,'POST',later)).status,200);
    const tail=await cli('list',page.nextCursor);
    assert.equal(tail.nextCursor,null);
    const ids=[...page.requests,...tail.requests].map(r=>r.id);
    assert.deepEqual(ids.sort(),expected.sort());
    await assert.rejects(cli('list','invalid&cursor'));
    await assert.rejects(cli('list',page.nextCursor,'extra'));
  } finally { await hub.close(); }
});

test('lost save and lookup replies survive remount and reuse only the saved ID on the same host',async t=>{
  const {call,enroll}=await setup(t);
  await enroll('codex');
  const target='remote';
  const values=new Map();
  const storage={setItem:(k,v)=>values.set(k,v),getItem:k=>values.get(k)??null,removeItem:k=>values.delete(k)};
  const input={...proposal(),expectedEnrollment:(await call(route)).revision};
  reserveAssignment(storage,target,input.id);
  await call(route,input); // Neither the POST response nor a follow-up read arrives.
  assert.deepEqual([...values.values()],[input.id]);
  assert.equal(pendingAssignment(storage,'local'),null);
  const restored=pendingAssignment(storage,target);
  assert.equal(restored,input.id);
  assert.throws(()=>reserveAssignment(storage,target,randomUUID()));
  const saved=await call(route,{...input,id:reserveAssignment(storage,target,restored)});
  const detail=await call('/api/author/'+saved.id);
  assert.ok(sameAssignment(detail,input));
  assert.equal(confirmAssignment(storage,target,{...detail,id:randomUUID()}),false);
  assert.equal(confirmAssignment(storage,target,{...detail,provider:'reviewer'}),false);
  assert.ok(confirmAssignment(storage,target,detail));
  assert.equal(pendingAssignment(storage,target),null);
  assert.equal((await call('/api/author')).requests.length,1);
});

test('an ambiguous legacy author ID cannot take a new operator assignment',async t=>{
  const {directory,call}=await setup(t);
  const first=proposal();
  for (const marker of ['1','2']) {
    await writeFile(join(directory,'author-providers.json'),JSON.stringify([{id:'codex',workflows:[],token:marker.repeat(64)}]),
      {mode:0o600});
    assert.deepEqual(await call(route),{enrolled:false,needsIdentity:true});
    await assert.rejects(call(route,first),{status:409});
    await assert.rejects(call('/api/author/'+first.id),{status:404});
  }
});

test('workspace selection uses the Hub deployment and rejects ambiguous data',async()=>{
  const args={path:'/api/deployment',method:'GET',role:'ui'};
  const remote=createDeploymentRoute({workerOrigin:()=>''});
  assert.equal(workspaceTarget(await remote(args)),'remote');
  assert.equal(workspaceTarget(await createDeploymentRoute()(args)),'local');
  for (const data of [null,undefined,{}, {deployment:'unknown'}, {deployment:'local',runtime:{}},
    {deployment:'local',managedSetup:true}]) {
    assert.equal(workspaceTarget(data),null);
  }
});

test('a running provider test blocks duplicates and is counted by the upgrade check',{timeout:30000},async t=>{
  const block=Promise.withResolvers();
  const started=Promise.withResolvers();
  let executions=0;
  const studio={
    validateProviderDraft:({candidate})=>({summary:candidate.summary,workflow:candidate.workflow,
      cases:[{name:'fixture'}],checks:[{criterion:1}],untestedCriteria:[],
      boundaries:{credentialSetup:[],http:[],stubs:[],untestable:[]}}),
    async testStudioDraft(){
      executions++;started.resolve();await block.promise;
      return {passed:true,instanceId:'f'.repeat(64),executionId:'fixture:one',cases:[{instanceId:'f'.repeat(64)}],
        checks:[{criterion:1,actual:2,passed:true}]};
    },
  };
  const {directory,call,author,enroll,tokenDirectory}=await setup(t,{identity:'a'.repeat(64)},studio);
  await enroll('codex');
  await enroll('reviewer');
  const hub=await startHub({directory,port:0,modules:{author}});
  const health=async()=>{
    const token=(await readFile(join(directory,'ui.token'),'utf8')).trim();
    return (await fetch(hub.origin+'/api/health?view=upgrade',{headers:{Authorization:'Bearer '+token}})).json();
  };
  try {
    const input={...proposal(),expectedEnrollment:(await call(route)).revision};
    await call(route,input);
    const path='/api/author/'+input.id;
    const post=async(role,action,body)=>{
      const file=role==='ui'?join(directory,'ui.token'):join(tokenDirectory,role+'.token');
      const auth=(await readFile(file,'utf8')).trim();
      const response=await fetch(hub.origin+path+'/'+action,{method:'POST',
        headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)});
      return {status:response.status,reply:await response.json()};
    };
    const draft=await post('codex','draft',{expectedRevision:null,candidate:{summary:'Return a count',workflow:{
      name:'Count',nodes:[{id:'a',name:'Start',type:'n8n-nodes-base.manualTrigger',typeVersion:1,position:[0,0],parameters:{}}],
      connections:{},settings:{timezone:'UTC'}}}});
    assert.equal(draft.status,200);
    assert.equal((await health()).activeWrites,0);
    const action={revision:draft.reply.draft.revision};
    const active=post('codex','test',action);
    await Promise.race([started.promise,active.then(()=>{throw Error('test stopped before the hold');})]);
    try {
      assert.equal((await call(path)).diagnostic,'test');
      assert.equal((await author.studioActivity(directory)).requests[0].status,'testing');
      for(const role of ['codex','ui'])assert.equal((await post(role,'test',action)).status,409);
      assert.equal((await post('reviewer','test',action)).status,404);
      assert.equal((await health()).activeWrites,1);
      assert.equal(executions,1);
    } finally { block.resolve(); }
    assert.equal((await active).status,200);
    const stored=await call(path);
    assert.equal(stored.diagnostic,undefined);
    assert.equal(stored.test.revision,action.revision);
    assert.equal(stored.test.passed,true);
    assert.equal(executions,1);
    assert.equal((await health()).activeWrites,0);
  } finally { block.resolve(); await hub.close(); }
});
