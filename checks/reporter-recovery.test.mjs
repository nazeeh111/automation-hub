import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {startHub} from '../hub/service.mjs';
import * as workers from '../hub/workers/service.mjs';

test('reporter alone receives committed worker events after an interrupted delivery',async t=>{
  process.env.HUB_WORKER_FIXTURES='1';
  const directory=await mkdtemp(join(tmpdir(),'hub-feed-recovery-'));
  t.after(async()=>{delete process.env.HUB_WORKER_FIXTURES;await rm(directory,{recursive:true,force:true});});
  const data={runId:'mailbox-private-label',items:[{id:'item-sensitive-id',worker:'script.normalize',input:{text:'sensitive body'}}]};
  // Persist work before any Hub event sink is available.
  try {
    await workers.workerRoute({method:'POST',path:'/api/workers/runs',body:data,role:'runtime',directory,
      emit:()=>{throw new Error('Unavailable event sink.');}});
  } catch (error) { assert.match(error.message,/event|outbox|sink/i); }
  let hub=await startHub({directory,port:0,modules:{workers}});
  try {
    const token=await readFile(join(directory,'reporter.token'),'utf8');
    const headers={Authorization:`Bearer ${token}`};
    const first=await (await fetch(hub.origin+'/api/events',{headers})).json();
    assert(first.events.some(event=>event.source==='workers'));
    assert.doesNotMatch(JSON.stringify(first),/mailbox|sensitive/i);
    await hub.close();hub=null;
    hub=await startHub({directory,port:0,modules:{workers}});
    const second=await (await fetch(hub.origin+'/api/events',{headers})).json();
    assert.deepEqual(second,first);
  } finally {await hub?.close();}
});
