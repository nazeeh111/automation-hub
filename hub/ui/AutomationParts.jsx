import React, { useCallback, useEffect, useRef, useState } from 'react';

const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const shortDateFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const states = {
  active: 'good', online: 'good', healthy: 'good', success: 'good', succeeded: 'good',
  completed: 'good', tested: 'good', passed: 'good', published: 'good',
  disabled: 'neutral', inactive: 'neutral', archived: 'neutral', stopped: 'neutral',
  draft: 'neutral', drafted: 'neutral', requested: 'neutral', rolled_back: 'neutral',
  queued: 'warn', waiting: 'warn', running: 'progress', drifted: 'warn', stale: 'warn',
  waiting_input: 'warn', needs_reconciliation: 'warn', retryable: 'warn', finished: 'good',
  error: 'bad', failing: 'bad', failed: 'bad', crashed: 'bad', offline: 'bad',
  test_failed: 'bad', recovery_required: 'bad', unavailable: 'bad', interrupted: 'bad', partial: 'warn',
  building: 'progress', testing: 'progress', credentials: 'warn', in_progress: 'progress',
};

export function label(value) {
  if (!value) return 'Unknown';
  const text = String(value).replace(/[_-]/g, ' ');
  return text[0].toUpperCase() + text.slice(1);
}

export function Timestamp({ value, fallback = '—', compact = false }) {
  if (!value || Number.isNaN(new Date(value).getTime())) return fallback;
  return <time dateTime={value}>{(compact ? shortDateFormatter : dateFormatter).format(new Date(value))}</time>;
}

export function Status({ value, children }) {
  return <span className="hub-status" data-tone={states[value] ?? 'neutral'}>{children ?? label(value)}</span>;
}

export function Empty({ title, children, action }) {
  return <div className="hub-auto-empty">
    <h3>{title}</h3>
    <p>{children}</p>
    {action}
  </div>;
}

export function Failure({ error, retry }) {
  return <div className="hub-auto-error" role="alert">
    <p>{error}</p>
    {retry && <button className="hub-button" type="button" onClick={retry}>Retry</button>}
  </div>;
}

export function Loading({ children }) {
  return <p className="hub-auto-loading" role="status">{children}</p>;
}

export function safeLink(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function useResource(api, path, pollMs = 0) {
  const [state, setState] = useState({ api, path, data: null, error: '', loading: true });
  const request = useRef(null);
  const refresh = useCallback(async ({ quiet = false } = {}) => {
    if (path === null) return;
    if (quiet && request.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (!quiet) setState(previous => ({ api, path, data: previous.api===api && previous.path===path ? previous.data : null, error: '', loading: true }));
    try {
      const data = await api(path, { signal: controller.signal });
      if (!controller.signal.aborted) setState({ api, path, data, error: '', loading: false });
    } catch (error) {
      if (!controller.signal.aborted) {
        setState(previous => ({ api, path, data: previous.api===api && previous.path===path ? previous.data : null, error: error.message, loading: false }));
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [api, path]);
  useEffect(() => {
    if (path === null) return;
    refresh();
    const wake = () => { if (!document.hidden) refresh({ quiet: true }); };
    window.addEventListener('online', refresh);
    if (pollMs) document.addEventListener('visibilitychange', wake);
    const poll = pollMs ? window.setInterval(wake, pollMs) : null;
    return () => {
      request.current?.abort();
      if (poll !== null) window.clearInterval(poll);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', refresh);
    };
  }, [refresh, pollMs]);
  if (path === null) return { data:null,error:'',loading:false,refresh };
  return state.api===api && state.path===path ? { ...state, refresh } : { data:null,error:'',loading:true,refresh };
}
