import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { desktopClient, failure, readGrant, updateGrant } from './private.mjs';
import { calendarClient, exchange, linkedAccount, SCOPES } from './provider.mjs';

const browser = promisify(execFile);
const host = '127.0.0.1';
const callbackPath = '/';
const openSystemBrowser = url => browser('/usr/bin/open', [url], { timeout: 10_000 });

function matchesState(received, expected) {
  const supplied = Buffer.from(received ?? '');
  const compare = Buffer.from(expected);
  return supplied.length === compare.length && timingSafeEqual(supplied, compare);
}

function reply(response, status, text) {
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    Connection: 'close',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(text);
}

export function writeSignIn({ endpoints, openBrowser = openSystemBrowser, signInTimeoutMs = 180_000 }) {
  const flows = new Map();

  async function cancel(directory) {
    const current = flows.get(directory);
    flows.delete(directory);
    current?.stop?.();
    await current?.exchange;
  }

  async function status(directory, account) {
    const flow = flows.get(directory);
    const result = {
      setupAvailable: false,
      configured: false,
      signIn: flow?.signIn ?? null,
      error: flow?.error ?? null,
    };
    for (const [key, read] of [['setupAvailable', desktopClient], ['configured', readGrant]]) {
      try {
        const file = await read(directory);
        result[key] = Boolean(file);
        if (key === 'configured' && file && account && file.account !== account) {
          result.configured = false;
          result.error = 'This Hub has Google Calendar changes linked to another account. Sign in to the original account.';
        }
      } catch (error) {
        result.error = error.message;
      }
    }
    return result;
  }

  async function begin(directory, { confirmed } = {}, state) {
    if (confirmed !== true) throw failure(400, 'Confirm Google Calendar write access before signing in.');
    if (flows.get(directory)?.signIn === 'waiting') throw failure(409, 'Google sign-in is already in progress.');
    const client = await desktopClient(directory);
    if (!client) throw failure(409, 'Add the private Google Desktop app client JSON before signing in.');
    const expectedAccount = state?.account ?? (await readGrant(directory))?.account;
    if (flows.get(directory)?.signIn === 'waiting') throw failure(409, 'Google sign-in is already in progress.');

    const nonce = randomBytes(32).toString('base64url');
    const verifier = randomBytes(64).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    let redirect;
    let timer;
    const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, handle);
    server.maxHeadersCount = 25;
    const flow = {
      signIn: 'waiting',
      stop() {
        clearTimeout(timer);
        server.close();
        server.closeIdleConnections();
      },
    };
    flows.set(directory, flow);

    function finish(signIn, error) {
      flow.stop();
      if (flows.get(directory) === flow) flows.set(directory, { signIn, error });
    }

    async function complete(code, response) {
      try {
        const token = await exchange(endpoints, {
          ...client, code, code_verifier: verifier, redirect_uri: redirect, grant_type: 'authorization_code',
        }, { interactive: true });
        const account = await linkedAccount(calendarClient(endpoints, token.access_token));
        if (expectedAccount && account !== expectedAccount) {
          throw failure(409, 'This Hub has Google Calendar changes linked to another account. Sign in to the original account.');
        }
        if (flows.get(directory) !== flow) {
          reply(response, 409, 'Google Calendar sign-in was cancelled. Return to Automation Hub.');
          return;
        }
        await updateGrant(directory, { ...client, refresh_token: token.refresh_token, account });
        finish('connected', null);
        reply(response, 200, 'Google Calendar is connected. Return to Automation Hub.');
      } catch (error) {
        finish('failed', error.status ? error.message : 'Google Calendar sign-in failed. Try again from Automation Hub.');
        reply(response, 400, 'Google Calendar sign-in did not finish. Return to Automation Hub.');
      }
    }

    function handle(request, response) {
      let url;
      try {
        if (!redirect || request.headers.host !== new URL(redirect).host || request.method !== 'GET'
          || !request.url.startsWith('/') || request.url.startsWith('//')) throw new Error();
        url = new URL(request.url, redirect);
        if (url.origin !== new URL(redirect).origin || url.pathname !== callbackPath
          || url.searchParams.getAll('state').length !== 1 || !matchesState(url.searchParams.get('state'), nonce)
          || flow.exchange || flows.get(directory) !== flow) throw new Error();
      } catch {
        reply(response, 400, 'Invalid Google Calendar sign-in callback.');
        return;
      }
      const code = url.searchParams.get('code');
      if (url.searchParams.has('error') || !code || code.length > 8192 || url.searchParams.getAll('code').length !== 1) {
        finish('failed', 'Google Calendar sign-in was declined or incomplete.');
        reply(response, 400, 'Google Calendar sign-in was incomplete. Return to Automation Hub.');
        return;
      }
      flow.stop();
      flow.exchange = complete(code, response);
    }

    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, host, resolve);
      });
      redirect = `http://${host}:${server.address().port}`;
      timer = setTimeout(() => finish('failed', 'Google Calendar sign-in timed out. Try again from Automation Hub.'), signInTimeoutMs);
      timer.unref();
      server.unref();
      const url = new URL(endpoints.authorization);
      url.search = new URLSearchParams({
        client_id: client.client_id, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(' '),
        state: nonce, code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent select_account',
        include_granted_scopes: 'false',
      });
      await openBrowser(url.toString());
      return { signIn: 'waiting' };
    } catch {
      const message = 'Automation Hub could not open Google sign-in in the system browser.';
      finish('failed', message);
      throw failure(502, message);
    }
  }

  async function disconnect(directory) {
    await cancel(directory);
    await updateGrant(directory, null);
    return { removed: true };
  }

  return { status, begin, disconnect };
}
