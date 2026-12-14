import {join} from 'node:path';
import {homedir} from 'node:os';
import {readReport} from './reporting/client.mjs';

const directory=process.env.HUB_DATA_DIR || join(homedir(),'Library','Application Support','Automation Hub Next');
const [action='summary',cursor='0',feed,anchor]=process.argv.slice(2);
if (!['summary','events','outbound','grokbot'].includes(action) || !/^\d+$/.test(cursor))
  throw new Error('Usage: node hub/report.mjs summary | events|outbound [after-cursor] [feed-id] [event-anchor]');
const query=new URLSearchParams({after:cursor,...(feed?{feed}:{}),...(anchor?{anchor}:{}),
  ...(['outbound','grokbot'].includes(action)?{view:'grokbot'}:{})});
const path=action==='summary'?'/api/summary':`/api/events?${query}`;
console.log(JSON.stringify(await readReport(directory,path),null,2));
