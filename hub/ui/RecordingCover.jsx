import React,{useEffect,useId,useState} from 'react';
import {automationLink} from './routes.mjs';
import Icon from './Icon.jsx';

// A contact sheet of a real recording, not an invented graph for an empty state.
export default function RecordingCover({api}) {
  const [record,setRecord]=useState(null);
  const marker=useId().replace(/:/g,'');
  useEffect(()=>{
    const controller=new AbortController();
    const get=path=>api(`/api/sample/n8n${path}`,{signal:controller.signal});
    (async()=>{
      const library=await get('');
      const workflow=library.workflows.find(row=>row.id===library.defaultWorkflowId) ?? library.workflows[0];
      if(!workflow) return;
      const details=await get(`/workflows/${workflow.id}`);
      if(!controller.signal.aborted) setRecord({workflow,details});
    })().catch(()=>{});
    return ()=>controller.abort();
  },[api]);
  const nodes=record?.details.graph?.nodes.filter(node=>node.position) ?? [];
  if(!nodes.length) return null;
  const left=Math.min(...nodes.map(n=>n.position[0]));
  const top=Math.min(...nodes.map(n=>n.position[1]));
  const width=Math.max(...nodes.map(n=>n.position[0]))-left+180;
  const height=Math.max(...nodes.map(n=>n.position[1]))-top+150;
  const byId=new Map(nodes.map(n=>[n.id,n.position]));
  return <a className="viz-cover" href={automationLink(null,{source:'sample'})} aria-label={`Open recorded workflow: ${record.workflow.name}`}>
    <div className="viz-cover-art" aria-hidden="true"><svg viewBox={`${left-48} ${top-56} ${width} ${height}`} preserveAspectRatio="xMidYMid meet">
      <defs><pattern id={marker} width="23" height="23" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.4" fill="currentColor" opacity=".35"/></pattern></defs>
      <rect x={left-48} y={top-56} width={width} height={height} fill={`url(#${marker})`}/>
      {record.details.graph.edges.map((edge,i)=>{
        const a=byId.get(edge.source),b=byId.get(edge.target);
        if(!a || !b) return null;
        const mid=(a[0]+b[0]+80)/2;
        return <path key={i} d={`M ${a[0]+80} ${a[1]+21} C ${mid} ${a[1]+21},${mid} ${b[1]+21},${b[0]} ${b[1]+21}`} fill="none" stroke="#9dd5cc" strokeWidth="4"/>;
      })}
      {nodes.map(n=><g key={n.id} transform={`translate(${n.position.join(' ')})`}>
        <rect width="80" height="42" rx="8" fill="#263b39" stroke="#8eb7ae" strokeWidth="2.5"/>
        <path d="m16 20 7-6 7 6-7 6Zm24-4h24m-24 9h15" fill="none" stroke="#d3e9d9" strokeWidth="3"/>
        <circle cx="80" cy="21" r="4" fill="#d3e9d9"/></g>)}
    </svg></div>
    <div className="viz-cover-caption"><span><small>Recorded workflow · {nodes.length} nodes</small><strong>{record.workflow.name}</strong></span>
      <Icon name="arrow"/></div>
  </a>;
}
