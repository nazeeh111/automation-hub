import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { calendarRoute, startReminders } from '../hub/calendar/service.mjs';
import { sourceInstant, wallTimeChoices } from '../hub/calendar/dates.mjs';

const checks = fileURLToPath(new URL('./', import.meta.url));
const fixtures = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Calendar fixture//EN',
  'BEGIN:VEVENT', 'UID:weekly', 'DTSTAMP:20260301T000000Z',
  'DTSTART;TZID=America/New_York:20260301T090000', 'DTEND;TZID=America/New_York:20260301T093000',
  'RRULE:FREQ=WEEKLY;COUNT=4', 'EXDATE;TZID=America/New_York:20260315T090000',
  'SUMMARY:  Research\\, weekly', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:weekly', 'RECURRENCE-ID;TZID=America/New_York:20260322T090000',
  'DTSTAMP:20260301T000000Z', 'DTSTART;TZID=Asia/Kolkata:20260323T120000',
  'DTEND;TZID=Asia/Kolkata:20260323T123000', 'SUMMARY:Moved across regions', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:all-day', 'DTSTAMP:20260301T000000Z',
  'DTSTART;VALUE=DATE:20260309', 'DTEND;VALUE=DATE:20260311', 'SUMMARY:Two days', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');

async function setup(t) {
  const directory = await mkdtemp(join(checks, 'calendar-state-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const api = (method, suffix = '', body, dates) => calendarRoute({
    method, path: `/api/calendar${suffix}`, directory, body, query: new URLSearchParams(dates),
  });
  return { api, directory };
}

const march = { start: '2026-03-01', end: '2026-04-01' };

test('validates dates, isolates storage, and preserves concurrent writes', async t => {
  const { api, directory } = await setup(t);
  const other = await setup(t);
  const sample = { title: 'Local appointment', start: '2026-03-08T09:00:00+01:00', end: '2026-03-08T09:30:00+01:00' };
  assert.equal(await calendarRoute({ method: 'GET', path: '/api/anything' }), undefined);
  assert.equal(await api('GET', '/unknown'), undefined);
  await assert.rejects(api('POST', '/events', { ...sample, start: '2026-02-30T09:00:00Z' }), { status: 400 });
  const events = await Promise.all(Array.from({ length: 6 }, (_, index) => api('POST', '/events', { ...sample, title: `Local ${index}` })));
  assert.equal((await api('GET', '', undefined, march)).events.length, 6);
  assert.deepEqual((await other.api('GET', '', undefined, march)).events, []);
  assert.equal(events[0].event.start, '2026-03-08T08:00:00.000Z');
  const path = `/events/${events[0].event.id}`;
  assert.equal((await api('PATCH', path, { title: 'Changed' })).event.title, 'Changed');
  assert.equal((await api('GET', path)).event.start, events[0].event.start);
  assert.equal((await api('DELETE', path)).removed, true);
  await assert.rejects(api('GET', path), { status: 404 });
  assert.equal((await stat(join(directory, 'calendar', 'calendar.json'))).mode & 0o777, 0o600);
});

test('imports a real ICS, expands across DST and regions, syncs atomically, and preserves original export', async t => {
  const { api } = await setup(t);
  const { source } = await api('POST', '/sources', { name: 'Research calendar', fileName: 'fixture.ics', ics: fixtures });
  const state = await api('GET', '', undefined, march);
  assert.deepEqual(state.sourceErrors, []);
  assert.deepEqual(state.events.map(event => [event.start, event.end]), [
    ['2026-03-01T14:00:00.000Z', '2026-03-01T14:30:00.000Z'],
    ['2026-03-08T13:00:00.000Z', '2026-03-08T13:30:00.000Z'],
    ['2026-03-09', '2026-03-11'],
    ['2026-03-23T06:30:00.000Z', '2026-03-23T07:00:00.000Z'],
  ]);
  assert.ok(state.events.every(event => event.readOnly && event.sourceId === source.id));
  assert.ok(!('ics' in state.sources[0]));
  await assert.rejects(api('PUT', `/sources/${source.id}`, { ics: 'broken' }), { status: 400 });
  assert.equal((await api('GET', `/sources/${source.id}/export`)).ics, fixtures);
  const updated = fixtures.replace('Two days', 'A new name');
  await api('PUT', `/sources/${source.id}`, { ics: updated });
  const synced = await api('GET', '', undefined, march);
  assert.equal(synced.events.length, 4);
  assert.equal(synced.events[2].id, state.events[2].id);
  assert.equal(synced.events[2].title, 'A new name');
});

test('requires a DST disambiguation and round-trips supported series exceptions via ICS', async t => {
  const { api } = await setup(t);
  assert.deepEqual(wallTimeChoices('2026-03-08T02:30', 'America/New_York'), []);
  assert.deepEqual(wallTimeChoices('2026-11-01T01:30', 'America/New_York').map(date => date.toUTC().toISO()), [
    '2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z',
  ]);
  assert.equal(sourceInstant('2026-11-01T06:30:00Z', 'America/New_York'), '2026-11-01T06:30:00.000Z');
  assert.equal(sourceInstant('2026-03-08T02:30:00', 'America/New_York'), '2026-03-08T07:30:00.000Z');
  const { event: master } = await api('POST', '/events', {
    title: 'Design review', timeZone: 'America/New_York',
    start: '2026-03-01T09:15:00-05:00', end: '2026-03-01T10:15:00-05:00',
    recurrence: { frequency: 'weekly', until: '2026-03-22' },
  });
  const route = `/events/${master.id}/exceptions`;
  await api('POST', route, { action: 'skip', occurrence: '2026-03-08T13:15:00.000Z' });
  await api('POST', route, { action: 'edit', occurrence: '2026-03-15T13:15:00.000Z', event: {
    title: 'Moved review', start: '2026-03-16T13:00:00+05:30', end: '2026-03-16T14:00:00+05:30', timeZone: 'Asia/Kolkata',
  } });
  await assert.rejects(api('PATCH', `/events/${master.id}`, { recurrence: null }), { status: 409 });
  const local = (await api('GET', '', undefined, march)).events;
  assert.deepEqual(local.map(event => [event.title, event.start]), [
    ['Design review', '2026-03-01T14:15:00.000Z'],
    ['Moved review', '2026-03-16T07:30:00.000Z'],
    ['Design review', '2026-03-22T13:15:00.000Z'],
  ]);
  const { ics } = await api('GET', '/export');
  assert.match(ics, /RRULE:FREQ=WEEKLY/);
  assert.match(ics, /BEGIN:VTIMEZONE\r\nTZID:America\/New_York/);
  assert.match(ics, /EXDATE;TZID=America\/New_York:20260308T091500/);
  assert.match(ics, /RECURRENCE-ID;TZID=America\/New_York:20260315T091500/);
  const imported = await setup(t);
  await imported.api('POST', '/sources', { name: 'Round trip', ics });
  assert.deepEqual((await imported.api('GET', '', undefined, march)).events.map(event => [event.title, event.start, event.end]),
    local.map(event => [event.title, event.start, event.end]));
  await api('POST', route, { action: 'restore', occurrence: '2026-03-08T13:15:00.000Z' });
  assert.equal((await api('GET', '', undefined, march)).events.length, 4);
});

test('a second-fold series anchor remains the second occurrence in the exported ICS', async t => {
  const { api } = await setup(t);
  await api('POST', '/events', {
    title: 'Fold test', timeZone: 'America/New_York',
    start: '2026-11-01T01:30:00-05:00', end: '2026-11-01T02:30:00-05:00',
    recurrence: { frequency: 'weekly', count: 2 },
  });
  const { ics } = await api('GET', '/export');
  const imported = await setup(t);
  await imported.api('POST', '/sources', { name: 'Second-fold round trip', ics });
  const november = { start: '2026-11-01', end: '2026-12-01' };
  const { events } = await imported.api('GET', '', undefined, november);
  assert.deepEqual(events.map(event => event.start), ['2026-11-01T06:30:00.000Z', '2026-11-08T06:30:00.000Z']);
  assert.deepEqual(events.map(event => event.end), ['2026-11-01T07:30:00.000Z', '2026-11-08T07:30:00.000Z']);
});

test('emits one private reminder signal, then keeps dismissal across service starts', async t => {
  const { api, directory } = await setup(t);
  const now = Date.now();
  const { event } = await api('POST', '/events', {
    title: 'Private appointment', start: new Date(now + 60_000).toISOString(),
    end: new Date(now + 2 * 60_000).toISOString(), reminderMinutes: 5,
  });
  const { reminders } = await api('GET', '/reminders');
  assert.equal(reminders[0].eventId, event.id);
  assert.equal(reminders[0].due, true);
  const emitted = [];
  let signal;
  const ready = new Promise(resolve => { signal = resolve; });
  const stop = startReminders({ directory, emit: item => { emitted.push(item); signal(); } });
  t.after(stop);
  await ready;
  await stop();
  assert.deepEqual(emitted, [{ key: `reminder:${reminders[0].id}`, type: 'reminder-due', status: 'pending' }]);
  const reopened = startReminders({ directory, emit: item => emitted.push(item) });
  await reopened();
  assert.equal(emitted.length, 1);
  await api('POST', `/reminders/${reminders[0].id}/dismiss`);
  assert.deepEqual((await api('GET', '/reminders')).reminders, []);
});

test('Google read-only sync keeps credentials private and a regional snapshot survives an offline refresh', async t => {
  const { api, directory } = await setup(t);
  const folder = join(directory, 'calendar');
  await mkdir(folder, { mode: 0o700 });
  const file = join(folder, 'google-credentials.json');
  const credentials = { client_id: 'fake-client', refresh_token: 'private-refresh-value' };
  await writeFile(file, JSON.stringify(credentials), { mode: 0o644 });
  await assert.rejects(api('POST', '/google/sync', { mode: 'readonly' }), { status: 409 });
  await rm(file);
  await writeFile(file, JSON.stringify(credentials), { mode: 0o600 });
  let offline = false;
  let called = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    called++;
    if (offline) throw new Error('private-provider-message');
    if (url === 'https://oauth2.googleapis.com/token') {
      assert.equal(options.body.get('refresh_token'), credentials.refresh_token);
      assert.equal(options.redirect, 'error');
      return Response.json({ access_token: 'private-bearer', scope: 'https://www.googleapis.com/auth/calendar.events.readonly' });
    }
    assert.equal(new URL(url).host, 'www.googleapis.com');
    assert.equal(options.method, undefined);
    assert.equal(options.headers.Authorization, 'Bearer private-bearer');
    const page = new URL(url).searchParams.get('pageToken');
    return Response.json(page ? {
      items: [{ id: 'cancelled', status: 'cancelled' }],
    } : {
      nextPageToken: 'private-page-token', timeZone: 'Asia/Kolkata',
      items: [{ id: 'regional', summary: 'Regional Google event', start: { dateTime: '2026-03-09T12:00:00' }, end: { dateTime: '2026-03-09T13:00:00' } }],
    });
  });
  await api('POST', '/google/sync', { mode: 'readonly' });
  const state = await api('GET', '', undefined, march);
  assert.equal(state.google.timeZone, 'Asia/Kolkata');
  assert.equal(state.events[0].start, '2026-03-09T06:30:00.000Z');
  assert.equal(state.events[0].readOnly, true);
  assert.equal(called, 3);
  const snapshot = await readFile(join(folder, 'calendar.json'), 'utf8');
  for (const value of [snapshot, JSON.stringify(state)]) assert.doesNotMatch(value, /private-(?:refresh|bearer|page|provider)/);
  offline = true;
  await assert.rejects(api('POST', '/google/sync', { mode: 'readonly' }), { status: 502 });
  assert.equal((await api('GET', '', undefined, march)).events[0].id, 'google:regional');
});

test('Google two-way routes stage explicitly, checkpoint before writes, and use reviewed revisions', async t => {
  const { api, directory } = await setup(t);
  await assert.rejects(api('POST', '/google/connect', { confirmed: false }), { status: 400 });
  const sample = { title: 'Local only', start: '2026-03-09T09:00:00+01:00', end: '2026-03-09T10:00:00+01:00' };
  await api('POST', '/events', sample);
  const folder = join(directory, 'calendar');
  const accountId = 'private-fixture-account';
  await writeFile(join(folder, 'google-write-token.json'), JSON.stringify({
    client_id: 'fixture-client', refresh_token: 'private-fixture-refresh',
    account: createHash('sha256').update(accountId).digest('hex'),
  }), { mode: 0o600 });
  await assert.rejects(api('POST', '/events', { ...sample, target: 'google' }), { status: 409 });

  let remote = {
    id: 'fixture-event', etag: '"private-original-etag"', summary: 'Original Google version',
    organizer: { self: true }, start: { dateTime: '2026-03-09T12:00:00', timeZone: 'Europe/Berlin' },
    end: { dateTime: '2026-03-09T13:00:00', timeZone: 'Europe/Berlin' },
  };
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const endpoint = new URL(url);
    assert.equal(options.redirect, 'error');
    if (endpoint.host === 'oauth2.googleapis.com') return Response.json({ access_token: 'private-fixture-bearer' });
    assert.equal(endpoint.host, 'www.googleapis.com');
    assert.equal(options.headers.Authorization, 'Bearer private-fixture-bearer');
    if (endpoint.pathname.endsWith('/calendarList/primary')) {
      return Response.json({ id: accountId, primary: true, accessRole: 'owner' });
    }
    if (endpoint.pathname.endsWith('/events')) {
      return Response.json({ items: [remote], nextSyncToken: 'private-fixture-cursor', timeZone: 'Europe/Berlin' });
    }
    assert.ok(endpoint.pathname.endsWith('/events/fixture-event'));
    if (options.method === 'PATCH') {
      assert.equal(options.headers['If-Match'], '"private-changed-etag"');
      const persisted = JSON.parse(await readFile(join(folder, 'calendar.json'), 'utf8'));
      assert.equal(persisted.googleWrite.outbox['google:fixture-event'].sent, true);
      writes++;
      remote = { ...remote, ...JSON.parse(options.body), etag: '"private-synced-etag"' };
    } else {
      assert.equal(options.method, 'GET');
    }
    return Response.json(remote);
  });
  await api('POST', '/google/sync', { mode: 'write' });
  const googlePath = '/events/google%3Afixture-event';
  const original = (await api('GET', '', undefined, march)).events.find(event => event.id === 'google:fixture-event');
  assert.equal(original.start, '2026-03-09T11:00:00.000Z');
  assert.equal(original.readOnly, false);
  await assert.rejects(api('PATCH', googlePath, { title: 'My change', revision: 'stale' }), { status: 409 });
  await api('PATCH', googlePath, { title: 'My change', revision: original.revision });
  assert.equal(writes, 0);
  remote = { ...remote, summary: 'Changed Google version', etag: '"private-changed-etag"' };
  const sync = await api('POST', '/google/sync', { mode: 'write' });
  assert.equal(writes, 0);
  const [conflict] = sync.google.write.conflicts;
  assert.equal(conflict.local.title, 'My change');
  assert.equal(conflict.remote.title, 'Changed Google version');
  assert.doesNotMatch(JSON.stringify(sync), /private-(?:fixture|changed|original)/);
  await api('POST', '/google/conflicts/google%3Afixture-event', { resolution: 'keep-hub', revision: conflict.revision });
  const completed = await api('POST', '/google/sync', { mode: 'write' });
  assert.equal(writes, 1);
  assert.equal(completed.google.write.pendingCount, 0);
  await api('DELETE', '/google', { mode: 'write' });
  const result = await api('GET', '', undefined, march);
  assert.equal(result.events.find(event => event.id === 'google:fixture-event').readOnly, true);
  const { ics } = await api('GET', '/export');
  assert.match(ics, /SUMMARY:Local only/);
  assert.doesNotMatch(ics, /My change/);
});
