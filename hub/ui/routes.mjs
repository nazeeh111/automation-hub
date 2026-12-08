export function automationLink(view, fields) {
  const params = new URLSearchParams({ ...(view && { view }), ...fields });
  return params.size ? `#automations?${params}` : '#automations';
}

export function workerLink(run, item) {
  return automationLink('workers', { ...(run && { run }), ...(run && item && { item }) });
}
