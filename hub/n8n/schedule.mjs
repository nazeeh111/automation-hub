import { createHash } from 'node:crypto';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const weekdays = 'sun mon tue wed thu fri sat'.split(' ');
const presets = {
  '@yearly': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *', '@hourly': '0 * * * *', '@weekdays': '0 0 * * 1-5', '@weekends': '0 0 * * 0,6',
};

function field(source, min, max, aliases = []) {
  const values = new Set();
  const val = token => /^\d{1,2}$/.test(token) ? Number(token) : aliases.includes(token) ? aliases.indexOf(token) + min : NaN;
  for (const chunk of source.split(',')) {
    const match = /^(\*|[a-z]{3}|\d{1,2})(?:-([a-z]{3}|\d{1,2}))?(?:\/([1-9]\d?))?$/.exec(chunk);
    if (!match) return null;
    const [, first, last, step] = match;
    const from = first === '*' ? min : val(first);
    const to = last ? val(last) : first === '*' || step ? max : from;
    if (!(from >= min && to <= max && from <= to)) return null;
    for (let value = from; value <= to; value += Number(step ?? 1)) values.add(aliases === weekdays && value === 7 ? 0 : value);
  }
  return [...values].sort((a, b) => a - b);
}

export function cronFields(expression) {
  if (typeof expression !== 'string' || expression.length > 120) return null;
  const source = expression.trim().toLowerCase();
  const units = (Object.hasOwn(presets, source) ? presets[source] : source).split(/\s+/);
  if (units.length === 5) units.unshift('0');
  if (units.length !== 6) return null;
  const fields = [[0, 59], [0, 59], [0, 23], [1, 31], [1, 12, months], [0, 7, weekdays]]
    .map((range, index) => field(units[index], ...range));
  return fields.every(Boolean) ? fields : null;
}

export function cleanCron(expression) {
  return cronFields(expression) ? expression.trim().replace(/\s+/g, ' ') : null;
}

function fieldsFor(rule, identity, stableJitter) {
  if (rule.dynamic || rule.invalid) return null;
  if (rule.field === 'cronExpression') return cronFields(rule.expression);
  if (rule.field === 'seconds') {
    const seconds = rule.secondsInterval ?? 30;
    return seconds > 0 && seconds < 60 ? cronFields(`*/${seconds} * * * * *`) : null;
  }
  // The verified n8n releases use deterministic fillers. Releases that
  // select randomized values at publication cannot be inferred.
  if (!stableJitter || !identity) return null;
  const filler = (label, low, high) => low + createHash('sha256').update(`${identity}:${label}`).digest().readUInt32BE(0) % (high - low);
  const second = filler('second', 0, 60);
  const minute = rule.triggerAtMinute ?? filler('minute', 0, 60);
  const hour = rule.triggerAtHour ?? filler('hour', 0, 24);
  const day = rule.triggerAtDayOfMonth ?? filler('dayOfMonth', 1, 29);
  const minutes = rule.minutesInterval ?? 5;
  // Larger calendar intervals rely on n8n's private recurrence state.
  switch (rule.field) {
    case 'minutes': return minutes < 60 && 60 % minutes === 0 ? cronFields(`${second} */${minutes} * * * *`) : null;
    case 'hours': return (rule.hoursInterval ?? 1) === 1 ? cronFields(`${second} ${minute} * * * *`) : null;
    case 'days': return (rule.daysInterval ?? 1) === 1 ? cronFields(`${second} ${minute} ${hour} * * *`) : null;
    case 'weeks': return (rule.weeksInterval ?? 1) === 1
      ? cronFields(`${second} ${minute} ${hour} * * ${rule.triggerAtDay ? rule.triggerAtDay.join(',') || '*' : '0'}`) : null;
    case 'months': return (rule.monthsInterval ?? 1) === 1 ? cronFields(`${second} ${minute} ${hour} ${day} * *`) : null;
    default: return null;
  }
}

function wallTime(formatter, value) {
  const values = Object.fromEntries(formatter.formatToParts(value).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, values.second);
}

export function occurrences(fields, timezone, from, to, limit) {
  const [seconds, minutes, hours, days, months, weekdays] = fields;
  const formatter = new Intl.DateTimeFormat('en', { timeZone: timezone, calendar: 'gregory', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const local = wallTime(formatter, from);
  const firstDay = Math.floor(local / DAY) * DAY;
  const lastDay = Math.floor(wallTime(formatter, to) / DAY) * DAY;
  const dates = [];
  for (let day = firstDay; day <= lastDay && dates.length < limit; day += DAY) {
    const date = new Date(day);
    if (!months.includes(date.getUTCMonth() + 1)) continue;
    const dayMatch = days.includes(date.getUTCDate());
    const weekdayMatch = weekdays.includes(date.getUTCDay());
    if (!(days.length === 31 ? weekdayMatch : weekdays.length === 7 ? dayMatch : dayMatch || weekdayMatch)) continue;
    const offsets = [...new Set([-36, -12, 0, 12, 36].map(hours => {
      const instant = day + hours * HOUR;
      return wallTime(formatter, instant) - instant;
    }))];
    const matches = new Set();
    let cutoff = Infinity;
    let gapEnd = -Infinity;
    const earliestOffset = Math.min(...offsets);
    const latestOffset = Math.max(...offsets);
    for (const hour of hours) {
      const hourStart = day + hour * HOUR;
      if (hourStart + HOUR - earliestOffset <= from) continue;
      if (hourStart - latestOffset > to || hourStart - latestOffset >= cutoff) break;
      for (const minute of minutes) {
        const minuteStart = hourStart + minute * 60000;
        if (minuteStart + 60000 - earliestOffset <= from || minuteStart + 60000 <= gapEnd) continue;
        if (minuteStart - latestOffset > to || minuteStart - latestOffset >= cutoff) break;
        for (const second of seconds) {
          const candidate = minuteStart + second * 1000;
          if (candidate < gapEnd) continue;
          const instants = offsets.map(offset => candidate - offset);
          if (Math.min(...instants) >= cutoff) break;
          if (offsets.length === 1) {
            if (instants[0] > from && instants[0] <= to) matches.add(instants[0]);
          } else {
            const exact = instants.filter(instant => wallTime(formatter, instant) === candidate).sort((a, b) => a - b);
            // A continuously active calendar trigger fires once in a repeated
            // hour. Resolve the wall time before applying the query window.
            if (exact[0] > from && exact[0] <= to) matches.add(exact[0]);
            // Cron coalesces scheduled times in a skipped wall-clock span
            // at the forward transition. Find that transition to the second.
            if (!exact.length) {
              let lo = Math.min(...instants);
              let hi = Math.max(...instants);
              if (wallTime(formatter, lo) < candidate && wallTime(formatter, hi) > candidate) {
                while (hi - lo > 1000) {
                  const mid = Math.floor((hi + lo) / 2000) * 1000;
                  if (wallTime(formatter, mid) < candidate) lo = mid;
                  else hi = mid;
                }
                gapEnd = wallTime(formatter, hi);
                if (hi > from && hi <= to) matches.add(hi);
              }
            }
          }
          if (matches.size >= limit && cutoff === Infinity) cutoff = Math.max(...matches);
        }
      }
    }
    dates.push(...[...matches].sort((a, b) => a - b).slice(0, limit - dates.length));
  }
  return dates;
}

export function upcoming(schedule, workflow, { from = Date.now(), to = from + 366 * DAY, limit = 6, stableJitter = false } = {}) {
  if (schedule.state === 'unknown') return { state: 'unavailable', reason: 'live_definition', entries: [] };
  if (schedule.state !== 'active') return { state: 'not_applicable', reason: null, entries: [] };
  if (!schedule.timezone) return { state: 'unavailable', reason: 'timezone', entries: [] };
  const entries = new Map();
  let unsupported = 0;
  let supported = 0;
  for (const trigger of schedule.triggers) {
    for (const rule of trigger.rules) {
      const identity = `${workflow.id}:${trigger.nodeId}`;
      const fields = trigger.type === 'n8n-nodes-base.scheduleTrigger' ? fieldsFor(rule, identity, stableJitter) : null;
      if (!fields) { unsupported++; continue; }
      supported++;
      for (const instant of occurrences(fields, schedule.timezone, from, to, limit)) {
        const start = new Date(instant).toISOString();
        entries.set(`${trigger.nodeId}:${start}`, { title: workflow.name, start, workflowId: workflow.id,
          nodeId: trigger.nodeId, nodeName: trigger.name, timezone: schedule.timezone, source: 'n8n_schedule_projection' });
      }
    }
    if (!trigger.rules.length) unsupported++;
  }
  return { state: unsupported ? supported ? 'partial' : 'unavailable' : 'projected',
    reason: unsupported ? 'unsupported_rule_or_scheduler_state' : null, entries: [...entries.values()]
      .sort((left, right) => left.start.localeCompare(right.start)).slice(0, limit) };
}
