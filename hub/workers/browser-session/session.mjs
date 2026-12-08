import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { workerFailure } from '../network.mjs';
import { sessionPaths } from './files.mjs';
import { browserProxy } from './network.mjs';
import { takeoverGuard } from './takeover-guard.mjs';

const sessions = new Map();
const takeoverTimeout = 5 * 60_000;
const browserError = (message, code = 'BROWSER_SESSION_UNAVAILABLE') => workerFailure(code, message, true);

function permits(options, mode, request, resourceType) {
  const url = new URL(request.url);
  if (url.origin !== options.origin || url.search) return false;
  const { pathname } = url;
  if (resourceType === 'Script') return request.method === 'GET' && (options.scriptRoutes ?? []).includes(pathname);
  if (resourceType !== 'Document') return false;
  if (request.method === 'GET') {
    return pathname === options.ready || pathname === options.login || pathname === options.mfa
      || (mode === 'upload' && pathname === options.operation.page);
  }
  return false;
}

async function launch(paths, options, mode) {
  const proxy = await browserProxy(options);
  let context;
  let guard;
  try {
    const { chromium } = await import('playwright');
    const defaults = join(paths.profile, 'Default');
    await mkdir(defaults, { mode: 0o700, recursive: true });
    await writeFile(join(defaults, 'Preferences'), JSON.stringify({
      credentials_enable_service: false,
      profile: { password_manager_enabled: false },
      autofill: { profile_enabled: false, credit_card_enabled: false },
    }), { mode: 0o600, flag: 'wx' }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (mode === 'takeover' || options.scriptRoutes?.length) guard = await takeoverGuard(paths.profile, options, mode);
    const desktop = Object.fromEntries(['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR']
      .filter(key => process.env[key]).map(key => [key, process.env[key]]));
    context = await chromium.launchPersistentContext(paths.profile, {
      headless: mode !== 'takeover', chromiumSandbox: true, timeout: 5_000, proxy: proxy.proxy,
      ...(guard ? { channel: 'chromium' } : {}),
      serviceWorkers: guard ? 'allow' : 'block', javaScriptEnabled: !!options.scriptRoutes?.length, acceptDownloads: false,
      env: { ...desktop, TMPDIR: paths.profile, HOME: paths.profile, PATH: '/usr/bin:/bin' },
      args: ['--disable-background-networking', '--disable-quic', '--disable-sync', '--password-store=basic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', ...guard?.args ?? []],
    });
    context.once('close', proxy.close);
    await context.routeWebSocket('**/*', socket => socket.close());
    const [existing, ...rest] = context.pages();
    const page = existing ?? await context.newPage();
    await Promise.all(rest.map(other => other.close()));
    context.on('page', other => { if (other !== page) void other.close().catch(() => {}); });
    page.setDefaultTimeout(3_000);
    if (guard) {
      await guard.verify(context);
      context.once('close', () => { void guard.close().catch(() => {}); });
      if (mode === 'takeover') return { context, page };
    }
    const cdp = await context.newCDPSession(page);
    let remaining = 100;
    cdp.on('Fetch.requestPaused', event => {
      const { requestId, request, resourceType } = event;
      const allow = remaining-- > 0 && permits(options, mode, request, resourceType);
      void (allow ? cdp.send('Fetch.continueRequest', { requestId })
        : cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })).catch(() => {});
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    return { context, page };
  } catch (failure) {
    proxy.close();
    await context?.close().catch(() => {});
    await guard?.close().catch(() => {});
    throw Object.assign(browserError('The dedicated Chromium window could not start.'), { cause: failure });
  }
}

export async function matchingAccount(page, options, path = options.ready) {
  try {
    return page.url() === options.origin + path
      && (await page.locator(`#${options.accountElement}`).textContent({ timeout: 700 }))?.trim() === options.account;
  } catch { return false; }
}

export async function beginSession(directory, options, identity, mode, signal) {
  signal?.throwIfAborted();
  const paths = await sessionPaths(directory, options);
  const retained = sessions.get(paths.profile);
  if (retained) {
    if (mode === 'takeover' && retained.mode === mode && retained.identity === identity) {
      const browser = await retained.browser;
      await browser.page.bringToFront();
      return retained;
    }
    throw browserError('Another item is using this local browser account.', 'BROWSER_SESSION_BUSY');
  }
  if (sessions.size >= 4) throw browserError('All local browser windows are in use.', 'BROWSER_SESSION_BUSY');
  const record = { mode, identity, paths, directory, browser: launch(paths, options, mode) };
  sessions.set(paths.profile, record);
  let closing;
  let timer;
  const abort = () => { void record.close(); };
  record.close = () => closing ??= (async () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    try { await (await record.browser).context.close(); } catch {}
    if (sessions.get(paths.profile) === record) sessions.delete(paths.profile);
  })();
  try {
    const browser = await record.browser;
    browser.context.once('close', () => { void record.close(); });
    signal?.throwIfAborted();
    signal?.addEventListener('abort', abort, { once: true });
    if (mode === 'takeover') {
      timer = setTimeout(abort, takeoverTimeout).unref();
      await browser.page.goto(options.origin + options.ready);
      if (!await matchingAccount(browser.page, options)
          && browser.page.url() !== options.origin + options.login
          && browser.page.url() !== options.origin + options.mfa) {
        await browser.page.goto(options.origin + options.login);
      }
      await browser.page.bringToFront();
    }
    return record;
  } catch (error) {
    await record.close();
    if (error.code?.startsWith('BROWSER_')) throw error;
    throw Object.assign(browserError('The approved browser page could not be opened.'), { cause: error });
  }
}

export async function finishTakeover(directory, options, identity) {
  const paths = await sessionPaths(directory, options);
  const record = sessions.get(paths.profile);
  if (!record || record.mode !== 'takeover' || record.identity !== identity) return false;
  const browser = await record.browser;
  if (!await matchingAccount(browser.page, options)) return false;
  await record.close();
  return true;
}

export async function closeRunBrowserSessions(directory, runId) {
  await Promise.all([...sessions.values()].filter(record =>
    record.directory === directory && record.mode === 'takeover' && JSON.parse(record.identity)[0] === runId)
    .map(record => record.close()));
}

export async function closeBrowserSessions(directory) {
  await Promise.all([...sessions.values()].filter(record => record.directory === directory).map(record => record.close()));
}
