import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { chromium } from 'playwright';
import * as calendar from '../hub/calendar/service.mjs';
import { startHub } from '../hub/service.mjs';

const directory = await mkdtemp(join(fileURLToPath(new URL('./', import.meta.url)), 'calendar-ui-'));
const recent = new Date();
const scheduleStart = new Date(recent.valueOf() + 60_000).toISOString();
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
      start: scheduleStart, end: new Date(recent.valueOf() + 120_000).toISOString(), reminderMinutes: 5,
    }),
  });
  assert.equal(due.status, 200);
  browser = await chromium.launch({ downloadsPath: directory });
  const context = await browser.newContext({ timezoneId: 'America/New_York' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${hub.origin}/#session=${token}`);
  await page.getByRole('link', { name: 'Calendar' }).click();
  const views = page.getByRole('region', { name: 'Calendar views' });
  const region = page.getByRole('region', { name: 'Selected day agenda' });
  await expect(views.locator('.fc-dayGridMonth-view')).toBeVisible();
  await expect(views.getByText('Fixture automation schedule')).toBeVisible();
  await views.getByLabel('Hub schedules').uncheck();
  await expect(views.getByText('Fixture automation schedule')).toHaveCount(0);
  await views.getByLabel('Hub schedules').check();
  await expect(views.getByText('Fixture automation schedule')).toBeVisible();
  const reminders = page.getByRole('region', { name: 'Due reminders' });
  await expect(reminders.getByText('Private fixture reminder')).toBeVisible();
  await reminders.getByRole('button', { name: 'Dismiss reminder for Private fixture reminder' }).click();
  await expect(reminders).toHaveCount(0);

  await views.getByRole('button', { name: 'Week', exact: true }).click();
  await expect(views.locator('.fc-timeGridWeek-view')).toBeVisible();
  await views.getByRole('button', { name: 'Day', exact: true }).click();
  await expect(views.locator('.fc-timeGridDay-view')).toBeVisible();
  await views.getByRole('button', { name: 'Agenda', exact: true }).click();
  await expect(views.locator('.fc-listMonth-view')).toBeVisible();
  await views.getByRole('button', { name: 'Month', exact: true }).click();
  await views.getByLabel('Display time zone').selectOption('America/New_York');
  await views.getByLabel('Go to date').fill('2026-03-08');
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  await page.getByLabel('Title', { exact: true }).fill('DST fixture event');
  await page.getByLabel('Start', { exact: true }).fill('2026-03-08T02:30');
  await page.getByRole('button', { name: 'Save event' }).click();
  await expect(page.getByText('This wall time does not exist in America/New_York.')).toBeVisible();
  await page.getByLabel('Start', { exact: true }).fill('2026-11-01T01:30');
  await page.getByLabel('End', { exact: true }).fill('2026-11-01T02:30');
  await expect(page.getByLabel('Start occurrence')).toBeVisible();
  await page.getByLabel('Start occurrence').selectOption('-300');
  await page.getByLabel('Repeats').selectOption('weekly');
  await page.getByLabel('Ends').selectOption('count');
  await page.getByLabel('Occurrences', { exact: true }).fill('2');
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
  console.log('Calendar production UI passed: four views, overlays, reminder, DST editing, recurrence, ICS file import/export.');
} finally {
  await browser?.close();
  await hub?.close();
  await rm(directory, { recursive: true, force: true });
}
