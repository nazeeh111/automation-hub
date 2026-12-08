import {lstat,mkdir} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {parseEnv} from 'node:util';
import {privateRead,readReport,requestJson} from './client.mjs';
import {grokbotView} from './projection.mjs';

const pageSize = 100;
const referencePattern = /^[a-f0-9]{64}$/;
const feedPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function outbound(env) {
  let url;
  try { url = new URL(env.GROKBOT_OUTBOUND_URL); } catch { throw new Error('Set GROKBOT_OUTBOUND_URL.'); }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
      url.username || url.password || url.search || url.hash)
    throw new Error('Use an HTTPS outbound URL or HTTP on 127.0.0.1, without credentials, query or fragment.');
  const token = env.GROKBOT_OUTBOUND_TOKEN;
  if (typeof token !== 'string' || !/^[\x21-\x7e]{16,1024}$/.test(token))
    throw new Error('Set a separate GROKBOT_OUTBOUND_TOKEN.');
  return {url:url.href, token};
}

async function pageFor(directory, checkpoint) {
  const {feed, cursor=0, anchor} = checkpoint ?? {};
  const query = new URLSearchParams({view:'grokbot',limit:pageSize,after:cursor,
    ...(feed ? {feed} : {}), ...(anchor ? {anchor} : {})});
  const page = await readReport(directory,`/api/events?${query}`);
  const invalid = () => { throw new Error('Invalid Grokbot feed page.'); };
  if (page?.view !== grokbotView || !feedPattern.test(page.feed) || (feed && page.feed !== feed) ||
      !Array.isArray(page.events) || page.events.length > pageSize || typeof page.more !== 'boolean') invalid();
  let previous = cursor;
  for (const event of page.events) {
    if (!Number.isSafeInteger(event?.cursor) || event.cursor <= previous || !referencePattern.test(event.reference))
      invalid();
    previous = event.cursor;
  }
  if (page.nextCursor !== previous || page.nextAnchor !== (page.events.at(-1)?.reference ?? anchor ?? null) ||
      (page.more && !page.events.length)) invalid();
  return page;
}

async function deliver(destination, feed, event) {
  const {cursor, reference, at, source, status, kind, subject, evidence, context} = event;
  const key = `${feed}:${reference}`;
  const receipt = await requestJson(destination.url, {
    method:'POST',
    headers:{
      Authorization:`Bearer ${destination.token}`,
      'Content-Type':'application/json',
      'Idempotency-Key':key,
    },
    body:JSON.stringify({
      schema:grokbotView, key, feed, event:{cursor,reference,at,source,status,kind,subject,evidence,context},
    }),
  },'Grokbot receiver',2048);
  if (receipt?.key !== key || !['accepted','duplicate'].includes(receipt.status))
    throw new Error('Grokbot receiver did not acknowledge the delivery key. Reconcile the receiver before resuming.');
}

async function forwardPage(db, directory, destination) {
  // Serialize competing local consumers and keep the last acknowledged page
  // intact if a request fails, the service restarts, or the process is killed.
  db.exec('BEGIN IMMEDIATE');
  try {
    const checkpoint = db.prepare('SELECT destination,feed,cursor,anchor FROM checkpoint WHERE id=1').get();
    if (checkpoint && checkpoint.destination !== destination.url)
      throw new Error('This Grokbot checkpoint belongs to another receiver.');
    const page = await pageFor(directory,checkpoint);
    if (!checkpoint) {
      // Bind this state to the source and receiver before any external action.
      db.prepare('INSERT INTO checkpoint VALUES (1,?,?,0,NULL)').run(destination.url,page.feed);
    } else if (page.events.length) {
      for (const event of page.events) await deliver(destination,page.feed,event);
      db.prepare('UPDATE checkpoint SET cursor=?, anchor=? WHERE id=1').run(page.nextCursor,page.nextAnchor);
    }
    db.exec('COMMIT');
    return checkpoint ? page.more : page.events.length > 0;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function runGrokbot({env=process.env,watch=false,log=console.error}={}) {
  const directory = env.HUB_DATA_DIR;
  const state = env.GROKBOT_STATE_DIR;
  if (!directory || !state || !isAbsolute(directory) || !isAbsolute(state) || resolve(directory) === resolve(state))
    throw new Error('Set separate absolute HUB_DATA_DIR and GROKBOT_STATE_DIR paths.');
  const destination = outbound(env);
  await mkdir(state,{recursive:true,mode:0o700});
  const metadata = await lstat(state);
  if (!metadata.isDirectory() || metadata.uid !== process.getuid() || (metadata.mode & 0o077))
    throw new Error('GROKBOT_STATE_DIR must be an owner-only directory.');
  const db = new DatabaseSync(join(state,'grokbot.sqlite'));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS checkpoint (
      id INTEGER PRIMARY KEY CHECK (id=1), destination TEXT NOT NULL,
      feed TEXT NOT NULL, cursor INTEGER NOT NULL, anchor TEXT
    )`);
    do {
      try {
        while (await forwardPage(db,directory,destination)) { /* Drain until caught up. */ }
      } catch (error) {
        if (!watch || !error.retryable) throw error;
        log(error.message);
      }
      if (watch) await new Promise(resolve=>setTimeout(resolve,5000));
    } while (watch);
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.umask(0o077);
  const [mode,configFile,...extras] = process.argv.slice(2);
  try {
    if (!['once','watch'].includes(mode) || extras.length || (configFile && !isAbsolute(configFile)))
      throw new Error('Usage: node hub/reporting/grokbot.mjs once|watch [/absolute/path/to/grokbot.env]');
    const env = configFile ? parseEnv(await privateRead(dirname(configFile),basename(configFile),16*1024)) : process.env;
    await runGrokbot({env,watch:mode === 'watch'});
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
