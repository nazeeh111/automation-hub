import React, { useEffect, useState } from 'react';
import Automations from './Automations.jsx';
import Icon from './Icon.jsx';
import { api, hasSession } from './api.mjs';
import { initializeTheme } from './preferences.mjs';

initializeTheme();

export default function App() {
  const [hash, setHash] = useState(() => window.location.hash);

  useEffect(() => {
    const update = () => setHash(window.location.hash);
    window.addEventListener('hashchange', update);
    window.addEventListener('popstate', update);
    return () => {
      window.removeEventListener('hashchange', update);
      window.removeEventListener('popstate', update);
    };
  }, []);

  function openRoute(event) {
    if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const next = event.currentTarget.hash;
    if (next === hash) return;
    window.history.pushState(window.history.state, '', next);
    setHash(next);
  }

  if (!hasSession) return <main className="hub-signed-out">
    <span className="hub-brand"><Icon name="hub" /> Automation Hub</span>
    <h1>Workflow canvas</h1>
    <p>Open Automation Hub from its launcher to start a local session.</p>
  </main>;

  const [destination, query] = hash.slice(1).split('?', 2);
  const route=new URLSearchParams(destination === 'automations' ? query : '');
  return <Automations key={route.get('source')==='sample'?'sample':'live'} api={api} route={route} openRoute={openRoute} />;
}
