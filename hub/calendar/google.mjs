import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { DAY, dateOnly, sourceInstant, validZone } from './dates.mjs';

const READ_SCOPES = new Set([
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/calendar.readonly',
]);

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

async function credentials(directory) {
  let file;
  try {
    file = await open(join(directory, 'calendar', 'google-credentials.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await file.stat();
    if (!stats.isFile() || (stats.mode & 0o077) || stats.uid !== process.getuid() || stats.size > 16_384) throw new Error();
    const { client_id, client_secret, refresh_token, calendar_id = 'primary' } = JSON.parse(await file.readFile('utf8'));
    if (![client_id, refresh_token, calendar_id].every(value => typeof value === 'string' && value.trim())
      || (client_secret !== undefined && typeof client_secret !== 'string')
      || !/^[\w@.+-]{1,512}$/.test(calendar_id) || calendar_id === '.' || calendar_id === '..') throw new Error();
    return { client_id, client_secret, refresh_token, calendar_id };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw failure(409, 'Google credentials must be a valid owner-only credential file.');
  } finally {
    await file?.close();
  }
}

export async function googleStatus(directory, snapshot) {
  try {
    return { configured: Boolean(await credentials(directory)), ...snapshotInfo(snapshot) };
  } catch (error) {
    return { configured: false, error: error.message, ...snapshotInfo(snapshot) };
  }
}

export function snapshotInfo(snapshot) {
  if (!snapshot) return { syncedAt: null };
  const { syncedAt, from, through, timeZone } = snapshot;
  return { syncedAt, from, through, timeZone };
}

async function readGoogle(url, options) {
  let response;
  try {
    response = await fetch(url, { ...options, redirect: 'error' });
    if (response.ok) return await response.json();
  } catch {
    throw failure(502, 'Google could not be reached. The last synced calendar is still available.');
  }
  // Provider bodies can contain account identifiers or credential details.
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    throw failure(409, 'Google access failed. Check the read-only authorization and credential file.');
  }
  throw failure(502, 'Google sync could not finish. The last synced calendar is still available.');
}

function normalizedGoogleEvent(event, defaults, calendarZone) {
  if (event.status === 'cancelled' || typeof event.id !== 'string') return null;
  const allDay = dateOnly(event.start?.date) && dateOnly(event.end?.date);
  const rawStart = allDay ? event.start.date : event.start?.dateTime;
  const rawEnd = allDay ? event.end.date : event.end?.dateTime;
  if (!rawStart || !rawEnd) return null;
  const startTime = Date.parse(sourceInstant(rawStart, event.start.timeZone || calendarZone));
  const endTime = Date.parse(sourceInstant(rawEnd, event.end.timeZone || calendarZone));
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime) return null;
  const alarmSettings = event.reminders?.useDefault === false ? event.reminders.overrides : defaults;
  const alarms = (alarmSettings ?? []).filter(alarm => alarm.method === 'popup'
    && Number.isInteger(alarm.minutes) && alarm.minutes >= 0 && alarm.minutes <= 40_320)
    .map(alarm => new Date(startTime - alarm.minutes * 60_000).toISOString());
  return {
    id: `google:${event.id}`, sourceId: 'google', readOnly: true, allDay, alarms,
    title: typeof event.summary === 'string' ? event.summary.slice(0, 200) : 'Untitled event',
    description: typeof event.description === 'string' ? event.description.slice(0, 4000) : '',
    location: typeof event.location === 'string' ? event.location.slice(0, 500) : '',
    start: allDay ? rawStart : new Date(startTime).toISOString(),
    end: allDay ? rawEnd : new Date(endTime).toISOString(),
  };
}

export async function syncGoogle(directory, now) {
  const provisioned = await credentials(directory);
  if (!provisioned) throw failure(409, 'Add the private Google credential file before syncing.');
  const { calendar_id, ...oauth } = provisioned;
  const tokenBody = new URLSearchParams({ grant_type: 'refresh_token' });
  for (const [key, value] of Object.entries(oauth)) if (value) tokenBody.set(key, value);
  const signal = AbortSignal.timeout(30_000);
  const token = await readGoogle('https://oauth2.googleapis.com/token', { method: 'POST', body: tokenBody, signal });
  const scopes = token?.scope?.split(/\s+/).filter(Boolean);
  if (typeof token?.access_token !== 'string' || !token.access_token ||
    (scopes?.length && (!scopes.some(scope => READ_SCOPES.has(scope))
      || scopes.some(scope => scope.startsWith('https://www.googleapis.com/auth/calendar') && !READ_SCOPES.has(scope))))) {
    throw failure(409, 'Google Calendar requires a read-only authorization.');
  }

  const from = new Date(now - 180 * DAY).toISOString();
  const through = new Date(now + 365 * DAY).toISOString();
  const url = new URL(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendar_id)}/events`);
  for (const [key, value] of Object.entries({
    singleEvents: 'true', showDeleted: 'false', timeMin: from, timeMax: through, maxResults: '1000',
    fields: 'nextPageToken,timeZone,defaultReminders,items(id,status,summary,description,location,start,end,reminders)',
  })) url.searchParams.set(key, value);

  const seen = new Set();
  const events = new Map();
  let defaults;
  let timeZone = 'UTC';
  for (let pageNumber = 0; pageNumber < 15; pageNumber++) {
    const page = await readGoogle(url.toString(), {
      headers: { Authorization: `Bearer ${token.access_token}` }, signal,
    });
    defaults = page.defaultReminders ?? defaults;
    if (validZone(page.timeZone)) timeZone = page.timeZone;
    if (!Array.isArray(page.items ?? [])) throw failure(502, 'Google returned an invalid calendar response.');
    for (const event of page.items ?? []) {
      const normalized = normalizedGoogleEvent(event, defaults, timeZone);
      if (normalized) events.set(normalized.id, normalized);
    }
    if (!page.nextPageToken) return { events: [...events.values()], syncedAt: new Date().toISOString(), from, through, timeZone };
    if (typeof page.nextPageToken !== 'string' || seen.has(page.nextPageToken)) break;
    seen.add(page.nextPageToken);
    url.searchParams.set('pageToken', page.nextPageToken);
  }
  throw failure(502, 'Google returned too many event pages. The last synced calendar is still available.');
}
