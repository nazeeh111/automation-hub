import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { enrolledProviders, providerIdPattern, providerRolePrefix, workflowIdPattern } from './providers.mjs';

const usage = `Usage: node hub/author/enroll.mjs PROVIDER NEW_TOKEN_FILE [NATIVE_WORKFLOW_ID ...]
Set HUB_DATA_DIR if the Hub uses a non-default directory. Operate as the Hub owner.
After enrollment, restart the Hub to load its revised provider registry.`;

async function privateDirectory(directory) {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('Both directories must be owner-only directories (mode 0700).');
  }
}

async function enroll([id, tokenFile, ...workflows]) {
  if (!id || id === '--help') return console.log(usage);
  if (!providerIdPattern.test(id) || !tokenFile || workflows.length > 100 ||
      workflows.some(value => !workflowIdPattern.test(value))) throw new Error(usage);
  const directory = resolve(process.env.HUB_DATA_DIR || join(homedir(), 'Library', 'Application Support', 'Automation Hub Next'));
  const tokenPath = resolve(tokenFile);
  const registry = join(directory, 'author-providers.json');
  if (tokenPath === registry) throw new Error('Choose a separate provider token file.');
  await privateDirectory(directory);
  await privateDirectory(dirname(tokenPath));

  const lockPath = join(directory, 'author-providers.lock');
  const temporary = join(directory, `author-providers-${randomUUID()}.tmp`);
  const lock = await open(lockPath, 'wx', 0o600);
  let output;
  let committed = false;
  try {
    const existing = await enrolledProviders(directory);
    if (existing.has(providerRolePrefix + id)) throw new Error('This provider is already enrolled.');
    if (existing.size >= 64) throw new Error('The provider registry is full.');
    const entries = [...existing.values()].map(item => ({ ...item, workflows: [...item.workflows] }));
    const token = randomBytes(32).toString('hex');
    entries.push({ id, token, workflows: [...new Set(workflows)] });
    const serialized = JSON.stringify(entries, null, 2);
    if (Buffer.byteLength(serialized) > 65_536) throw new Error('The provider registry would exceed its size limit.');
    await writeFile(temporary, serialized, { flag: 'wx', mode: 0o600 });
    output = await open(tokenPath, 'wx', 0o600);
    await output.writeFile(token + '\n');
    await output.close();
    await rename(temporary, registry);
    committed = true;
  } finally {
    await output?.close();
    if (output && !committed) await rm(tokenPath, { force: true });
    await rm(temporary, { force: true });
    await lock.close();
    await rm(lockPath, { force: true });
  }
  console.log(`Enrolled ${id}. Restart the Hub to enable its author credential.`);
}

try {
  await enroll(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
