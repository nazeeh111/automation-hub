// Production UI plus a fresh Hub and two author enrollments. No Desktop or native n8n task is started.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, mkdir, readFile, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {chromium} from 'playwright';
import {expect} from 'playwright/test';
import {enrollAuthor, authorEnrollmentRoute} from '../hub/author/enrollment.mjs';
import {createAuthor} from '../hub/author/service.mjs';
import {enrolledProviders, updateWorkflowGrant, workflowGrants} from '../hub/author/providers.mjs';
import {startHub} from '../hub/service.mjs';
import {n8nRoute} from '../hub/n8n/service.mjs';
import {desktopChat} from '../hub/ui/codex-brief.mjs';

for(const key of Object.keys(process.env)) if(key.startsWith('HUB_'))delete process.env[key];
const browser=await chromium.launch();
try {
  for(const target of ['local','remote']){
    const root=await realpath(await mkdtemp(join(tmpdir(),'hub-desktop-screen-')));
    const directory=join(root,'studio');
    await mkdir(directory,{mode:0o700});
    const tokens=join(root,'authors'); await mkdir(tokens,{mode:0o700});
    for(const id of ['codex','reviewer']) await enrollAuthor({id,directory,tokenPath:join(tokens,id+'.token')});
    let created=0;
    const author=createAuthor({studioCapabilities:()=>({configured:true}),
      createStudioDraft(){created++;throw Error('Desktop handoff cannot start a model.');}},async()=>null);
    const deployment={deploymentRoute:({path})=>path==='/api/deployment'?{deployment:target}:undefined};
    const hub=await startHub({directory,port:0,modules:{author,n8n:{n8nRoute},deployment},providerTokenDirectory:null});
    const page=await browser.newPage({viewport:{width:1360,height:936}});
    const errors=[];page.on('pageerror',e=>errors.push(e.name));
    const cli=async(id,...args)=>JSON.parse((await promisify(execFile)(process.execPath,
      ['hub/author-client.mjs',id,...args],{env:{...process.env,HUB_DATA_DIR:directory,
       HUB_AUTHOR_TOKEN_FILE:join(tokens,id+'.token')}})).stdout);
    try {
      const token=(await readFile(join(directory,'ui.token'),'utf8')).trim();
      page.setDefaultTimeout(6500);
      const brief='Count the three open sample tasks and flag any that are overdue.';
      const goal='The summary shows exactly three open tasks.';
      const show=async()=>{
        await page.getByLabel('What should the workflow do?').fill(brief);
        await page.getByRole('textbox',{name:'Acceptance criteria (optional)',exact:true}).fill(goal);
        await page.getByText('Use your Codex Desktop account',{exact:true}).click();
        await expect(page.getByRole('button',{name:'Save for Codex',exact:true})).toBeEnabled();
      };
      await page.goto(hub.origin+'/#session='+token);
      await page.getByRole('link',{name:'Studio',exact:true}).click();
      await page.getByRole('button',{name:'New request',exact:true}).click();
      await show();
      await expect(page.getByText('Share the brief with the Codex author on this '+target+' Hub.',{exact:false})).toBeVisible();
      if(target==='local' && process.env.GRAPH_CAPTURE){
        await page.screenshot({path:'test-results/graph/automation-hub-codex.png',fullPage:true});
      }
      const submit=()=>page.getByRole('button',{name:'Save for Codex',exact:true}).click();
      // Change a grant after the form was displayed. Refresh without dispatching another request.
      const instance='f'.repeat(64);
      const prior=workflowGrants(await enrolledProviders(directory),'sample',instance,'v1');
      await updateWorkflowGrant(directory,{workflowId:'sample',providerId:'codex',granted:true,
        expectedRevision:prior.revision,attest:async()=>({instance,versionId:'v1'})});
      const refreshed=page.waitForResponse(r=>r.request().method()==='GET' &&
        new URL(r.url()).pathname==='/api/author/codex-handoff');
      await submit();
      await refreshed;
      await expect(page.getByText(/Codex access changed/)).toBeVisible();
      await expect(page.getByText(/A Codex save is unconfirmed/)).toHaveCount(0);
      assert.equal((await cli('codex','list')).requests.length,0);
      const saved=[];
      let lost=true;
      await page.route('**/api/author/**',async route=>{
        const q=route.request();
        const path=new URL(q.url()).pathname;
        if(path==='/api/author/codex-handoff' && q.method()==='POST'){
          saved.push(q.postDataJSON().id);
          const response=await route.fetch();
          assert.equal(response.status(),200);
          if(lost)return route.abort('failed');
          return route.fulfill({response});
        }
        if(lost && saved.length && path==='/api/author/'+saved[0])return route.abort('failed');
        return route.continue();
      });
      await submit();
      await expect(page.getByText(/A Codex save is unconfirmed/)).toBeVisible();
      assert.equal(saved.length,1);
      const id=saved[0];
      const record=await cli('codex','inspect',id);
      assert.equal(record.assignedBy,'operator');
      assert.equal(record.request,brief);
      assert.deepEqual(record.criteria,[goal]);
      assert.equal(record.operation,null);
      assert.deepEqual((await cli('reviewer','list')).requests,[]);
      lost=false;
      await page.reload();
      await expect(page.getByText(/A Codex save is unconfirmed/)).toBeVisible();
      await show();
      await submit();
      const link=page.getByRole('link',{name:'Open in Codex Desktop',exact:true});
      await expect(link).toHaveAttribute('href',desktopChat(target,id).href);
      assert.equal((await link.getAttribute('href')).includes('three'),false);
      assert.deepEqual(saved,[id,id]);
      await page.getByRole('button',{name:'Refresh progress',exact:true}).click();
      await page.reload();
      await expect(link).toBeVisible();
      const list=await cli('codex','list');
      assert.equal(list.requests.length,1);
      assert.equal(list.requests[0].id,id);
      const base={directory,tokenDirectory:tokens,role:'ui',origin:hub.origin};
      const clients=await authorEnrollmentRoute({...base,method:'GET'});
      await authorEnrollmentRoute({...base,method:'DELETE',body:{id:'codex',
        expectedRevision:clients.clients.find(c=>c.id==='codex').revision}});
      await page.getByRole('button',{name:'Refresh progress',exact:true}).click();
      await expect(page.getByText(/Codex access changed/)).toBeVisible();
      await expect(link).toHaveCount(0);
      assert.equal(created,0);assert.deepEqual(errors,[]);
      console.log('PASS',target,'rendered Studio, actual author CLI, stale grant recovery, lost POST and readback, reload, same ID retry, one assignment, private Desktop link, provider isolation.');
    }finally{await page.close();await hub.close();await rm(root,{recursive:true,force:true});}
  }
}finally{await browser.close();}
