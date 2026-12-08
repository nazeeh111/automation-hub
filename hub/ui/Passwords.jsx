import React, {useEffect, useRef, useState} from 'react';
import './passwords.css';

function External({href,children,primary=false}) {
  return <a className={primary?'vault-action':'vault-link'} href={href} target="_blank" rel="noopener noreferrer">
    {children}<span aria-hidden="true"> ↗</span>
  </a>;
}

export default function Passwords({api}) {
  const [items,setItems] = useState(null);
  const [error,setError] = useState('');
  const [adding,setAdding] = useState(false);
  const [busy,setBusy] = useState(false);
  const [region,setRegion] = useState('com');
  const [removing,setRemoving] = useState(null);
  const [notice,setNotice] = useState('');
  const addButton = useRef(null);
  const [revision,setRevision] = useState(0);
  useEffect(()=>{
    let current = true;
    api('/api/passwords').then(data=>{if(current) {setItems(data.shortcuts);setRegion(data.region);}})
      .catch(err=>{if(current) setError(err.message);});
    return ()=>{current=false;};
  },[api,revision]);

  async function save(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);setError('');
    try {
      await api('/api/passwords',{method:'POST',body:{label:form.get('label'),url:form.get('url')}});
      setRevision(v=>v+1);setAdding(false);setNotice('Shortcut saved.');
    } catch(err) {setError(err.message);}
    finally {setBusy(false);}
  }
  async function remove(item) {
    setBusy(true);setError('');
    try {
      await api(`/api/passwords/${item.id}`,{method:'DELETE'});
      setItems(previous=>previous.filter(i=>i.id!==item.id));
      setRemoving(null);setNotice('Shortcut removed. Your Bitwarden item is unchanged.');
      addButton.current?.focus();
    } catch(err) {setError(err.message);}
    finally {setBusy(false);}
  }
  async function chooseRegion(next) {
    setBusy(true);setError('');
    try {
      await api('/api/passwords/server',{method:'PUT',body:{region:next}});
      setRegion(next);
    } catch(err) {setError(err.message);}
    finally {setBusy(false);}
  }
  return <div className="vault-page">
    <header><h1>Passwords</h1><p>Open your vault or jump straight to a saved item.</p></header>
    <section className="vault-entry">
      <div><h2>Bitwarden vault</h2><p>Sign in and unlock in Bitwarden.</p></div>
      <div className="vault-actions">
        <label className="vault-region">Server <select aria-label="Vault server" disabled={busy} value={region} onChange={e=>chooseRegion(e.target.value)}>
          <option value="com">United States</option><option value="eu">Europe</option></select></label>
        <External primary href={`https://vault.bitwarden.${region}/`}>Open vault</External>
      </div>
    </section>
    <section className="vault-shortcuts">
      <div className="vault-heading"><h2>Item shortcuts</h2>
        {!adding && <button ref={addButton} onClick={()=>{setAdding(true);setRemoving(null);setNotice('');setError('');}}>Add shortcut</button>}
      </div>
      {adding && <form className="vault-form" onSubmit={save}>
        <label>Shortcut label<input name="label" maxLength={100} required autoFocus autoComplete="off" /></label>
        <label>Bitwarden item link<input name="url" type="url" required autoComplete="off" aria-describedby="vault-hint" /></label>
        <p id="vault-hint">Copy the address of an open item in your web vault. Only the label and item link are saved on this Mac.</p>
        <div><button disabled={busy} type="submit">Save shortcut</button>{' '}
          <button type="button" disabled={busy} onClick={()=>{setAdding(false);setError('');}}>Cancel</button></div>
      </form>}
      {error && <p role="alert" className="vault-error">{error}{' '}<button onClick={()=>{setError('');setRevision(v=>v+1);}}>Refresh list</button></p>}
      {items === null && !error && <p role="status">Loading shortcuts…</p>}
      {items?.length === 0 && !adding && <p>Your saved item links will appear here.</p>}
      {items?.length>0 && <ul>{items.map(item=><li key={item.id}>
        <External href={item.url}>{item.label}</External>
        {removing===item.id ? <div className="vault-confirm">
          <span>Remove this shortcut?</span>
          <button disabled={busy} onClick={()=>remove(item)}>Confirm removal</button>
          <button disabled={busy} onClick={()=>{setRemoving(null);requestAnimationFrame(()=>document.getElementById(`remove-${item.id}`)?.focus());}}>Keep shortcut</button>
        </div> : <button id={`remove-${item.id}`} className="vault-remove" disabled={busy} aria-label={`Remove ${item.label} shortcut`}
          onClick={()=>{setRemoving(item.id);setNotice('');requestAnimationFrame(()=>document.querySelector('.vault-confirm button')?.focus());}}>Remove shortcut</button>}
      </li>)}</ul>}
      <p className="vault-status" role="status">{notice}</p>
    </section>
    <section className="vault-autofill"><h2>Autofill in your browser</h2>
      <p>Install the Bitwarden extension, unlock it, then choose a matching login on the page you want to fill.</p>
      <External href="https://bitwarden.com/download/#downloads-web-browser">Get the extension</External>
      <External href="https://bitwarden.com/help/auto-fill-browser/">Autofill setup</External>
    </section>
    <p className="vault-note">Workflow credentials are managed separately in n8n.</p>
  </div>;
}
