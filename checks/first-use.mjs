// Normal entry points, empty data directory, no n8n connection or model account.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';

for (const key of Object.keys(process.env)) if (key.startsWith('HUB_')) delete process.env[key];
const {startHub}=await import('../hub/service.mjs');
const directory=await mkdtemp(join(tmpdir(),'automation-hub-first-use-'));
let hub,browser;
try {
  hub=await startHub({directory,port:0});
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1280,height:820}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const token=(await readFile(join(directory,'ui.token'),'utf8')).trim();
  const authorized={Authorization:`Bearer ${token}`};
  await page.goto(`${hub.origin}/#session=${token}`);
  const rail=page.getByRole('complementary',{name:'Automation index'});
  await rail.waitFor();
  assert(!page.url().includes(token),'Launch credential should be consumed before use.');
  const name='Summarize the daily dispatch queue';
  await rail.getByRole('link',{name:/New automation|Add automation/i}).click();
  await page.locator('textarea[name=request]').fill(name);
  await page.locator('textarea[name=criteria]').fill('Count the queued receipts and include the total in the report.');
   await page.getByRole('button',{name:/Record request|Save request|Create request/i}).click();
   await page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).has('request'));
  await page.getByRole('main').getByText(name,{exact:true}).first().waitFor();
  await page.reload();
  await page.getByRole('main').getByText(name,{exact:true}).first().waitFor();
  const requestPath=new URLSearchParams(page.url().split('?')[1]).get('request');
  assert(requestPath,'The selection should identify the exact saved request.');
  const request=await fetch(`${hub.origin}/api/author/${requestPath}`,{headers:authorized});
  assert.equal(request.status,200);
  assert.equal((await request.json()).request,name);
  assert.deepEqual(errors,[]);
  console.log('Passed: fresh private launch → add automation → criteria → reload → exact retained authoring request. No provider credentials used.');
} finally {
  await browser?.close();await hub?.close();await rm(directory,{recursive:true,force:true});
}
