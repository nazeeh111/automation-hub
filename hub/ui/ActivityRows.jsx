import React from 'react';
import { Status, Timestamp } from './AutomationParts.jsx';
import Icon from './Icon.jsx';

export default function ActivityRows({ rows }) {
  return <ul className="viz-run-list hub-activity">{rows.map(row =>
    <li key={row.key}><a href={row.href}>
      <span><strong>{row.title}</strong><small>{row.detail} · <Timestamp compact value={row.at} /></small></span>
      <Status value={row.status}>{row.action}</Status><Icon name="arrow" />
    </a></li>)}</ul>;
}
