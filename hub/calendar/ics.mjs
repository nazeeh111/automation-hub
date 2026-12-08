import ICAL from 'ical.js';
import { DateTime } from 'luxon';
import { DAY, overlaps, sourceInstant } from './dates.mjs';

const MAX_EVENTS = 10_000;
const MAX_ITERATIONS = 50_000;

export function readICS(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 2_000_000) {
    throw new Error('Choose an ICS file under 2 MB.');
  }
  const calendar = new ICAL.Component(ICAL.parse(text.replace(/^\uFEFF/, '')));
  if (calendar.name !== 'vcalendar') throw new Error('The file must contain one iCalendar calendar.');
  const components = calendar.getAllSubcomponents('vevent');
  if (components.length > MAX_EVENTS) throw new Error('The calendar contains too many events.');
  return { calendar, components };
}

function timeValue(time, timezone) {
  if (time.isDate) return time.toString();
  if (time.zone !== ICAL.Timezone.localTimezone) return time.toJSDate().toISOString();
  // ICS may supply an IANA TZID without a VTIMEZONE. Floaters without either use UTC.
  return sourceInstant(time.toString(), timezone || 'UTC');
}

function eventTimeZone(component, name) {
  return component.getFirstProperty(name)?.getParameter('tzid');
}

function displayAlarms(component, start, end) {
  return component.getAllSubcomponents('valarm').flatMap(alarm => {
    if (alarm.getFirstPropertyValue('action')?.toUpperCase() !== 'DISPLAY') return [];
    const trigger = alarm.getFirstProperty('trigger');
    const value = trigger?.getFirstValue();
    if (value instanceof ICAL.Time) return [timeValue(value, trigger.getParameter('tzid'))];
    if (!(value instanceof ICAL.Duration)) return [];
    const anchor = trigger.getParameter('related')?.toUpperCase() === 'END' ? end : start;
    return [new Date(Date.parse(anchor) + value.toSeconds() * 1000).toISOString()];
  });
}

export function sourceEvents(source, range) {
  const { components } = readICS(source.ics);
  const groups = new Map();
  for (const component of components) {
    const event = new ICAL.Event(component, { exceptions: [] });
    if (!event.uid) throw new Error('Every ICS event must have a UID.');
    const group = groups.get(event.uid) ?? { master: null, exceptions: new Map() };
    if (event.isRecurrenceException()) group.exceptions.set(event.recurrenceId.toString(), event);
    else group.master = event;
    groups.set(event.uid, group);
  }

  const items = [];
  function append(event, startDate, endDate, occurrence = '') {
    if (event.component.getFirstPropertyValue('status')?.toUpperCase() === 'CANCELLED') return;
    if (!startDate || !endDate) throw new Error('Every ICS event must have a valid start.');
    const tzid = eventTimeZone(event.component, 'dtstart');
    const start = timeValue(startDate, tzid);
    const end = timeValue(endDate, eventTimeZone(event.component, 'dtend') || tzid);
    const item = {
      id: `${source.id}:${JSON.stringify([event.uid, occurrence])}`, sourceId: source.id,
      title: event.summary || 'Untitled event', description: event.description || '', location: event.location || '',
      start, end, allDay: startDate.isDate, readOnly: true,
    };
    if (overlaps(item, range)) {
      item.alarms = displayAlarms(event.component, start, end);
      items.push(item);
      if (items.length > MAX_EVENTS) throw new Error('This date range contains too many ICS occurrences.');
    }
  }

  let remaining = MAX_ITERATIONS;
  for (const { master, exceptions } of groups.values()) {
    if (master?.component.getFirstPropertyValue('status')?.toUpperCase() === 'CANCELLED') continue;
    const seen = new Set();
    if (master) {
      if (!master.startDate) throw new Error('Every ICS event must have a valid start.');
      if (!master.isRecurring()) append(master, master.startDate, master.endDate);
      else {
        for (const exception of exceptions.values()) {
          if (exception.startDate) master.relateException(exception);
        }
        const iterator = master.iterator();
        for (let original = iterator.next(); original; original = iterator.next()) {
          if (--remaining < 0) throw new Error('An ICS recurrence exceeded the expansion limit.');
          const key = original.toString();
          const exception = exceptions.get(key)
            ?? exceptions.get(original.convertToZone(ICAL.Timezone.utcTimezone).toString());
          // A THISANDFUTURE exception may shift an occurrence earlier.
          const detail = master.getOccurrenceDetails(original);
          const originalTime = Date.parse(timeValue(original, eventTimeZone(master.component, 'dtstart')));
          const actualTime = Date.parse(timeValue(detail.startDate, eventTimeZone(detail.item.component, 'dtstart')));
          if (Math.min(originalTime, actualTime) >= range.end + 2 * DAY) break;
          if (exception) seen.add(exception.recurrenceId.toString());
          if (exception?.component.getFirstPropertyValue('status')?.toUpperCase() === 'CANCELLED') continue;
          append(detail.item, detail.startDate, detail.endDate, key);
        }
      }
    }
    // A moved occurrence can land in the window even if its original date is beyond it.
    for (const [key, exception] of exceptions) {
      if (seen.has(key) || exception.component.getFirstPropertyValue('status')?.toUpperCase() === 'CANCELLED') continue;
      append(exception, exception.startDate, exception.endDate, key);
    }
  }
  return items;
}

function icalTime(value, allDay, zone) {
  if (allDay) return ICAL.Time.fromDateString(value);
  if (!zone || zone === 'UTC') return ICAL.Time.fromJSDate(new Date(value), true);
  return ICAL.Time.fromDateTimeString(DateTime.fromISO(value, { zone }).toFormat("yyyy-MM-dd'T'HH:mm:ss"));
}

function putTime(component, field, value, allDay, zone) {
  const property = component.addPropertyWithValue(field, icalTime(value, allDay, zone));
  if (zone && zone !== 'UTC' && !allDay) property.setParameter('tzid', zone);
}

function exportRule(event) {
  const { frequency, interval, count, until } = event.recurrence;
  let rule = `FREQ=${frequency.toUpperCase()};INTERVAL=${interval}`;
  if (count) rule += `;COUNT=${count}`;
  if (until) {
    const last = event.allDay ? icalTime(until, true) : icalTime(DateTime.fromISO(until, { zone: event.timeZone }).endOf('day').toUTC().toISO(), false);
    rule += `;UNTIL=${last.toICALString()}`;
  }
  return ICAL.Recur.fromString(rule);
}

function buildEvent(event, uid, wallZone) {
  const component = new ICAL.Component('vevent');
  component.addPropertyWithValue('uid', uid);
  component.addPropertyWithValue('dtstamp', icalTime(event.updatedAt, false));
  putTime(component, 'dtstart', event.start, event.allDay, wallZone);
  if (wallZone && !event.allDay) {
    const seconds = Math.floor((Date.parse(event.end) - Date.parse(event.start)) / 1000);
    component.addPropertyWithValue('duration', ICAL.Duration.fromSeconds(seconds));
  } else {
    putTime(component, 'dtend', event.end, event.allDay);
  }
  component.addPropertyWithValue('summary', event.title);
  if (event.description) component.addPropertyWithValue('description', event.description);
  if (event.location) component.addPropertyWithValue('location', event.location);
  if (event.reminderMinutes !== null) {
    const alarm = new ICAL.Component('valarm');
    alarm.addPropertyWithValue('action', 'DISPLAY');
    alarm.addPropertyWithValue('description', event.title);
    alarm.addPropertyWithValue('trigger', ICAL.Duration.fromSeconds(-event.reminderMinutes * 60));
    component.addSubcomponent(alarm);
  }
  return component;
}

function zoneDefinition(zone, fromYear, throughYear) {
  const component = new ICAL.Component('vtimezone');
  component.addPropertyWithValue('tzid', zone);
  const first = DateTime.utc(fromYear, 1, 1).toMillis();
  const last = DateTime.utc(throughYear + 1, 1, 1).toMillis();
  const dateAt = timestamp => DateTime.fromMillis(timestamp, { zone });
  const observances = new Map();
  let previous = dateAt(first);

  function observe(timestamp, from, to, daylight) {
    const local = DateTime.fromMillis(timestamp + 60_000 * from, { zone: 'UTC' });
    const time = ICAL.Time.fromDateTimeString(local.toFormat("yyyy-MM-dd'T'HH:mm:ss"));
    const key = `${from}/${to}/${daylight}`;
    let observance = observances.get(key);
    if (!observance) {
      observance = new ICAL.Component(daylight ? 'daylight' : 'standard');
      observance.addPropertyWithValue('dtstart', time);
      observance.addPropertyWithValue('tzoffsetfrom', ICAL.UtcOffset.fromSeconds(from * 60));
      observance.addPropertyWithValue('tzoffsetto', ICAL.UtcOffset.fromSeconds(to * 60));
      observances.set(key, observance);
      component.addSubcomponent(observance);
    } else {
      observance.addPropertyWithValue('rdate', time);
    }
  }

  observe(first, previous.offset, previous.offset, previous.isInDST);
  for (let next = first + 7 * DAY; next < last; next += 7 * DAY) {
    const current = dateAt(next);
    if (current.offset !== previous.offset) {
      let low = (next - 7 * DAY) / 60_000;
      let high = next / 60_000;
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (dateAt(middle * 60_000).offset === previous.offset) low = middle;
        else high = middle;
      }
      observe(high * 60_000, previous.offset, current.offset, current.isInDST);
    }
    previous = current;
  }
  return component;
}

export function writeICS(events) {
  const calendar = new ICAL.Component('vcalendar');
  calendar.addPropertyWithValue('version', '2.0');
  calendar.addPropertyWithValue('prodid', '-//Automation Hub//Calendar//EN');
  const zones = new Map();
  const currentYear = new Date().getUTCFullYear();
  for (const event of events) {
    if (!event.recurrence || event.allDay || !event.timeZone || event.timeZone === 'UTC') continue;
    const bounds = zones.get(event.timeZone) ?? [currentYear - 1, currentYear + 20];
    const year = DateTime.fromISO(event.start, { zone: event.timeZone }).year;
    bounds[0] = Math.max(1, Math.min(bounds[0], year - 1));
    bounds[1] = Math.min(9998, Math.max(bounds[1], year + 20, Number(event.recurrence.until?.slice(0, 4) ?? 0) + 1));
    zones.set(event.timeZone, bounds);
  }
  for (const [zone, [first, last]] of zones) calendar.addSubcomponent(zoneDefinition(zone, first, last));
  for (const event of events) {
    const uid = `${event.id}@automation-hub`;
    const wallZone = event.recurrence ? event.timeZone : undefined;
    const component = buildEvent(event, uid, wallZone);
    if (event.recurrence) component.addPropertyWithValue('rrule', exportRule(event));
    calendar.addSubcomponent(component);
    const exceptions = [...(event.exceptions ?? [])];
    if (wallZone && !event.allDay && !exceptions.some(exception => exception.occurrence === event.start)) {
      // A TZID wall time signifies its first occurrence at a fold. An override
      // keeps an explicitly chosen second occurrence as the same UTC instant.
      const zoned = DateTime.fromISO(event.start, { zone: wallZone });
      if (zoned.getPossibleOffsets().some(candidate => candidate.toMillis() < zoned.toMillis())) {
        exceptions.push({ occurrence: event.start, event });
      }
    }
    for (const exception of exceptions) {
      if (!exception.event) {
        putTime(component, 'exdate', exception.occurrence, event.allDay, wallZone);
        continue;
      }
      const override = buildEvent(exception.event, uid);
      putTime(override, 'recurrence-id', exception.occurrence, event.allDay, wallZone);
      calendar.addSubcomponent(override);
    }
  }
  return `${calendar.toString()}\r\n`;
}
