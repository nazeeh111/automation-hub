import React,{useEffect,useRef,useState} from 'react';
import {safeLink,Status,Timestamp} from './AutomationParts.jsx';
import Icon from './Icon.jsx';
import {automationLink} from './routes.mjs';

const statusFilters = {
  'In progress': (row,activeIds) => activeIds.has(row.id) || (row.latestExecution?.observationState==='observed' && ['new','queued','running','waiting'].includes(row.latestExecution?.status)),
  'Last run failed': row => ['error','crashed','failed'].includes(row.latestExecution?.status),
  'Published': row => row.active === true && !row.archived,
  'Not published': row => row.active === false || row.archived,
};

export default function AutomationIndex({workflows,inventory,current,sample,preferences,change,liveRuns,view,attentionCount}) {
  const [term,setTerm]=useState('');
  const [tag,setTag]=useState('');
  const [status,setStatus]=useState('');
  const [mobileSearchFocus,setMobileSearchFocus]=useState(false);
  const list=useRef(null);
  const search=useRef(null);
  const focusAfterExpand=useRef(false);
  const collapsed=Boolean(preferences.sidebarCollapsed);
  useEffect(()=>{
    if(!collapsed && focusAfterExpand.current){search.current?.focus();focusAfterExpand.current=false;}
  },[collapsed]);
  useEffect(()=>{
    const shortcut=event=>{
      if((event.metaKey || event.ctrlKey) && event.key.toLowerCase()==='k'){
        event.preventDefault();
        if(window.matchMedia('(max-width:959px)').matches) {
          window.location.hash=automationLink('library');
          setMobileSearchFocus(true);
        }
        if(collapsed){focusAfterExpand.current=true;change({sidebarCollapsed:false});}
        else search.current?.focus();
      }
    };
    window.addEventListener('keydown',shortcut);
    return ()=>window.removeEventListener('keydown',shortcut);
  },[collapsed,change]);
  useEffect(()=>{
    if(view==='library' && mobileSearchFocus) {search.current?.focus();setMobileSearchFocus(false);}
  },[view,mobileSearchFocus]);
  const instanceId=inventory.data?.connection.instanceId ?? 'unconfigured';
  const connection=inventory.data?.connection.state;
  const editor=!sample && safeLink(inventory.data?.connection.baseUrl);
  const offline=!sample && Boolean(inventory.error || inventory.data?.observationState==='offline' || connection==='unavailable');
  const favorites=new Set(preferences.favorites.filter(row=>row.instanceId===instanceId).map(row=>row.id));
  const tags=[...new Set(workflows.flatMap(row=>row.tags ?? []))].sort();
  const normalized=term.trim().toLowerCase();
  const activeIds=new Set(liveRuns?.map(run=>run.workflowId));
  const filtering=Boolean(normalized || tag || status);
  const filtered=workflows.filter(row=>(!tag || row.tags?.includes(tag)) && (!status || statusFilters[status](row,activeIds)) &&
    [row.name,...(row.tags ?? [])].join(' ').toLowerCase().includes(normalized));
  const groups=new Map();
  for (const row of filtered) {
    if(favorites.has(row.id)) continue;
    const group=tag || row.tags?.[0] || 'Untagged';
    if(!groups.has(group)) groups.set(group,[]);
    groups.get(group).push(row);
  }
  function keys(event) {
    const links=[...list.current.querySelectorAll('[data-index-item]')];
    if(!links.length || !['ArrowDown','ArrowUp','Home','End'].includes(event.key)) return;
    if(event.target===search.current && ['Home','End'].includes(event.key)) return;
    event.preventDefault();
    const index=links.indexOf(document.activeElement);
    const next=event.key==='Home'?0:event.key==='End'?links.length-1:
      event.key==='ArrowDown'?Math.min(index+1,links.length-1):Math.max(0,index-1);
    links[next].focus();
  }
  function group(name,rows,prefix) {
    if(!rows.length) return null;
    const groupId=`${instanceId}:${prefix}:${name}`;
    const folded=!filtering && preferences.collapsedGroups.includes(groupId);
    return <section key={groupId} className="viz-group">
      <button className="viz-group-title" aria-expanded={!folded} aria-disabled={filtering} onClick={()=>{if(!filtering) change({group:{name:groupId,collapsed:!folded}});}}>
        <span>{name}</span><span>{rows.length} <span aria-hidden="true">{!filtering && (folded?'›':'⌄')}</span></span>
      </button>
      {!folded && <ul>{rows.map(row=><li key={row.id} className="viz-index-row">
        <a data-index-item="" className="hub-index-item" aria-current={current===row.id?'page':undefined}
          aria-label={row.name} aria-describedby={`workflow-status-${row.id}`} href={automationLink(null,{workflow:row.id,instance:instanceId})} title={row.name}>
          <Icon name="workflow"/><span className="hub-index-item-label"><strong>{row.name}</strong>
            <small id={`workflow-status-${row.id}`}><Status value={row.latestExecution?.status ?? row.state}/>{row.latestExecution &&
              <> · {row.latestExecutionState!=='observed' && 'Last known · '}<Timestamp compact value={row.latestExecution.stoppedAt || row.latestExecution.startedAt}/></>}</small>
          </span></a>
        <button className="viz-star" aria-label={`${favorites.has(row.id)?'Unfavorite':'Favorite'} ${row.name}`}
          aria-pressed={favorites.has(row.id)} onClick={()=>change({favorite:{kind:'workflow',instanceId,id:row.id,enabled:!favorites.has(row.id)}})}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m10 2 2.4 4.9 5.4.8-3.9 3.8.9 5.4-4.8-2.6L5.2 17l.9-5.5-3.9-3.8 5.4-.8Z"/></svg>
        </button>
      </li>)}</ul>}
    </section>;
  }
  return <aside className="hub-index" aria-label="Automation index">
    <header className="hub-index-heading"><a className="hub-brand" href={automationLink('library')}><Icon name="hub"/><span>Automation Hub</span></a>
      <button className="viz-collapse" aria-label={collapsed?'Expand sidebar':'Collapse sidebar'} onClick={()=>change({sidebarCollapsed:!collapsed})}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="2"/><path d="M8 3v14"/></svg></button>
    </header>
    <nav className="viz-compact-rail" aria-label="Sidebar shortcuts">
      <button aria-label="Search workflows" title="Search workflows" onClick={()=>{focusAfterExpand.current=true;change({sidebarCollapsed:false});}}><Icon name="search"/></button>
      <a aria-label="Run monitor" title="Run monitor" href={automationLink('runs')}><Icon name="clock"/></a>
      {!sample && <><a aria-label="Add automation" title="Add automation" href={automationLink('authoring',{new:'1'})}><Icon name="plus"/></a>
        <a aria-label="Needs you" title="Needs you" href={automationLink('attention')}><Icon name="inbox"/></a>
        <a aria-label="Studio" title="Studio" href={automationLink('authoring')}><Icon name="document"/></a>
        <a aria-label="Worker runs" title="Worker runs" href={automationLink('workers')}><Icon name="workflow"/></a></>}
      <a aria-label="Workflow library" title="Workflow library" href={automationLink('library')}><Icon name="hub"/></a>
      {sample && <a aria-label="Back to live" title="Back to live" href={automationLink(null,{source:'live'})}><Icon name="back"/></a>}
      {editor && <a href={editor} target="_blank" rel="noreferrer" aria-label="Open n8n editor" title="Open n8n editor"><Icon name="external"/></a>}
      <a aria-label="Connection settings" title="Connection settings" href={automationLink('setup',{source:'live'})}><Icon name="settings"/></a>
    </nav>
    <div className="hub-index-filter">
      {!sample && <a className="hub-add" href={automationLink('authoring',{new:'1'})}><Icon name="plus"/>Add automation</a>}
      <a className="hub-index-attention" href={automationLink('runs')} aria-current={view==='runs'?'page':undefined}>
        <Icon name="clock"/><span>Run monitor</span>{liveRuns?.length>0 && <b>{liveRuns.length}</b>}
      </a>
      {!sample && <a className="hub-index-attention" href={automationLink('attention')} aria-current={view==='attention'?'page':undefined}><Icon name="inbox"/><span>Needs you</span>{Boolean(attentionCount) && <b>{attentionCount}</b>}</a>}
      <label className="hub-index-search"><Icon name="search"/><input ref={search} type="search" value={term} onChange={e=>setTerm(e.target.value)}
        onKeyDown={keys} aria-label="Search workflows" placeholder="Find a workflow"/></label>
      {workflows.length>0 && <div className="viz-library-filters">
        {tags.length>0 && <label>Purpose<select aria-label="Purpose" value={tag} onChange={e=>setTag(e.target.value)}>
          <option value="">All purposes</option>{tags.map(name=><option key={name}>{name}</option>)}</select></label>}
        <label>Status<select aria-label="Status" value={status} onChange={e=>setStatus(e.target.value)}>
          <option value="">All statuses</option>{Object.keys(statusFilters).map(name=><option key={name}>{name}</option>)}</select></label>
      </div>}
    </div>
    <div className="hub-index-scroll" id="hub-workflow-list" tabIndex={-1} ref={list} onKeyDown={keys}>
      {group('Favorites',filtered.filter(row=>favorites.has(row.id)),'favorites')}
      {[...groups].sort(([a],[b])=>a.localeCompare(b)).map(([name,rows])=>group(name,rows,'purpose'))}
      {!filtered.length && <p className="viz-index-empty">{workflows.length?'No matching workflows':inventory.loading?'Reading workflows…':
        offline ? 'Workflow library unavailable' : 'No workflows to display'}</p>}
      {!filtered.length && (normalized || tag || status) && <button className="hub-button hub-button-plain" onClick={()=>{
        setTerm('');setTag('');setStatus('');search.current?.focus();
      }}>Clear filters</button>}
      {!sample && !workflows.length && <a className="hub-index-inline" href={automationLink(null,{source:'sample'})}>Recorded sample <Icon name="arrow"/></a>}
    </div>
    <footer className="hub-index-footer">
      {sample && <a href={automationLink(null,{source:'live'})}><Icon name="back"/><span>Back to live</span></a>}
      {!sample && <div className="hub-index-utilities"><a href={automationLink('authoring')}>Studio</a><a href={automationLink('workers')}>Worker runs</a></div>}
      {editor && <a href={editor} target="_blank" rel="noreferrer"><Icon name="external"/><span>Open n8n editor</span></a>}
      <a href={automationLink('setup',{source:'live'})} title="Connection settings"><Icon name="settings"/><span>Connection settings</span></a>
      <small>{sample?'Recorded workspace':offline ? <>n8n unavailable{inventory.data?.observedAt && <> · Last observed <Timestamp compact value={inventory.data.observedAt}/></>}</> :
        connection==='ready'?'Connected to n8n':connection==='connecting'?'Connecting to n8n':'n8n not connected'}</small>
    </footer>
  </aside>;
}
