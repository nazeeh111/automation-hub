import { link, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { canonicalPath, inside, readOwnerFile, readProject, stale, writerStates } from './vault.mjs';

const credential = /(?:sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/;

async function checkedProjectPath(root, path, exists = true) {
  if (!canonicalPath(path) || !inside(root, path)) throw new Error('Use absolute paths in the approved evidence directory.');
  const directory = exists ? path : dirname(path);
  if (await realpath(directory) !== directory) throw new Error('Symlinks are unavailable for a sourced handoff.');
}

function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

export async function prepareHandoff(directory, id, inputPath, outputPath) {
  const snapshot = await readProject(directory, id);
  const { grant } = snapshot;
  if (!writerStates.has(snapshot.state)) throw new Error('The installed Stack+ writer does not accept this owning note state. Keep the sourced decision in the project until the writer can accept it.');
  const root = grant.evidenceRoot;
  await checkedProjectPath(root, inputPath);
  await checkedProjectPath(root, outputPath, false);
  const { content } = await readOwnerFile(inputPath, 128_000, { privateFile: true });
  const input = JSON.parse(content);
  if (input.expected_generation !== snapshot.generation || input.expected_sha256 !== snapshot.sha256
      || input.expected_policy_sha256 !== snapshot.policySha256) throw stale();
  if (typeof input.body !== 'string' || !input.body.trim() || Buffer.byteLength(input.body) > 32_768
      || typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 500
      || typeof input.source_revision !== 'string' || !input.source_revision.trim() || input.source_revision.length > 240
      || !validDate(input.event_date) || credential.test(JSON.stringify(input))) throw new Error('Invalid sourced decision or result.');
  await checkedProjectPath(root, input.source);
  if (input.source === inputPath || /^(?:\..*|auth\.json|opencode\.jsonc?|config\.toml|credentials.*|secrets.*|.+\.(?:key|pem))$/i.test(basename(input.source))) {
    throw new Error('Use a separate evidence artifact with no credentials.');
  }
  const { sha256 } = await readOwnerFile(input.source, 64 * 1024 * 1024);
  if (sha256 !== input.source_sha256) throw new Error('The reviewed evidence changed. Check its exact bytes and revision again.');
  const current = await readProject(directory, id);
  if (current.sha256 !== snapshot.sha256 || current.policySha256 !== snapshot.policySha256) throw stale();
  const candidate = {
    version: 1, note: grant.note, note_id: grant.noteId, scope: grant.scope,
    source_kind: 'file', source: input.source, source_sha256: sha256,
    source_revision: input.source_revision, event_date: input.event_date,
    expected_generation: snapshot.generation, expected_sha256: snapshot.sha256,
    body: input.body, reason: input.reason,
  };
  const temporary = join(dirname(outputPath), '.obsidian-handoff-' + randomBytes(12).toString('hex'));
  await writeFile(temporary, JSON.stringify(candidate, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    await link(temporary, outputPath);
  } finally {
    await rm(temporary);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, directory, id, input, output, ...rest] = process.argv.slice(2);
    if (!canonicalPath(directory) || !id || rest.length) throw new Error('Use an absolute Hub data directory and approved note ID.');
    if (command === 'snapshot' && !input) {
      const { grant, ...snapshot } = await readProject(directory, id);
      console.log(JSON.stringify({ note: grant.note, scope: grant.scope, ...snapshot }, null, 2));
    } else if (command === 'prepare' && input && output) {
      await prepareHandoff(directory, id, input, output);
      console.log('Prepared private candidate for the canonical Stack+ writer.');
    } else {
      throw new Error('Use snapshot HUB_DATA_DIR NOTE_ID or prepare HUB_DATA_DIR NOTE_ID INPUT OUTPUT.');
    }
  } catch (error) {
    console.error(error.code && !error.status ? 'Could not prepare the local Obsidian handoff.' : error.message);
    process.exitCode = 1;
  }
}
