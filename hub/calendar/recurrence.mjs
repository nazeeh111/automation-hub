import { DateTime } from 'luxon';
import { overlaps, wallTimeChoices, WALL_FORMAT } from './dates.mjs';

const UNITS = { daily: 'days', weekly: 'weeks', monthly: 'months', yearly: 'years' };
const MAX_ITERATIONS = 100_000;

export function recurrenceRule(recurrence, anchor, invalid) {
  if (recurrence === null) return null;
  if (!recurrence || !Object.hasOwn(UNITS, recurrence.frequency)) invalid('Choose a supported recurrence frequency.');
  const { frequency, interval = 1, count = null, until = null } = recurrence;
  if (!Number.isInteger(interval) || interval < 1 || interval > 365) invalid('Use a repeat interval between 1 and 365.');
  if (count !== null && (!Number.isInteger(count) || count < 1 || count > 10_000)) invalid('Use a repeat count between 1 and 10,000.');
  if (until !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(until) || !DateTime.fromISO(until).isValid || until < anchor)) {
    invalid('The last recurrence date must be on or after the first date.');
  }
  if (count !== null && until !== null) invalid('Choose either a repeat count or a last recurrence date.');
  return { frequency, interval, count, until };
}

function seriesTiming(event) {
  const zone = event.timeZone ?? 'UTC';
  const first = DateTime.fromISO(event.start, { zone });
  const end = DateTime.fromISO(event.end, { zone });
  const duration = event.allDay ? end.diff(first, 'days').days : end.toMillis() - first.toMillis();
  return { first, zone, duration };
}

function occurrenceStart(first, zone, unit, index) {
  if (!index) return first;
  const day = first.startOf('day').plus({ [unit]: index });
  if ((unit === 'months' || unit === 'years') && day.day !== first.day) return null;
  const wall = `${day.toISODate()}T${first.toFormat('HH:mm')}`;
  const [early] = wallTimeChoices(wall, zone);
  // RFC 5545 excludes recurrence instances with nonexistent local times.
  return early?.plus({ seconds: first.second, milliseconds: first.millisecond }) ?? null;
}

function baseOccurrence(event, starting, duration) {
  const { recurrence, exceptions, ...properties } = event;
  const start = event.allDay ? starting.toISODate() : starting.toUTC().toISO();
  const end = event.allDay ? starting.plus({ days: duration }).toISODate() : starting.plus({ milliseconds: duration }).toUTC().toISO();
  return { ...properties, start, end, id: `${event.id}:${start}`, seriesId: event.id, occurrence: start, seriesRevision: event.revision };
}

function* series(event, range) {
  const { first, zone, duration } = seriesTiming(event);
  const { frequency, interval, until, count } = event.recurrence;
  const unit = UNITS[frequency];
  let generated = 0;
  let lastPeriod;
  for (let number = 0; number < MAX_ITERATIONS; number++) {
    const period = first.startOf('day').plus({ [unit]: number * interval });
    const date = period.toISODate();
    if (!date || date === lastPeriod || date >= range.endDay || (until && date > until) || (count && generated >= count)) break;
    lastPeriod = date;
    const starting = occurrenceStart(first, zone, unit, number * interval);
    if (!starting) continue;
    generated++;
    yield baseOccurrence(event, starting, duration);
  }
}

export function expandEvent(event, range) {
  if (!event.recurrence) return overlaps(event, range) ? [event] : [];
  const exceptions = new Map((event.exceptions ?? []).map(exception => [exception.occurrence, exception.event]));
  const result = [];
  // The owning zone may have a different date from the viewing zone.
  const endDay = DateTime.fromMillis(range.end, { zone: event.timeZone ?? 'UTC' }).plus({ days: 2 }).toISODate();
  for (const occurrence of series(event, { endDay })) {
    const modified = exceptions.get(occurrence.occurrence);
    if (modified === undefined && overlaps(occurrence, range)) result.push(occurrence);
  }
  for (const [occurrence, modified] of exceptions) {
    if (modified && overlaps(modified, range)) {
      result.push({ ...modified, id: `${event.id}:${occurrence}`, seriesId: event.id, occurrence, seriesRevision: event.revision });
    }
  }
  return result;
}

export function findOccurrence(event, key) {
  if (!event.recurrence) return undefined;
  const date = DateTime.fromISO(key, { zone: event.timeZone ?? 'UTC' });
  if (!date.isValid) return undefined;
  const endDay = date.plus({ days: 1 }).toISODate();
  for (const occurrence of series(event, { endDay })) {
    if (occurrence.occurrence === key) return occurrence;
  }
}
