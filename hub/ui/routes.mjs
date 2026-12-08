export function automationLink(view, fields={}) {
  const current=new URLSearchParams(globalThis.location?.hash.split('?')[1]);
  const params=new URLSearchParams();
  if ((fields.source ?? current.get('source'))==='sample') params.set('source','sample');
  if (view) params.set('view',view);
  if(fields.workflow && !fields.instance && current.get('instance')) params.set('instance',current.get('instance'));
  for (const [key,value] of Object.entries(fields)) if (key!=='source' && value) params.set(key,value);
  return params.size?`#automations?${params}`:'#automations';
}

export function workerLink(run,item) {
  return automationLink('workers',{source:'live',run,item});
}
