import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DateTime } from 'luxon';
import * as calendar from '../hub/calendar/service.mjs';
import { startHub } from '../hub/service.mjs';

const directory = await mkdtemp(join(fileURLToPath(new URL('./', import.meta.url)), 'calendar-native-'));
const root = fileURLToPath(new URL('../', import.meta.url));

async function run(file, args) {
  await new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: root, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${file} exited with ${code}`)));
  });
}

let hub;
try {
  const executable = join(directory, 'calendar-probe');
  await run('xcrun', ['swiftc', 'checks/calendar-native.swift', 'mac/Endpoint.swift', '-o', executable]);
  hub = await startHub({
    directory, port: 0, modules: { calendar, n8n: {
      n8nRoute: ({ path }) => path === '/api/n8n/upcoming' ? { entries: [] } : undefined,
    } },
  });
  const token = await readFile(join(directory, 'ui.token'), 'utf8');
  const day = DateTime.now().toISODate();
  const nextDay = DateTime.now().plus({ days: 1 }).toISODate();
  const reply = await fetch(`${hub.origin}/api/calendar/events`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Native private appointment', allDay: true, start: day, end: nextDay }),
  });
  assert.equal(reply.status, 200);
  await writeFile(join(directory, 'native-import.ics'), [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Calendar native fixture//EN', 'BEGIN:VEVENT',
    'UID:native-fixture', 'DTSTAMP:20260101T000000Z',
    `DTSTART;VALUE=DATE:${day.replaceAll('-', '')}`, `DTEND;VALUE=DATE:${nextDay.replaceAll('-', '')}`,
    'SUMMARY:Native imported appointment', 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'));
  await run(executable, [directory]);
} finally {
  await hub?.close();
  await rm(directory, { recursive: true, force: true });
}
