import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import {chromium} from 'playwright';
import {expect} from 'playwright/test';
import {startHub} from '../hub/service.mjs';

const screenshots=process.env.HUB_UI_SCREENSHOTS;
for(const key of Object.keys(process.env)) if(key.startsWith('HUB_')) delete process.env[key];

test('real recording: select and inspect nodes, favorite and filter, monitor runs, change theme, return to a clean live workspace',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'hub-canvas-proof-'));
  let hub,browser;
  try {
    hub=await startHub({directory,port:0});
    browser=await chromium.launch();
    const page=await browser.newPage({viewport:{width:1440,height:920},reducedMotion:'reduce'});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const token=await readFile(join(directory,'ui.token'),'utf8');
    await page.goto(`${hub.origin}/#session=${token}`);
    const rail=page.getByRole('complementary',{name:'Automation index'});
    await rail.waitFor();assert(!page.url().includes(token));
    const add = rail.getByRole('link',{name:'Add automation',exact:true});
    await expect(add).toHaveText('Add automation');
    await rail.getByRole('button',{name:'Collapse sidebar'}).click();
    await expect(add).toHaveAttribute('title','Add automation');
    await add.click();
    await expect(page.getByRole('heading',{name:'New automation',exact:true})).toBeVisible();
    await page.goBack();
    await rail.getByRole('button',{name:'Expand sidebar'}).click();
    await page.getByRole('link',{name:'Explore sample run',exact:true}).click();
    const diagram=page.getByRole('region',{name:'Workflow diagram; scroll to pan'});
    await diagram.waitFor();
    await expect(diagram.locator('.hub-graph-node')).toHaveCount(11);
    await expect(page.getByRole('main').getByRole('heading',{level:1})).toHaveText('Reconcile dispatch receipts');
    const brief=page.getByRole('region',{name:'Automation summary'});
    await expect(brief).toContainText('Released · Recheck queued');
    await expect(brief).toContainText('External effect unverified');
    await expect(brief).toContainText('10 nodes reported');
    await rail.getByLabel('Status',{exact:true}).selectOption('Last run failed');
    await expect(rail.getByRole('link',{name:'Audit transfer ledger',exact:true})).toBeVisible();
    await expect(rail.getByRole('link',{name:'Reconcile dispatch receipts',exact:true})).toHaveCount(0);
    await rail.getByLabel('Status',{exact:true}).selectOption('');
    await diagram.getByRole('button',{name:/^Receipt matches\?/}).click();
    const inspector=page.getByRole('complementary',{name:'Receipt matches?'});
    await inspector.waitFor();
    await expect(inspector).toContainText('8');
    await rail.getByRole('button',{name:'Favorite Reconcile dispatch receipts',exact:true}).click();
    await expect(rail.getByRole('button',{name:/^Favorites/})).toBeVisible();
    await rail.getByRole('searchbox').fill('transfer');
    await expect(rail.getByRole('link',{name:'Reconcile dispatch receipts',exact:true})).toHaveCount(0);
    await expect(rail.getByRole('link',{name:'Audit transfer ledger',exact:true})).toHaveCount(1);
    await rail.getByRole('searchbox').fill('');
    await rail.getByRole('button',{name:'Collapse sidebar'}).click();
    await expect(rail.getByRole('searchbox')).toBeHidden();
    await expect.poll(()=>diagram.evaluate(canvas=>{
      const selected=canvas.querySelector('button[aria-pressed=true]');
      if(!selected) return false;
      const frame=canvas.getBoundingClientRect(),node=selected.getBoundingClientRect();
      return node.left>=frame.left-1 && node.right<=frame.right+1 && node.top>=frame.top-1 && node.bottom<=frame.bottom+1;
    })).toBe(true);
    await rail.getByRole('button',{name:'Expand sidebar'}).click();
    await expect(rail.getByRole('searchbox')).toBeVisible();
    if (screenshots) {
      await mkdir(screenshots,{recursive:true});
      await page.getByRole('button',{name:'Fit graph',exact:true}).click();
      await page.mouse.move(0,0);
    }
    for(const theme of ['light','dark']) {
      await page.getByLabel('Appearance').selectOption(theme);
      await expect(page.locator('html')).toHaveAttribute('data-theme',theme);
      if(screenshots) await page.screenshot({path:join(screenshots,`dispatch-${theme}.png`)});
    }
    await page.getByRole('button',{name:'Workflow overview',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Current graph',exact:true})).toBeVisible();
    await expect(brief).toContainText('Terminal output: Held');
    await expect(brief).toContainText('External effect unverified');
    const duplicateActiveReads=[];
    page.on('request',request=>{
      if(new URL(request.url()).pathname==='/api/sample/n8n/runs' && new URL(request.url()).searchParams.get('state')==='active') duplicateActiveReads.push(request.url());
    });
    await rail.getByRole('link',{name:/Run monitor/}).click();
    await expect(page.getByRole('main').getByText(/^Captured/).first()).toBeVisible();
    assert.equal(duplicateActiveReads.length,0,'Run monitor should reuse the active feed already visible in the sidebar');
    await page.getByRole('button',{name:'Recent runs'}).click();
    const failed=page.getByRole('main').getByRole('link').filter({hasText:'Audit transfer ledger'}).filter({hasText:/Error|Failed/i});
    await failed.click();
    await expect(page.getByRole('main').getByRole('heading',{level:1})).toHaveText('Audit transfer ledger');
    await expect(page.locator('.hub-graph-node[data-failed=true]')).toHaveCount(1);
    await page.setViewportSize({width:390,height:844});
    await expect(page.getByRole('main')).toBeVisible();
    if(screenshots) await page.screenshot({path:join(screenshots,'automation-hub-mobile.png')});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.getByRole('main').getByRole('link',{name:/Workflows|Automation index/}).first().click();
    await expect(rail).toBeVisible();
    await rail.getByRole('link',{name:'Back to live'}).click();
    await expect(rail.getByRole('link',{name:'Audit transfer ledger',exact:true})).toHaveCount(0);
    const headers={Authorization:`Bearer ${token}`};
    const live=await (await fetch(hub.origin+'/api/n8n',{headers})).json();
    assert.deepEqual(live.workflows,[]);
    const pref=await (await fetch(hub.origin+'/api/preferences',{headers})).json();
    assert.deepEqual(pref.favorites,[]);assert.equal(pref.theme,'dark');
    assert.deepEqual(errors,[]);
  } finally {await browser?.close();await hub?.close();await rm(directory,{recursive:true,force:true});}
});
