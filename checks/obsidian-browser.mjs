import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startHub } from '../hub/service.mjs';

const root = await mkdtemp(join(await realpath(tmpdir()), 'hub-obsidian-ui-'));
const directory = join(root, 'hub');
const vault = join(root, 'vault');
const project = join(root, 'project');
const projects = join(vault, 'Projects');
const approved = join(projects, 'Approved.md');
const note = (scope, body) => '---\nnote_id: approved-project\nowner: Fixture\nscope: ' + scope
  + '\nstate: current\ngeneration: 3\nsource_revision: observed-run\n---\n' + body;
let hub;
let browser;
try {
  await Promise.all([mkdir(directory, { mode: 0o700 }), mkdir(project), mkdir(projects, { recursive: true })]);
  await writeFile(approved, note('Approved scope', 'Approved result from the fixture.'));
  await writeFile(join(projects, 'Other.md'), note('Different scope', 'Unapproved vault data.'));
  await writeFile(join(directory, 'obsidian-policy.json'), JSON.stringify({
    version: 1, vault, owner: 'Fixture',
    projects: [{ note: 'Projects/Approved.md', noteId: 'approved-project', scope: 'Approved scope', label: 'Fixture project', evidenceRoot: project }],
  }), { mode: 0o600 });
  hub = await startHub({ directory, port: 0 });
  const token = await readFile(join(directory, 'ui.token'), 'utf8');
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
  await page.goto(hub.origin + '/#session=' + token);
  await page.getByRole('link', { name: 'Connection settings', description: 'Connection settings', exact: true }).click();
  await page.getByText('Obsidian', { exact: true }).click();
  const picker = page.getByRole('combobox', { name: 'Project', exact: true });
  await picker.selectOption('approved-project');
  await page.getByText('observed-run', { exact: true }).waitFor();
  await page.getByText('Read Projects/Approved.md', { exact: true }).click();
  const body = page.getByText('Approved result from the fixture.', { exact: true });
  await body.waitFor();
  assert.equal(await page.getByText('Unapproved vault data.', { exact: true }).count(), 0);
  const replacement = join(projects, 'Replacement.md');
  await writeFile(replacement, note('Different scope', 'New unapproved text.'));
  await rename(replacement, approved);
  await page.getByRole('button', { name: 'Refresh note', exact: true }).click();
  await page.getByText('The note no longer matches the approved owning scope.').waitFor();
  assert.equal(await body.count(), 0);
  assert.equal(await page.getByText('New unapproved text.', { exact: true }).count(), 0);
  console.log('Built Settings displayed the scoped fixture provenance and cleared a stale result after a manual note move to another scope.');
} finally {
  await browser?.close();
  await hub?.close();
  await rm(root, { recursive: true, force: true });
}
