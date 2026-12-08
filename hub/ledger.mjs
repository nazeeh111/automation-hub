import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {preferences} from './preferences.mjs';
import {grokbotProjection,grokbotView} from './reporting/projection.mjs';

export function reject(status, message) {
  throw Object.assign(new Error(message), {status});
}

// Default reporting uses a closed vocabulary. A separate Grokbot view may
// include operator-approved context on selected n8n events.
const states = new Set(['pending','queued','created','changed','deleted','active','inactive',
  'available','offline','started','running','waiting','blocked','needs-input','succeeded',
  'success','failed','error','partial','completed','cancelled','canceled','verified','uncertain',
  'resolved','updated','published','tested','draft','conflict','restored','paused','retrying',
  'waiting_input','needs_reconciliation','retryable','finished','new','requested','drafted',
  'test_failed','rolled_back','recovery_required','accepted']);
const kinds = new Set(['workflow','execution','control','connection','author.changed','workers.changed']);
const sources = new Set(['system','n8n','author','workers']);
const digest = text => createHash('sha256').update(text).digest('hex');

function pageNumber(raw, fallback, max) {
  if (raw == null) return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > max)
    reject(400,'Invalid event cursor or limit.');
  return Number(raw);
}

export function openLedger(directory) {
  const db = new DatabaseSync(join(directory,'hub.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS events (
      cursor INTEGER PRIMARY KEY, reference TEXT UNIQUE NOT NULL, at TEXT NOT NULL,
      source TEXT NOT NULL, status TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'change',
      subject TEXT);
    CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  db.prepare("INSERT OR IGNORE INTO metadata VALUES ('feed', ?)").run(randomUUID());
  const feed = db.prepare("SELECT value FROM metadata WHERE name='feed'").get().value;
  db.prepare("INSERT OR IGNORE INTO metadata VALUES ('grokbot-subject-key', ?)").run(randomBytes(32).toString('hex'));
  const subjectKey = Buffer.from(db.prepare("SELECT value FROM metadata WHERE name='grokbot-subject-key'").get().value,'hex');
  const columns = db.prepare('PRAGMA table_info(events)').all().map(row=>row.name);
  if (!columns.includes('kind')) db.exec("ALTER TABLE events ADD COLUMN kind TEXT NOT NULL DEFAULT 'change'");
  if (!columns.includes('subject')) db.exec('ALTER TABLE events ADD COLUMN subject TEXT');
  if (!columns.includes('grokbot')) db.exec('ALTER TABLE events ADD COLUMN grokbot TEXT');
  const preferenceRoute=preferences(db);
  const projection=grokbotProjection(process.env);
  const insert=db.prepare('INSERT OR IGNORE INTO events(reference,at,source,status,kind,subject,grokbot) VALUES(?,?,?,?,?,?,?)');
  function emit(source, event) {
    if (!sources.has(source) || typeof event?.key !== 'string' || !event.key.length)
      throw new Error('An event must have a stable source and key.');
    const status = states.has(event.status) ? event.status : 'updated';
    const reference = digest(JSON.stringify([source,event.key]));
    const identity = [event.instanceId,event.workflowId,event.executionId,event.runId,event.itemId,event.requestId];
    const subject = identity.some(Boolean) ? digest(JSON.stringify([source,...identity])) : null;
    const context=projection.capture(source,event);
    insert.run(reference,new Date().toISOString(),source,status,kinds.has(event.type)?event.type:'change',subject,
      context ? JSON.stringify(context) : null);
  }
  function route({path,method,query,body}) {
    if (path==='/api/preferences') return preferenceRoute({method,body});
    if (path === '/api/events' && method === 'GET') {
      const grokbot=query.get('view')==='grokbot';
      if (grokbot && projection.invalid) reject(503,'Review the Grokbot grants in the Hub service configuration.');
      const after = pageNumber(query.get('after'),0,Number.MAX_SAFE_INTEGER);
      const limit = pageNumber(query.get('limit'),100,500);
      if (!limit) reject(400,'Limit must be positive.');
      if (query.has('feed') && query.get('feed')!==feed)
        reject(409,'This cursor belongs to a different feed.');
      if (after > db.prepare('SELECT coalesce(max(cursor),0) n FROM events').get().n)
        reject(409,'The saved cursor is ahead of this feed. Reconcile the restored workspace before continuing.');
      const anchor=query.get('anchor');
      if (anchor !== null && (!after || db.prepare('SELECT reference FROM events WHERE cursor=?').get(after)?.reference!==anchor))
        reject(409,'The event at this cursor changed. Reconcile the restored feed before continuing.');
      const events = db.prepare(`SELECT cursor,reference,at,source,status,kind,subject${grokbot?',grokbot':''}
        FROM events WHERE cursor>? ORDER BY cursor LIMIT ?`)
        .all(after,limit + 1);
      const more = events.length > limit;
      if (more) events.pop();
      return {feed, ...(grokbot ? {view:grokbotView} : {}),
        // Key outbound subject references so predictable private IDs cannot
        // be checked against unkeyed subject hashes by the receiver.
        events:grokbot ? events.map(row=>projection.render({
          ...row,subject:row.subject ? createHmac('sha256',subjectKey).update(row.subject).digest('hex') : null,
        })) : events,
        nextCursor: events.at(-1)?.cursor ?? after,
        nextAnchor: events.at(-1)?.reference ?? (after ? db.prepare('SELECT reference FROM events WHERE cursor=?').get(after)?.reference : null), more};
    }
    if (path === '/api/summary' && method === 'GET') {
      return {feed, through: db.prepare('SELECT coalesce(max(cursor),0) n FROM events').get().n,
        counts: db.prepare('SELECT source,status,count(*) AS count FROM events GROUP BY source,status ORDER BY source,status').all(),
        needsAttention: db.prepare(`WITH latest AS (
            SELECT source,status,row_number() OVER (PARTITION BY subject ORDER BY cursor DESC) AS rank
            FROM events WHERE subject IS NOT NULL)
          SELECT source,status,count(*) AS count FROM latest
          WHERE rank=1 AND status IN ('needs_reconciliation','uncertain','waiting_input','blocked','needs-input')
          GROUP BY source,status ORDER BY source,status`).all()};
    }
  }
  return {emit,route,close:()=>db.close()};
}
