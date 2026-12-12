import http from 'node:http';
import https from 'node:https';
import { createHash } from 'node:crypto';

const TIMEOUT = 6000;
const MAX_RESPONSE = 16 * 1024 * 1024;
const VERSION = '2025-11-25';
const secretPattern = /^[\x21-\x7e]{8,8192}$/;

export const fault = (code, message, status = 409) => Object.assign(new Error(message), { code, status });

export function configuration(env) {
  const raw = env.HUB_N8N_URL;
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch { throw fault('N8N_URL', 'Set a valid n8n instance URL.'); }
  const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(raw);
  if (!(url.protocol === 'https:' || loopback) || url.username || url.password || url.search || url.hash ||
      !/^(\/[\w-]+)*\/?$/.test(url.pathname) || /\/(?:api\/v\d+|workflow\/[^/]+|mcp-server\/http)\/?$/.test(url.pathname)) {
    throw fault('N8N_URL', 'Use the n8n base URL with HTTPS or HTTP on loopback.');
  }
  const apiKey = env.HUB_N8N_API_KEY || null;
  const mcpToken = env.HUB_N8N_MCP_TOKEN || null;
  if ([apiKey, mcpToken].some(secret => secret && !secretPattern.test(secret))) {
    throw fault('N8N_CREDENTIAL', 'An n8n server credential is malformed.');
  }
  const baseUrl = url.origin + url.pathname.replace(/\/$/, '');
  const logicalId = env.HUB_N8N_INSTANCE_ID;
  if (logicalId && !/^[A-Za-z0-9._-]{1,128}$/.test(logicalId)) {
    throw fault('N8N_INSTANCE', 'Use a safe operator-defined n8n instance identifier.');
  }
  const instanceId = `n8n-${createHash('sha256').update(logicalId ? `operator:${logicalId}` : `endpoint:${baseUrl}`).digest('hex').slice(0, 24)}`;
  return { baseUrl, instanceId, apiKey, mcpToken,
    controls: env.HUB_N8N_CONTROLS === '1', timezone: env.HUB_N8N_TIMEZONE || null,
    scheduleVersion: env.HUB_N8N_SCHEDULE_VERSION || null };
}

// The operator-selected server address is trusted process configuration. No
// browser input, response field, redirect, proxy env or callback changes it.
async function request(config, path, { method = 'GET', headers = {}, body, rpcId } = {}) {
  const url = new URL(config.baseUrl + path);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) {
    headers = { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
  }
  const signal = AbortSignal.timeout(TIMEOUT);
  try {
    const response = await new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      const fixedLocal = url.protocol === 'http:' && url.hostname === 'localhost';
      const lookup = fixedLocal ? (_host, _options, callback) => callback(null, '127.0.0.1', 4) : undefined;
      const outbound = transport.request(url, { method, headers, signal, lookup, autoSelectFamily: false, agent: false }, resolve);
      outbound.once('error', reject);
      outbound.end(payload);
    });
    const status = response.statusCode;
    if (status < 200 || status >= 300) {
      response.destroy();
      const code = status === 401 || status === 403 ? 'N8N_AUTH' : status === 404 ? 'N8N_NOT_FOUND'
        : status === 429 ? 'N8N_RATE_LIMIT' : status >= 300 && status < 400 ? 'N8N_REDIRECT' : 'N8N_REMOTE';
      throw fault(code, 'n8n did not accept the request.', status === 404 || status === 429 ? status : 409);
    }
    const responseHeaders = response.headers;
    if (status === 202 || status === 204) {
      response.destroy();
      return { data: null, headers: responseHeaders };
    }
    const chunks = [];
    let bytes = 0;
    let pending = '';
    const eventStream = responseHeaders['content-type']?.startsWith('text/event-stream');
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > MAX_RESPONSE) throw fault('N8N_LIMIT', 'The n8n response exceeded the read limit.');
      if (!eventStream) { chunks.push(chunk); continue; }
      // Retain incomplete UTF-8 bytes until the complete event arrives.
      pending += chunk.toString('latin1');
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const event = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        const lines = event.split(/\r?\n/).filter(line => line.startsWith('data:'));
        if (!lines.length) continue;
        const json = lines.map(line => line.slice(5).replace(/^ /, '')).join('\n');
        const data = JSON.parse(Buffer.from(json, 'latin1').toString('utf8'));
        if (data.id === rpcId) return { data, headers: responseHeaders };
      }
    }
    if (eventStream) throw fault('N8N_MCP', 'n8n did not send an MCP response.');
    return { data: Buffer.concat(chunks).toString('utf8'), headers: responseHeaders };
  } catch (error) {
    if (error.status) throw error;
    throw fault('N8N_UNAVAILABLE', 'The configured n8n endpoint did not complete the request.');
  }
}

function json(text) {
  if (typeof text !== 'string') return text;
  try { return JSON.parse(text); } catch { throw fault('N8N_RESPONSE', 'n8n returned invalid JSON.'); }
}

export async function api(config, path, { method, body, idempotencyKey } = {}) {
  if (!config.apiKey) throw fault('N8N_API_KEY', 'Configure an n8n Public API key.');
  const { data } = await request(config, `/api/v1${path}`, {
    method, body, headers: { Accept: 'application/json', 'X-N8N-API-KEY': config.apiKey,
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
  });
  return json(data);
}

export async function installedAPI(config) {
  try {
    const response = await api(config, '/discover');
    const operations = Object.values(response?.data?.resources ?? {}).flatMap(resource =>
      (resource?.endpoints ?? []).map(endpoint => endpoint.operationId));
    if (!Array.isArray(response?.data?.scopes)) throw fault('N8N_SCHEMA', 'n8n did not report API-key capabilities.');
    return { state: 'ready', source: 'discovery', operations: operationNames(operations) };
  } catch (error) {
    if (!['N8N_NOT_FOUND', 'N8N_RESPONSE'].includes(error.code)) throw error;
    // Older instances expose the installed schema through Swagger UI. Parse
    // only its JSON document; never execute the server-supplied JavaScript.
    const { data } = await request(config, '/api/v1/docs/swagger-ui-init.js');
    const match = /"swaggerDoc": (\{[\s\S]*?\n  \}),\n  "customOptions"/.exec(data);
    const schema = match && json(match[1]);
    if (!schema?.paths) throw fault('N8N_SCHEMA', 'The installed n8n API schema was unavailable.');
    const operations = Object.values(schema.paths).flatMap(route => Object.values(route).map(item => item?.operationId));
    return { state: 'unverified', source: 'schema', operations: operationNames(operations) };
  }
}

function operationNames(names) {
  return [...new Set(names.filter(name => typeof name === 'string' && /^(?:get|publish|unpublish|activate|deactivate|stop|retry)(?:Deprecated)?(?:Workflow|Execution)[A-Za-z]*$/.test(name)))].sort();
}

export async function withMCP(config, operation) {
  if (!config.mcpToken) throw fault('N8N_MCP_TOKEN', 'Configure an n8n native MCP token.');
  let protocol;
  let sessionId;
  let sequence = 0;
  const endpoint = '/mcp-server/http';
  const headers = () => ({
    Accept: 'application/json, text/event-stream', Authorization: `Bearer ${config.mcpToken}`,
    ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}),
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  });
  const rpc = async (method, params, notification = false) => {
    const id = notification ? undefined : ++sequence;
    const { data, headers: responseHeaders } = await request(config, endpoint, {
      method: 'POST', headers: headers(), rpcId: id, body: { jsonrpc: '2.0', id, method, params },
    });
    if (notification) return;
    const envelope = json(data);
    if (envelope?.id !== id || envelope?.error || !envelope?.result) {
      throw fault('N8N_MCP', 'The native n8n MCP request was rejected.');
    }
    if (method === 'initialize') sessionId = responseHeaders['mcp-session-id'];
    return envelope.result;
  };
  try {
    const initialized = await rpc('initialize', {
      protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'Automation Hub', version: '1.3.0' },
    });
    if (![VERSION, '2025-06-18', '2025-03-26'].includes(initialized.protocolVersion)) {
      throw fault('N8N_MCP', 'n8n negotiated an unsupported MCP protocol version.');
    }
    protocol = initialized.protocolVersion;
    await rpc('notifications/initialized', undefined, true);
    return await operation(rpc);
  } finally {
    if (sessionId) await request(config, endpoint, { method: 'DELETE', headers: headers() }).catch(() => {});
  }
}

export async function mcpTools(rpc) {
  const tools = new Map();
  const cursors = new Set();
  let cursor;
  for (let page = 0; page < 10; page++) {
    const result = await rpc('tools/list', cursor ? { cursor } : {});
    if (!Array.isArray(result.tools)) throw fault('N8N_MCP', 'n8n did not return a tool list.');
    for (const tool of result.tools) {
      if (typeof tool?.name === 'string' && /^[a-z][a-z_]{0,80}$/.test(tool.name)) tools.set(tool.name, tool.inputSchema);
    }
    cursor = result.nextCursor;
    if (cursor == null || cursor === '') return tools;
    if (typeof cursor !== 'string' || cursor.length > 8192 || cursors.has(cursor)) {
      throw fault('N8N_MCP', 'The n8n MCP tool list returned an invalid page cursor.');
    }
    cursors.add(cursor);
  }
  throw fault('N8N_MCP', 'The n8n MCP tool list exceeded the page limit.');
}

export async function mcpTool(rpc, name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  if (result.isError) throw fault('N8N_MCP', 'The native n8n tool declined this request.');
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.find(item => item.type === 'text')?.text;
  return json(text);
}
