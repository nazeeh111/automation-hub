import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createGoogleWrite, googleWriteEvents, newGoogleWriteState, queueGoogleWrite, resolveGoogleConflict,
} from '../hub/google/index.mjs';
import { SCOPES } from '../hub/google/provider.mjs';

const now = Date.parse('2026-12-07T12:00:00Z');
const account = 'fixture-account@example.test';
const markerKey = 'automationHubMutation';
const draft = (overrides = {}) => ({
  title: 'Hub draft', location: '', description: '', start: '2026-12-08T15:00:00.000Z',
  end: '2026-12-08T16:00:00.000Z', allDay: false, timeZone: 'America/New_York', reminderMinutes: null, ...overrides,
});

function event(id, overrides = {}) {
  return {
    id, etag: '"1"', status: 'confirmed', eventType: 'default', organizer: { self: true },
    summary: `Google ${id}`, start: { dateTime: '2026-12-08T10:00:00-05:00', timeZone: 'America/New_York' },
    end: { dateTime: '2026-12-08T11:00:00-05:00', timeZone: 'America/New_York' }, ...overrides,
  };
}

const json = (response, status, value) => {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
};

async function bodyOf(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function patchObject(base, patch) {
  const merged = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete merged[key];
    else if (value && typeof value === 'object' && !Array.isArray(value)) merged[key] = patchObject(base?.[key], value);
    else merged[key] = value;
  }
  return merged;
}

async function fixture(t) {
  const directory = await mkdtemp(fileURLToPath(new URL('./.google-fixture-', import.meta.url)));
  const calendar = join(directory, 'calendar');
  await mkdir(calendar, { mode: 0o700 });
  const clientFile = join(calendar, 'google-desktop-client.json');
  const grantFile = join(calendar, 'google-write-token.json');
  await writeFile(clientFile, JSON.stringify({ installed: {
    client_id: 'fixture-desktop-client', client_secret: 'fixture-client-secret',
    token_uri: 'http://127.0.0.1:1/must-not-use-download-endpoints',
  } }), { mode: 0o600 });

  const provider = {
    events: new Map(), writes: [], lists: [], tokenRequests: [], account, scope: SCOPES.join(' '),
    defaults: [{ method: 'popup', minutes: 15 }], zone: 'America/New_York', etag: 9,
  };
  let authorization;
  const server = createServer((request, response) => handle(request, response).catch(() => json(response, 500, {})));
  async function handle(request, response) {
    const url = new URL(request.url, 'http://fixture.invalid');
    const { method, headers } = request;
    if (url.pathname === '/oauth/authorize') {
      const callback = new URL(url.searchParams.get('redirect_uri'));
      callback.search = new URLSearchParams({ code: 'fixture-code', state: url.searchParams.get('state') });
      response.writeHead(302, { Location: callback.toString() }).end();
      return;
    }
    if (url.pathname === '/oauth/token') {
      const params = new URLSearchParams(await bodyOf(request));
      provider.tokenRequests.push(params);
      if (provider.tokenRefused) return json(response, 401, { error_description: 'fixture-provider-secret' });
      if (params.get('grant_type') === 'authorization_code') {
        const hash = createHash('sha256').update(params.get('code_verifier')).digest('base64url');
        if (hash !== authorization.searchParams.get('code_challenge')
          || params.get('redirect_uri') !== authorization.searchParams.get('redirect_uri')) return json(response, 400, {});
      }
      return json(response, 200, {
        access_token: 'fixture-access-token', scope: provider.scope,
        refresh_token: params.get('grant_type') === 'authorization_code' ? 'fixture-refresh-token' : provider.rotate,
      });
    }
    if (headers.authorization !== 'Bearer fixture-access-token') return json(response, 401, {});
    if (url.pathname === '/calendar/v3/users/me/calendarList/primary') {
      return json(response, 200, { id: provider.account, primary: true, accessRole: 'owner' });
    }
    const prefix = '/calendar/v3/calendars/primary/events';
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return json(response, 404, {});
    const id = url.pathname === prefix ? null : decodeURIComponent(url.pathname.slice(prefix.length + 1));
    if (method === 'GET' && !id) {
      const query = Object.fromEntries(url.searchParams);
      provider.lists.push(query);
      const result = provider.listResult?.(query);
      return json(response, result?.status ?? 200, result?.body ?? {
        items: [...provider.events.values()], nextSyncToken: `cursor-${provider.lists.length}`,
        defaultReminders: provider.defaults, timeZone: provider.zone,
      });
    }
    if (method === 'GET') {
      return provider.events.has(id) ? json(response, 200, provider.events.get(id)) : json(response, 404, {});
    }
    const body = method === 'DELETE' ? null : JSON.parse(await bodyOf(request));
    const key = method === 'POST' ? body.id : id;
    const write = { method, id: key, match: headers['if-match'], body };
    provider.writes.push(write);
    provider.beforeWrite?.(write);
    const previous = provider.events.get(key);
    if (method === 'POST' && previous) return json(response, 409, { error: 'duplicate' });
    if (method !== 'POST' && !previous) return json(response, 410, {});
    if (method !== 'POST' && (!write.match || write.match !== previous.etag)) return json(response, 412, {});
    if (method === 'DELETE') {
      provider.events.delete(key);
      if (provider.loseResponse?.(write)) return request.socket.destroy();
      return response.writeHead(204).end();
    }
    const result = patchObject(previous ?? event(key), { ...body, etag: `"${++provider.etag}"` });
    provider.events.set(key, result);
    if (provider.loseResponse?.(write)) return request.socket.destroy();
    return json(response, 200, result);
  }

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const endpoints = { authorization: `${root}/oauth/authorize`, token: `${root}/oauth/token`, calendar: `${root}/calendar/v3/` };
  const write = createGoogleWrite({ endpoints, openBrowser: async url => { authorization = new URL(url); } });
  t.after(async () => {
    await write.disconnectGoogleWrite(directory).catch(() => {});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const authorize = () => fetch(authorization);
  async function connect(state) {
    await write.beginGoogleWrite(directory, { confirmed: true }, state);
    assert.equal((await authorize()).status, 200);
  }
  const sync = (state, checkpoint = () => {}) => write.syncGoogleWrite(directory, state, checkpoint, now);
  return { directory, calendar, clientFile, grantFile, provider, write, endpoints, connect, authorize, sync,
    authorization: () => authorization };
}

const get = (state, key) => googleWriteEvents(state, { editable: true }).find(item => item.id === `google:${key}`);
const modify = (state, current, changes) => queueGoogleWrite(state, {
  method: 'PATCH', id: current.id, revision: current.revision, event: { ...current, ...changes },
}).event;
const remove = (state, current) => queueGoogleWrite(state, {
  method: 'DELETE', id: current.id, revision: current.revision,
});
const add = (state, overrides) => queueGoogleWrite(state, { method: 'POST', event: draft(overrides) }).event;
const resolve = (state, conflict, resolution) => resolveGoogleConflict(state, conflict.id, {
  resolution, revision: conflict.revision,
});

test('desktop sign-in uses an ephemeral loopback callback, PKCE, consent and owner-only secrets', async t => {
  const f = await fixture(t);
  const { write, directory, provider } = f;
  await assert.rejects(write.beginGoogleWrite(directory, {}), { status: 400 });
  await chmod(f.clientFile, 0o644);
  assert.equal((await write.googleWriteStatus(directory)).setupAvailable, false);
  await assert.rejects(write.beginGoogleWrite(directory, { confirmed: true }), { status: 409 });
  await chmod(f.clientFile, 0o600);
  assert.deepEqual(await write.beginGoogleWrite(directory, { confirmed: true }), { signIn: 'waiting' });
  await assert.rejects(write.beginGoogleWrite(directory, { confirmed: true }), { status: 409 });
  const params = f.authorization().searchParams;
  const callback = new URL(params.get('redirect_uri'));
  assert.equal(callback.hostname, '127.0.0.1');
  assert.ok(Number(callback.port) > 1024);
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(params.get('access_type'), 'offline');
  assert.ok(params.get('prompt').includes('consent'));
  assert.equal(params.get('scope'), SCOPES.join(' '));
  assert.doesNotMatch(f.authorization().toString(), /fixture-client-secret|code_verifier/);
  const invalid = await fetch(`${callback}?state=incorrect&code=fixture-code`);
  assert.equal(invalid.status, 400);
  assert.equal(provider.tokenRequests.length, 0);
  assert.equal((await write.googleWriteStatus(directory)).signIn, 'waiting');

  const response = await f.authorize();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  assert.doesNotMatch(await response.text(), /fixture-/);
  assert.equal((await lstat(f.grantFile)).mode & 0o777, 0o600);
  const grant = await readFile(f.grantFile, 'utf8');
  assert.match(grant, /fixture-refresh-token/);
  assert.doesNotMatch(grant, /fixture-access-token|fixture-code|fixture-account/);
  assert.match(provider.tokenRequests[0].get('code_verifier'), /^[\w-]{43,128}$/);
  await assert.rejects(fetch(callback));

  const state = newGoogleWriteState();
  assert.throws(() => add(state), { status: 409 });
  provider.rotate = 'fixture-rotated-token';
  const status = await f.sync(state);
  assert.equal(status.ready, true);
  assert.match(await readFile(f.grantFile, 'utf8'), /fixture-rotated-token/);
  assert.doesNotMatch(JSON.stringify(status), /fixture-|cursor-/);
  const pending = add(state);
  await write.disconnectGoogleWrite(directory);
  await assert.rejects(lstat(f.grantFile), { code: 'ENOENT' });
  assert.equal(googleWriteEvents(state)[0].id, pending.id);
  assert.equal((await write.googleWriteStatus(directory, state)).pendingCount, 1);

  provider.account = 'wrong-account@example.test';
  await write.beginGoogleWrite(directory, { confirmed: true }, state);
  assert.equal((await f.authorize()).status, 400);
  const failed = await write.googleWriteStatus(directory, state);
  assert.equal(failed.signIn, 'failed');
  assert.match(failed.error, /original account/);
  assert.doesNotMatch(JSON.stringify(failed), /wrong-account/);
  await assert.rejects(lstat(f.grantFile), { code: 'ENOENT' });
});

test('private setup rejects symlinks and an authorization with the wrong write scope', async t => {
  const f = await fixture(t);
  const renamed = join(f.calendar, 'client.json');
  await rename(f.clientFile, renamed);
  await symlink(renamed, f.clientFile);
  await assert.rejects(f.write.beginGoogleWrite(f.directory, { confirmed: true }), { status: 409 });
  await rm(f.clientFile);
  await rename(renamed, f.clientFile);
  f.provider.scope = 'https://www.googleapis.com/auth/calendar.readonly';
  await f.write.beginGoogleWrite(f.directory, { confirmed: true });
  assert.equal((await f.authorize()).status, 400);
  assert.equal((await f.write.googleWriteStatus(f.directory)).configured, false);
  await assert.rejects(lstat(f.grantFile), { code: 'ENOENT' });
});

test('paginated initial and incremental sync are atomic, retain independent drafts, and recover a 410 safely', async t => {
  const f = await fixture(t);
  await f.connect();
  const state = newGoogleWriteState();
  const { provider } = f;
  const personal = event('personal');
  const removed = event('removed');
  const series = event('series', { recurrence: ['RRULE:FREQ=DAILY'] });
  const occurrence = event('series_20261208T150000Z', { recurringEventId: 'series' });
  const guest = event('guest', { attendees: [{ self: false }] });
  const allDay = event('allday', { start: { date: '2026-12-08' }, end: { date: '2026-12-09' } });
  provider.events.set(personal.id, personal);
  provider.events.set(removed.id, removed);
  provider.listResult = query => {
    if (query.singleEvents === 'true') return { body: { items: [personal, occurrence] } };
    return query.pageToken ? { body: { items: [guest, allDay], nextSyncToken: 'initial-cursor' } }
      : { body: { items: [personal, removed, series], nextPageToken: 'first-more', timeZone: provider.zone,
        defaultReminders: provider.defaults } };
  };
  await f.sync(state);
  assert.equal(state.cursor, 'initial-cursor');
  assert.equal(provider.lists[0].timeMin, undefined);
  assert.equal(provider.lists[1].pageToken, 'first-more');
  assert.equal(provider.lists[2].singleEvents, 'true');
  assert.ok(provider.lists[2].timeMin);
  assert.equal(get(state, 'series'), undefined);
  assert.equal(get(state, occurrence.id).readOnly, true);
  assert.equal(get(state, 'guest').readOnly, true);
  assert.equal(get(state, 'personal').readOnly, false);
  assert.deepEqual(get(state, 'allday').alarms, ['2026-12-08T04:45:00.000Z']);
  const queued = modify(state, get(state, 'personal'), { title: 'Offline title' });

  provider.listResult = query => query.syncToken ? { status: query.pageToken ? 410 : 200,
    body: { items: [{ id: 'personal', status: 'cancelled' }], nextPageToken: 'second-more' } }
    : { status: 503, body: { error: 'fixture-provider-secret' } };
  const failed = await f.sync(state);
  assert.match(failed.error, /last synced calendar/);
  assert.doesNotMatch(failed.error, /fixture-provider-secret/);
  assert.equal(state.cursor, 'initial-cursor');
  assert.equal(get(state, 'personal').title, queued.title);
  assert.equal(get(state, 'removed').title, removed.summary);
  assert.equal(provider.writes.length, 0);
  assert.equal(provider.lists.at(-2).syncToken, 'initial-cursor');
  assert.equal(provider.lists.at(-1).syncToken, undefined);

  provider.events.delete('removed');
  provider.listResult = query => query.syncToken ? { status: 410 }
    : { body: { items: [personal, allDay], nextSyncToken: 'replacement-cursor' } };
  assert.equal((await f.sync(state)).error, null);
  assert.equal(get(state, 'removed'), undefined);
  assert.equal(get(state, occurrence.id), undefined);
  assert.equal(get(state, 'personal').title, 'Offline title');
  assert.equal(provider.writes[0].match, '"1"');
  assert.equal(state.cursor, 'replacement-cursor');

  provider.listResult = query => ({ body: query.pageToken
    ? { items: [event('new')], nextSyncToken: 'after-incremental' }
    : { items: [{ id: 'allday', status: 'cancelled' }], nextPageToken: 'incremental-more' } });
  await f.sync(state);
  assert.equal(provider.lists.at(-2).syncToken, 'replacement-cursor');
  assert.equal(provider.lists.at(-1).syncToken, 'replacement-cursor');
  assert.equal(provider.lists.at(-1).pageToken, 'incremental-more');
  assert.equal(get(state, 'allday'), undefined);
  assert.equal(get(state, 'new').title, 'Google new');
  assert.equal(get(state, 'personal').title, 'Offline title');
});

test('ETags stop racing updates and deletes; conflict choices preserve both sides and require reviewed revisions', async t => {
  const f = await fixture(t);
  await f.connect();
  const state = newGoogleWriteState();
  const { provider } = f;
  provider.events.set('shared', event('shared', {
    description: 'Provider detail', extendedProperties: { private: { otherIntegration: 'private-value' } },
  }));
  await f.sync(state);
  const old = get(state, 'shared');
  const queued = modify(state, old, { title: 'Hub title' });
  assert.throws(() => modify(state, old, { title: 'Stale edit' }), { status: 409 });
  provider.beforeWrite = () => {
    provider.beforeWrite = null;
    provider.events.set('shared', { ...provider.events.get('shared'), etag: '"2"', location: 'Google location' });
  };
  let status = await f.sync(state);
  const [first] = status.conflicts;
  assert.equal(first.local.title, queued.title);
  assert.equal(first.remote.location, 'Google location');
  assert.equal(first.reason, 'changed-on-google');
  assert.equal(provider.writes[0].match, '"1"');
  assert.equal(provider.events.get('shared').summary, old.title);
  assert.doesNotMatch(JSON.stringify(status), /private-value|cursor-|"\\"2\\""/);

  provider.events.set('shared', { ...provider.events.get('shared'), etag: '"3"', description: 'New Google detail' });
  status = await f.sync(state);
  assert.throws(() => resolve(state, first, 'keep-hub'), { status: 409 });
  resolve(state, status.conflicts[0], 'keep-hub');
  await f.sync(state);
  const patch = provider.writes.at(-1);
  assert.equal(patch.match, '"3"');
  assert.deepEqual(Object.keys(patch.body).sort(), ['extendedProperties', 'summary']);
  assert.equal(provider.events.get('shared').description, 'New Google detail');
  assert.equal(provider.events.get('shared').extendedProperties.private.otherIntegration, 'private-value');

  remove(state, get(state, 'shared'));
  assert.equal(get(state, 'shared'), undefined);
  provider.beforeWrite = () => {
    provider.beforeWrite = null;
    provider.events.set('shared', { ...provider.events.get('shared'), etag: '"99"', summary: 'Google newest' });
  };
  status = await f.sync(state);
  assert.equal(provider.writes.at(-1).method, 'DELETE');
  assert.notEqual(provider.writes.at(-1).match, '"99"');
  assert.equal(status.conflicts[0].local, null);
  assert.equal(status.conflicts[0].remote.title, 'Google newest');
  resolve(state, status.conflicts[0], 'keep-google');
  assert.equal(get(state, 'shared').title, 'Google newest');

  modify(state, get(state, 'shared'), { title: 'Rebuild a Google copy' });
  provider.events.delete('shared');
  status = await f.sync(state);
  assert.equal(status.conflicts[0].remote, null);
  assert.equal(status.conflicts[0].reason, 'deleted-on-google');
  resolve(state, status.conflicts[0], 'keep-hub');
  assert.equal((await f.sync(state)).pendingCount, 0);
  assert.equal(provider.events.size, 1);
  assert.match(provider.writes.at(-1).id, /^hub[0-9a-f]{32}$/);
  assert.equal(provider.writes.at(-1).body.summary, 'Rebuild a Google copy');
});

test('ambiguous inserts are checkpointed, recovered after restart and never duplicated or mistaken for a collision', async t => {
  const f = await fixture(t);
  await f.connect();
  let state = newGoogleWriteState();
  const { provider } = f;
  await f.sync(state);
  const first = add(state, { title: 'Save once', reminderMinutes: 30 });
  provider.loseResponse = write => write.method === 'POST';
  let durable;
  const save = () => { durable = JSON.stringify(state); };
  assert.match((await f.sync(state, save)).error, /could not finish/);
  assert.equal(provider.writes.length, 1);
  assert.equal(provider.events.size, 1);
  assert.equal(JSON.parse(durable).outbox[first.id].sent, true);
  assert.ok(provider.writes[0].body.extendedProperties.private[markerKey]);
  state = JSON.parse(durable);
  provider.loseResponse = null;
  await f.sync(state);
  assert.equal(provider.writes.length, 1);
  assert.equal(get(state, provider.writes[0].id).syncStatus, 'synced');

  const second = add(state, { title: 'Collided draft' });
  provider.beforeWrite = write => {
    provider.beforeWrite = null;
    provider.events.set(write.id, event(write.id, { summary: 'Someone else’s event' }));
  };
  const status = await f.sync(state);
  const [conflict] = status.conflicts;
  assert.equal(conflict.id, second.id);
  assert.equal(conflict.reason, 'id-unavailable');
  assert.equal(conflict.remote.title, 'Someone else’s event');
  assert.deepEqual(conflict.resolutions, ['keep-google', 'keep-both']);
  resolve(state, conflict, 'keep-both');
  await f.sync(state);
  assert.equal(provider.events.size, 3);
  assert.equal(provider.events.get(second.id.slice(7)).summary, 'Someone else’s event');
  assert.equal(provider.writes.at(-1).body.summary, 'Collided draft');
});

test('an ambiguous insert subsequently deleted on Google stays deleted until reviewed', async t => {
  const f = await fixture(t);
  await f.connect();
  const state = newGoogleWriteState();
  await f.sync(state);
  const pending = add(state, { title: 'Preserve the draft' });
  f.provider.loseResponse = () => true;
  await f.sync(state);
  const id = f.provider.writes[0].id;
  f.provider.events.delete(id);
  f.provider.listResult = () => ({ body: { items: [{ id, status: 'cancelled' }], nextSyncToken: 'tombstone' } });
  const status = await f.sync(state);
  assert.equal(f.provider.writes.length, 1);
  assert.equal(status.conflicts[0].id, pending.id);
  assert.equal(status.conflicts[0].local.title, pending.title);
  assert.equal(status.conflicts[0].remote, null);
  assert.equal(status.conflicts[0].reason, 'deleted-on-google');
});

test('a failed durable checkpoint and a mismatched refreshed account both stop outbound writes', async t => {
  const f = await fixture(t);
  await f.connect();
  let state = newGoogleWriteState();
  await f.sync(state);
  const pending = add(state);
  let durable;
  await assert.rejects(f.sync(state, () => {
    if (state.outbox[pending.id].sent) throw new Error('fixture disk error');
    durable = JSON.stringify(state);
  }), /fixture disk error/);
  assert.equal(f.provider.writes.length, 0);
  state = JSON.parse(durable);
  assert.equal(state.outbox[pending.id].sent, false);

  f.provider.account = 'wrong-account@example.test';
  const status = await f.sync(state);
  assert.match(status.error, /original account/);
  assert.equal(status.pendingCount, 1);
  assert.equal(f.provider.writes.length, 0);
  assert.doesNotMatch(JSON.stringify(status), /wrong-account|fixture-refresh-token/);
  f.provider.account = account;
  assert.equal((await f.sync(state)).pendingCount, 0);
  assert.equal(f.provider.writes.length, 1);
});

test('a later offline edit survives a lost PATCH response and requires review before replaying over a remote change', async t => {
  const f = await fixture(t);
  await f.connect();
  const state = newGoogleWriteState();
  f.provider.events.set('personal', event('personal'));
  await f.sync(state);
  modify(state, get(state, 'personal'), { title: 'First edit' });
  f.provider.loseResponse = write => write.method === 'PATCH';
  await f.sync(state);
  modify(state, get(state, 'personal'), { location: 'Second offline edit' });
  f.provider.loseResponse = null;
  const updated = f.provider.events.get('personal');
  f.provider.events.set('personal', { ...updated, etag: '"100"', location: 'New remote location' });
  const status = await f.sync(state);
  assert.equal(f.provider.writes.length, 1);
  assert.equal(status.conflicts[0].local.location, 'Second offline edit');
  assert.equal(status.conflicts[0].remote.location, 'New remote location');
  assert.equal(status.conflicts[0].remote.title, 'First edit');

  resolve(state, status.conflicts[0], 'keep-hub');
  await f.sync(state);
  assert.equal(f.provider.writes.at(-1).match, '"100"');
  assert.equal(f.provider.events.get('personal').location, 'Second offline edit');
  remove(state, get(state, 'personal'));
  f.provider.loseResponse = write => write.method === 'DELETE';
  await f.sync(state);
  const before = f.provider.writes.length;
  assert.equal((await f.sync(state)).pendingCount, 0);
  assert.equal(f.provider.writes.length, before);
  assert.equal(f.provider.events.has('personal'), false);
});
