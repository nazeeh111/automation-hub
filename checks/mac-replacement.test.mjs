import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {replaceService, requireIdle, serviceReady} from '../mac/replacement.mjs';

function lifecycle(trace) {
  return {running:true, beforeStop(){ trace.push('final check'); },
    stop(accept,optional){ trace.push(optional?'stop replacement':'stop original');accept?.(); },
    finishStop(){ trace.push('unloaded'); }, snapshot(){ trace.push('snapshot'); },
    publishBundle(){ trace.push('app'); return () => trace.push('restore app'); },
    publishAgent(){ trace.push('agent'); return () => trace.push('restore agent'); },
    start(){ trace.push('start'); }, verify(){ trace.push('verify'); },
    verifyPrevious(){ trace.push('verify original'); }, preserve(){ trace.push('keep'); return 'private stage'; }};
}

test('a new request during staging prevents unloading the Hub', async () => {
  const trace = [];
  const online = {status:'online', workerRecovery:'ready'};
  assert.equal(serviceReady({...online,workerRecovery:'unavailable'}), false);
  assert.equal(serviceReady(online, {beforeStop:true}), true);
  assert.equal(serviceReady({...online,activeWrites:0}, {beforeStop:true}), true);
  await assert.rejects(replaceService({...lifecycle(trace), beforeStop() {
    serviceReady({...online,activeWrites:1}, {beforeStop:true});
  }}), {code:'HUB_BUSY'});
  assert.deepEqual(trace, []);
});

test('a first install keeps a verified staged snapshot and needs no running service', async () => {
  const trace = [];
  await replaceService({...lifecycle(trace),running:false});
  assert.deepEqual(trace,['snapshot','app','agent','start','verify']);
});

test('a delayed unload recovers only after the original job is gone, then verifies the previous service',async()=>{
  const trace = [];
  await assert.rejects(replaceService({...lifecycle(trace),stop(accept){
    accept();trace.push('accepted');throw Error('unloading');
  }}),/restored and verified/);
  assert.deepEqual(trace,['final check','accepted','unloaded','start','verify original']);
  trace.length = 0;
  await assert.rejects(replaceService({...lifecycle(trace),stop(){throw Error('refused');}}),/refused/);
  assert.deepEqual(trace,['final check']);
});

test('a bad replacement restores the original app and agent and preserves diagnostics on unverified rollback',async()=>{
  for (const failed of [false,true]) {
    const trace = [];
    await assert.rejects(replaceService({...lifecycle(trace),verify(){throw Error('bad replacement');},
      verifyPrevious(){trace.push('verify original');if(failed)throw Error('no identity');}}),
      failed ? /Rollback unconfirmed.*no identity.*\n.*private stage/ : /restored and verified/);
    assert.deepEqual(trace,['final check','stop original','snapshot','app','agent','start','stop replacement',
      'restore agent','restore app','start','verify original',...(failed?['keep']:[])]);
  }
});

test('an acknowledged build or queued worker keeps the current installation running', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-queue-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  for (const name of ['author','worker-runtime']) mkdirSync(join(dir,name));
  const record = join(dir,'author',randomUUID()+'.json');
  const trace = [];
  const lifecycleCheck = {...lifecycle(trace),beforeStop:()=>requireIdle(dir)};
  for (const state of ['queued','running','canceling']) {
    writeFileSync(record, JSON.stringify({operations:[{state}]}));
    await assert.rejects(replaceService(lifecycleCheck),/pending Studio/);
  }
  writeFileSync(record, JSON.stringify({pending:{action:'publish'}}));
  await assert.rejects(replaceService(lifecycleCheck),/pending Studio/);
  writeFileSync(record, JSON.stringify({operations:[{state:'succeeded'}]}));
  const db = new DatabaseSync(join(dir,'worker-runtime','ledger.sqlite'));
  try {
    db.exec("CREATE TABLE items(status TEXT); INSERT INTO items VALUES ('queued')");
    await assert.rejects(replaceService(lifecycleCheck),/workers/);
    db.exec("UPDATE items SET status='running'");
    await assert.rejects(replaceService(lifecycleCheck),/workers/);
    assert.deepEqual(trace, []);
    db.exec("UPDATE items SET status='completed'");
    await replaceService(lifecycleCheck);
    assert.deepEqual(trace,['stop original','snapshot','app','agent','start','verify']);
  } finally { db.close(); }
});
