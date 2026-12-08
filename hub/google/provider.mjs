import { createHash } from 'node:crypto';
import { failure } from './private.mjs';

const root = 'https://www.googleapis.com/auth/';
export const SCOPES = [`${root}calendar.events.owned`, `${root}calendar.calendarlist.readonly`];

export const production = {
  authorization: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  calendar: 'https://www.googleapis.com/calendar/v3/',
};

function authFailure() {
  return failure(409, 'Google authorization is unavailable. Sign in again with the original Google account.');
}

export function providerFailure(httpStatus) {
  const error = [401, 403].includes(httpStatus) ? authFailure()
    : failure(502, 'Google sync could not finish. The last synced calendar and queued changes are still available.');
  error.httpStatus = httpStatus;
  return error;
}

async function request(url, options, deadline) {
  try {
    const timeout = AbortSignal.timeout(15_000);
    const signal = deadline ? AbortSignal.any([timeout, deadline]) : timeout;
    return await fetch(url, { ...options, redirect: 'error', signal });
  } catch {
    throw providerFailure();
  }
}

async function responseJSON(response) {
  try {
    const value = await response.json();
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Provider bodies can contain credentials and calendar data.
  }
  throw providerFailure();
}

export async function exchange(endpoints, fields, { interactive = false } = {}) {
  const response = await request(endpoints.token, { method: 'POST', body: new URLSearchParams(fields) });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if ([400, 401, 403].includes(response.status)) throw authFailure();
    throw providerFailure(response.status);
  }
  const token = await responseJSON(response);
  const scopes = typeof token.scope === 'string' ? token.scope.split(/\s+/).filter(Boolean) : null;
  if (typeof token.access_token !== 'string' || !/^[!-~]{1,4096}$/.test(token.access_token)
    || ((interactive || scopes) && (!SCOPES.every(scope => scopes?.includes(scope))
      || scopes.some(scope => scope.startsWith(`${root}calendar`) && !SCOPES.includes(scope))))
    || (interactive && !token.refresh_token)
    || (token.refresh_token !== undefined
      && (typeof token.refresh_token !== 'string' || !/^[!-~]{1,4096}$/.test(token.refresh_token)))) {
    throw authFailure();
  }
  return token;
}

export function calendarClient(endpoints, accessToken, deadline) {
  return async (path, params = {}, { method = 'GET', body, etag } = {}) => {
    const url = new URL(path, endpoints.calendar);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const headers = { Authorization: `Bearer ${accessToken}` };
    if (body) headers['Content-Type'] = 'application/json';
    if (etag) headers['If-Match'] = etag;
    const response = await request(url, { method, headers, body: body && JSON.stringify(body) }, deadline);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw providerFailure(response.status);
    }
    return response.status === 204 ? null : responseJSON(response);
  };
}

export async function linkedAccount(call) {
  const primary = await call('users/me/calendarList/primary', { fields: 'id,primary,accessRole' });
  if (primary?.primary !== true || primary.accessRole !== 'owner' || typeof primary.id !== 'string' || !primary.id) {
    throw authFailure();
  }
  return createHash('sha256').update(primary.id).digest('hex');
}
