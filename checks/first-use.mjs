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
  const main=page.getByRole('main');
  await main.getByRole('heading',{name:'Create an automation',exact:true}).waitFor();
  await main.getByRole('link',{name:'Create with Codex',exact:true}).waitFor();
  await main.getByRole('link',{name:'Connect n8n',exact:true}).waitFor();
  const recording=main.getByRole('complementary',{name:'Two runs, two outcomes'});
  assert.match(await recording.innerText(),/Released[\s\S]*Held/);
  await recording.getByRole('link',{name:'Explore sample run',exact:true}).waitFor();
  if (process.env.GRAPH_CAPTURE === '1') await page.screenshot({path:'test-results/first-use.png'});
  await main.getByText('Accounts and keys',{exact:true}).click();
  await main.getByText('npm install -g @openai/codex',{exact:true}).waitFor();
  await main.getByText('codex login',{exact:true}).waitFor();
  await main.getByText(/No OpenAI or n8n API key is needed/).waitFor();
  assert.equal(await main.locator('input[type=password]').count(),0);
  await page.route('**/api/author?view=capabilities',route=>route.fulfill({json:{capabilities:{
    configured:false,localDraftReady:false,reason:'Start Docker on the Hub host.'
  }}}));
  const name='Summarize the daily dispatch queue';
  await main.getByRole('link',{name:'Create with Codex',exact:true}).click();
  await main.locator('form').getByText(/You can record this request now.*Start Docker/).waitFor();
  await main.locator('form').getByRole('button',{name:'Check runtimes again'}).waitFor();
  await page.locator('textarea[name=request]').fill(name);
  assert.equal(await page.getByLabel('Acceptance criteria (optional)').inputValue(),'');
   await page.getByRole('button',{name:/Record request|Save request|Create request/i}).click();
   await page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).has('request'));
  await page.getByRole('main').getByText(name,{exact:true}).first().waitFor();
  await page.reload();
  await page.getByRole('main').getByText(name,{exact:true}).first().waitFor();
  const requestPath=new URLSearchParams(page.url().split('?')[1]).get('request');
  assert(requestPath,'The selection should identify the exact saved request.');
  const request=await fetch(`${hub.origin}/api/author/${requestPath}`,{headers:authorized});
  assert.equal(request.status,200);
  const recorded=await request.json();
  assert.equal(recorded.request,name);
  assert.deepEqual(recorded.criteria,[]);
  assert.deepEqual(errors,[]);
  console.log('Passed: fresh private launch → Create with Codex → brief only → reload → exact retained authoring request. No provider credentials used.');
} finally {
  await browser?.close();await hub?.close();await rm(directory,{recursive:true,force:true});
}
