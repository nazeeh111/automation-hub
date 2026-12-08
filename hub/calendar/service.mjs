import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { DateTime } from 'luxon';
import { DAY, dateOnly, overlaps, sourceInstant, validZone } from './dates.mjs';
import { sourceEvents, writeICS } from './ics.mjs';
import { googleStatus, snapshotInfo, syncGoogle } from './google.mjs';
import { expandEvent, findOccurrence, recurrenceRule } from './recurrence.mjs';
import {
  beginGoogleWrite, disconnectGoogleWrite, googleWriteEvents, googleWriteStatus,
  newGoogleWriteState, queueGoogleWrite, resolveGoogleConflict, syncGoogleWrite,
} from '../google/index.mjs';

const ROOT = '/api/calendar';
const MINUTE = 60_000;
const MAX_LEAD = 7 * 24 * 60;
const queues = new Map();

function invalid(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function storePath(directory) {
  if (typeof directory !== 'string' || !directory) throw new Error('Calendar requires a data directory.');
  return join(resolve(directory), 'calendar', 'calendar.json');
}

async function readStore(file) {
  try {
    const store = JSON.parse(await readFile(file, 'utf8'));
    if (store.version !== 1) throw new Error('Unsupported calendar storage version.');
    for (const event of store.events) {
      event.revision ??= createHash('sha256').update(JSON.stringify(event)).digest('hex');
    }
    return store;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { version: 1, events: [], sources: [], dismissed: {} };
  }
}

async function saveStore(file, store) {
  await mkdir(resolve(file, '..'), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(store), { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

function changeStore(file, change) {
  const pending = (queues.get(file) ?? Promise.resolve()).catch(() => {});
  const work = pending.then(async () => {
    const store = await readStore(file);
    const checkpoint = () => saveStore(file, store);
    const result = await change(store, checkpoint);
    await checkpoint();
    return result;
  });
  queues.set(file, work);
  return work.finally(() => { if (queues.get(file) === work) queues.delete(file); });
}

function text(value, label, max, required = false) {
  if (typeof value !== 'string') invalid(`${label} must be text.`);
  const normalized = value.trim();
  if ((required && !normalized) || normalized.length > max) {
    invalid(`${label} must ${required ? 'contain 1 to' : 'have at most'} ${max} characters.`);
  }
  return normalized;
}

function instant(value, label) {
  const iso = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
  if (typeof value !== 'string' || !iso.test(value) || !dateOnly(value.slice(0, 10)) || !Number.isFinite(Date.parse(value))) {
    invalid(`${label} must include a valid date, time, and time zone.`);
  }
  return new Date(value).toISOString();
}

function valueOf(query, name) {
  return typeof query?.get === 'function' ? query.get(name) : query?.[name];
}

function calendarRange(query, now) {
  const first = valueOf(query, 'start') ?? new Date(now - 7 * DAY).toISOString().slice(0, 10);
  const last = valueOf(query, 'end') ?? new Date(now + 42 * DAY).toISOString().slice(0, 10);
  const start = Date.parse(dateOnly(first) ? first : instant(first, 'Range start'));
  const end = Date.parse(dateOnly(last) ? last : instant(last, 'Range end'));
  const startDay = valueOf(query, 'startDay') ?? first.slice(0, 10);
  const endDay = valueOf(query, 'endDay') ?? last.slice(0, 10);
  if (!dateOnly(startDay) || !dateOnly(endDay) || startDay >= endDay || Date.parse(endDay) - Date.parse(startDay) > 367 * DAY
    || start >= end || end - start > 367 * DAY) {
    invalid('Choose a calendar range of up to one year.');
  }
  return { start, end, startDay, endDay };
}

function normalizedEvent(body, previous, now, occurrence = false) {
  const allDay = body.allDay ?? previous?.allDay ?? false;
  if (typeof allDay !== 'boolean') invalid('All-day must be true or false.');
  const rawStart = body.start ?? previous?.start;
  const rawEnd = body.end ?? previous?.end;
  if (allDay && (!dateOnly(rawStart) || !dateOnly(rawEnd))) invalid('Choose valid all-day dates.');
  const start = allDay ? rawStart : instant(rawStart, 'Start');
  const end = allDay ? rawEnd : instant(rawEnd, 'End');
  if (start >= end) invalid('End must be after start.');
  const reminderMinutes = Object.hasOwn(body, 'reminderMinutes') ? body.reminderMinutes : (previous?.reminderMinutes ?? null);
  if (reminderMinutes !== null && (!Number.isInteger(reminderMinutes) || reminderMinutes < 0 || reminderMinutes > MAX_LEAD)) {
    invalid('Choose a reminder between 0 minutes and 7 days before the event.');
  }
  const timeZone = body.timeZone ?? previous?.timeZone ?? 'UTC';
  if (!validZone(timeZone)) invalid('Choose a valid IANA time zone.');
  const recurrence = occurrence ? null : recurrenceRule(
    Object.hasOwn(body, 'recurrence') ? body.recurrence : (previous?.recurrence ?? null),
    allDay ? start : DateTime.fromISO(start, { zone: timeZone }).toISODate(), invalid,
  );
  const changedSeries = previous?.exceptions?.length && (
    start !== previous.start || timeZone !== previous.timeZone || JSON.stringify(recurrence) !== JSON.stringify(previous.recurrence)
  );
  if (changedSeries && !body.resetExceptions) {
    invalid('Changing the first date, time zone, or recurrence requires resetting existing exceptions.', 409);
  }
  return {
    id: previous?.id ?? randomUUID(),
    title: text(body.title ?? previous?.title, 'Title', 200, true),
    location: text(body.location ?? previous?.location ?? '', 'Location', 500),
    description: text(body.description ?? previous?.description ?? '', 'Description', 4000),
    allDay, start, end, reminderMinutes, timeZone, recurrence,
    exceptions: recurrence && !changedSeries ? (previous?.exceptions ?? []) : [],
    updatedAt: new Date(now).toISOString(), revision: randomUUID(),
  };
}

function sourceMetadata({ ics, ...metadata }) {
  return metadata;
}

function sourceOccurrences(sources, range) {
  const events = [];
  const sourceErrors = [];
  for (const source of sources) {
    try {
      events.push(...sourceEvents(source, range));
    } catch (error) {
      sourceErrors.push({ id: source.id, name: source.name, error: error.message });
    }
  }
  return { events, sourceErrors };
}

function byTime(left, right) {
  return left.start.localeCompare(right.start) || left.title.localeCompare(right.title);
}

function googleEvents(store, writeStatus) {
  const monitored = googleWriteEvents(store.googleWrite, { editable: Boolean(writeStatus?.ready) });
  if (writeStatus?.syncedAt || store.googleWrite?.syncedAt) return monitored;
  const events = new Map((store.google?.events ?? []).map(event => [event.id, event]));
  for (const event of monitored) events.set(event.id, event);
  return [...events.values()];
}

async function combinedGoogleStatus(directory, store) {
  const [legacy, write] = await Promise.all([
    googleStatus(directory, store.google), googleWriteStatus(directory, store.googleWrite),
  ]);
  return { ...legacy, write };
}

function reminderList(store, now, writeStatus) {
  const start = now - 7 * DAY;
  const end = now + 29 * DAY;
  const dateRange = {
    start, end,
    startDay: new Date(start).toISOString().slice(0, 10),
    endDay: new Date(end + DAY).toISOString().slice(0, 10),
  };
  const { events: imported } = sourceOccurrences(store.sources, dateRange);
  const local = store.events.flatMap(event => expandEvent(event, dateRange));
  return [...local, ...imported, ...googleEvents(store, writeStatus)].flatMap(event => {
    const triggers = [...(event.alarms ?? [])];
    if (!event.sourceId && event.reminderMinutes != null) {
      const startAt = event.allDay ? sourceInstant(event.start, event.timeZone ?? 'UTC') : event.start;
      triggers.push(new Date(Date.parse(startAt) - event.reminderMinutes * MINUTE).toISOString());
    }
    return [...new Set(triggers)].flatMap(at => {
      const instant = Date.parse(at);
      if (instant < start || instant > now + DAY || Date.parse(event.end) < start) return [];
      const id = createHash('sha256').update(JSON.stringify([event.id, at])).digest('hex');
      if (store.dismissed[id]) return [];
      return [{ id, eventId: event.id, title: event.title, at, due: instant <= now }];
    });
  }).sort((left, right) => left.at.localeCompare(right.at));
}

function sourceFromBody(body, previous, now) {
  const source = {
    id: previous?.id ?? randomUUID(),
    name: text(body.name ?? previous?.name, 'Calendar name', 120, true),
    fileName: text(body.fileName ?? previous?.fileName ?? 'calendar.ics', 'File name', 255, true),
    syncedAt: new Date(now).toISOString(),
    ics: body.ics,
  };
  try {
    sourceEvents(source, calendarRange(null, now));
  } catch (error) {
    invalid(`Could not read ICS: ${error.message}`);
  }
  return source;
}

function find(items, id, label) {
  const index = items.findIndex(item => item.id === id);
  if (index < 0) invalid(`${label} was not found.`, 404);
  return index;
}

export async function calendarRoute({ method, path, body, directory, query }) {
  if (path !== ROOT && !path.startsWith(`${ROOT}/`)) return undefined;
  const relative = path.slice(ROOT.length);
  const resource = /^\/(events|sources)\/([a-f0-9-]{36})$/.exec(relative);
  const providerEvent = /^\/events\/([^/]{1,1100})$/.exec(relative);
  const conflict = /^\/google\/conflicts\/([^/]{1,1100})$/.exec(relative);
  const exception = /^\/events\/([a-f0-9-]{36})\/exceptions$/.exec(relative);
  const dismissal = /^\/reminders\/([a-f0-9]{64})\/dismiss$/.exec(relative);
  const sourceExport = /^\/sources\/([a-f0-9-]{36})\/export$/.exec(relative);
  const file = storePath(directory);
  const now = Date.now();
  try {
    if (method === 'GET' && (relative === '' || relative === '/search')) {
      const store = await readStore(file);
      const range = calendarRange(query, now);
      const imported = sourceOccurrences(store.sources, range);
      const google = await combinedGoogleStatus(directory, store);
      const cached = [
        ...store.events.flatMap(event => expandEvent(event, range)),
        ...googleEvents(store, google.write).filter(event => overlaps(event, range)),
      ];
      const events = [...cached, ...imported.events].sort(byTime);
      if (relative === '/search') {
        const term = text(valueOf(query, 'q'), 'Search', 200, true).toLocaleLowerCase();
        const matches = events.filter(event => [event.title, event.location, event.description]
          .some(field => field?.toLocaleLowerCase().includes(term)));
        return { events: matches.slice(0, 100), more: matches.length > 100 };
      }
      return {
        events, sources: store.sources.map(sourceMetadata), sourceErrors: imported.sourceErrors,
        google,
      };
    }
    if (method === 'GET' && relative === '/reminders') {
      const store = await readStore(file);
      return { reminders: reminderList(store, now, await googleWriteStatus(directory, store.googleWrite)) };
    }
    if (method === 'GET' && resource?.[1] === 'events') {
      const { events } = await readStore(file);
      return { event: events[find(events, resource[2], 'Event')] };
    }
    if (method === 'GET' && relative === '/export') {
      const store = await readStore(file);
      return { fileName: 'automation-hub.ics', ics: writeICS(store.events) };
    }
    if (method === 'GET' && relative === '/google/status') {
      return { google: await combinedGoogleStatus(directory, await readStore(file)) };
    }
    if (method === 'DELETE' && relative === '/google') {
      return await changeStore(file, async store => {
        const status = await googleWriteStatus(directory, store.googleWrite);
        if (body?.mode === 'write' || status.configured || status.signIn === 'waiting') await disconnectGoogleWrite(directory);
        else delete store.google;
        return { removed: true };
      });
    }
    if (method === 'GET' && sourceExport) {
      const store = await readStore(file);
      const source = store.sources[find(store.sources, sourceExport[1], 'Calendar source')];
      return { fileName: source.fileName, ics: source.ics };
    }
    const payload = typeof body === 'string' ? JSON.parse(body) : body ?? {};
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) invalid('Expected a JSON object.');
    if (method === 'POST' && relative === '/google/connect') {
      return await changeStore(file, store => beginGoogleWrite(directory, { confirmed: payload.confirmed === true }, store.googleWrite));
    }
    if (method === 'POST' && relative === '/google/sync') {
      return await changeStore(file, async (store, checkpoint) => {
        const status = await googleWriteStatus(directory, store.googleWrite);
        if (status.configured && payload.mode !== 'readonly') {
          store.googleWrite ??= newGoogleWriteState();
          return { google: { ...await googleStatus(directory, store.google), write: await syncGoogleWrite(directory, store.googleWrite, checkpoint, now) } };
        }
        store.google = await syncGoogle(directory, now);
        return { google: { configured: true, ...snapshotInfo(store.google), write: status } };
      });
    }
    if (method === 'DELETE' && relative === '/google/readonly') {
      return await changeStore(file, store => {
        delete store.google;
        return { removed: true };
      });
    }
    if (method === 'POST' && conflict) {
      return await changeStore(file, store => {
        if (!store.googleWrite) invalid('This conflict is no longer available.', 404);
        let id;
        try { id = decodeURIComponent(conflict[1]); } catch { invalid('Invalid conflict ID.'); }
        return resolveGoogleConflict(store.googleWrite, id, {
          resolution: payload.resolution, revision: payload.revision,
        });
      });
    }
    if (method === 'POST' && relative === '/events') {
      return await changeStore(file, async store => {
        const event = normalizedEvent(payload, null, now);
        if (payload.target === 'google') {
          const status = await googleWriteStatus(directory, store.googleWrite);
          if (!status.ready) invalid('Sign in and sync Google Calendar before choosing it for an event.', 409);
          if (event.recurrence) invalid('Google sync supports one-time edits. Choose the local calendar for a recurring series.');
          store.googleWrite ??= newGoogleWriteState();
          return queueGoogleWrite(store.googleWrite, { method, event });
        }
        if (payload.target != null && payload.target !== 'local') invalid('Choose a valid event calendar.');
        store.events.push(event);
        return { event };
      });
    }
    if (method === 'POST' && relative === '/sources') {
      return await changeStore(file, store => {
        if (store.sources.length >= 20) invalid('Remove a synced calendar before adding another.');
        const source = sourceFromBody(payload, null, now);
        store.sources.push(source);
        return { source: sourceMetadata(source) };
      });
    }
    if (exception && method === 'POST') {
      return await changeStore(file, store => {
        const event = store.events[find(store.events, exception[1], 'Event')];
        if (payload.revision !== undefined && payload.revision !== event.revision) invalid('This series changed. Refresh it before editing.', 409);
        if (typeof payload.occurrence !== 'string' || payload.occurrence.length > 32) invalid('Choose a valid occurrence.');
        const base = findOccurrence(event, payload.occurrence);
        if (!base) invalid('This occurrence was not found in the current series.', 404);
        const previous = event.exceptions.find(item => item.occurrence === payload.occurrence);
        if (!['restore', 'skip', 'edit'].includes(payload.action)) invalid('Choose an exception action.');
        event.exceptions = event.exceptions.filter(item => item !== previous);
        if (payload.action === 'skip') event.exceptions.push({ occurrence: payload.occurrence, event: null });
        if (payload.action === 'edit') {
          const edited = normalizedEvent(payload.event ?? {}, previous?.event ?? base, now, true);
          event.exceptions.push({ occurrence: payload.occurrence, event: edited });
        }
        event.updatedAt = new Date(now).toISOString();
        event.revision = randomUUID();
        return { event };
      });
    }
    if (providerEvent && ['PATCH', 'PUT', 'DELETE'].includes(method)) {
      let id;
      try { id = decodeURIComponent(providerEvent[1]); } catch { invalid('Invalid event ID.'); }
      if (id.startsWith('google:')) {
        return await changeStore(file, async store => {
          const status = await googleWriteStatus(directory, store.googleWrite);
          if (!status.ready || !store.googleWrite) invalid('Sign in and sync Google Calendar before editing this event.', 409);
          const prior = googleWriteEvents(store.googleWrite, { editable: true }).find(event => event.id === id);
          if (!prior || prior.readOnly) invalid('This Google event is no longer editable. Refresh Calendar.', 409);
          const event = method === 'DELETE' ? undefined : normalizedEvent(payload, prior, now);
          if (event?.recurrence) invalid('Google sync supports one-time edits.');
          return queueGoogleWrite(store.googleWrite, { method, id, event, revision: payload.revision ?? valueOf(query, 'revision') });
        });
      }
    }
    if (resource && ['PATCH', 'PUT', 'DELETE'].includes(method)) {
      const [, collection, id] = resource;
      return await changeStore(file, store => {
        const items = store[collection];
        const isEvent = collection === 'events';
        const index = find(items, id, isEvent ? 'Event' : 'Calendar source');
        if (isEvent && payload.revision !== undefined && payload.revision !== items[index].revision) {
          invalid('This event changed. Refresh it before editing.', 409);
        }
        if (method === 'DELETE') {
          items.splice(index, 1);
          return { removed: true };
        }
        if (isEvent) {
          items[index] = normalizedEvent(payload, items[index], now);
          return { event: items[index] };
        }
        items[index] = sourceFromBody(payload, items[index], now);
        return { source: sourceMetadata(items[index]) };
      });
    }
    if (method === 'POST' && dismissal) {
      return await changeStore(file, store => {
        for (const [id, at] of Object.entries(store.dismissed)) {
          if (at < now - 30 * DAY) delete store.dismissed[id];
        }
        store.dismissed[dismissal[1]] = now;
        return { dismissed: true };
      });
    }
    return undefined;
  } catch (error) {
    if (error instanceof SyntaxError && typeof body === 'string') invalid('Expected valid JSON.');
    throw error;
  }
}

export function startReminders({ directory, emit, intervalMs = 30_000, syncIntervalMs = 300_000 }) {
  const file = storePath(directory);
  let active = true;
  let pending;
  let syncing;

  async function tick() {
    const now = Date.now();
    const store = await readStore(file);
    const status = await googleWriteStatus(directory, store.googleWrite);
    if (!reminderList(store, now, status).some(reminder => reminder.due && !store.announced?.[reminder.id])) return;
    await changeStore(file, async current => {
      current.announced ??= {};
      for (const [id, at] of Object.entries(current.announced)) {
        if (at < now - 30 * DAY) delete current.announced[id];
      }
      for (const reminder of reminderList(current, now, status)) {
        if (!active) break;
        if (!reminder.due || current.announced[reminder.id]) continue;
        await emit({ key: `reminder:${reminder.id}`, type: 'reminder-due', status: 'pending' });
        current.announced[reminder.id] = now;
      }
    });
  }

  function poll() {
    if (!active || pending) return;
    pending = tick().catch(() => {
      // A transient store or ledger failure is retried at the next interval.
    }).finally(() => { pending = undefined; });
  }

  const timer = setInterval(poll, intervalMs);
  timer.unref();
  const syncTimer = setInterval(() => {
    if (!active || syncing) return;
    syncing = (async () => {
      const store = await readStore(file);
      if (!(await googleWriteStatus(directory, store.googleWrite)).configured) return;
      await changeStore(file, async (current, checkpoint) => {
        if (!active || !(await googleWriteStatus(directory, current.googleWrite)).configured) return;
        current.googleWrite ??= newGoogleWriteState();
        await syncGoogleWrite(directory, current.googleWrite, checkpoint);
      });
    })().catch(() => {
      // Retry on the next interval. Provider details never enter reporter logs.
    }).finally(() => { syncing = undefined; });
  }, syncIntervalMs);
  syncTimer.unref();
  poll();
  return async () => {
    active = false;
    clearInterval(timer);
    clearInterval(syncTimer);
    await Promise.allSettled([pending, syncing]);
  };
}
