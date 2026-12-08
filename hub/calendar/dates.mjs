import { DateTime, IANAZone } from 'luxon';

export const DAY = 86_400_000;
export const WALL_FORMAT = "yyyy-MM-dd'T'HH:mm";

export function validZone(zone) {
  return typeof zone === 'string' && zone.length <= 128 && IANAZone.isValidZone(zone);
}

export function wallTimeChoices(value, zone) {
  const parsed = DateTime.fromISO(value, { zone });
  if (!parsed.isValid || parsed.toFormat(WALL_FORMAT) !== value) return [];
  return parsed.getPossibleOffsets().sort((first, second) => first.toMillis() - second.toMillis());
}

export function sourceInstant(value, zone) {
  const explicitOffset = /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value);
  const parsed = DateTime.fromISO(value, { zone, setZone: explicitOffset });
  // Imported ambiguous wall times use the first occurrence; gaps advance by the shift.
  const first = parsed.getPossibleOffsets().sort((a, b) => a.toMillis() - b.toMillis())[0];
  if (!first?.isValid) throw new Error('The source has an invalid date or time zone.');
  return first.toUTC().toISO();
}

export function dateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const instant = new Date(value);
  return Number.isFinite(+instant) && instant.toISOString().slice(0, 10) === value;
}

export function overlaps(event, range) {
  if (event.allDay) return event.start < range.endDay && event.end > range.startDay;
  return Date.parse(event.start) < range.end
    && (Date.parse(event.end) > range.start || Date.parse(event.start) >= range.start);
}

