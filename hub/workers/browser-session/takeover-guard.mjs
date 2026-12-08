import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The visible browser enforces the takeover allowlist itself. No request
// interceptor in Hub reads (or transports) the login or MFA form body.
export async function takeoverGuard(profile, options, mode) {
  const { origin, login, mfa, ready, scriptRoutes = [], operation } = options;
  const extension = await mkdtemp(join(profile, '.takeover-guard-'));
  const auth = [login, ...(mfa ? [mfa] : [])];
  const read = [ready, ...auth, ...(mode === 'upload' ? [operation.page] : [])];
  const write = mode === 'takeover' ? auth : [];
  const matches = routes => `^${escape(origin)}(${routes.map(escape).join('|')})$`;
  const allow = (id, method, routes, resourceType) => ({
    id, priority: 2, action: { type: 'allow' },
    condition: { regexFilter: matches(routes), isUrlFilterCaseSensitive: true, requestMethods: [method], resourceTypes: [resourceType] },
  });
  const rules = [
    { id: 1, priority: 1, action: { type: 'block' }, condition: { regexFilter: '^(https?|wss?)://' } },
    { id: 2, priority: 1, action: { type: 'block' }, condition: { regexFilter: '^(https?|wss?)://', resourceTypes: ['main_frame'] } },
    allow(3, 'get', read, 'main_frame'),
    ...(write.length ? [allow(4, 'post', write, 'main_frame')] : []),
    ...(scriptRoutes.length ? [allow(5, 'get', scriptRoutes, 'script')] : []),
    {
      id: 6, priority: 3,
      condition: { regexFilter: matches([...read, ...write]), isUrlFilterCaseSensitive: true, resourceTypes: ['main_frame'] },
      action: { type: 'modifyHeaders', responseHeaders: [{
        header: 'Content-Security-Policy', operation: 'append',
        value: `default-src 'none'; script-src ${scriptRoutes.length ? "'self'" : "'none'"}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      }] },
    },
  ];
  const close = () => rm(extension, { recursive: true, force: true });
  try {
    const manifest = {
      manifest_version: 3, name: 'Hub local browser boundary', version: '1.0.0',
      permissions: ['declarativeNetRequest', 'declarativeNetRequestFeedback'],
      host_permissions: [`${new URL(origin).protocol}//${new URL(origin).hostname}/*`],
      declarative_net_request: { rule_resources: [{ id: 'guard', enabled: true, path: 'rules.json' }] },
      background: { service_worker: 'ready.js' },
    };
    await Promise.all([
      writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600, flag: 'wx' }),
      writeFile(join(extension, 'rules.json'), JSON.stringify(rules), { mode: 0o600, flag: 'wx' }),
      writeFile(join(extension, 'ready.js'), 'chrome.runtime.onInstalled.addListener(() => {});\n', { mode: 0o600, flag: 'wx' }),
    ]);
    return {
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
      async verify(context) {
        const service = context.serviceWorkers().find(worker => worker.url().startsWith('chrome-extension://'))
          ?? await context.waitForEvent('serviceworker', { predicate: worker => worker.url().startsWith('chrome-extension://'), timeout: 2500 });
        const match = async (url, method, type = 'main_frame') => service.evaluate(async ({ url, method, type }) => {
          const { matchedRules } = await chrome.declarativeNetRequest.testMatchOutcome({ url, type, method });
          return matchedRules.filter(rule => rule.rulesetId === 'guard').map(rule => rule.ruleId);
        }, { url, method, type });
        const readyRules = await match(origin + ready, 'get');
        const writeRules = write.length ? await match(origin + write[0], 'post') : [];
        const deniedRules = await match(origin + ready, 'post');
        const otherRules = await match('https://outside.invalid/not-allowed', 'get');
        const scriptRules = scriptRoutes.length ? await match(origin + scriptRoutes[0], 'get', 'script') : [];
        // The hypothetical request reports the response-header rule when a
        // navigation is allowed. A blocked request never reaches that rule.
        if (!readyRules.includes(6) || (write.length && !writeRules.includes(6))
            || !deniedRules.includes(2) || !otherRules.includes(2)
            || (scriptRoutes.length && !scriptRules.includes(5))) {
          throw new Error('Chromium boundary rules did not load');
        }
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
