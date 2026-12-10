import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';

const decoder = new TextDecoder('utf-8', { fatal: true });
const owningStates = new Set(['current', 'in-progress', 'draft']);
export const writerStates = new Set(['draft', 'current', 'historical', 'retired']);
const provenanceFields = ['source_kind', 'source_revision', 'source_sha256', 'event_date'];
const noteId = /^[a-z0-9][a-z0-9-]{1,100}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const ownFile = stat => stat.isFile() && stat.uid === BigInt(process.getuid()) && stat.nlink === 1n;
const sameFile = (a, b) => ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(name => a[name] === b[name]);

export class KnowledgeError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function stale() {
  return new KnowledgeError(409, 'The project context changed. Read it again before using it.', 'KNOWLEDGE_STALE');
}

export async function readOwnerFile(path, limit, { privateFile = false } = {}) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!ownFile(before) || before.size > BigInt(limit) || (privateFile && (before.mode & 0o7777n) !== 0o600n)) {
      throw new Error('Expected a bounded owner-controlled regular file.');
    }
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== bytes.length - 1 || !sameFile(before, await file.stat({ bigint: true }))
        || !sameFile(before, await lstat(path, { bigint: true }))) throw stale();
    const content = bytes.subarray(0, offset);
    return { content, sha256: hash(content) };
  } finally {
    await file.close();
  }
}

export const canonicalPath = value => typeof value === 'string' && isAbsolute(value) && normalize(value) === value
  && !/[\u0000-\u001f\u007f]/.test(value);
export function inside(root, path) {
  const part = relative(root, path);
  return part !== '' && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

function projectNote(path) {
  if (typeof path !== 'string' || path.length > 240 || /[\\\u0000-\u001f\u007f]/.test(path)) return false;
  const [folder, ...parts] = path.split('/');
  return folder === 'Projects' && parts.length > 0 && path.endsWith('.md')
    && parts.every(part => part && !part.startsWith('.'));
}

function exactFields(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export async function loadPolicy(directory) {
  const path = join(directory, 'obsidian-policy.json');
  try {
    await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  try {
    const { content, sha256 } = await readOwnerFile(path, 32_768, { privateFile: true });
    const policy = JSON.parse(decoder.decode(content));
    if (!exactFields(policy, ['version', 'vault', 'owner', 'projects']) || policy.version !== 1
        || !canonicalPath(policy.vault) || typeof policy.owner !== 'string' || !policy.owner.trim()
        || !Array.isArray(policy.projects) || !policy.projects.length || policy.projects.length > 16) {
      throw new Error('Invalid policy');
    }
    const ids = new Set();
    const notes = new Set();
    for (const project of policy.projects) {
      if (!exactFields(project, ['note', 'noteId', 'scope', 'label', 'evidenceRoot'])
          || typeof project.noteId !== 'string' || !noteId.test(project.noteId)
          || !projectNote(project.note) || !canonicalPath(project.evidenceRoot)
          || policy.vault === project.evidenceRoot || inside(policy.vault, project.evidenceRoot)
          || inside(project.evidenceRoot, policy.vault)
          || typeof project.label !== 'string' || !project.label.trim() || project.label.length > 100
          || typeof project.scope !== 'string' || !project.scope.trim() || project.scope.length > 240
          || ids.has(project.noteId) || notes.has(project.note)) throw new Error('Invalid project grant');
      ids.add(project.noteId);
      notes.add(project.note);
    }
    if (await realpath(policy.vault) !== policy.vault) throw new Error('Symlink vault');
    const root = await lstat(policy.vault, { bigint: true });
    if (!root.isDirectory() || root.uid !== BigInt(process.getuid())) throw new Error('Invalid vault');
    return { ...policy, sha256 };
  } catch (error) {
    if (error instanceof KnowledgeError) throw error;
    throw new KnowledgeError(503, 'Check the Obsidian policy and vault access.', 'KNOWLEDGE_POLICY');
  }
}

function frontmatter(bytes) {
  const raw = decoder.decode(bytes);
  const header = raw.startsWith('---\n') && raw.indexOf('\n---\n', 4);
  if (!header || header < 4) throw new Error('Missing frontmatter');
  const fields = Object.create(null);
  for (const line of raw.slice(4, header).split('\n')) {
    const scalar = /^([A-Za-z_][\w-]*):(?: (.*))?$/.exec(line);
    if (!scalar) continue;
    const [, key, value = ''] = scalar;
    if (Object.hasOwn(fields, key)) throw new Error('Duplicate frontmatter field');
    fields[key] = value.startsWith('"') ? JSON.parse(value)
      : value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1).replaceAll("''", "'") : value;
  }
  return { fields, body: raw.slice(header + 5) };
}

export async function readProject(directory, id) {
  const policy = await loadPolicy(directory);
  if (!policy) throw new KnowledgeError(404, 'Obsidian is not connected.', 'KNOWLEDGE_DISABLED');
  const grant = policy.projects.find(project => project.noteId === id);
  if (!grant) throw new KnowledgeError(404, 'That project note is outside the approved scope.', 'KNOWLEDGE_SCOPE');
  const path = join(policy.vault, grant.note);
  try {
    if (await realpath(path) !== path) throw new Error('Symlink note');
    const file = await readOwnerFile(path, 131_072);
    const { fields, body } = frontmatter(file.content);
    if (fields.note_id !== id || fields.scope !== grant.scope || fields.owner !== policy.owner
        || !owningStates.has(fields.state) || !/^[1-9][0-9]*$/.test(fields.generation)
        || !Number.isSafeInteger(Number(fields.generation))) {
      throw new KnowledgeError(409, 'The note no longer matches the approved owning scope.', 'KNOWLEDGE_SCOPE');
    }
    if (await realpath(path) !== path || (await loadPolicy(directory))?.sha256 !== policy.sha256) throw stale();
    return {
      grant, state: fields.state, body,
      generation: Number(fields.generation), sha256: file.sha256, policySha256: policy.sha256,
      observedAt: new Date().toISOString(),
      provenance: Object.fromEntries(provenanceFields.filter(name => typeof fields[name] === 'string' && fields[name].length <= 240)
        .map(name => [name, fields[name]])),
    };
  } catch (error) {
    if (error instanceof KnowledgeError) throw error;
    throw new KnowledgeError(409, 'The approved note could not be verified. Check it in Obsidian.', 'KNOWLEDGE_NOTE');
  }
}
