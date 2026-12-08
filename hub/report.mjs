import {createHmac,randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';

const directory=process.env.HUB_DATA_DIR || join(homedir(),'Library','Application Support','Automation Hub Next');
const [action='summary',cursor='0',feed,anchor]=process.argv.slice(2);
if (!['summary','events'].includes(action) || !/^\d+$/.test(cursor))
  throw new Error('Usage: node hub/report.mjs summary | events [after-cursor] [feed-id] [event-anchor]');
const {origin} = JSON.parse(await readFile(join(directory,'endpoint.json'),'utf8'));
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('Expected the local Hub endpoint.');
const token = (await readFile(join(directory,'reporter.token'),'utf8')).trim();
const challenge=randomBytes(32).toString('hex');
async function get(path,headers={}) {
  const response=await fetch(origin+path,{headers,redirect:'error',signal:AbortSignal.timeout(5000)});
  if (!response.ok) throw new Error(`Reporting request failed (HTTP ${response.status}).`);
  return response.json();
}
const expected=createHmac('sha256',token).update(`hub-v1:${origin}:${challenge}`).digest('hex');
const {proof}=await get(`/api/identity?role=reporter&challenge=${challenge}`);
if (expected!==proof) throw new Error('Local service identity did not match.');
const query=new URLSearchParams({after:cursor,...(feed?{feed}:{}),...(anchor?{anchor}:{})});
const path=action==='summary'?'/api/summary':`/api/events?${query}`;
console.log(JSON.stringify(await get(path,{Authorization:`Bearer ${token}`}),null,2));
