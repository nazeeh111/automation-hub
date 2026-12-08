import { createHash, randomUUID } from 'node:crypto';
import { dateOnly, sourceInstant, validZone } from '../calendar/dates.mjs';
import { failure } from './private.mjs';

export const markerKey = 'automationHubMutation';
export const eventFields = 'id,etag,status,eventType,locked,privateCopy,attendees(self),attendeesOmitted,organizer(self),recurrence,recurringEventId,summary,description,location,start,end,reminders,extendedProperties/private';
const fields = ['title', 'description', 'location', 'timing', 'reminderMinutes'];
const has = (object, key) => Object.hasOwn(object, key);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const providerID = () => `hub${randomUUID().replaceAll('-', '')}`;
const projectID = id => `google:${id}`;
const validID = value => typeof value === 'string' && /^[\w-]{1,1024}$/.test(value);

export function newGoogleWriteState() {
  return {
    account: null, cursor: null, syncedAt: null, error: null, timeZone: 'UTC', defaults: [],
    remote: {}, expanded: {}, tombstones: {}, outbox: {},
  };
}

export function validState(state) {
  if (!state || !state.remote || !state.expanded || !state.outbox) {
    throw failure(409, 'Google Calendar write state is unavailable.');
  }
}

const safeText = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
const validETag = tag => typeof tag === 'string' && /^"[\x21\x23-\x7e]{1,512}"$/.test(tag);
const safeMinutes = (overrides = []) => Array.isArray(overrides) ? overrides
  .filter(override => override?.method === 'popup' && Number.isInteger(override.minutes)
    && override.minutes >= 0 && override.minutes <= 40_320).map(override => override.minutes) : [];

export function googleRecord(raw, timeZone) {
  if (!validID(raw?.id)) throw failure(502, 'Google returned an invalid event identifier.');
  const id = projectID(raw.id);
  if (raw.status === 'cancelled') return { id, deleted: true };
  const etag = validETag(raw.etag) ? raw.etag : null;
  const series = Array.isArray(raw.recurrence) && raw.recurrence.length > 0;
  const instance = Boolean(raw.recurringEventId);
  let view = null;
  const allDay = dateOnly(raw.start?.date) && dateOnly(raw.end?.date);
  const zone = !allDay && validZone(raw.start?.timeZone) ? raw.start.timeZone : timeZone;
  try {
    const start = allDay ? raw.start.date : sourceInstant(raw.start.dateTime, zone);
    const end = allDay ? raw.end.date : sourceInstant(raw.end.dateTime, validZone(raw.end.timeZone) ? raw.end.timeZone : zone);
    if (start <= end) {
      view = {
        title: safeText(raw.summary, 200).trim() || 'Untitled event',
        description: safeText(raw.description, 4000).trim(),
        location: safeText(raw.location, 500).trim(), start, end, allDay, timeZone: zone,
        reminderMinutes: raw.reminders?.useDefault === false && raw.reminders.overrides?.length === 1
          ? safeMinutes(raw.reminders.overrides).find(minutes => minutes <= 10_080) ?? null : null,
      };
    }
  } catch {
    // Keep its identity and version even when Hub cannot display its timing.
  }
  const writable = Boolean(view && view.start < view.end && etag && !series && !instance && !raw.locked && !raw.privateCopy
    && (raw.eventType === undefined || raw.eventType === 'default') && raw.organizer?.self === true
    && !raw.attendeesOmitted && (!raw.attendees || (Array.isArray(raw.attendees)
      && raw.attendees.every(attendee => attendee?.self === true))));
  return {
    id, etag, view, series, instance, writable,
    marker: safeText(raw.extendedProperties?.private?.[markerKey], 64),
    defaultReminder: raw.reminders?.useDefault !== false,
    popupMinutes: safeMinutes(raw.reminders?.overrides),
  };
}

export function calendarDefaults(raw) {
  return safeMinutes(raw);
}

function draft(event, timeZone) {
  if (!event || typeof event.allDay !== 'boolean' || !validZone(event.timeZone)
    || !(event.allDay ? dateOnly(event.start) && dateOnly(event.end)
      : typeof event.start === 'string' && typeof event.end === 'string'
        && Number.isFinite(Date.parse(event.start)) && Number.isFinite(Date.parse(event.end)))
    || Date.parse(event.start) >= Date.parse(event.end) || typeof event.title !== 'string'
    || !event.title.trim() || event.title.length > 200
    || typeof event.description !== 'string' || event.description.length > 4000
    || typeof event.location !== 'string' || event.location.length > 500
    || (event.reminderMinutes !== null && (!Number.isInteger(event.reminderMinutes)
      || event.reminderMinutes < 0 || event.reminderMinutes > 10_080))) {
    throw failure(400, 'Choose a valid Google Calendar event.');
  }
  const { title, description, location, start, end, allDay, reminderMinutes } = event;
  const normalizedTime = value => allDay ? value : new Date(value).toISOString();
  return {
    title: title.trim(), description: description.trim(), location: location.trim(),
    start: normalizedTime(start), end: normalizedTime(end),
    allDay, timeZone: allDay ? timeZone : event.timeZone, reminderMinutes,
  };
}

function sameField(first, second, key) {
  if (key === 'timing') {
    const canonicalZone = timeZone => new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone;
    return first.allDay === second.allDay && first.start === second.start && first.end === second.end
      && (first.allDay || first.timeZone === second.timeZone
        || canonicalZone(first.timeZone) === canonicalZone(second.timeZone));
  }
  // A missing provider summary is represented as "Untitled event" in the Hub.
  return first[key] === second[key];
}

function changes(before, after) {
  if (!after) return [];
  return before ? fields.filter(field => !sameField(before, after, field)) : [...fields];
}

function applyChanges(before, after, dirty) {
  if (!after || !before) return after;
  const result = { ...before };
  for (const field of dirty) {
    if (field === 'timing') {
      for (const key of ['start', 'end', 'allDay', 'timeZone']) result[key] = after[key];
    } else result[field] = after[field];
  }
  return result;
}

export function writeMatches(record, operation) {
  return record?.marker === operation.mutation && record.view
    && operation.fields.every(field => sameField(operation.local, record.view, field))
    && (!operation.fields.includes('reminderMinutes') || (!record.defaultReminder
      && record.popupMinutes.length === (operation.local.reminderMinutes === null ? 0 : 1)));
}

export function eventBody(operation) {
  const { local, mutation } = operation;
  const body = { extendedProperties: { private: { [markerKey]: mutation } } };
  for (const field of operation.fields) {
    if (field === 'title') body.summary = local.title;
    else if (field === 'timing') {
      for (const key of ['start', 'end']) {
        body[key] = local.allDay ? { date: local[key] } : { dateTime: local[key], timeZone: local.timeZone };
        if (operation.base !== null) {
          if (local.allDay) Object.assign(body[key], { dateTime: null, timeZone: null });
          else body[key].date = null;
        }
      }
    } else if (field === 'reminderMinutes') {
      body.reminders = {
        useDefault: false,
        overrides: local.reminderMinutes === null ? [] : [{ method: 'popup', minutes: local.reminderMinutes }],
      };
    } else body[field] = local[field];
  }
  return body;
}

function revision(id, record, operation) {
  return digest([id, record?.etag ?? record?.view, operation?.mutation, operation?.conflict, operation?.next]);
}

function display(state, id, record, operation, editable) {
  const local = operation && (operation.next ?? operation).local;
  const view = operation ? local : record?.view;
  if (!view) return null;
  const hasOverride = operation?.fields.includes('reminderMinutes') || operation?.next?.fields.includes('reminderMinutes');
  const minutes = hasOverride ? (view.reminderMinutes === null ? [] : [view.reminderMinutes])
    : record?.defaultReminder ? state.defaults : record?.popupMinutes ?? [];
  const timeZone = view.allDay ? state.timeZone : view.timeZone;
  const when = view.allDay ? sourceInstant(view.start, timeZone) : view.start;
  return {
    id, sourceId: 'google', ...view, timeZone,
    revision: revision(id, record, operation),
    readOnly: !editable || Boolean(operation?.conflict) || !(operation?.base === null || record?.writable),
    syncStatus: operation?.conflict ? 'conflict' : operation ? 'pending' : 'synced',
    alarms: [...new Set(minutes)].map(minute => new Date(Date.parse(when) - minute * 60_000).toISOString()),
  };
}

export function googleWriteEvents(state, { editable = false } = {}) {
  if (!state) return [];
  const events = [];
  for (const id of new Set([...Object.keys(state.remote), ...Object.keys(state.expanded), ...Object.keys(state.outbox)])) {
    const record = state.expanded[id] ?? state.remote[id];
    const operation = state.outbox[id];
    if (!operation && (record?.series || (record?.instance && !has(state.expanded, id)))) continue;
    const event = display(state, id, record, operation, editable);
    if (event) events.push(event);
  }
  return events;
}

function makeOperation(local, base, dirty) {
  return { local, base, fields: dirty, mutation: randomUUID(), sent: false };
}

function insertDraft(state, local) {
  const id = projectID(providerID());
  const operation = makeOperation(local, null, [...fields]);
  state.outbox[id] = operation;
  return display(state, id, null, operation, true);
}

export function queueGoogleWrite(state, { method, id, event, revision: expected } = {}) {
  validState(state);
  if (!state.account) throw failure(409, 'Sync Google Calendar before saving events to it.');
  if (method === 'POST') return { event: insertDraft(state, draft(event, state.timeZone)) };
  if (!['PATCH', 'PUT', 'DELETE'].includes(method)) throw failure(400, 'Invalid Google Calendar event operation.');
  if (typeof id !== 'string' || !/^google:[\w-]{1,1024}$/.test(id)) throw failure(404, 'Google Calendar event not found.');
  const record = state.remote[id];
  const operation = state.outbox[id];
  const current = display(state, id, record, operation, true);
  if (!current || current.readOnly) throw failure(409, 'This Google Calendar event cannot be changed in the Hub.');
  if (current.revision !== expected) throw failure(409, 'This Google Calendar event changed. Reload it before making changes.');

  const local = method === 'DELETE' ? null : draft(event, state.timeZone);
  const before = operation?.sent ? operation.local : record?.view;
  const dirty = changes(before, local);
  if (operation?.sent) {
    operation.next = local && !dirty.length ? undefined : { local, fields: dirty };
  } else if ((!local && operation?.base === null) || (local && !dirty.length)) {
    delete state.outbox[id];
  } else {
    state.outbox[id] = makeOperation(local, operation ? operation.base : record.etag, dirty);
  }
  return local ? { event: display(state, id, record, state.outbox[id], true) } : { removed: true };
}

export function setLatest(state, id, record) {
  if (!record || record.deleted) delete state.remote[id];
  else state.remote[id] = record;
}

export function markConflict(state, id, operation, record, reason) {
  setLatest(state, id, record);
  operation.conflict = reason;
}

export function acknowledge(state, id, operation, record, { reconciled = false } = {}) {
  setLatest(state, id, record);
  if (!operation.next) {
    delete state.outbox[id];
  } else if (reconciled || !record?.writable) {
    operation.conflict = record?.writable ? 'changed-on-google' : 'not-writable';
  } else {
    const next = operation.next;
    state.outbox[id] = makeOperation(applyChanges(record.view, next.local, next.fields), record.etag, next.fields);
  }
}

function conflictDetails(state, id, operation) {
  const record = state.remote[id];
  const local = display(state, id, record, operation, false);
  const resolutions = ['keep-google'];
  if ((record?.writable && operation.conflict !== 'id-unavailable') || (!record && local)) resolutions.push('keep-hub');
  if (local) resolutions.push('keep-both');
  return {
    id, local, remote: display(state, id, record, null, false), resolutions, reason: operation.conflict,
    revision: revision(id, record, operation),
  };
}

export function googleConflicts(state) {
  return Object.entries(state?.outbox ?? {}).filter(([, operation]) => operation.conflict)
    .map(([id, operation]) => conflictDetails(state, id, operation));
}

export function resolveGoogleConflict(state, id, { resolution, revision: expected } = {}) {
  if (typeof id !== 'string' || !/^google:[\w-]{1,1024}$/.test(id)) throw failure(404, 'Google Calendar conflict not found.');
  const operation = state?.outbox[id];
  if (!operation?.conflict) throw failure(404, 'Google Calendar conflict not found.');
  const conflict = conflictDetails(state, id, operation);
  if (conflict.revision !== expected || !conflict.resolutions.includes(resolution)) {
    throw failure(409, 'This Google Calendar conflict changed. Reload both versions before resolving it.');
  }

  const record = state.remote[id];
  const local = (operation.next ?? operation).local;
  delete state.outbox[id];
  if (resolution === 'keep-both' || (resolution === 'keep-hub' && !record)) {
    insertDraft(state, local);
  } else if (resolution === 'keep-hub') {
    const dirty = [...new Set([...operation.fields, ...(operation.next?.fields ?? [])])];
    if (!local || dirty.length) {
      state.outbox[id] = makeOperation(applyChanges(record.view, local, dirty), record.etag, local ? dirty : []);
    }
  }
  return { resolved: true };
}
