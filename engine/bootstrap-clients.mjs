import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const engine = fileURLToPath(new URL('./', import.meta.url));
const upstream = 'https://github.com/n8n-io/skills.git';
const commit = '626f50fdf2934116eea2c5469339e03d2d524e83';
const inventoryDigest = 'ee618ec370563b37488efdc096bca915ea5d09079566c3a7d03573fc3bc1479b';
const licenseBlob = 'c87e50b21d7195576cfda86509960d9f80a1d3bd';
const stamp = '.n8n-client-workspace.json';
const skillRoot = '.agents/skills';
const license = '.agents/n8n-skills.LICENSE';

const instructions = `# n8n authoring workspace

For n8n workflows, nodes, expressions, and MCP tools, first load the official
\`using-n8n-skills-official\` skill and follow its routing. In Codex use
\`$using-n8n-skills-official\`; in OpenCode use \`@using-n8n-skills-official\`.

Discover the tools and schemas available from the configured native n8n MCP
server before making changes. If it is unauthenticated, stop and ask the
operator to connect it. Get approval for the exact reviewed change before
writing, publishing, or executing on the connected instance. Never store
tokens in project files or copy account credentials into this workspace.
`;

function sha(algorithm, content) {
  return createHash(algorithm).update(content).digest('hex');
}

function blobId(content) {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

function git(directory, ...args) {
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  return execFileSync('git', ['-C', directory, ...args], {
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
  });
}

async function entry(path) {
  try { return await lstat(path); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function privateEntry(info, kind) {
  return (kind === 'directory' ? info?.isDirectory() : info?.isFile()) &&
    info.uid === process.getuid() && (info.mode & 0o777) === (kind === 'directory' ? 0o700 : 0o600);
}

async function assertNames(directory, expected) {
  if (!privateEntry(await entry(directory), 'directory') ||
      (await readdir(directory)).sort().join('\0') !== [...expected].sort().join('\0')) {
    throw new Error(`Conflicting managed directory: ${directory}`);
  }
}

async function filesAt(root, relative = '') {
  const directory = join(root, relative);
  if (!privateEntry(await entry(directory), 'directory')) throw new Error(`Unsafe skill directory: ${directory}`);
  const files = [];
  const names = await readdir(directory);
  if (!names.length) throw new Error(`Unexpected empty skill directory: ${directory}`);
  for (const name of names) {
    const path = relative ? `${relative}/${name}` : name;
    const full = join(root, path);
    const info = await entry(full);
    if (privateEntry(info, 'directory')) files.push(...await filesAt(root, path));
    else if (privateEntry(info, 'file')) files.push(path);
    else throw new Error(`Unsafe skill file: ${full}`);
  }
  return files;
}

async function verify(workspace, managed) {
  if (!privateEntry(await entry(workspace), 'directory')) throw new Error('The workspace must be a private, user-owned directory.');
  if (!privateEntry(await entry(join(workspace, stamp)), 'file')) {
    throw new Error('The workspace already exists and was not created by this bootstrap. Choose a new path.');
  }
  for (const name of ['opencode.json', 'opencode.jsonc', '.claude', 'AGENTS.override.md']) {
    if (await entry(join(workspace, name))) throw new Error(`Conflicting project configuration: ${name}`);
  }
  await assertNames(join(workspace, '.codex'), ['config.toml']);
  await assertNames(join(workspace, '.opencode'), ['opencode.jsonc']);
  await assertNames(join(workspace, '.agents'), ['skills', basename(license)]);
  for (const [path, expected] of managed) {
    const file = join(workspace, path);
    if (!privateEntry(await entry(file), 'file') || !(await readFile(file)).equals(expected)) {
      throw new Error(`Conflicting managed file: ${path}. Use the original port or choose a fresh workspace.`);
    }
  }
  if (!privateEntry(await entry(join(workspace, '.git')), 'directory')) throw new Error('The workspace lost its private Git project boundary.');
  const licenseFile = join(workspace, license);
  if (!privateEntry(await entry(licenseFile), 'file') || blobId(await readFile(licenseFile)) !== licenseBlob) {
    throw new Error('The pinned upstream license changed.');
  }
  const root = join(workspace, skillRoot);
  const files = (await filesAt(root)).sort();
  const records = [];
  for (const path of files) {
    records.push(`100644 blob ${blobId(await readFile(join(root, path)))}\tskills/${path}\0`);
  }
  if (sha('sha256', records.join('')) !== inventoryDigest) {
    throw new Error('Installed skills or support files differ from the pinned official inventory.');
  }
}

async function materialize(source, workspace) {
  git(source, 'init', '--quiet', '--template=');
  git(source, 'fetch', '--quiet', '--depth=1', '--no-tags', upstream, commit);
  if (git(source, 'rev-parse', 'FETCH_HEAD^{commit}').toString().trim() !== commit) {
    throw new Error('The official upstream did not return the pinned commit.');
  }
  const inventory = git(source, 'ls-tree', '-r', '-z', commit, '--', 'skills');
  if (sha('sha256', inventory) !== inventoryDigest) throw new Error('The pinned skill inventory failed verification.');
  for (const record of inventory.toString('utf8').split('\0').filter(Boolean)) {
    const match = /^100644 blob ([0-9a-f]{40})\tskills\/([A-Za-z0-9_.\/-]+)$/.exec(record);
    if (!match || match[2].split('/').some(segment => !segment || segment === '.' || segment === '..')) {
      throw new Error('The pinned skills contain an unsupported path.');
    }
    const file = join(workspace, skillRoot, match[2]);
    await mkdir(dirname(file), { mode: 0o700, recursive: true });
    await writeFile(file, git(source, 'cat-file', 'blob', match[1]), { flag: 'wx', mode: 0o600 });
  }
  await writeFile(join(workspace, license), git(source, 'show', `${commit}:LICENSE`), { flag: 'wx', mode: 0o600 });
}

async function main() {
  const [requested = join(engine, '.authoring'), port = '5678', ...extra] = process.argv.slice(2);
  if (extra.length || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
    throw new Error('Usage: node engine/bootstrap-clients.mjs [new-workspace-path] [loopback-n8n-port]');
  }
  const resolved = resolve(requested);
  const parent = await realpath(dirname(resolved));
  const workspace = join(parent, basename(resolved));
  const endpoint = `http://127.0.0.1:${port}/mcp-server/http`;
  const template = async name => (await readFile(join(engine, name), 'utf8'))
    .replace('http://127.0.0.1:5678/mcp-server/http', endpoint);
  const managed = new Map([
    ['.codex/config.toml', await template('codex-mcp.toml')],
    ['.opencode/opencode.jsonc', await template('opencode-mcp.jsonc')],
    ['AGENTS.md', instructions],
    [stamp, `${JSON.stringify({ version: 1, upstream, commit, endpoint }, null, 2)}\n`],
  ].map(([path, content]) => [path, Buffer.from(content)]));

  if (await entry(workspace)) {
    await verify(workspace, managed);
    console.log(`Verified existing authoring workspace: ${workspace}`);
    return;
  }

  const stage = await mkdtemp(join(parent, '.authoring-bootstrap-'));
  try {
    const source = join(stage, 'upstream');
    const stagedWorkspace = join(stage, 'workspace');
    await mkdir(source, { mode: 0o700 });
    await mkdir(stagedWorkspace, { mode: 0o700 });
    await materialize(source, stagedWorkspace);
    git(stagedWorkspace, 'init', '--quiet', '--template=');
    for (const [path, content] of managed) {
      const file = join(stagedWorkspace, path);
      await mkdir(dirname(file), { mode: 0o700, recursive: true });
      await writeFile(file, content, { flag: 'wx', mode: 0o600 });
    }
    await verify(stagedWorkspace, managed);
    if (await entry(workspace)) throw new Error('The workspace path was claimed during setup. No existing files were changed.');
    await rename(stagedWorkspace, workspace);
    console.log(`Installed Codex and OpenCode project configuration in ${workspace}`);
    console.log(`Official n8n skills pinned to ${commit}; MCP token must come from the operator environment.`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

process.umask(0o077);
try {
  await main();
} catch (error) {
  console.error(`Client bootstrap refused: ${error.cmd ? 'Git could not load the pinned official skills.' : error.message}`);
  process.exitCode = 1;
}
