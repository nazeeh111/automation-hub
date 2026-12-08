import React, { useEffect, useRef, useState } from 'react';
import Calendar from '../calendar/Calendar.jsx';
import Automations, { readSchedules } from './Automations.jsx';
import Passwords from './Passwords.jsx';
import Icon from './Icon.jsx';
import { api, hasSession } from './api.mjs';
import './hub.css';

const destinations = [
  { id: 'automations', title: 'Automations', icon: 'workflow' },
  { id: 'calendar', title: 'Calendar', icon: 'calendar' },
  { id: 'passwords', title: 'Passwords', icon: 'key' },
];

export default function App() {
  const [hash, setHash] = useState(() => window.location.hash);
  const [destination, query] = hash.slice(1).split('?', 2);
  const page = destinations.find(({ id }) => destination === id) ?? destinations[0];
  const [schedules, setSchedules] = useState([]);
  const [scheduleError, setScheduleError] = useState('');
  const [scheduleRevision, setScheduleRevision] = useState(0);
  const main = useRef(null);

  useEffect(() => {
    function navigate() {
      setHash(window.location.hash);
      main.current?.focus();
      window.scrollTo(0, 0);
    }
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);

  useEffect(() => {
    document.title = `${page.title} · Automation Hub`;
  }, [page]);

  useEffect(() => {
    if (page.id !== 'calendar' || !hasSession) return;
    const controller = new AbortController();
    setScheduleError('');
    readSchedules(api, controller.signal).then(entries => {
      if (!controller.signal.aborted) {
        setSchedules(entries);
        setScheduleError('');
      }
    }).catch(error => {
      if (!controller.signal.aborted) setScheduleError(error.message);
    });
    const retry = () => setScheduleRevision(current => current + 1);
    window.addEventListener('online', retry);
    return () => {
      controller.abort();
      window.removeEventListener('online', retry);
    };
  }, [page, scheduleRevision]);

  function openRoute(event) {
    if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const next = event.currentTarget.hash;
    if (next === hash) {
      main.current?.querySelector('[name="request"]')?.focus();
      return;
    }
    window.history.pushState(window.history.state, '', next);
    setHash(next);
    main.current?.focus();
    window.scrollTo(0, 0);
  }

  return (
    <div className="hub-shell">
      <a className="hub-skip" href="#hub-main" onClick={event => {
        event.preventDefault();
        main.current?.focus();
      }}>Skip to content</a>
      <header className="hub-topbar">
        <span className="hub-brand"><Icon name="hub" /> Automation Hub</span>
        <span className="hub-scope"><Icon name="device" /> Local workspace</span>
      </header>
      <nav className="hub-nav" aria-label="Workspace">
        {destinations.map(destination => (
          <a key={destination.id} href={`#${destination.id}`}
            aria-current={page.id === destination.id ? 'page' : undefined}>
            <Icon name={destination.icon} />
            {destination.title}
          </a>
        ))}
      </nav>
      <main className="hub-sheet" id="hub-main" ref={main} tabIndex={-1}>
        <div className="hub-content">
          {!hasSession ? (
            <div className="hub-page-intro">
              <h1>{page.title}</h1>
              <p>Open Automation Hub from its launcher to start a local session.</p>
            </div>
          ) : page.id === 'automations' ? (
            <Automations api={api} route={new URLSearchParams(query)} openRoute={openRoute} />
          ) : page.id === 'calendar' ? (
            <>
              {scheduleError && <div className="hub-notice hub-schedule-error" role="status">
                <span>Couldn’t load automation schedules. {schedules.length > 0 && 'Showing the last successful projection.'}</span>
                <button className="hub-button" onClick={() => setScheduleRevision(current => current + 1)}>Retry schedules</button>
              </div>}
              <Calendar api={api} schedules={schedules} />
            </>
          ) : (
            <Passwords api={api} />
          )}
        </div>
      </main>
    </div>
  );
}
