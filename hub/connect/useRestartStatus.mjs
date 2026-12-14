import { useEffect } from 'react';
import { useResource } from '../ui/AutomationParts.jsx';

// Track only a committed save awaiting a restart. Transport errors while the
// service is down leave the save receipt visible.
export function useRestartStatus(api, path, state, setState) {
  const pending = state?.state === 'restart_required';
  const { data, loading, refresh } = useResource(api, pending ? path : null);
  useEffect(() => {
    if (!pending) return;
    // The WKWebView can report itself hidden while reconnecting.
    const timer = window.setInterval(() => refresh({ quiet: true }), 2500);
    return () => window.clearInterval(timer);
  }, [pending, refresh]);
  useEffect(() => {
    if (data?.state === 'configured') setState(data);
  }, [data, setState]);
  return { loading, refresh };
}
