import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import FullCalendar from '@fullcalendar/react';
import dayGridPlugin from '@fullcalendar/daygrid';
import timeGridPlugin from '@fullcalendar/timegrid';
import listPlugin from '@fullcalendar/list';
import interactionPlugin from '@fullcalendar/interaction';
import luxonPlugin from '@fullcalendar/luxon3';
import { DateTime } from 'luxon';
import { DAY, WALL_FORMAT, dateOnly, overlaps, wallTimeChoices } from './dates.mjs';
import './calendar.css';

const ROOT = '/api/calendar';
const plugins = [dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin, luxonPlugin];
const calendarViews = [['dayGridMonth', 'Month'], ['timeGridWeek', 'Week'], ['timeGridDay', 'Day'], ['listMonth', 'Agenda']];
const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const zones = [...new Set(['UTC', deviceZone, ...Intl.supportedValuesOf('timeZone')])].sort();
const dateOf = (value, zone) => DateTime.fromISO(value, { zone });
const dayOf = (day, zone) => dateOf(day, zone).toLocaleString({ weekday: 'long', month: 'short', day: 'numeric' });
const todayIn = zone => DateTime.now().setZone(zone).toISODate();
const eventKind = event => event.schedule ? 'schedule' : event.sourceId ? 'imported' : 'personal';

function Chevron({ direction }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
    <path d={direction === 'left' ? 'm10 3-5 5 5 5' : 'm6 3 5 5-5 5'} stroke="currentColor" strokeWidth="1.6" />
  </svg>;
}

function closeToolOnEscape(event) {
  if (event.key !== 'Escape' || !event.currentTarget.open) return;
  event.preventDefault();
  event.currentTarget.open = false;
  event.currentTarget.querySelector('summary').focus();
}

function dayRange(day, zone) {
  const start = dateOf(day, zone);
  const end = start.plus({ days: 1 });
  return { start: start.toMillis(), end: end.toMillis(), startDay: day, endDay: end.toISODate() };
}

function rangeLabel(event, zone) {
  if (event.allDay) {
    const last = dateOf(event.end, zone).minus({ days: 1 }).toISODate();
    return last === event.start ? 'All day' : `All day · through ${dayOf(last, zone)}`;
  }
  const start = dateOf(event.start, zone);
  if (!event.end || event.start === event.end) return start.toLocaleString(DateTime.TIME_SIMPLE);
  const end = dateOf(event.end, zone);
  const endDay = start.toISODate() === end.toISODate() ? '' : `${dayOf(end.toISODate(), zone)}, `;
  const format = start.offset === end.offset ? DateTime.TIME_SIMPLE : DateTime.TIME_WITH_SHORT_OFFSET;
  return `${start.toLocaleString(format)} – ${endDay}${end.toLocaleString(format)}`;
}

function scheduleEvents(schedules) {
  return schedules.flatMap(({ title, start }, index) => {
    if (start == null || !Number.isFinite(Date.parse(start))) return [];
    const allDay = dateOnly(start);
    return [{
      id: `schedule-${index}`, title: title || 'Hub schedule', schedule: true, readOnly: true, allDay,
      start: allDay ? start : new Date(start).toISOString(),
      end: allDay ? new Date(Date.parse(start) + DAY).toISOString().slice(0, 10) : new Date(start).toISOString(),
    }];
  });
}

async function request(api, path, method = 'GET', data) {
  const result = await api(`${ROOT}${path}`, method === 'GET' ? undefined : {
    method, ...(data === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
  });
  if (result?.error) throw new Error(result.error);
  return result;
}

function downloadICS({ fileName, ics }, urls) {
  const url = URL.createObjectURL(new Blob([ics], { type: 'text/calendar;charset=utf-8' }));
  urls.add(url);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
}

function OffsetChoice({ name, choices, offset, onChange }) {
  if (choices.length < 2) return null;
  return <label>{name} occurrence
    <select value={offset} onChange={e => onChange(e.target.value)}>
      <option value="">Choose an offset</option>
      {choices.map((candidate, index) => <option key={candidate.offset} value={candidate.offset}>
        {index === 0 ? 'First' : 'Second'} · {candidate.toFormat('ZZ')}
      </option>)}
    </select>
  </label>;
}

function RepeatFields({ recurrence, exceptions, busy, onRestore }) {
  const [frequency, setFrequency] = useState(recurrence?.frequency ?? '');
  const [ending, setEnding] = useState(recurrence?.count ? 'count' : recurrence?.until ? 'date' : '');
  return <>
    <label>Repeats<select name="frequency" value={frequency} onChange={e => setFrequency(e.target.value)}>
      <option value="">Does not repeat</option><option value="daily">Daily</option>
      <option value="weekly">Weekly</option><option value="monthly">Monthly</option><option value="yearly">Yearly</option>
    </select></label>
    {frequency && <div className="hub-calendar-fields">
      <label>Repeat interval<input name="interval" type="number" required min="1" max="365" defaultValue={recurrence?.interval ?? 1} /></label>
      <label>Ends<select value={ending} onChange={e => setEnding(e.target.value)}>
        <option value="">Never</option><option value="count">After a number of occurrences</option><option value="date">On a date</option>
      </select></label>
      {ending === 'count' && <label>Occurrences<input name="count" type="number" required min="1" max="10000" defaultValue={recurrence?.count ?? 5} /></label>}
      {ending === 'date' && <label>Last recurrence date<input name="until" type="date" required defaultValue={recurrence?.until ?? ''} /></label>}
    </div>}
    {exceptions?.length > 0 && <>
      <h4>Series exceptions</h4>
      <ul className="hub-calendar-exceptions">{exceptions.map(exception => <li key={exception.occurrence}>
        <small>{exception.occurrence.slice(0, 10)} · {exception.event ? `Edited: ${exception.event.title}` : 'Skipped'}</small>
        <button type="button" disabled={busy} onClick={() => onRestore(exception.occurrence)}>Restore original occurrence</button>
      </li>)}</ul>
      <label className="hub-calendar-check"><input name="resetExceptions" type="checkbox" /> Reset exceptions if the series schedule changes</label>
    </>}
  </>;
}

function EventEditor({ event, draft, day, zone, allowGoogle, busy, submitError, onSave, onDelete, onClose, onEditSeries, onRestore }) {
  const errorId = useId();
  const startField = useRef(null);
  const endField = useRef(null);
  const seed = event ?? draft;
  const [allDay, setAllDay] = useState(seed?.allDay ?? false);
  const initialStart = seed?.start && dateOf(seed.start, zone);
  const initialEnd = seed?.end && dateOf(seed.end, zone);
  const [start, setStart] = useState(seed ? seed.allDay ? seed.start : initialStart.toFormat(WALL_FORMAT) : `${day}T09:00`);
  const [end, setEnd] = useState(seed ? seed.allDay ? initialEnd.minus({ days: 1 }).toISODate() : initialEnd.toFormat(WALL_FORMAT) : `${day}T10:00`);
  const [startOffset, setStartOffset] = useState(seed && !seed.allDay ? String(initialStart.offset) : '');
  const [endOffset, setEndOffset] = useState(seed && !seed.allDay ? String(initialEnd.offset) : '');
  const [reminder, setReminder] = useState(event?.reminderMinutes != null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState(null);
  const [target, setTarget] = useState('local');
  const startChoices = allDay || !start ? [] : wallTimeChoices(start, zone);
  const endChoices = allDay || !end ? [] : wallTimeChoices(end, zone);

  function toggleDay(checked) {
    setAllDay(checked);
    setStart(start && (checked ? start.slice(0, 10) : `${start}T09:00`));
    setEnd(end && (checked ? end.slice(0, 10) : `${end}T10:00`));
    setStartOffset('');
    setEndOffset('');
    setError(null);
  }

  function invalid(field, message) {
    setError({ field, message });
    (field === 'start' ? startField : endField).current?.focus();
  }

  function submit(formEvent) {
    formEvent.preventDefault();
    const data = new FormData(formEvent.currentTarget);
    const selectedStart = startChoices.length === 1 ? startChoices[0] : startChoices.find(choice => String(choice.offset) === startOffset);
    const selectedEnd = endChoices.length === 1 ? endChoices[0] : endChoices.find(choice => String(choice.offset) === endOffset);
    if (!allDay && (!startChoices.length || !endChoices.length)) {
      invalid(startChoices.length ? 'end' : 'start', `This wall time does not exist in ${zone}. Choose another time.`);
      return;
    }
    if (!allDay && (!selectedStart || !selectedEnd)) {
      invalid(selectedStart ? 'end' : 'start', 'This wall time occurs twice. Choose the intended offset.');
      return;
    }
    const keepStart = event && !event.allDay && initialStart.startOf('minute').equals(selectedStart);
    const keepEnd = event && !event.allDay && initialEnd.startOf('minute').equals(selectedEnd);
    const frequency = data.get('frequency');
    const recurrence = frequency ? {
      frequency, interval: Number(data.get('interval')),
      count: data.has('count') ? Number(data.get('count')) : null,
      until: data.get('until') || null,
    } : null;
    const startsAt = allDay ? start : keepStart ? event.start : selectedStart.toUTC().toISO();
    const endsAt = allDay ? dateOf(end, zone).plus({ days: 1 }).toISODate() : keepEnd ? event.end : selectedEnd.toUTC().toISO();
    if (startsAt >= endsAt) {
      invalid('end', allDay ? 'Last day must be on or after the first day.' : 'End must be after start.');
      return;
    }
    setError(null);
    onSave({
      title: data.get('title'), location: data.get('location'), description: data.get('description'), allDay,
      timeZone: event?.sourceId === 'google' || (event?.allDay && allDay) ? (event.timeZone ?? zone) : zone,
      start: startsAt, end: endsAt,
      reminderMinutes: reminder ? Number(data.get('reminderMinutes')) : null,
      ...(event?.seriesId ? {} : { recurrence, resetExceptions: data.has('resetExceptions') }),
      ...(!event ? { target } : {}),
    });
  }

  return <form aria-label="Event editor" className="hub-calendar-panel hub-calendar-editor" onSubmit={submit}
    onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } }}>
    <header><h3>{event?.seriesId ? 'Edit occurrence' : event?.recurrence ? 'Edit series' : event ? 'Edit event' : 'New event'}</h3><button type="button" onClick={onClose}>Close</button></header>
    {!event && allowGoogle && <label>Calendar<select value={target} onChange={e => setTarget(e.target.value)}>
      <option value="local">Local calendar</option><option value="google">Google Calendar</option>
    </select></label>}
    {(event?.sourceId === 'google' || target === 'google') && <p>Changes to this event will sync to Google Calendar.</p>}
    <label>Title<input autoFocus required name="title" maxLength={200} defaultValue={event?.title} /></label>
    <label className="hub-calendar-check"><input type="checkbox" checked={allDay} onChange={e => toggleDay(e.target.checked)} /> All day</label>
    <div className="hub-calendar-fields">
      <label>Start<input ref={startField} required type={allDay ? 'date' : 'datetime-local'} value={start}
        aria-invalid={error?.field === 'start' || undefined} aria-describedby={error?.field === 'start' ? errorId : undefined}
        onChange={e => { setStart(e.target.value); setStartOffset(''); setError(null); }} /></label>
      <label>{allDay ? 'Last day' : 'End'}<input ref={endField} required type={allDay ? 'date' : 'datetime-local'} value={end}
        aria-invalid={error?.field === 'end' || undefined} aria-describedby={error?.field === 'end' ? errorId : undefined}
        onChange={e => { setEnd(e.target.value); setEndOffset(''); setError(null); }} /></label>
    </div>
    {error && <p id={errorId} className="hub-calendar-error" role="alert">{error.message}</p>}
    <OffsetChoice name="Start" choices={startChoices} offset={startOffset} onChange={value => { setStartOffset(value); setError(null); }} />
    <OffsetChoice name="End" choices={endChoices} offset={endOffset} onChange={value => { setEndOffset(value); setError(null); }} />
    <label>Location<input name="location" maxLength={500} defaultValue={event?.location} /></label>
    <label>Description<textarea name="description" maxLength={4000} defaultValue={event?.description} /></label>
    <label className="hub-calendar-check"><input type="checkbox" checked={reminder} onChange={e => setReminder(e.target.checked)} /> In-app reminder</label>
    {reminder && <label>Minutes before {allDay ? `midnight on the first day (${zone})` : 'start'}<input required name="reminderMinutes" type="number" min="0" max="10080" defaultValue={event?.reminderMinutes ?? 15} /></label>}
    {!event?.seriesId && event?.sourceId !== 'google' && target !== 'google' &&
      <RepeatFields recurrence={event?.recurrence} exceptions={event?.exceptions} busy={busy} onRestore={onRestore} />}
    {submitError && <p className="hub-calendar-error" role="alert">{submitError}</p>}
    <footer>
      <button className="hub-calendar-primary" disabled={busy}>{event?.sourceId === 'google' || target === 'google'
        ? 'Queue Google change' : event?.seriesId ? 'Save occurrence' : event?.recurrence ? 'Save series' : 'Save event'}</button>
      {event?.seriesId && <button type="button" disabled={busy} onClick={onEditSeries}>Edit entire series</button>}
      {event && <button type="button" disabled={busy} onClick={() => confirmDelete ? onDelete() : setConfirmDelete(true)}>
        {confirmDelete ? 'Confirm deletion' : event.seriesId ? 'Skip occurrence' : event.recurrence ? 'Delete series' : 'Delete event'}
      </button>}
    </footer>
  </form>;
}

const conflictLabels = {
  'keep-google': 'Use Google version',
  'keep-hub': 'Sync Hub version to Google',
  'keep-both': 'Keep Google version and add Hub version to Google',
};
const conflictReasons = {
  'changed-on-google': 'The event was changed on Google after the Hub last synced.',
  'deleted-on-google': 'The event was deleted on Google after the Hub last synced.',
  'not-writable': 'Google no longer allows the Hub to edit this event.',
  'id-unavailable': 'Google could not accept a new copy under its original identifier.',
};

function ConflictVersion({ title, event, zone }) {
  return <section>
    <h4>{title}</h4>
    {event ? <>
      <strong>{event.title}</strong>
      <p>{dayOf(event.allDay ? event.start : dateOf(event.start, zone).toISODate(), zone)} · {rangeLabel(event, zone)}</p>
      {event.location && <p>{event.location}</p>}
      {event.description && <p className="hub-calendar-description">{event.description}</p>}
    </> : <p>No event in this version.</p>}
  </section>;
}

function GoogleSources({ google, busy, onGoogleSync, onGoogleRemove, onGoogleConnect, onGoogleDisconnect, onResolve, zone }) {
  const [confirm, setConfirm] = useState(false);
  const write = google?.write;
  return <div className="hub-calendar-google">
    <h3>Google Calendar</h3>
    <p>{write?.ready ? 'Two-way sync is connected.' : write?.configured ? 'Run the first sync to finish connecting Google.'
      : write?.signIn === 'waiting' ? 'Finish Google sign-in in your browser.' : 'Connect Google to edit and sync one-time events.'}</p>
    {!write?.configured && !write?.setupAvailable && <p>Two-way sync requires a private Google desktop client file.</p>}
    {write?.syncedAt && <p>Last two-way sync {dateOf(write.syncedAt, zone).toLocaleString(DateTime.DATETIME_MED)}.</p>}
    {(write?.pendingCount ?? 0) > 0 && <p>{write.pendingCount} Google {write.pendingCount === 1 ? 'change' : 'changes'} pending.</p>}
    {write?.error && <p role="alert">{write.error}</p>}
    <div className="hub-calendar-source-actions">
      {write?.configured ? <>
        <button type="button" disabled={busy} onClick={() => onGoogleSync('write')}>Sync Google Calendar</button>
        <button type="button" disabled={busy} onClick={onGoogleDisconnect}>Disconnect Google</button>
      </> : write?.signIn === 'waiting' ? <button type="button" disabled={busy} onClick={onGoogleDisconnect}>Cancel Google sign-in</button>
        : <button type="button" disabled={busy || !write?.setupAvailable} onClick={() => {
          if (!confirm) setConfirm(true);
          else { setConfirm(false); onGoogleConnect(); }
        }}>{confirm ? 'Confirm Google Calendar write access' : 'Sign in to Google for two-way sync'}</button>}
    </div>
    {confirm && <p>Only events you choose to save to Google or edits made to existing Google events will be sent there.</p>}
    {(write?.conflicts ?? []).map(conflict => <article className="hub-calendar-conflict" key={conflict.id}>
      <h4>Review Google sync conflict</h4>
      <p>{conflictReasons[conflict.reason] ?? 'The Hub needs a decision before it can finish syncing this event.'}</p>
      <div className="hub-calendar-conflict-versions">
        <ConflictVersion title="Hub version" event={conflict.local} zone={zone} />
        <ConflictVersion title="Google version" event={conflict.remote} zone={zone} />
      </div>
      <div className="hub-calendar-source-actions">
        {conflict.resolutions.map(resolution => <button type="button" key={resolution} disabled={busy || !write.configured}
          onClick={() => onResolve(conflict, resolution)}>{conflictLabels[resolution]}</button>)}
      </div>
    </article>)}
    <h4>Google read-only snapshot</h4>
    {google?.error && <p role="alert">{google.error}</p>}
    {google?.syncedAt
      ? <p>Last synced {dateOf(google.syncedAt, zone).toLocaleString(DateTime.DATETIME_MED)}. Cached {google.from.slice(0, 10)} through {google.through.slice(0, 10)}{google.timeZone ? ` · ${google.timeZone}` : ''}.</p>
      : <p>{google?.configured ? 'Ready to refresh the read-only snapshot.' : 'A private read-only credential file is needed for snapshots.'}</p>}
    <div className="hub-calendar-source-actions">
      <button type="button" disabled={busy || !google?.configured} onClick={() => onGoogleSync('readonly')}>Refresh read-only snapshot</button>
      {google?.syncedAt && <button type="button" disabled={busy} onClick={onGoogleRemove}>Remove read-only snapshot</button>}
    </div>
  </div>;
}

function Sources({ sources, errors, google, busy, zone, onImport, onSync, onRemove, onExport, onGoogleSync, onGoogleRemove,
  onGoogleConnect, onGoogleDisconnect, onResolve }) {
  const [removing, setRemoving] = useState('');

  async function submit(importEvent) {
    importEvent.preventDefault();
    const form = importEvent.currentTarget;
    const data = new FormData(form);
    const file = data.get('file');
    if (file?.size && await onImport(data.get('name') || file.name.replace(/\.ics$/i, ''), file)) form.reset();
  }

  return <details className="hub-calendar-panel hub-calendar-sources">
    <summary>Calendar sources <span>({sources.length + Number(Boolean(google?.syncedAt || google?.write?.configured))})</span>
      {google?.write?.conflicts?.length > 0 && <strong> · {google.write.conflicts.length} to review</strong>}
    </summary>
    <GoogleSources google={google} zone={zone} busy={busy} onGoogleSync={onGoogleSync} onGoogleRemove={onGoogleRemove}
      onGoogleConnect={onGoogleConnect} onGoogleDisconnect={onGoogleDisconnect} onResolve={onResolve} />
    <h3>ICS files</h3>
    <p>Import an ICS file from another calendar. To sync changes, replace the source with a fresh export.</p>
    <form onSubmit={submit} className="hub-calendar-fields">
      <label>Calendar name<input name="name" maxLength={120} placeholder="Optional" /></label>
      <label>ICS file<input name="file" type="file" accept=".ics,text/calendar" required /></label>
      <button disabled={busy}>Import ICS</button>
    </form>
    <ul>
      {sources.map(source => <li key={source.id}>
        <div><strong>{source.name}</strong><small>Last synced {new Date(source.syncedAt).toLocaleString()}</small></div>
        <div className="hub-calendar-source-actions">
          <label className="hub-calendar-sync">Sync ICS<input type="file" aria-label={`Sync ICS for ${source.name}`} accept=".ics,text/calendar" disabled={busy} onChange={async e => {
            const input = e.currentTarget;
            const file = input.files?.[0];
            input.value = '';
            if (file) await onSync(source.id, file);
          }} /></label>
          <button type="button" disabled={busy} onClick={() => onExport(source.id)}>Download</button>
          <button type="button" disabled={busy} onClick={() => removing === source.id ? onRemove(source.id) : setRemoving(source.id)}>
            {removing === source.id ? 'Confirm removal' : 'Remove'}
          </button>
        </div>
      </li>)}
    </ul>
    {errors.map(source => <p key={source.id} role="alert">{source.name}: {source.error}</p>)}
  </details>;
}

function SearchEvents({ api, zone, schedules, onChoose }) {
  const today = DateTime.now().setZone(zone);
  const [result, setResult] = useState(null);
  const [failure, setFailure] = useState('');
  const [searching, setSearching] = useState(false);
  const disclosure = useRef(null);
  async function submit(event) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const term = data.get('q').trim();
    if (!term) return;
    const first = dateOf(data.get('first'), zone);
    const end = dateOf(data.get('last'), zone).plus({ days: 1 });
    const range = { start: first.toMillis(), end: end.toMillis(), startDay: first.toISODate(), endDay: end.toISODate() };
    setSearching(true);
    setFailure('');
    setResult(null);
    try {
      const query = new URLSearchParams({
        q: term, start: first.toISO(), end: end.toISO(), startDay: range.startDay, endDay: range.endDay,
      });
      const matches = await request(api, `/search?${query}`);
      const automation = scheduleEvents(schedules).filter(event => overlaps(event, range)
        && event.title.toLocaleLowerCase().includes(term.toLocaleLowerCase()));
      setResult({
        events: [...matches.events, ...automation].sort((a, b) => a.start.localeCompare(b.start)),
        more: matches.more,
      });
    } catch (error) {
      setFailure(error.message);
    } finally {
      setSearching(false);
    }
  }
  return <details className="hub-calendar-tool hub-calendar-search" ref={disclosure} onKeyDown={closeToolOnEscape}>
    <summary>Search</summary>
    <div className="hub-calendar-tool-content">
      <form onSubmit={submit} role="search" aria-label="Search calendar events">
        <label>Find events<input type="search" name="q" placeholder="Title, location, or description" required maxLength={200} /></label>
        <div className="hub-calendar-fields">
          <label>Search from<input type="date" name="first" required defaultValue={today.minus({ days: 90 }).toISODate()} /></label>
          <label>Search through<input type="date" name="last" required defaultValue={today.plus({ days: 270 }).toISODate()} /></label>
        </div>
        <button type="submit" disabled={searching}>{searching ? 'Searching…' : 'Find events'}</button>
      </form>
      {failure && <p className="hub-calendar-error" role="alert">{failure}</p>}
      {result && <div aria-live="polite">
        <p>{result.events.length ? `${result.events.length}${result.more ? '+' : ''} found` : 'No matching events in this date range.'}</p>
        <ul>{result.events.map(event => <li key={event.id}>
          <button type="button" onClick={() => {
            disclosure.current.open = false;
            onChoose(event, disclosure.current.querySelector('summary'));
          }}>
            <strong>{event.title}</strong>
            <small>{dayOf(event.allDay ? event.start : dateOf(event.start, zone).toISODate(), zone)} · {rangeLabel(event, zone)}</small>
          </button>
        </li>)}</ul>
      </div>}
    </div>
  </details>;
}

export default function Calendar({ api, schedules = [] }) {
  const calendar = useRef(null);
  const calendarSurface = useRef(null);
  const exports = useRef(new Set());
  const editorOpener = useRef(null);
  const newEventButton = useRef(null);
  const [zone, setZone] = useState(deviceZone);
  const [selected, setSelected] = useState(() => todayIn(deviceZone));
  const [period, setPeriod] = useState({ title: '', view: 'dayGridMonth' });
  const [query, setQuery] = useState('');
  const [data, setData] = useState(null);
  const [reminders, setReminders] = useState([]);
  const [overlay, setOverlay] = useState({ imported: true, schedules: true });
  const [editor, setEditor] = useState(null);
  const [detail, setDetail] = useState(null);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [actionError, setActionError] = useState('');
  const [editorError, setEditorError] = useState('');
  const [eventFailure, setEventFailure] = useState(null);
  const [reminderFailure, setReminderFailure] = useState('');
  const [status, setStatus] = useState('');
  const [googleWaiting, setGoogleWaiting] = useState(false);
  const [pendingMove, setPendingMove] = useState(null);
  const [moveError, setMoveError] = useState('');

  useEffect(() => {
    const urls = exports.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  useEffect(() => {
    let width;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      calendar.current?.getApi().updateSize();
    });
    observer.observe(calendarSurface.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!period.view.startsWith('timeGrid')) return;
    const frame = requestAnimationFrame(() => calendar.current?.getApi().scrollToTime('08:00:00'));
    return () => cancelAnimationFrame(frame);
  }, [period.view]);

  useEffect(() => {
    if (!query) return;
    let stale = false;
    request(api, `?${query}`).then(result => {
      if (stale) return;
      setData({ ...result, query });
      setEventFailure(null);
    }).catch(problem => {
      if (!stale) setEventFailure({ query, message: problem.message });
    });
    return () => { stale = true; };
  }, [api, query, revision]);

  const write = data?.google?.write;
  const waiting = googleWaiting || write?.signIn === 'waiting';
  useEffect(() => {
    if (!waiting && !write?.configured) return;
    const timer = setInterval(() => setRevision(value => value + 1), waiting ? 2_000 : 20_000);
    return () => clearInterval(timer);
  }, [waiting, write?.configured]);

  useEffect(() => {
    if (write?.signIn === 'connected' || write?.signIn === 'failed') setGoogleWaiting(false);
  }, [write?.signIn]);

  useEffect(() => {
    let stale = false;
    let inFlight = false;
    async function refresh() {
      if (inFlight) return;
      inFlight = true;
      try {
        const result = await request(api, '/reminders');
        if (stale) return;
        setReminders(result.reminders);
        setReminderFailure('');
      } catch (problem) {
        if (!stale) setReminderFailure(problem.message);
      } finally {
        inFlight = false;
      }
    }
    refresh();
    const timer = setInterval(refresh, 30_000);
    return () => {
      stale = true;
      clearInterval(timer);
    };
  }, [api, revision]);

  useEffect(() => {
    function reconnect() { setRevision(value => value + 1); }
    window.addEventListener('online', reconnect);
    return () => window.removeEventListener('online', reconnect);
  }, []);

  function chooseDay(day, navigate = false) {
    setSelected(day);
    setEditor(null);
    setDetail(null);
    if (navigate) calendar.current?.getApi().gotoDate(day);
  }

  function restoreFocus() {
    const original = editorOpener.current;
    requestAnimationFrame(() => (original?.isConnected ? original : newEventButton.current)?.focus());
  }

  function closePanel() {
    setEditor(null);
    setDetail(null);
    setEditorError('');
    restoreFocus();
  }

  function updateRange({ start, end, startStr, endStr, view }) {
    const startDay = startStr.slice(0, 10);
    const endDay = endStr.slice(0, 10);
    const firstDay = DateTime.fromJSDate(view.currentStart, { zone }).toISODate();
    const lastDay = DateTime.fromJSDate(view.currentEnd, { zone }).toISODate();
    setQuery(String(new URLSearchParams({ start: start.toISOString(), end: end.toISOString(), startDay, endDay })));
    setSelected(day => day >= firstDay && day < lastDay ? day : firstDay);
    setPeriod(current => current.title === view.title && current.view === view.type ? current : { title: view.title, view: view.type });
  }

  function openEvent(event, opener) {
    editorOpener.current = opener;
    setEditorError('');
    if (event.readOnly) { setDetail(event); setEditor(null); }
    else { setEditor({ event }); setDetail(null); }
  }

  function newEvent(opener, draft) {
    editorOpener.current = opener;
    setEditorError('');
    setDetail(null);
    setEditor({ draft });
  }

  function selectSlot({ startStr, endStr, allDay, jsEvent }) {
    setSelected(startStr.slice(0, 10));
    newEvent(jsEvent?.target?.closest('button, a'), { start: startStr, end: endStr, allDay });
    calendar.current?.getApi().unselect();
  }

  function clickDate({ dateStr, allDay, jsEvent }) {
    chooseDay(dateStr.slice(0, 10));
    if (!allDay) {
      const start = dateOf(dateStr, zone);
      newEvent(jsEvent.target.closest('button, a'), { start: dateStr, end: start.plus({ minutes: 30 }).toISO(), allDay });
    }
  }

  async function action(run, message, refresh = true, reportError = setActionError) {
    setBusy(true);
    reportError('');
    setStatus('');
    try {
      await run();
      if (refresh) setRevision(value => value + 1);
      setStatus(message);
      return true;
    } catch (problem) {
      reportError(problem.message);
      if (problem.status === 409) setRevision(value => value + 1);
      return false;
    } finally {
      setBusy(false);
    }
  }

  function upload(path, method, name, file) {
    return action(async () => {
      if (file.size > 2_000_000) throw new Error('Choose an ICS file under 2 MB.');
      await request(api, path, method, { name, fileName: file.name, ics: await file.text() });
    }, method === 'POST' ? 'Calendar imported.' : 'Calendar synced.');
  }

  function saveEvent(event) {
    return action(async () => {
      await changeEvent(editor.event, event);
      chooseDay(event.allDay ? event.start : dateOf(event.start, zone).toISODate(), true);
      restoreFocus();
    }, editor.event?.sourceId === 'google' || event.target === 'google' ? 'Google change queued.' : 'Event saved.', true, setEditorError);
  }

  function changeEvent(before, after) {
    if (before?.seriesId) return changeException(before.seriesId, 'edit', before.occurrence, after, before.seriesRevision);
    const path = before ? `/events/${encodeURIComponent(before.id)}` : '/events';
    return request(api, path, before ? 'PATCH' : 'POST', { ...after, revision: before?.revision });
  }

  function changeException(seriesId, exceptionAction, occurrence, event, revision) {
    return request(api, `/events/${seriesId}/exceptions`, 'POST', { action: exceptionAction, occurrence, event, revision });
  }

  function applyMove(before, timing, revert) {
    return action(async () => {
      try {
        await changeEvent(before, timing);
        setPendingMove(null);
        setSelected(timing.start.slice(0, 10));
      } catch (problem) {
        revert?.();
        throw problem;
      }
    }, before.sourceId === 'google' ? 'Google change queued.' : 'Event time updated.', true, setMoveError);
  }

  function reschedule({ event, oldEvent, revert }) {
    const before = oldEvent.extendedProps.entry;
    if (busy || before.readOnly || !event.endStr) { revert(); return; }
    const timing = { start: event.startStr, end: event.endStr, allDay: event.allDay, timeZone: before.timeZone ?? zone };
    if (before.sourceId === 'google') {
      revert();
      setMoveError('');
      setPendingMove({ before, timing });
    } else {
      applyMove(before, timing, revert);
    }
  }

  const events = useMemo(() => {
    const visible = (data?.query === query ? data.events : []).filter(event => !event.sourceId || overlay.imported);
    return [...visible, ...(overlay.schedules ? scheduleEvents(schedules) : [])]
      .sort((left, right) => left.start.localeCompare(right.start) || left.title.localeCompare(right.title));
  }, [data, query, overlay, schedules]);
  const calendarEvents = useMemo(() => events.map(event => ({
    id: event.id, title: event.title, start: event.start, allDay: event.allDay,
    // A point event must not pick up a default duration that spills onto another day.
    end: !event.allDay && event.start === event.end ? new Date(Date.parse(event.start) + 1).toISOString() : event.end,
    className: `hub-calendar-${eventKind(event)}`,
    editable: !busy && !pendingMove && !event.readOnly,
    extendedProps: { entry: event },
  })), [events, busy, pendingMove]);
  const agenda = events.filter(event => overlaps(event, dayRange(selected, zone)));
  const rangeError = eventFailure?.query === query ? eventFailure.message : '';
  const rangeLoaded = data?.query === query;
  function dateClass({ date }) {
    return DateTime.fromJSDate(date, { zone }).toISODate() === selected ? ['hub-calendar-selected-day'] : [];
  }
  const due = reminders.filter(reminder => reminder.due);
  const sources = data?.sources ?? [];

  return <section className="hub-calendar" aria-label="Calendar">
    <header className="hub-calendar-heading">
      <h1>Calendar</h1>
      <div className="hub-calendar-actions">
        <button disabled={busy} onClick={() => action(async () => downloadICS(await request(api, '/export'), exports.current), '', false)}>Export ICS</button>
        <button ref={newEventButton} className="hub-calendar-primary" disabled={busy} onClick={event => newEvent(event.currentTarget)}>New event</button>
      </div>
    </header>
    <section className="hub-calendar-period" aria-label="Calendar controls">
      <div className="hub-calendar-period-heading">
        <h2 aria-live="polite">{period.title || dayOf(selected, zone)}</h2>
        <div className="hub-calendar-navigation">
          <button type="button" aria-label="Previous period" onClick={() => calendar.current?.getApi().prev()}><Chevron direction="left" /></button>
          <button type="button" aria-label="Next period" onClick={() => calendar.current?.getApi().next()}><Chevron direction="right" /></button>
          <button type="button" onClick={() => chooseDay(todayIn(zone), true)}>Today</button>
        </div>
      </div>
      <div className="hub-calendar-view-controls">
        <div className="hub-calendar-segments" role="group" aria-label="Calendar layout">
          {calendarViews.map(([view, label]) => <button type="button" key={view} aria-pressed={period.view === view}
            onClick={() => calendar.current?.getApi().changeView(view, selected)}>{label}</button>)}
        </div>
        <div className="hub-calendar-tools">
          <SearchEvents api={api} zone={zone} schedules={schedules} onChoose={(event, opener) => {
            const day = event.allDay ? event.start : dateOf(event.start, zone).toISODate();
            chooseDay(day, true);
            openEvent(event, opener);
          }} />
          <details className="hub-calendar-tool" onKeyDown={closeToolOnEscape}>
            <summary>Date &amp; time zone</summary>
            <div className="hub-calendar-tool-content">
              <label>Display time zone<select value={zone} onChange={e => {
                setZone(e.target.value);
                setEditor(null);
                setDetail(null);
              }}>
                {zones.map(option => <option key={option}>{option}</option>)}
              </select></label>
              <label>Go to date<input type="date" value={selected} onChange={e => {
                if (dateOnly(e.target.value)) chooseDay(e.target.value, true);
              }} /></label>
            </div>
          </details>
        </div>
      </div>
    </section>
    {actionError && <p className="hub-calendar-error" role="alert">{actionError}</p>}
    <div className="hub-calendar-status" role="status">{status}</div>
    {reminderFailure && <div className="hub-calendar-panel hub-calendar-retry">
      <p className="hub-calendar-error" role="alert">Couldn’t check reminders. {reminderFailure}</p>
      <button onClick={() => setRevision(value => value + 1)} aria-label="Retry checking reminders">Retry</button>
    </div>}
    {due.length > 0 && <section className="hub-calendar-panel hub-calendar-reminders" aria-label="Due reminders">
      <h2>Reminders due <span>({due.length})</span></h2>
      <ul>{due.map(reminder => <li key={reminder.id}>
        <span><strong>{reminder.title}</strong><small>{dateOf(reminder.at, zone).toLocaleString(DateTime.DATETIME_MED)}</small></span>
        <button disabled={busy} aria-label={`Dismiss reminder for ${reminder.title}`} onClick={() => action(
          () => request(api, `/reminders/${reminder.id}/dismiss`, 'POST'), 'Reminder dismissed.',
        )}>Dismiss</button>
      </li>)}</ul>
    </section>}
    <div className="hub-calendar-layout">
      <div className="hub-calendar-side">
        <section className="hub-calendar-agenda" aria-label="Selected day agenda">
          <header>
            <div><p>{selected === todayIn(zone) ? 'Today' : 'Selected day'}</p><h2>{dayOf(selected, zone)}</h2></div>
            <button type="button" className="hub-calendar-add-day" disabled={busy} onClick={event => newEvent(event.currentTarget)}>+ Add</button>
          </header>
          {!agenda.length && <p>{rangeError ? 'Calendar events are unavailable.' : !rangeLoaded ? 'Loading events…' : 'No events for this day.'}</p>}
          {rangeError && <div className="hub-calendar-retry">
            <p className="hub-calendar-error" role="alert">Couldn’t {rangeLoaded ? 'refresh' : 'load'} calendar events. {rangeError}</p>
            <button onClick={() => setRevision(value => value + 1)} aria-label="Retry loading calendar events">Retry</button>
          </div>}
          <ul>{agenda.map(event => <li key={event.id}>
            <button type="button" className={`hub-calendar-${eventKind(event)}`} onClick={click => openEvent(event, click.currentTarget)}>
              <small>{rangeLabel(event, zone)}</small>
              <strong>{event.title}</strong>
              <small>{event.schedule ? 'Hub schedule' : event.sourceId === 'google' ? 'Google Calendar'
                : event.sourceId ? sources.find(source => source.id === event.sourceId)?.name : event.seriesId ? 'Local · Repeats' : 'Local'}</small>
              {event.syncStatus === 'pending' && <small>Sync pending</small>}
              {event.syncStatus === 'conflict' && <small>Sync conflict</small>}
            </button>
          </li>)}</ul>
        </section>
        {editor && <EventEditor key={`${editor.event?.id ?? editor.draft?.start ?? selected}:${editor.event?.revision ?? ''}`} event={editor.event} draft={editor.draft}
          day={selected} zone={editor.event?.recurrence ? (editor.event.timeZone ?? 'UTC') : zone} busy={busy} allowGoogle={write?.ready}
          submitError={editorError} onSave={saveEvent} onClose={closePanel} onDelete={() => action(async () => {
            if (editor.event.seriesId) await changeException(editor.event.seriesId, 'skip', editor.event.occurrence, undefined, editor.event.seriesRevision);
            else await request(api, `/events/${encodeURIComponent(editor.event.id)}`, 'DELETE',
              editor.event.revision ? { revision: editor.event.revision } : undefined);
            closePanel();
          }, editor.event.seriesId ? 'Occurrence skipped.' : editor.event.sourceId === 'google' ? 'Google deletion queued.' : 'Event deleted.', true, setEditorError)}
          onEditSeries={() => action(async () => {
            const result = await request(api, `/events/${editor.event.seriesId}`);
            setEditor({ event: result.event });
          }, '', false, setEditorError)}
          onRestore={occurrence => action(async () => {
            const result = await changeException(editor.event.id, 'restore', occurrence, undefined, editor.event.revision);
            setEditor({ event: result.event });
          }, 'Original occurrence restored.', true, setEditorError)} />}
        {detail && <section className="hub-calendar-panel hub-calendar-detail"
          onKeyDown={event => { if (event.key === 'Escape') closePanel(); }}>
          <header><h3>{detail.title}</h3><button type="button" autoFocus onClick={closePanel}>Close</button></header>
          <p>{rangeLabel(detail, zone)}</p>{detail.location && <p>{detail.location}</p>}
          {detail.description && <p className="hub-calendar-description">{detail.description}</p>}
          <small>{detail.schedule ? 'Hub schedule' : 'Synced event'} · Read only</small>
        </section>}
      </div>
      <section ref={calendarSurface} className="hub-calendar-views" aria-label="Calendar views">
        {pendingMove && <section className="hub-calendar-move" aria-label="Review Google calendar change">
          <p><strong>{pendingMove.before.title}</strong> will move to {dayOf(pendingMove.timing.start.slice(0, 10), zone)} · {rangeLabel(pendingMove.timing, zone)}.</p>
          <div className="hub-calendar-actions">
            <button type="button" autoFocus disabled={busy} onClick={() => applyMove(pendingMove.before, pendingMove.timing)}>Queue Google change</button>
            <button type="button" disabled={busy} onClick={() => { setPendingMove(null); setMoveError(''); }}>Cancel</button>
          </div>
        </section>}
        {moveError && <p className="hub-calendar-error hub-calendar-move" role="alert">{moveError}</p>}
        <FullCalendar
          ref={calendar}
          plugins={plugins}
          initialView="dayGridMonth"
          headerToolbar={false}
          timeZone={zone}
          height={period.view.startsWith('timeGrid') ? 640 : 'auto'}
          fixedWeekCount={false}
          dayMaxEvents={3}
          nowIndicator
          datesSet={updateRange}
          dateClick={clickDate}
          selectable={!busy && !pendingMove}
          selectMinDistance={5}
          select={selectSlot}
          scrollTime="08:00:00"
          defaultTimedEventDuration="00:20:00"
          slotEventOverlap={false}
          eventResizableFromStart
          eventDrop={reschedule}
          eventResize={reschedule}
          eventInteractive
          eventClick={({ event, el }) => openEvent(event.extendedProps.entry, el)}
          eventDidMount={({ event, el, timeText }) => {
            el.title = timeText ? `${event.title} · ${timeText}` : event.title;
            const keyboardTarget = el.matches('a[tabindex]') ? el : el.querySelector('a[tabindex]');
            if (keyboardTarget) keyboardTarget.setAttribute('role', 'button');
          }}
          eventContent={({ event, timeText, view }) => view.type === 'dayGridMonth' ? <span className="hub-calendar-event-summary">
            <span>{event.title}</span>{timeText && <small>{timeText}</small>}
          </span> : true}
          dayCellClassNames={dateClass}
          dayHeaderClassNames={dateClass}
          events={calendarEvents}
        />
        <footer className="hub-calendar-overlays" aria-label="Calendar overlays">
          <span className="hub-calendar-mark hub-calendar-personal">Local</span>
          <label className="hub-calendar-check hub-calendar-mark hub-calendar-imported"><input type="checkbox" checked={overlay.imported} onChange={e => {
            setOverlay({ ...overlay, imported: e.target.checked });
            if (!e.target.checked && detail?.sourceId) setDetail(null);
          }} /> Synced calendars</label>
          <label className="hub-calendar-check hub-calendar-mark hub-calendar-schedule"><input type="checkbox" checked={overlay.schedules} onChange={e => {
            setOverlay({ ...overlay, schedules: e.target.checked });
            if (!e.target.checked && detail?.schedule) setDetail(null);
          }} /> Hub schedules</label>
          <small className="hub-calendar-zone-caption">{zone.replaceAll('_', ' ')}</small>
        </footer>
      </section>
    </div>
    <Sources sources={sources} errors={data?.sourceErrors ?? []} google={data?.google} busy={busy} zone={zone}
      onImport={(name, file) => upload('/sources', 'POST', name, file)}
      onSync={(id, file) => upload(`/sources/${id}`, 'PUT', undefined, file)}
      onRemove={id => action(async () => {
        await request(api, `/sources/${id}`, 'DELETE');
        if (detail?.sourceId === id) setDetail(null);
      }, 'Calendar removed.')}
      onExport={id => action(async () => downloadICS(await request(api, `/sources/${id}/export`), exports.current), '', false)}
      onGoogleConnect={() => action(async () => {
        await request(api, '/google/connect', 'POST', { confirmed: true });
        setGoogleWaiting(true);
      }, 'Finish sign-in in your browser.')}
      onGoogleDisconnect={() => action(async () => {
        await request(api, '/google', 'DELETE', { mode: 'write' });
        setGoogleWaiting(false);
        setEditor(null);
      }, 'Google write access disconnected.')}
      onResolve={(conflict, resolution) => action(async () => {
        await request(api, `/google/conflicts/${encodeURIComponent(conflict.id)}`, 'POST', { resolution, revision: conflict.revision });
      }, resolution === 'keep-google' ? 'Google version kept.' : 'Resolution queued for Google sync.')}
      onGoogleSync={mode => action(async () => {
        const result = await request(api, '/google/sync', 'POST', { mode });
        if (detail?.sourceId === 'google') setDetail(null);
        if (mode === 'write' && result.google.write.error) {
          setRevision(value => value + 1);
          throw new Error(result.google.write.error);
        }
      }, 'Google Calendar synced.')}
      onGoogleRemove={() => action(async () => {
        await request(api, '/google/readonly', 'DELETE');
        if (detail?.sourceId === 'google') setDetail(null);
      }, 'Read-only snapshot removed.')} />
  </section>;
}
