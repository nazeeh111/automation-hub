const storageKey = 'automation-hub-session';

function bootstrapSession() {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const launchedSession = fragment.get('session');
  if (fragment.has('session')) {
    // Remove the credential from the current history entry before making any requests.
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
    try {
      if (launchedSession) window.sessionStorage.setItem(storageKey, launchedSession);
    } catch {
      // A browser with storage disabled can still use the current document.
    }
  }
  if (launchedSession) return launchedSession;
  try {
    return window.sessionStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

const session = bootstrapSession();
export const hasSession = Boolean(session);

export async function api(path, options = {}) {
  const url = new URL(path, window.location.origin);
  if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/') || url.hash) {
    throw new Error('Invalid Hub API address');
  }
  const headers = new Headers(options.headers);
  if (session) headers.set('Authorization', `Bearer ${session}`);
  headers.set('Accept', 'application/json');

  let body = options.body;
  if (body && Object.getPrototypeOf(body) === Object.prototype) body = JSON.stringify(body);
  if (typeof body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, {
    ...options,
    headers,
    body,
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  });
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const message = data?.message || data?.error?.message || data?.error;
    const error = new Error(
      response.status === 401 ? 'The local session is no longer valid. Reopen Automation Hub from its launcher.'
        : typeof message === 'string' ? message : `Request failed (${response.status})`
    );
    error.status = response.status;
    error.code = data?.code ?? data?.error?.code;
    throw error;
  }
  if (data === null && response.status !== 204) throw new Error('The Hub returned an invalid response');
  return data;
}
