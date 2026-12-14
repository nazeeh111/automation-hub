import React, { useState } from 'react';
import Icon from '../ui/Icon.jsx';
import { Failure, Loading, Status, useResource } from '../ui/AutomationParts.jsx';

export default function ReportingSetup({ api, remote }) {
  const [preview, setPreview] = useState(false);
  const [view, setView] = useState('summary');
  const [outboundOpen, setOutboundOpen] = useState(false);
  const [draft, setDraft] = useState(null);
  const [consent, setConsent] = useState(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [localOpen, setLocalOpen] = useState(false);
  const {data, loading, error: loadError, refresh} = useResource(api,localOpen || outboundOpen ? '/api/reporting' : null,outboundOpen ? 5000 : 0);
  const report = useResource(api,preview ? view === 'summary' ? '/api/summary' : '/api/events?view=grokbot&limit=10' : null);

  const confirmed = Boolean(consent && consent.revision === data?.revision && consent.url === data?.url);
  const staleDraft = Boolean(draft && draft.revision !== data?.revision);

  function edit(field, value) {
    setConsent(null);
    setDraft(current=>({...current ?? {revision:data.revision,url:data.url ?? '',token:''},[field]:value}));
  }

  async function change(action, fields={}, revision=data.revision) {
    setPending(true);
    setError('');
    try {
      await api('/api/reporting',{method:'POST',body:{action,revision,...fields}});
      setDraft(null);
      setConsent(null);
      await refresh();
    } catch (failure) {
      setError(failure.message);
      await refresh({quiet:true});
    } finally {
      setDraft(current=>current && current.token ? {...current,token:''} : current);
      setPending(false);
    }
  }

  return <section className="hub-connect" aria-label="Reporting bridge">
    <div className="hub-connect-heading">
      <span className="hub-connect-mark"><Icon name="inbox" /></span>
      <div>
        <h2>Reporting bridge</h2>
        <p>View redacted summaries and send activity to a compatible receiver.</p>
      </div>
    </div>
    <details className="hub-connect-details" onToggle={event=>setPreview(event.currentTarget.open)}>
      <summary>Preview reporting data</summary>
      <label className="hub-connect-field">Preview type<select value={view} onChange={event=>setView(event.target.value)}>
        <option value="summary">Local summary</option>
        <option value="events">Outbound events</option>
      </select></label>
      {report.loading && <Loading>Reading the reporting feed…</Loading>}
      {report.error && <Failure error={report.error} />}
      {report.data && <pre aria-label="Redacted reporting preview"><code>{JSON.stringify(report.data,null,2)}</code></pre>}
      <button type="button" className="hub-button" onClick={()=>report.refresh()} disabled={report.loading}>Refresh preview</button>
    </details>
    <details className="hub-connect-details" onToggle={event=>setLocalOpen(event.currentTarget.open)}>
      <summary>Read reports locally</summary>
      <p>On the Hub host, run this from the Automation Hub checkout. The command uses the private read-only reporting credential on that host.</p>
      {data?.pullCommand && <pre><code>{data.pullCommand}</code></pre>}
      <p>Use <code>events</code> for incremental activity or <code>outbound</code> to preview the receiver feed. Reports grant no actions. Enroll an author client separately to propose and test edits.</p>
    </details>
    <details className="hub-connect-details" onToggle={event=>setOutboundOpen(event.currentTarget.open)}>
      <summary>Configure outbound delivery</summary>
      {loading && !data && <Loading>Checking delivery settings…</Loading>}
      {loadError && <Failure error={loadError} retry={refresh} />}
      {outboundOpen && data && <>
        <div className="hub-evidence-meta">
          <Status value={data.held ? 'needs_reconciliation' : data.enabled ? 'active' : 'disabled'}>
            {data.held ? 'Delivery held' : data.enabled ? 'Delivery enabled' : 'Delivery disabled'}
          </Status>
          {data.acknowledgedThrough !== null && <span>Feed checked through {data.acknowledgedThrough}</span>}
        </div>
        {data.url && <p>Saved receiver <code>{data.url}</code></p>}
        {data.deliveryError && <p role="status">{data.deliveryError}</p>}
        {error && <Failure error={error} />}
        {!data.enabled && <form className="hub-connect-form" onSubmit={event=>{
          event.preventDefault();
          if (!staleDraft) change('save',{url:draft?.url ?? data.url ?? '',token:draft?.token ?? ''},
            draft ? draft.revision : data.revision);
        }}>
          <p>Use a receiver that durably deduplicates the delivery key and acknowledges receipt. Saving a draft keeps delivery disabled.</p>
          <label className="hub-connect-field">Receiver URL<input name="receiverUrl" type="url" required value={draft?.url ?? data.url ?? ''}
            onChange={event=>edit('url',event.target.value)} /></label>
          <label className="hub-connect-field">Receiver token<input name="receiverToken" type="password" value={draft?.token ?? ''} autoComplete="new-password"
            onChange={event=>edit('token',event.target.value)} /></label>
          {data.url && <p>Leave the token blank to keep the saved token for this URL.</p>}
          {staleDraft && <p role="status">The saved receiver changed. Discard your edits before editing the current receiver.</p>}
          <button type="submit" className="hub-button" disabled={pending || staleDraft}>Save receiver draft</button>
          {draft && <button type="button" className="hub-button" onClick={()=>setDraft(null)} disabled={pending}>Discard unsaved edits</button>}
        </form>}
        {data.url && (!data.enabled || data.held) && <>
          <p>A new receiver or token starts at the current feed position. Re-enabling the same configuration resumes its saved delivery position.</p>
          <label><input type="checkbox" checked={confirmed} disabled={Boolean(draft)} onChange={event=>setConsent(event.target.checked ?
            {revision:data.revision,url:data.url} : null)} />
            I approve delivery to the saved receiver and have stopped any separate bridge on this host.
          </label>
          <button type="button" className="hub-button" disabled={pending || !confirmed || Boolean(draft)}
            onClick={()=>change('enable',{url:consent.url,approved:true},consent.revision)}>{data.held ? 'Resume delivery' : 'Enable delivery'}</button>
        </>}
        {data.enabled && <button type="button" className="hub-button" disabled={pending}
          onClick={()=>change('disable')}>Disable delivery</button>}
      </>}
      <p>The receiver’s acknowledgement confirms receipt at that endpoint. See <code>docs/reporting.md</code> for the adapter contract.</p>
    </details>
    <details className="hub-connect-details">
      <summary>Separate reporting process</summary>
      <p>Use one bridge per Hub. Stop any separately installed bridge before enabling delivery here.</p>
      {remote && <p>Check a separate bridge with <code>systemctl is-active automation-hub-grokbot</code>.</p>}
    </details>
  </section>;
}
