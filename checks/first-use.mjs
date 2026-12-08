// Exercise the production bundle and real HTTP service with an empty workspace.
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';

const screenshotDirectory=process.env.HUB_SCREENSHOT_DIR;
for (const key of Object.keys(process.env)) if (key.startsWith('HUB_')) delete process.env[key];
const {startHub} = await import('../hub/service.mjs');
const directory = await mkdtemp(join(tmpdir(),'automation-hub-first-use-'));
let hub,browser;
try {
  hub=await startHub({directory,port:0});
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1280,height:800}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const token=await readFile(join(directory,'ui.token'),'utf8');
  await page.goto(`${hub.origin}/#session=${token}`);
  const nav=page.getByRole('navigation',{name:'Workspace'});
  assert.deepEqual(await nav.getByRole('link').allTextContents(),['Automations','Calendar','Passwords']);
  assert(!page.url().includes(token),'Fragment was not consumed.');
  await nav.getByRole('link',{name:'Passwords'}).click();
  await page.getByText('Your saved item links will appear here.').waitFor();
  if (screenshotDirectory) {
    await mkdir(screenshotDirectory,{recursive:true});
    await page.screenshot({path:join(screenshotDirectory,'passwords.png')});
  }
  await page.getByRole('button',{name:'Add shortcut'}).click();
  const link='https://vault.bitwarden.eu/#/vault?itemId=54eab456-0000-4000-8000-000000000001';
  await page.getByLabel('Shortcut label').fill('Disposable fixture');
  await page.getByLabel('Bitwarden item link').fill(link);
  await page.getByRole('button',{name:'Save shortcut'}).click();
  await page.getByRole('link',{name:/Disposable fixture/}).waitFor();
  await page.reload();
  const shortcut=page.getByRole('link',{name:/Disposable fixture/});
  await shortcut.waitFor();
  assert.equal(await shortcut.getAttribute('href'),link);
  await page.getByRole('combobox',{name:'Vault server'}).selectOption('eu');
  await page.locator('a.vault-action[href="https://vault.bitwarden.eu/"]').waitFor();
  await page.reload();
  await page.locator('a.vault-action[href="https://vault.bitwarden.eu/"]').waitFor();
  assert.equal(await page.getByRole('link',{name:/Open vault/}).getAttribute('href'),'https://vault.bitwarden.eu/');
  if (process.argv.includes('--bitwarden')) {
    // Open only the public login page, without a real account or item identifier.
    const popup=page.waitForEvent('popup');
    await page.getByRole('link',{name:/Open vault/}).click();
    const vault=await popup;
    await vault.waitForLoadState('domcontentloaded');
    assert.equal(new URL(vault.url()).origin,'https://vault.bitwarden.eu');
    assert.match(await vault.title(),/Bitwarden/i);
    console.log('Official EU Bitwarden web vault opened in a separate browser page:',await vault.title());
    await vault.close();
  }
  await page.getByRole('button',{name:'Remove Disposable fixture shortcut'}).click();
  await page.getByRole('button',{name:'Confirm removal'}).click();
  await page.getByText('Your saved item links will appear here.').waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement?.textContent),'Add shortcut');
  await nav.getByRole('link',{name:'Calendar'}).click();
  await page.getByRole('heading',{name:'Calendar',exact:true}).waitFor();
  await nav.getByRole('link',{name:'Automations'}).click();
  await page.getByRole('heading',{name:'Automations',exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  console.log('Three sections, private launch, persistent item shortcut, both vault regions, deletion and navigation: passed.');
} finally {
  await browser?.close();await hub?.close();await rm(directory,{recursive:true,force:true});
}
