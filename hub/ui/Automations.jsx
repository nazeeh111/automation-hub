import React,{useCallback,useEffect,useRef,useState} from 'react';
import AutomationIndex from './AutomationIndex.jsx';
import Workflows from './Workflows.jsx';
import Authoring from './Authoring.jsx';
import Workers from './Workers.jsx';
import {Failure,Loading,Status,Timestamp,useResource} from './AutomationParts.jsx';
import Icon from './Icon.jsx';
import {automationLink,workerLink} from './routes.mjs';
import NeedsYou from './NeedsYou.jsx';
import ConnectionSettings from '../connect/ConnectionSettings.jsx';
import {applyTheme} from './preferences.mjs';
import './automations.css';

const defaults={theme:'system',sidebarCollapsed:false,favorites:[],collapsedGroups:[]};

function Studio({api,route}) {
  return <Authoring api={api} openNew={route.get('new')==='1'} requestId={route.get('request')} workflowId={route.get('workflow')}
    sourceInstance={route.get('instance')} baseVersion={route.get('baseVersion')} from={route.get('from')}/>;
}

function RunMonitor({api,sample,active}) {
  const [state,setState]=useState('active');
  const recent=useResource(api,state==='recent'?'/api/n8n/runs?state=recent':null,sample?0:4000);
  const feed=state==='active'?active:recent;
  const rows=feed.data?.runs ?? [];
  return <section className="viz-monitor">
    <header className="hub-desk-heading"><h1>Run monitor</h1><p>{sample?'Execution records from the sample capture.':'Execution state reported by n8n.'}</p></header>
    <div className="viz-tabs" aria-label="Execution filter">{['active','recent'].map(value=><button aria-pressed={state===value} key={value}
      onClick={()=>setState(value)}>{value==='active'?'In progress':'Recent runs'}</button>)}</div>
    {feed.error && <Failure error={feed.error} retry={feed.refresh}/>}
    {!feed.data && feed.loading && <Loading>Reading execution state…</Loading>}
    {feed.data && <>
      <p className="hub-muted">{sample?'Captured':feed.data.observationState==='offline'?'Last observed':'Observed'} <Timestamp value={feed.data.observedAt}/>
        {feed.data.coverage!=='complete' && <> · {feed.data.coverage==='partial'?'Partial coverage':'No current coverage'}</>}</p>
      {rows.length ? <ul className="viz-run-list">{rows.map(run=><li key={run.id}><a href={automationLink(null,{workflow:run.workflowId,execution:run.id,instance:feed.data.instanceId})}>
        <span><strong>{run.workflowName ?? run.workflowId}</strong><small>Execution {run.id}</small></span>
        <Timestamp value={run.startedAt}/><span><Status value={run.status}/>{!sample && run.observationState==='offline' &&
          <small>Last known · <Timestamp compact value={run.observedAt}/></small>}</span><Icon name="arrow"/></a></li>)}</ul> :
        <p>{feed.data.coverage!=='complete'?'No matching runs in the available observations.':state==='active'?'No executions in progress.':'No executions recorded.'}</p>}
    </>}
  </section>;
}

function LibraryHome({ inventory, active, attention, sample, workflowCount }) {
  const instance=inventory.data.connection.instanceId;
  const blocked=attention.data?.items ?? [];
  const runs=active.data?.runs ?? [];
  return <section className="viz-library-home" aria-labelledby="library-title">
    <header className="hub-desk-heading">
      <h1 id="library-title">Workflow library</h1>
      <p>{workflowCount} {workflowCount===1?'workflow':'workflows'} · {sample?'Recorded sample':'n8n workspace'}</p>
    </header>
    {!sample && <section aria-labelledby="library-attention">
      <h2 id="library-attention">Needs you</h2>
      {attention.error ? <Failure error="Could not refresh checkpoints." retry={attention.refresh}/> : !attention.data ?
        <Loading>Checking for open checkpoints…</Loading> : blocked.length===0 ? <p className="hub-muted">No open checkpoints or uncertain receipts.</p> :
        <ul className="viz-run-list">{blocked.slice(0,3).map(item=><li key={JSON.stringify([item.runId,item.id])}>
          <a href={workerLink(item.runId,item.id)}><span><strong>{item.request?.prompt || 'Verify a pending receipt'}</strong>
            <small>{item.worker} · <Timestamp value={item.updatedAt}/></small></span>
            <Status value={item.status}/><Icon name="arrow"/></a>
        </li>)}</ul>}
      <a className="viz-brief-link" href={automationLink('attention')}>Open inbox <Icon name="arrow"/></a>
    </section>}
    <section aria-labelledby="library-running">
      <h2 id="library-running">In progress</h2>
      {active.error ? <Failure error="Could not refresh executions." retry={active.refresh}/> : !active.data ?
        <Loading>Checking for active executions…</Loading> : runs.length===0 ?
        <p className="hub-muted">{active.data.coverage==='complete' && active.data.observationState==='observed'
          ? 'No executions in progress.' : 'No active executions in the available observations.'}</p> :
        <ul className="viz-run-list">{runs.slice(0,5).map(run=><li key={run.id}>
          <a href={automationLink(null,{workflow:run.workflowId,execution:run.id,instance})}>
            <span><strong>{run.workflowName ?? run.workflowId}</strong><small>Execution {run.id} · <Timestamp value={run.startedAt}/></small></span>
            <span><Status value={run.status}/>{!sample && run.observationState==='offline' && <small>Last known</small>}</span>
            <Icon name="arrow"/>
          </a>
        </li>)}</ul>}
      <a className="viz-brief-link" href={automationLink('runs')}>Open run monitor <Icon name="arrow"/></a>
    </section>
  </section>;
}

export default function Automations({api,route}) {
  const sample=route.get('source')==='sample';
  const scopedApi=useCallback((path,opts={})=>{
    if(!sample) return api(path,opts);
    if((opts.method ?? 'GET')!=='GET' || !/^\/api\/n8n(?:[/?]|$)/.test(path)) throw new Error('This is a read-only recording.');
    return api(path.replace('/api/n8n','/api/sample/n8n'),opts);
  },[api,sample]);
  const inventory=useResource(scopedApi,'/api/n8n',sample?0:4000);
  const active=useResource(scopedApi,'/api/n8n/runs?state=active',sample?0:4000);
  const needsApi=useCallback((path,options)=>sample?Promise.resolve({items:[]}):api(path,options),[api,sample]);
  const attention=useResource(needsApi,'/api/workers/needs-you?limit=100',sample?0:5000);
  const settings=useResource(api,'/api/preferences');
  const [saved,setSaved]=useState(null);
  const [demo,setDemo]=useState({favorites:[],collapsedGroups:[]});
  const [error,setError]=useState('');
  const lock=useRef(false);
  const pref=saved ?? settings.data ?? defaults;
  const visiblePref=sample?{...pref,...demo}:pref;
  const workflows=[...(inventory.data?.workflows ?? [])].sort((a,b)=>a.name.localeCompare(b.name));
  const view=route.get('view');
  const library=view==='library' || (!view && !route.has('workflow') && !sample);
  const chosen=route.get('workflow') || (!library && sample ? inventory.data?.defaultWorkflowId ?? workflows[0]?.id : null);
  const workflow=workflows.find(row=>row.id===chosen);
  const wrongInstance=route.has('instance') && inventory.data && inventory.data.connection.instanceId!==route.get('instance');
  const awaitingInstance=route.has('instance') && !inventory.data;
  const selectedExecution=route.get('execution') || (sample && !route.has('workflow') && !view ? inventory.data?.defaultExecutionId : null);
  const explicit=!library || (!inventory.loading && workflows.length===0 && view!=='library');
  const main=useRef(null);
  useEffect(()=>{if(settings.data || saved) applyTheme(pref.theme);},[pref.theme,settings.data,saved]);
  useEffect(()=>{main.current?.scrollTo(0,0);},[view,chosen,route.get('execution'),sample]);
  async function change(update) {
    if(sample && (update.favorite || update.group)) {
      setDemo(current=>{
        if(update.group) {
          const groups=new Set(current.collapsedGroups);
          if(update.group.collapsed) groups.add(update.group.name);else groups.delete(update.group.name);
          return {...current,collapsedGroups:[...groups]};
        }
        const {enabled,...row}=update.favorite;
        const favorites=current.favorites.filter(f=>f.id!==row.id || f.instanceId!==row.instanceId);
        if(enabled) favorites.push(row);
        return {...current,favorites};
      });return;
    }
    if(lock.current) return;
    lock.current=true;setError('');
    try {setSaved(await api('/api/preferences',{method:'PUT',body:update}));}
    catch(e){setError(e.message);}finally{lock.current=false;}
  }
  return <div className="hub-book" data-mobile-pane={explicit?'detail':'index'} data-index-collapsed={pref.sidebarCollapsed}>
    <a className="hub-skip" href={explicit?"#hub-main":"#hub-workflow-list"} onClick={e=>{e.preventDefault();
      const index=document.getElementById('hub-workflow-list');
      (explicit || main.current?.getClientRects().length ? main.current : index)?.focus();
    }}>{explicit?"Skip to content":"Skip to workflows"}</a>
    <AutomationIndex workflows={workflows} inventory={inventory} current={!view?chosen:null} sample={sample}
      preferences={visiblePref} change={change} liveRuns={active.data?.runs?.filter(run=>run.observationState==='observed')} view={view}
      attentionCount={attention.data?.nextCursor ? `${attention.data.items.length}+` : attention.data?.items.length}/>
    <main ref={main} className="hub-sheet" id="hub-main" tabIndex="-1">
      <header className="hub-desk-top">
        <a className="hub-desk-back" href={automationLink('library')}><Icon name="back"/> Workflows</a>
        <span className={`hub-desk-label${sample?' viz-sample-label':''}`}><Icon name="device"/>{sample?'Recorded sample':'n8n workspace'}</span>
        <div className="hub-desk-tools">
          {sample && <a className="viz-return-live" href={automationLink(null,{source:'live'})}>Back to live</a>}
          <label className="hub-theme"><Icon name="appearance"/><select aria-label="Appearance" value={pref.theme} onChange={e=>change({theme:e.target.value})}>
            <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
        </div>
      </header>
      <div className="hub-content">{error && <Failure error={error}/>}
        {awaitingInstance ? (inventory.error ? <Failure error={inventory.error} retry={inventory.refresh}/> :
          <Loading>Checking the linked n8n connection…</Loading>) :
          wrongInstance?<section className="hub-desk-heading"><h1>Different n8n connection</h1>
          <p>This link belongs to another instance. <a href={automationLink()}>Open the current library</a></p></section>:
          !sample && view==='authoring'?<Studio api={api} route={route}/>:
          !sample && view==='workers'?<Workers api={api} runId={route.get('run')} itemId={route.get('item')}/>:
          !sample && view==='attention'?<NeedsYou api={api}/>:
          !sample && view==='setup'?<ConnectionSettings api={api} resource={inventory}/>:
          view==='runs'?<RunMonitor api={scopedApi} sample={sample} active={active}/>:library && workflows.length>0 ?
          <LibraryHome inventory={inventory} active={active} attention={attention} sample={sample} workflowCount={workflows.length}/> :
           <Workflows key={`${sample}:${chosen}:${view}`} api={scopedApi} resource={inventory} workflowId={chosen} executionId={selectedExecution} versionId={route.get('version')}
             workflowName={workflow?.name} sample={sample} openProviderAccess={route.get('providerAccess')==='1'}/>}
      </div>
    </main>
  </div>;
}
