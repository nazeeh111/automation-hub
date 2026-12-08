import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { DateTime } from 'luxon';
import { chromium } from 'playwright';
import * as calendar from '../hub/calendar/service.mjs';
import { startHub } from '../hub/service.mjs';

const checks = fileURLToPath(new URL('./', import.meta.url));
const output = join(checks, 'calendar-design');
const directory = await mkdtemp(join(checks, 'calendar-design-fixture-'));
const zone = 'America/New_York';
const selected = DateTime.now().setZone(zone).startOf('month').plus({ days: 9 });
const date = shift => selected.plus({ days: shift }).toISODate();
const slot = (shift, hour, minutes = 0) => selected.plus({ days: shift, hours: hour, minutes }).toISO();
const entries = [
  { title: 'Review scheduled runs', start: slot(0, 8, 30) },
  { title: 'Weekly data checks', start: slot(2, 14) },
  { title: 'Refresh publication drafts', start: slot(8, 9) },
];

let hub;
let browser;
try {
  await mkdir(output, { recursive: true });
  hub = await startHub({
    directory, port: 0, modules: { calendar, n8n: {
      n8nRoute: ({ path }) => path === '/api/n8n/upcoming' ? { entries } : undefined,
    } },
  });
  const token = await readFile(join(directory, 'ui.token'), 'utf8');
  async function post(resource, body) {
    const response = await fetch(`${hub.origin}/api/calendar/${resource}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
  }
  for (const appointment of [
    { title: 'Review workflow changes', start: slot(0, 9), end: slot(0, 10, 30) },
    { title: 'Prepare release notes', start: slot(0, 9, 30), end: slot(0, 10, 30) },
    { title: 'Friday maintenance window', start: slot(1, 11), end: slot(1, 12), recurrence: { frequency: 'weekly', count: 3 } },
    { title: 'Quarterly maintenance', start: date(6), end: date(8), allDay: true },
    { title: 'Publish the approved draft', start: slot(9, 15), end: slot(9, 16) },
    { title: 'Archive review evidence', start: slot(13, 10), end: slot(13, 11) },
    { title: 'Check recurring reminders', start: slot(-4, 13), end: slot(-4, 13, 45) },
  ]) await post('events', { timeZone: zone, ...appointment });
  await post('sources', {
    name: 'London operations',
    ics: [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Calendar design fixture//EN',
      'BEGIN:VEVENT', 'UID:london-operations', 'DTSTAMP:20260101T000000Z',
      `DTSTART;TZID=Europe/London:${date(0).replaceAll('-', '')}T153000`,
      `DTEND;TZID=Europe/London:${date(0).replaceAll('-', '')}T163000`,
      'SUMMARY:London operations handoff', 'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n'),
  });

  browser = await chromium.launch();
  const context = await browser.newContext({ timezoneId: zone, locale: 'en-US' });
  const page = await context.newPage();
  await page.goto(`${hub.origin}/#session=${token}`);
  await page.getByRole('link', { name: 'Calendar' }).click();
  const controls = page.getByRole('region', { name: 'Calendar controls' });
  const agenda = page.getByRole('region', { name: 'Selected day agenda' });
  const views = page.getByRole('region', { name: 'Calendar views' });
  await controls.getByText('Date & time zone').click();
  await controls.getByLabel('Go to date').fill(date(0));
  await controls.getByText('Date & time zone').click();
  await expect(agenda.getByText('London operations handoff')).toBeVisible();
  await expect(agenda.locator('li')).toHaveCount(4);
  for (const [width, height] of [[1440, 980], [768, 1024], [390, 860]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => window.scrollTo(0, 0));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const agendaBox = await agenda.boundingBox();
    const gridBox = await views.boundingBox();
    if (width === 390) assert.ok(agendaBox.y < gridBox.y, 'Mobile agenda should be above the calendar grid');
    else assert.ok(agendaBox.x > gridBox.x, 'Desktop agenda should be to the right of the calendar grid');
    await expect.poll(async () => page.locator('.fc').evaluate(grid => {
      const bounds = grid.getBoundingClientRect();
      const headers = [...grid.querySelectorAll('th.fc-col-header-cell')].map(cell => cell.getBoundingClientRect());
      return headers.length === 7
        && headers.every(cell => cell.left >= bounds.left - 1 && cell.right <= bounds.right + 1 && cell.width > 0)
        && Math.abs(headers[0].left - bounds.left) < 3
        && Math.abs(headers.at(-1).right - bounds.right) < 3;
    })).toBe(true);
    await page.screenshot({ path: join(output, `after-${width}.png`), animations: 'disabled', fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 980 });
  await controls.getByRole('button', { name: 'Week' }).click();
  await expect(views.locator('.fc-timeGridWeek-view').getByText('Review workflow changes')).toBeVisible();
  await expect(views.locator('.fc-timeGridWeek-view').getByText('Prepare release notes')).toBeVisible();
  await expect.poll(async () => views.locator('.fc-timeGridWeek-view').evaluate(root => {
    const clock = root.querySelector('[data-time="08:00:00"]');
    const scroller = clock.closest('.fc-scroller');
    const offset = clock.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    return scroller.scrollTop > 200 && offset >= -2 && offset < 70;
  })).toBe(true);
  await page.screenshot({ path: join(output, 'after-week-1440.png'), animations: 'disabled', fullPage: true });
  console.log(`Calendar screenshots: ${output}`);
} finally {
  await browser?.close();
  await hub?.close();
  await rm(directory, { recursive: true, force: true });
}
