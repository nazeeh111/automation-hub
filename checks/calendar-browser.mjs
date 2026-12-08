import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { DateTime } from 'luxon';
import { chromium } from 'playwright';
import * as calendar from '../hub/calendar/service.mjs';
import { startHub } from '../hub/service.mjs';

const directory = await mkdtemp(join(fileURLToPath(new URL('./', import.meta.url)), 'calendar-ui-'));
const recent = new Date();
const scheduleStart = DateTime.fromJSDate(recent, { zone: 'America/New_York' }).startOf('day').plus({ hours: 9 }).toISO();
const reminderStart = new Date(recent.valueOf() + 60_000).toISOString();
const n8n = {
  n8nRoute: ({ path }) => path === '/api/n8n/upcoming'
    ? { entries: [{ title: 'Fixture automation schedule', start: scheduleStart }] } : undefined,
};
let hub;
let browser;
try {
  hub = await startHub({ directory, port: 0, modules: { calendar, n8n } });
  const token = await readFile(join(directory, 'ui.token'), 'utf8');
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const due = await fetch(`${hub.origin}/api/calendar/events`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: 'Private fixture reminder',
      start: reminderStart, end: new Date(recent.valueOf() + 120_000).toISOString(), reminderMinutes: 5,
    }),
  });
  assert.equal(due.status, 200);
  browser = await chromium.launch({ downloadsPath: directory });
  const context = await browser.newContext({ timezoneId: 'America/New_York' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${hub.origin}/#session=${token}`);
  let simulateFailure = true;
  await page.route(/\/api\/calendar(?:\?|\/reminders$)/, route => simulateFailure
    ? route.fulfill({ status: 503, json: { error: 'Fixture connection unavailable.' } }) : route.continue());
  await page.getByRole('link', { name: 'Calendar' }).click();
  const views = page.getByRole('region', { name: 'Calendar views' });
  const controls = page.getByRole('region', { name: 'Calendar controls' });
  const region = page.getByRole('region', { name: 'Selected day agenda' });
  await expect(views.locator('.fc-dayGridMonth-view')).toBeVisible();
  await expect(region.getByText('Couldn’t load calendar events.')).toBeVisible();
  await expect(region.getByText('No events for this day.')).toHaveCount(0);
  await expect(page.getByText('Couldn’t check reminders.')).toBeVisible();
  simulateFailure = false;
  await region.getByRole('button', { name: 'Retry loading calendar events' }).click();
  await expect(page.getByText('Fixture connection unavailable.')).toHaveCount(0);
  simulateFailure = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(region.getByText('Couldn’t refresh calendar events.')).toBeVisible();
  simulateFailure = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByText('Fixture connection unavailable.')).toHaveCount(0);
  await expect(views.getByText('Fixture automation schedule')).toBeVisible();
  await views.getByLabel('Hub schedules').uncheck();
  await expect(views.getByText('Fixture automation schedule')).toHaveCount(0);
  await views.getByLabel('Hub schedules').check();
  await expect(views.getByText('Fixture automation schedule')).toBeVisible();
  const reminders = page.getByRole('region', { name: 'Due reminders' });
  await expect(reminders.getByText('Private fixture reminder')).toBeVisible();
  await reminders.getByRole('button', { name: 'Dismiss reminder for Private fixture reminder' }).click();
  await expect(reminders).toHaveCount(0);

  await controls.getByRole('button', { name: 'Week', exact: true }).click();
  await expect(views.locator('.fc-timeGridWeek-view')).toBeVisible();
  await controls.getByRole('button', { name: 'Day', exact: true }).click();
  await expect(views.locator('.fc-timeGridDay-view')).toBeVisible();
  await controls.getByRole('button', { name: 'Agenda', exact: true }).click();
  await expect(views.locator('.fc-listMonth-view')).toBeVisible();
  const keyboardSchedule = views.getByRole('button', { name: 'Fixture automation schedule' });
  await keyboardSchedule.focus();
  await keyboardSchedule.press('Enter');
  await expect(page.getByText('Hub schedule · Read only')).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).press('Escape');
  await expect(keyboardSchedule).toBeFocused();
  const month = controls.getByRole('button', { name: 'Month', exact: true });
  await month.click();
  await expect(month).toHaveAttribute('aria-pressed', 'true');
  await expect(month).toHaveCSS('color', 'rgb(255, 255, 255)');
  await controls.getByText('Date & time zone').click();
  await controls.getByLabel('Display time zone').selectOption('America/New_York');
  await controls.getByLabel('Go to date').fill('2026-03-08');
  await expect(views.locator('td[data-date="2026-03-08"]')).toHaveClass(/hub-calendar-selected-day/);
  await controls.getByText('Date & time zone').click();
  await page.setViewportSize({ width: 390, height: 820 });
  await expect(region).toBeVisible();
  assert.ok((await region.boundingBox()).y < (await views.boundingBox()).y);
  const quickAdd = region.getByRole('button', { name: '+ Add', exact: true });
  await quickAdd.focus();
  await quickAdd.press('Enter');
  const editor = page.getByRole('form', { name: 'Event editor' });
  await expect(editor.getByLabel('Title', { exact: true })).toBeFocused();
  await editor.getByLabel('Title', { exact: true }).press('Escape');
  await expect(quickAdd).toBeFocused();
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  await page.getByLabel('Title', { exact: true }).fill('DST fixture event');
  await page.getByLabel('Start', { exact: true }).fill('2026-03-08T02:30');
  await page.getByRole('button', { name: 'Save event' }).click();
  await expect(editor.getByText('This wall time does not exist in America/New_York.')).toBeInViewport();
  await expect(editor.getByLabel('Start', { exact: true })).toHaveAttribute('aria-invalid', 'true');
  await page.getByLabel('Start', { exact: true }).fill('2026-11-01T01:30');
  await page.getByLabel('End', { exact: true }).fill('2026-11-01T02:30');
  await expect(page.getByLabel('Start occurrence')).toBeVisible();
  await page.getByLabel('Start occurrence').selectOption('-300');
  await page.getByLabel('Repeats').selectOption('weekly');
  await page.getByLabel('Ends').selectOption('count');
  await page.getByLabel('Occurrences', { exact: true }).fill('2');
  await page.getByLabel('End', { exact: true }).fill('2026-10-31T02:30');
  await page.getByRole('button', { name: 'Save event' }).click();
  await expect(editor.getByText('End must be after start.')).toBeInViewport();
  await expect(editor.getByLabel('End', { exact: true })).toBeFocused();
  await page.getByLabel('End', { exact: true }).fill('2026-11-01T02:30');
  await page.getByRole('button', { name: 'Save event' }).click();
  await expect(region.getByRole('button', { name: /DST fixture event/ })).toBeVisible();
  const november = await fetch(`${hub.origin}/api/calendar?start=2026-11-01&end=2026-12-01`, { headers }).then(result => result.json());
  assert.equal(november.events.find(event => event.title === 'DST fixture event').start, '2026-11-01T06:30:00.000Z');
  await region.getByRole('button', { name: /DST fixture event/ }).click();
  await page.getByRole('button', { name: 'Skip occurrence' }).click();
  await page.getByRole('button', { name: 'Confirm deletion' }).click();
  await expect(region.getByRole('button', { name: /DST fixture event/ })).toHaveCount(0);

  await page.getByText('Calendar sources', { exact: false }).click();
  await page.getByLabel('Calendar name').fill('External fixture');
  await page.getByLabel('ICS file', { exact: true }).setInputFiles({
    name: 'regional.ics', mimeType: 'text/calendar', buffer: Buffer.from([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Calendar fixture//EN',
      'BEGIN:VEVENT', 'UID:fixture-europe', 'DTSTAMP:20260101T000000Z',
      'DTSTART;TZID=Europe/Berlin:20261101T100000', 'DTEND;TZID=Europe/Berlin:20261101T103000',
      'SUMMARY:Imported regional slot', 'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n')),
  });
  await page.getByRole('button', { name: 'Import ICS' }).click();
  await expect(region.getByRole('button', { name: /Imported regional slot/ })).toBeVisible();
  await region.getByRole('button', { name: /Imported regional slot/ }).click();
  await expect(page.getByText('Synced event · Read only')).toBeVisible();
  await views.getByLabel('Synced calendars').uncheck();
  await expect(region.getByRole('button', { name: /Imported regional slot/ })).toHaveCount(0);
  await controls.getByText('Date & time zone').click();
  await controls.getByLabel('Go to date').fill('2026-10-01');
  await controls.getByText('Date & time zone').click();
  await expect(controls.getByRole('heading', { name: 'October 2026' })).toBeVisible();
  await controls.getByText('Search', { exact: true }).click();
  const search = controls.getByRole('search');
  await search.getByLabel('Find events').fill('DST fixture event');
  await search.getByLabel('Search from').fill('2026-10-01');
  await search.getByLabel('Search through').fill('2026-11-30');
  await search.getByRole('button', { name: 'Find events' }).click();
  await controls.getByRole('button', { name: /DST fixture event/ }).click();
  await expect(editor.getByRole('heading', { name: 'Edit occurrence' })).toBeVisible();
  await expect(controls.getByRole('heading', { name: 'November 2026' })).toBeVisible();
  await editor.getByRole('button', { name: 'Close' }).press('Enter');
  await expect(controls.getByText('Search', { exact: true })).toBeFocused();

  await page.setViewportSize({ width: 1440, height: 900 });
  const prepared = await fetch(`${hub.origin}/api/calendar/events`, {
    method: 'POST', headers,
    body: JSON.stringify({ title: 'Drag resize fixture', allDay: true, start: '2026-11-10', end: '2026-11-11' }),
  }).then(reply => reply.json());
  const dragEvent = views.locator('.fc-event').filter({ hasText: 'Drag resize fixture' });
  function cell(day) { return views.locator(`td[data-date="${day}"]`); }
  async function drag(element, destination) {
    await element.scrollIntoViewIfNeeded();
    const source = await element.boundingBox();
    const target = await destination.boundingBox();
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width / 2, target.y + 26, { steps: 14 });
    await page.mouse.up();
  }
  const dragRoute = `**/api/calendar/events/${prepared.event.id}`;
  let rejectedRevision;
  await page.route(dragRoute, route => {
    rejectedRevision = route.request().postDataJSON().revision;
    return route.fulfill({ status: 409, json: { error: 'Fixture edit was stale.' } });
  });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(dragEvent).toBeVisible();
  await drag(dragEvent, cell('2026-11-11'));
  await expect(views.getByText('Fixture edit was stale.')).toBeVisible();
  await expect(cell('2026-11-10').getByText('Drag resize fixture')).toBeVisible();
  assert.equal(rejectedRevision, prepared.event.revision);
  await page.unroute(dragRoute);
  await drag(dragEvent, cell('2026-11-11'));
  await expect(cell('2026-11-11').getByText('Drag resize fixture')).toBeVisible();
  await expect(views.getByText('Fixture edit was stale.')).toHaveCount(0);
  await dragEvent.hover();
  await drag(dragEvent.locator('.fc-event-resizer-end'), cell('2026-11-12'));
  const persisted = await fetch(`${hub.origin}/api/calendar/events/${prepared.event.id}`, { headers }).then(reply => reply.json());
  assert.equal(persisted.event.start, '2026-11-11');
  await expect.poll(async () => {
    const result = await fetch(`${hub.origin}/api/calendar/events/${prepared.event.id}`, { headers }).then(reply => reply.json());
    return result.event.end;
  }).toBe('2026-11-13');
  await drag(cell('2026-11-17'), cell('2026-11-19'));
  await expect(editor.getByLabel('All day')).toBeChecked();
  await expect(editor.getByLabel('Start', { exact: true })).toHaveValue('2026-11-17');
  await expect(editor.getByLabel('Last day')).toHaveValue('2026-11-19');
  await editor.getByRole('button', { name: 'Close' }).click();

  await views.getByLabel('Synced calendars').check();
  const remote = {
    id: 'google:fixture', sourceId: 'google', revision: 'fixture-remote-revision', title: 'Google drag fixture',
    start: '2026-11-20', end: '2026-11-21', allDay: true, timeZone: 'America/New_York', readOnly: false,
  };
  await page.route(/\/api\/calendar\?/, async route => {
    const response = await route.fetch();
    const data = await response.json();
    return route.fulfill({ response, json: { ...data, events: [...data.events, remote] } });
  });
  let queued = 0;
  await page.route(/\/api\/calendar\/events\/google%3Afixture$/i, route => {
    const edit = route.request().postDataJSON();
    assert.equal(edit.revision, 'fixture-remote-revision');
    Object.assign(remote, edit, { syncStatus: 'pending' });
    queued++;
    return route.fulfill({ json: { event: remote } });
  });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const remoteBar = views.locator('.fc-event').filter({ hasText: 'Google drag fixture' });
  await expect(remoteBar).toBeVisible();
  await drag(remoteBar, cell('2026-11-21'));
  const reviewMove = views.getByRole('region', { name: 'Review Google calendar change' });
  await expect(reviewMove).toBeVisible();
  assert.equal(queued, 0);
  await reviewMove.getByRole('button', { name: 'Cancel' }).click();
  await expect(cell('2026-11-20').getByText('Google drag fixture')).toBeVisible();
  assert.equal(queued, 0);
  await drag(remoteBar, cell('2026-11-21'));
  await reviewMove.getByRole('button', { name: 'Queue Google change' }).click();
  await expect(cell('2026-11-21').getByText('Google drag fixture')).toBeVisible();
  assert.equal(queued, 1);

  const savedExport = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export ICS', exact: true }).click();
  const download = await savedExport;
  assert.equal(download.suggestedFilename(), 'automation-hub.ics');
  const output = join(directory, download.suggestedFilename());
  await download.saveAs(output);
  assert.match(await readFile(output, 'utf8'), /RRULE:FREQ=WEEKLY/);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Calendar', exact: true })).toBeVisible();
  assert.deepEqual(errors, []);
  console.log('Calendar UI passed: four views, retry and reconnect, mobile validation and keyboard focus, search, drag/resize/selection, rollback, remote confirmation, overlays, reminders, DST, recurrence, ICS.');
} finally {
  await browser?.close();
  await hub?.close();
  await rm(directory, { recursive: true, force: true });
}
