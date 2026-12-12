import { createHmac, randomBytes } from 'node:crypto';
import { attestEngine, checkReadKey, managedProject, problem } from './engine.mjs';
import { mcpTools, withMCP } from '../n8n/client.mjs';
import { authorConfig, isolatedN8n } from '../author/n8n.mjs';
import { canReplaceKey, connectionState, mcpConnectionState, publicationState, readSettings, saveMcpConnection, savePublication, saveSettings, stale } from './settings.mjs';

const statusPath = '/api/connect/status';
const savePath = '/api/connect/save';
const publicationPath = '/api/connect/publication';
const mcpPath = '/api/connect/mcp';
// Native n8n keys are compact tokens. Restrict their alphabet so a submitted
// secret can never alter the meaning of the private service settings file.
const credential = /^[A-Za-z0-9_.~-]{8,8192}$/;

export function createConnectRoute({ project = managedProject, env = process.env, docker, verifyPublisher = isolatedN8n } = {}) {
  const revisionSecret = randomBytes(32);
  const inspect = () => attestEngine(project, env, docker);
  const revisionOf = (settings, engine, name) => createHmac('sha256', revisionSecret)
    .update(JSON.stringify([name, settings.stamp, settings.text, engine?.identity])).digest('hex');

  return async function connectRoute({ path, method, body = {}, directory, role, isReservedCredential }) {
    const mcp = path === mcpPath;
    const publication = path === publicationPath;
    if (!mcp && !publication && path !== statusPath && path !== savePath) return undefined;
    if (role !== 'ui') throw problem(403, 'connect_user_only', 'Only the Hub user session can connect n8n.');
    if (((publication || mcp) && !['GET', 'POST'].includes(method)) || (path === statusPath && method !== 'GET') || (path === savePath && method !== 'POST')) {
      throw problem(405, 'connect_method', 'Method not allowed.');
    }

    const engine = await inspect();
    const settings = readSettings(directory);
    const state = (mcp ? mcpConnectionState : publication ? publicationState : connectionState)(settings, env, engine);
    const name = mcp ? 'HUB_N8N_MCP_TOKEN' : publication ? 'HUB_AUTHOR_N8N_API_KEY' : 'HUB_N8N_API_KEY';
    const revision = revisionOf(settings, engine, name);
    const canReplace = state === 'configured' && canReplaceKey(settings, env, engine, name);
    const status = { state, revision, ...(engine && { editorUrl: engine.origin }), ...(state === 'configured' && { canReplace }) };
    if (method === 'GET') return status;
    if (typeof isReservedCredential !== 'function') {
      throw problem(503, 'connect_guard_unavailable', 'Reopen Automation Hub to verify local credentials before connecting.');
    }
    const keyField = mcp ? 'mcpToken' : publication ? 'publicationKey' : 'readKey';
    const fields = new Set(['revision', keyField]);
    if (!mcp && body?.replace === true) fields.add('replace');
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(field => !fields.has(field))) {
      throw problem(400, 'connect_fields', 'Use the local connection form to choose the managed instance.');
    }
    if (body.revision !== revision) throw stale();
    const checkCurrent = async () => {
      const target = await inspect();
      if (revisionOf(readSettings(directory), target, name) !== revision) throw stale();
    };
    if (mcp) {
      if (state !== 'ready' && !canReplace) {
        throw problem(409, 'connect_mcp_unavailable', 'Connect the managed n8n workflow library before adding its native MCP token.');
      }
      const token = body.mcpToken;
      if (typeof token !== 'string' || !credential.test(token)) {
        throw problem(422, 'connect_mcp_token', 'Paste the full native n8n MCP access token without surrounding text.');
      }
      const otherKeys = [env, settings.values].flatMap(source => [source.HUB_N8N_API_KEY, source.HUB_AUTHOR_N8N_API_KEY]);
      if (otherKeys.includes(token) || await isReservedCredential(token)) {
        throw problem(422, 'connect_mcp_separate_key', 'Use the native MCP access token from n8n Instance-level MCP settings.');
      }
      await checkReadKey(engine.origin, settings.values.HUB_N8N_API_KEY || env.HUB_N8N_API_KEY);
      await checkCurrent();
      try {
        await withMCP({ baseUrl: engine.origin, mcpToken: token }, mcpTools);
      } catch (error) {
        throw problem(error.code === 'N8N_AUTH' ? 422 : 502, 'connect_mcp_verify',
          'The managed n8n MCP server could not verify this access token. Check Instance-level MCP and try again.');
      }
      await checkCurrent();
      if (token === env.HUB_N8N_MCP_TOKEN) return status;
      saveMcpConnection(directory, settings, env, engine, token, state);
      return { state: 'restart_required' };
    }
    const replace = body.replace === true;
    if (replace && !canReplace) throw stale();
    if (!replace && (state === 'configured' || state === 'restart_required')) {
      throw problem(409, 'connect_configured', 'The Hub already has n8n settings. Use Advanced setup to review or change them.');
    }
    if (!replace && state !== 'ready') {
      throw problem(503, 'connect_engine_unavailable', 'The Hub could not verify its managed local n8n instance. Check that Docker and n8n are running.');
    }
    const readKey = body[keyField];
    if (typeof readKey !== 'string' || !credential.test(readKey)) {
      throw problem(422, 'connect_credentials', publication ? 'Paste the full n8n publication key without spaces or surrounding text.' : 'Paste the full n8n read key without spaces or surrounding text.');
    }
    if (await isReservedCredential(readKey)) {
      throw problem(422, 'connect_credentials', 'Use an n8n API key, separate from the Hub’s local access tokens.');
    }
    if (publication) {
      const otherKeys = [env, settings.values].flatMap(source => [source.HUB_N8N_API_KEY, source.HUB_N8N_MCP_TOKEN]);
      if (otherKeys.includes(readKey)) throw problem(422, 'publication_separate_key', 'Create a separate n8n key for Studio publication.');
      const config = authorConfig({ HUB_AUTHOR_N8N_URL: engine.origin, HUB_AUTHOR_N8N_CONTAINER: `${managedProject}-n8n-1`, HUB_AUTHOR_N8N_API_KEY: readKey });
      await verifyPublisher(config);
    } else {
      if ([env.HUB_AUTHOR_N8N_API_KEY, settings.values.HUB_AUTHOR_N8N_API_KEY,
        env.HUB_N8N_MCP_TOKEN, settings.values.HUB_N8N_MCP_TOKEN].includes(readKey)) {
        throw problem(422, 'publication_separate_key', 'Create a separate n8n key for observation.');
      }
      await checkReadKey(engine.origin, readKey);
    }
    await checkCurrent();
    if (replace && readKey === env[name]) return status;
    (publication ? savePublication : saveSettings)(directory, settings, env, engine, readKey, replace);
    return { state: 'restart_required', restartRequired: true };
  };
}

export const connectRoute = createConnectRoute();
