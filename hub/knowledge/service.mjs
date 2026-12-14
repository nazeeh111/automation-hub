import { KnowledgeError, loadPolicy, readProject } from './vault.mjs';

export async function knowledgeRoute({ directory, method, path, role }) {
  if (role !== 'ui') throw new KnowledgeError(403, 'Operator session required.');
  if (method !== 'GET') throw new KnowledgeError(405, 'Method not allowed.');
  if (path === '/api/knowledge') {
    const policy = await loadPolicy(directory);
    return { projects: policy?.projects.map(({ noteId, label }) => ({ noteId, label })) ?? [] };
  }
  const noteId = /^\/api\/knowledge\/([a-z0-9][a-z0-9-]{1,100})$/.exec(path)?.[1];
  if (!noteId) return;
  const { grant, ...snapshot } = await readProject(directory, noteId);
  return { noteId, note: grant.note, scope: grant.scope, ...snapshot };
}
