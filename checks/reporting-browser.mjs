import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from '@playwright/test';
import { chromium } from 'playwright';
import { readReport } from '../hub/reporting/client.mjs';
import { acquireReportingLease } from '../hub/reporting/ownership.mjs';
import { runGrokbot } from '../hub/reporting/grokbot.mjs';
import { startHub } from '../hub/service.mjs';

export async function verifyReporting() {
  const root = fileURLToPath(new URL('../.data/', import.meta.url));
  await mkdir(root,{recursive:true,mode:0o700});
  const directory = await mkdtemp(join(root,'reporting-browser-'));
  const outboundToken = 'synthetic-reporting-receiver-token';
  const n8nKeys = ['HUB_N8N_API_KEY','HUB_AUTHOR_N8N_API_KEY','HUB_N8N_MCP_TOKEN'];
  const previousKeys = n8nKeys.map(name=>process.env[name]);
  for (const name of n8nKeys) process.env[name] = randomBytes(32).toString('hex');
  const calls = [];
  const retained = new Map();
  let lost = false;
  const receiverErrors = [];
  const server = createServer(async (req,res)=>{
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      assert.equal(req.method,'POST');
      assert.equal(req.headers.authorization,'Bearer ' + outboundToken);
      assert.equal(req.headers['idempotency-key'],body.key);
      assert.equal(body.key,body.feed + ':' + body.event.reference);
      assert.equal(body.schema,'grokbot-v1');
      assert.doesNotMatch(JSON.stringify(body),/private-fixture|synthetic-reporting-receiver-token/);
      calls.push({path:req.url, key:body.key, cursor:body.event.cursor});
      const id = req.url + '/' + body.key;
      const duplicate = retained.has(id);
      retained.set(id,body.event);
      if (!lost) {
        lost = true;
        req.socket.destroy();
        return;
      }
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({key:body.key,status:duplicate ? 'duplicate' : 'accepted'}));
    } catch (error) {
      receiverErrors.push(error.message);
      res.writeHead(422).end();
    }
  });
  let hub, browser, page, releaseBridge;
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const receiver = 'http://127.0.0.1:' + server.address().port;
    const modules = { author:{authorRoute:()=>undefined}, n8n:{n8nRoute({method,path,body,emit}) {
      if (method === 'POST' && path === '/api/n8n/reporting-fixture') {
        emit({key:body.key,type:'execution',status:'completed',executionId:'private-fixture-' + body.key});
        return {recorded:true};
      }
      return {connection:{state:'ready'},workflows:[]};
    }} };
    const start = () => startHub({directory,port:0,modules,providerTokenDirectory:null});
    hub = await start();
    const uiToken = await readFile(join(directory,'ui.token'),'utf8');
    const reporterToken = await readFile(join(directory,'reporter.token'),'utf8');
    const runtimeToken = await readFile(join(directory,'runtime.token'),'utf8');
    const authorToken = randomBytes(32).toString('hex');
    await writeFile(join(directory,'author-providers.json'),JSON.stringify([
      {id:'reporting-fixture',token:authorToken,workflows:[]},
    ]),{mode:0o600});
    const headers = {Authorization:'Bearer ' + uiToken,'Content-Type':'application/json'};
    async function emit(key) {
      const response = await fetch(hub.origin + '/api/n8n/reporting-fixture',{
        method:'POST',headers,body:JSON.stringify({key}),
      });
      assert.equal(response.status,200);
    }
    async function settings() {
      const response = await fetch(hub.origin + '/api/reporting',{headers});
      assert.equal(response.status,200);
      return response.json();
    }
    browser = await chromium.launch();
    async function openSettings() {
      page = await browser.newPage({viewport:{width:390,height:844}});
      await page.addInitScript(token=>sessionStorage.setItem('automation-hub-session',token),uiToken);
      await page.goto(hub.origin + '/#automations?view=setup');
      const section = page.getByRole('region',{name:'Reporting bridge'});
      await section.getByText('Configure outbound delivery',{exact:true}).click();
      return section;
    }
    await emit('retained-before-draft');
    let section = await openSettings();
    await section.getByText('Preview reporting data',{exact:true}).click();
    const preview = section.getByLabel('Redacted reporting preview');
    await expect(preview).toContainText('"through": 1');
    assert.deepEqual(JSON.parse(await preview.textContent()),await readReport(directory,'/api/summary'));
    await section.getByText('Read reports locally',{exact:true}).click();
    await expect(section.getByText(/node hub\/report.mjs summary/)).toBeVisible();
    await section.getByLabel('Preview type').selectOption('events');
    await expect(preview).toContainText('"view": "grokbot-v1"');
    assert.deepEqual(JSON.parse(await preview.textContent()),await readReport(directory,'/api/events?view=grokbot&limit=10'));
    assert(!JSON.stringify(await settings()).includes(outboundToken));
    for (const roleToken of [reporterToken,runtimeToken,authorToken]) {
      const denied = await fetch(hub.origin + '/api/reporting',{headers:{Authorization:'Bearer ' + roleToken}});
      assert.equal(denied.status,403);
    }
    async function changeSettings(body) {
      return fetch(hub.origin + '/api/reporting',{method:'POST',headers,body:JSON.stringify(body)});
    }
    for (const reserved of [uiToken,reporterToken,runtimeToken,authorToken,...n8nKeys.map(name=>process.env[name])]) {
      const response = await changeSettings({revision:null,action:'save',url:receiver + '/forbidden',token:reserved});
      assert.equal(response.status,400);
      const text = await response.text();
      assert(text.includes('Use a separate token issued by the receiver.'));
      assert(!text.includes(reserved));
    }
    const draft = async path=>{
      await section.getByLabel('Receiver URL').fill(receiver + path);
      await section.getByLabel('Receiver token').fill(outboundToken);
      await section.getByRole('button',{name:'Save receiver draft'}).click();
      await expect(section.getByLabel('Receiver token')).toHaveValue('');
      await expect(section.getByText(receiver + path,{exact:true})).toBeVisible();
      assert.equal((await stat(join(directory,'reporting.json'))).mode & 0o777,0o600);
      assert(!JSON.stringify(await settings()).includes(outboundToken));
    };
    const enable = async()=>{
      const button = section.getByRole('button',{name:'Enable delivery'});
      await expect(button).toBeDisabled();
      await section.getByRole('checkbox').check();
      await button.click();
    };

    await draft('/first');
    const confirmation = section.getByRole('checkbox');
    await confirmation.check();
    const previous = await settings();
    assert.equal((await changeSettings({revision:previous.revision,action:'save',
      url:receiver + '/another-tab',token:outboundToken})).status,200);
    await expect(section.getByText(receiver + '/another-tab',{exact:true})).toBeVisible({timeout:10000});
    await expect(confirmation).not.toBeChecked();
    await expect(section.getByRole('button',{name:'Enable delivery'})).toBeDisabled();
    await section.getByLabel('Receiver URL').fill(receiver + '/unsaved');
    const updated = await settings();
    assert.equal((await changeSettings({revision:updated.revision,action:'save',
      url:receiver + '/more-recent',token:outboundToken})).status,200);
    await expect(section.getByText(/The saved receiver changed/)).toBeVisible({timeout:10000});
    await expect(section.getByRole('button',{name:'Save receiver draft'})).toBeDisabled();
    await section.getByRole('button',{name:'Discard unsaved edits'}).click();
    await draft('/first');
    await emit('retained-before-enable');
    assert.deepEqual(calls,[]);
    const saved = await settings();
    const wrong = await fetch(hub.origin + '/api/reporting',{
      method:'POST',headers,body:JSON.stringify({revision:saved.revision,action:'enable',url:receiver + '/wrong',approved:true}),
    });
    assert.equal(wrong.status,409);
    releaseBridge = acquireReportingLease(directory);
    assert(releaseBridge);
    await enable();
    await expect(section.getByRole('alert')).toContainText('Stop the separate reporting bridge');
    releaseBridge();
    releaseBridge = null;
    await section.getByRole('button',{name:'Enable delivery'}).click();
    await expect(section.getByText('Delivery enabled',{exact:true})).toBeVisible();
    await expect(section.getByRole('alert')).toHaveCount(0);
    assert.deepEqual(calls,[]);
    await assert.rejects(runGrokbot({env:{
      HUB_DATA_DIR:directory,GROKBOT_STATE_DIR:join(directory,'another-state'),
      GROKBOT_OUTBOUND_URL:receiver + '/wrong',GROKBOT_OUTBOUND_TOKEN:outboundToken,
    }}), /enabled in the Hub|Another reporting bridge/);
    await emit('new-activity');
    await expect.poll(()=>calls.length,{timeout:10_000}).toBe(1);
    assert.equal(calls[0].cursor,3);
    assert.equal(retained.size,1);
    await page.close();
    await hub.close();
    hub = null;
    hub = await start();
    section = await openSettings();
    await expect(section.getByText('Delivery enabled',{exact:true})).toBeVisible();
    await expect.poll(()=>calls.length,{timeout:10_000}).toBe(2);
    assert.deepEqual(calls[1],calls[0]);
    assert.equal(retained.size,1);
    await expect(section.getByText('Feed checked through 3',{exact:true})).toBeVisible({timeout:10000});

    await section.getByRole('button',{name:'Disable delivery'}).click();
    await expect(section.getByText('Delivery disabled',{exact:true})).toBeVisible();
    await emit('disabled-activity');
    await delay(5200);
    assert.equal(calls.length,2);
    await draft('/second');
    await enable();
    await expect(section.getByText('Delivery enabled',{exact:true})).toBeVisible();
    await emit('new-audience-activity');
    await expect.poll(()=>calls.length,{timeout:10_000}).toBe(3);
    assert.deepEqual(calls.map(call=>[call.path,call.cursor]),[['/first',3],['/first',3],['/second',5]]);
    assert.equal(retained.size,2);
    process.env.HUB_N8N_API_KEY = outboundToken;
    await emit('key-conflict-activity');
    await expect(section.getByText('Delivery held',{exact:true})).toBeVisible({timeout:12000});
    assert.equal(calls.length,3);
    assert(!JSON.stringify(await settings()).includes(outboundToken));
    assert.deepEqual(receiverErrors,[]);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth));
    console.log('Built reporting settings: redacted preview, exclusive enable, receiver-scoped replay, durable receipt, and disable passed.');
  } finally {
    releaseBridge?.();
    await browser?.close();
    await hub?.close();
    await new Promise(resolve=>server.close(resolve));
    await rm(directory,{recursive:true,force:true});
    for (const [index,name] of n8nKeys.entries()) {
      if (previousKeys[index] === undefined) delete process.env[name];
      else process.env[name] = previousKeys[index];
    }
  }
}
