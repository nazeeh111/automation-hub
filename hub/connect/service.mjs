import { createHmac, randomBytes } from 'node:crypto';
import { attestEngine, checkMcpToken, checkPublicationKey, checkReadKey, managedProject, problem } from './engine.mjs';
import { connectionState, readSettings, saveSettings, stale } from './settings.mjs';

const statusPath = '/api/connect/status';
const savePath = '/api/connect/save';
const fields = new Set(['revision', 'readKey', 'publicationKey', 'mcpToken']);
// Native n8n keys are compact tokens. Restrict their alphabet so a submitted
// secret can never alter the meaning of the private service settings file.
const credential = /^[A-Za-z0-9_.~-]{8,8192}$/;

function keys(body) {
  const result = { readKey: body.readKey, publicationKey: body.publicationKey ?? '', mcpToken: body.mcpToken ?? '' };
  const provided = Object.values(result).filter(value => value !== '');
  if (!result.readKey || provided.some(value => typeof value !== 'string' || !credential.test(value))) {
    throw problem(422, 'connect_credentials', 'Paste the key or token itself, with no spaces or surrounding text.');
  }
  if (new Set(provided).size !== provided.length) {
    throw problem(422, 'connect_credential_roles', 'Use a different credential for each role.');
  }
  return result;
}

export function createConnectRoute({ project = managedProject, env = process.env, docker } = {}) {
  const revisionSecret = randomBytes(32);
  const inspect = () => attestEngine(project, env, docker);
  const revisionOf = (settings, engine) => createHmac('sha256', revisionSecret)
    .update(JSON.stringify([settings.stamp, settings.text, engine?.identity])).digest('hex');

  return async function connectRoute({ path, method, body = {}, directory, role }) {
    if (path !== statusPath && path !== savePath) return undefined;
    if (role !== 'ui') throw problem(403, 'connect_user_only', 'Only the Hub user session can connect n8n.');
    if ((path === statusPath && method !== 'GET') || (path === savePath && method !== 'POST')) {
      throw problem(405, 'connect_method', 'Method not allowed.');
    }

    const engine = await inspect();
    const settings = readSettings(directory);
    const state = connectionState(settings, env, engine);
    const revision = revisionOf(settings, engine);
    if (path === statusPath) return { state, revision, ...(engine && { editorUrl: engine.origin }) };
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(field => !fields.has(field))) {
      throw problem(400, 'connect_fields', 'Use the local connection form to choose the managed instance.');
    }
    if (body.revision !== revision) throw stale();
    if (state === 'configured' || state === 'restart_required') {
      throw problem(409, 'connect_configured', 'The Hub already has n8n settings. Use Advanced setup to review or change them.');
    }
    if (state !== 'ready') {
      throw problem(503, 'connect_engine_unavailable', 'The Hub could not verify its managed local n8n instance. Check that Docker and n8n are running.');
    }
    const credentials = keys(body);
    const recheck = async () => {
      const target = await inspect();
      if (revisionOf(readSettings(directory), target) !== revision) throw stale();
    };
    await checkReadKey(engine.origin, credentials.readKey);
    if (credentials.publicationKey) {
      await recheck();
      await checkPublicationKey(engine.origin, credentials.publicationKey);
    }
    if (credentials.mcpToken) {
      await recheck();
      await checkMcpToken(engine.origin, credentials.mcpToken);
    }
    await recheck();
    saveSettings(directory, settings, env, engine, credentials);
    return { state: 'restart_required', restartRequired: true };
  };
}

export const connectRoute = createConnectRoute();
