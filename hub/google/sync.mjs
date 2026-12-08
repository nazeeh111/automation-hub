import { DAY, validZone } from '../calendar/dates.mjs';
import {
  acknowledge, calendarDefaults, eventBody, eventFields, googleRecord, markConflict, validState, writeMatches,
} from './events.mjs';
import { failure, readGrant, updateGrant } from './private.mjs';
import { calendarClient, exchange, linkedAccount } from './provider.mjs';

const eventsPath = 'calendars/primary/events';
const listFields = `nextPageToken,nextSyncToken,timeZone,defaultReminders,items(${eventFields})`;

function invalidPage() {
  return failure(502, 'Google returned an incomplete calendar listing. The last complete view is still available.');
}

async function list(call, params, needsCursor) {
  const records = [];
  const seen = new Set();
  let pageToken;
  let zone;
  let defaults;
  for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
    const page = await call(eventsPath, {
      ...params, fields: listFields, maxResults: '1000', ...(pageToken ? { pageToken } : {}),
    });
    if (!page || !Array.isArray(page.items ?? [])) throw invalidPage();
    if (validZone(page.timeZone)) zone = page.timeZone;
    if (Array.isArray(page.defaultReminders)) defaults = calendarDefaults(page.defaultReminders);
    records.push(...(page.items ?? []));
    pageToken = page.nextPageToken;
    if (pageToken === undefined || pageToken === null || pageToken === '') {
      const cursor = page.nextSyncToken;
      if (needsCursor && (typeof cursor !== 'string' || !cursor)) throw invalidPage();
      return { records, zone, defaults, cursor };
    }
    if (typeof pageToken !== 'string' || seen.has(pageToken)) break;
    seen.add(pageToken);
  }
  throw invalidPage();
}

async function pull(call, state, now) {
  const params = { singleEvents: 'false', showDeleted: 'true' };
  let partial = Boolean(state.cursor);
  let result;
  try {
    result = await list(call, { ...params, ...(partial ? { syncToken: state.cursor } : {}) }, true);
  } catch (error) {
    if (!partial || error.httpStatus !== 410) throw error;
    partial = false;
    result = await list(call, params, true);
  }
  const zone = result.zone ?? state.timeZone;
  const defaults = result.defaults ?? state.defaults;
  const remote = partial ? { ...state.remote } : {};
  const tombstones = {};
  for (const id of Object.keys(state.outbox)) {
    if (state.tombstones?.[id]) tombstones[id] = true;
  }
  for (const raw of result.records) {
    const record = googleRecord(raw, zone);
    if (record.deleted) {
      delete remote[record.id];
      if (state.outbox[record.id]) tombstones[record.id] = true;
    } else {
      remote[record.id] = record;
      delete tombstones[record.id];
    }
  }

  const expanded = {};
  if (Object.values(remote).some(record => record.series)) {
    const occurrences = await list(call, {
      singleEvents: 'true', showDeleted: 'false',
      timeMin: new Date(now - 180 * DAY).toISOString(),
      timeMax: new Date(now + 365 * DAY).toISOString(),
    }, false);
    for (const raw of occurrences.records) {
      if (!raw?.recurringEventId) continue;
      const record = googleRecord(raw, zone);
      if (!record.deleted) expanded[record.id] = record;
    }
  }
  return { remote, expanded, tombstones, cursor: result.cursor, timeZone: zone, defaults };
}

const pathFor = id => `${eventsPath}/${encodeURIComponent(id.slice('google:'.length))}`;

async function currentRecord(call, id, zone) {
  try {
    const record = googleRecord(await call(pathFor(id), { fields: eventFields }), zone);
    if (record.id !== id) throw invalidPage();
    return record;
  } catch (error) {
    if (error.httpStatus === 404) return null;
    if (error.httpStatus === 410) return { id, deleted: true };
    throw error;
  }
}

function conflictReason(record) {
  if (!record || record.deleted) return 'deleted-on-google';
  return record.writable ? 'changed-on-google' : 'not-writable';
}

async function push(call, state, id, operation, checkpoint) {
  let latest = await currentRecord(call, id, state.timeZone);
  if (operation.base === null && (latest?.deleted || (!latest && (state.tombstones[id] || state.remote[id])))) {
    return markConflict(state, id, operation, latest, 'deleted-on-google');
  }
  if (operation.base === null && latest && (!operation.sent || latest.marker !== operation.mutation)) {
    return markConflict(state, id, operation, latest, 'id-unavailable');
  }
  if (operation.sent && operation.local && writeMatches(latest, operation)) {
    return acknowledge(state, id, operation, latest, { reconciled: true });
  }
  if (operation.base !== null) {
    if ((!latest || latest.deleted) && !operation.local) return acknowledge(state, id, operation, null);
    if (!latest?.writable || latest.etag !== operation.base) {
      return markConflict(state, id, operation, latest, conflictReason(latest));
    }
  }
  if (latest && operation.base === null) return markConflict(state, id, operation, latest, conflictReason(latest));

  const method = operation.base === null ? 'POST' : operation.local ? 'PATCH' : 'DELETE';
  const body = operation.local ? eventBody(operation) : undefined;
  if (method === 'POST') body.id = id.slice('google:'.length);
  const params = { sendUpdates: 'none' };
  if (body) Object.assign(params, { fields: eventFields, conferenceDataVersion: '1', supportsAttachments: 'true' });
  if (!operation.sent) {
    operation.sent = true;
    await checkpoint();
  }
  try {
    const raw = await call(method === 'POST' ? eventsPath : pathFor(id), params, {
      method, body, etag: operation.base,
    });
    if (method === 'DELETE') return acknowledge(state, id, operation, null);
    latest = googleRecord(raw, state.timeZone);
    if (latest.id !== id) throw invalidPage();
    if (!writeMatches(latest, operation)) return markConflict(state, id, operation, latest, conflictReason(latest));
    return acknowledge(state, id, operation, latest);
  } catch (error) {
    const collision = method === 'POST' && error.httpStatus === 409;
    const stale = method !== 'POST' && [404, 410, 412].includes(error.httpStatus);
    if (!collision && !stale) throw error;
    latest = await currentRecord(call, id, state.timeZone);
    if (collision && writeMatches(latest, operation)) {
      return acknowledge(state, id, operation, latest, { reconciled: true });
    }
    if (method === 'DELETE' && (!latest || latest.deleted)) return acknowledge(state, id, operation, null);
    return markConflict(state, id, operation, latest, collision ? 'id-unavailable' : conflictReason(latest));
  }
}

export async function runSync(endpoints, directory, state, checkpoint, now) {
  validState(state);
  if (typeof checkpoint !== 'function') throw new Error('Google write sync requires an atomic state checkpoint.');
  try {
    const grant = await readGrant(directory);
    if (!grant) throw failure(409, 'Connect Google Calendar before syncing.');
    const { account, ...credentials } = grant;
    if (state.account && state.account !== account) {
      throw failure(409, 'This Hub has Google Calendar changes linked to another account. Sign in to the original account.');
    }
    const token = await exchange(endpoints, { ...credentials, grant_type: 'refresh_token' });
    const call = calendarClient(endpoints, token.access_token, AbortSignal.timeout(60_000));
    if (await linkedAccount(call) !== account) {
      throw failure(409, 'Google returned a different account. Sign in to the original account.');
    }
    if (token.refresh_token && token.refresh_token !== grant.refresh_token) {
      await updateGrant(directory, { ...grant, refresh_token: token.refresh_token }, grant);
    }

    const pulled = await pull(call, state, now);
    Object.assign(state, pulled, { account, error: null, syncedAt: new Date(now).toISOString() });
    await checkpoint();
    for (const id of Object.keys(state.outbox)) {
      let operation = state.outbox[id];
      while (operation && !operation.conflict) {
        await push(call, state, id, operation, checkpoint);
        await checkpoint();
        operation = state.outbox[id];
      }
    }
  } catch (error) {
    if (!error.status) throw error;
    state.error = error.message;
    await checkpoint();
  }
}
