import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';

export function reject(status, message) {
  throw Object.assign(new Error(message), {status});
}

// Reporters receive a closed vocabulary. Plugin messages, labels, URLs, raw
// keys, calendar titles, job inputs and provider error strings never cross it.
const states = new Set(['pending','queued','created','changed','deleted','active','inactive',
  'available','offline','started','running','waiting','blocked','needs-input','succeeded',
  'success','failed','error','partial','completed','cancelled','canceled','verified','uncertain',
  'resolved','updated','published','tested','draft','conflict','restored','paused','retrying',
  'waiting_input','needs_reconciliation','retryable','finished','new','requested','drafted',
  'test_failed','rolled_back','recovery_required','accepted']);
const kinds = new Set(['workflow','execution','control','connection','workers.changed','reminder-due','author.changed']);
const sources = new Set(['system','workers','n8n','author','calendar','passwords']);
const digest = text => createHash('sha256').update(text).digest('hex');

function pageNumber(raw, fallback, max) {
  if (raw == null) return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > max)
    reject(400,'Invalid event cursor or limit.');
  return Number(raw);
}

function shortcutLink(value) {
  let url;
  try { url = new URL(value); } catch { reject(400,'Paste the item link from your Bitwarden web vault.'); }
  const region = ['vault.bitwarden.com','vault.bitwarden.eu'].includes(url.hostname);
  const match = /^#\/vault\?itemId=([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(url.hash);
  if (!region || url.protocol !== 'https:' || url.username || url.password || url.port ||
      url.pathname !== '/' || url.search || !match)
    reject(400,'Use a US or EU Bitwarden vault item link with an itemId. Send links cannot be saved here.');
  return `${url.origin}/#/vault?itemId=${match[1].toLowerCase()}`;
}

export function openLedger(directory) {
  const db = new DatabaseSync(join(directory,'hub.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS events (
      cursor INTEGER PRIMARY KEY, reference TEXT UNIQUE NOT NULL, at TEXT NOT NULL,
      source TEXT NOT NULL, status TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'change',
      subject TEXT);
    CREATE TABLE IF NOT EXISTS shortcuts (
      id INTEGER PRIMARY KEY, label TEXT NOT NULL, url TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  db.prepare("INSERT OR IGNORE INTO metadata VALUES ('feed', ?)").run(randomUUID());
  const feed = db.prepare("SELECT value FROM metadata WHERE name='feed'").get().value;
  const columns = db.prepare('PRAGMA table_info(events)').all().map(row=>row.name);
  if (!columns.includes('kind')) db.exec("ALTER TABLE events ADD COLUMN kind TEXT NOT NULL DEFAULT 'change'");
  if (!columns.includes('subject')) db.exec('ALTER TABLE events ADD COLUMN subject TEXT');
  function emit(source, event) {
    if (!sources.has(source) || typeof event?.key !== 'string' || !event.key.length)
      throw new Error('An event must have a stable source and key.');
    const status = states.has(event.status) ? event.status : 'updated';
    const reference = digest(JSON.stringify([source,event.key]));
    const identity = [event.instanceId,event.workflowId,event.executionId,event.runId,event.itemId,event.requestId];
    const subject = identity.some(Boolean) ? digest(JSON.stringify([source,...identity])) : null;
    db.prepare('INSERT OR IGNORE INTO events(reference,at,source,status,kind,subject) VALUES(?,?,?,?,?,?)')
      .run(reference,new Date().toISOString(),source,status,kinds.has(event.type)?event.type:'change',subject);
  }
  function route({path,method,query,body}) {
    if (path === '/api/events' && method === 'GET') {
      const after = pageNumber(query.get('after'),0,Number.MAX_SAFE_INTEGER);
      const limit = pageNumber(query.get('limit'),100,500);
      if (!limit) reject(400,'Limit must be positive.');
      if (query.has('feed') && query.get('feed')!==feed)
        reject(409,'This cursor belongs to a different feed.');
      if (after > db.prepare('SELECT coalesce(max(cursor),0) n FROM events').get().n)
        reject(409,'The saved cursor is ahead of this feed. Reconcile the restored workspace before continuing.');
      const events = db.prepare('SELECT * FROM events WHERE cursor>? ORDER BY cursor LIMIT ?')
        .all(after,limit + 1);
      const more = events.length > limit;
      if (more) events.pop();
      return {feed, events, nextCursor: events.at(-1)?.cursor ?? after, more};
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
    if (path === '/api/passwords' && method === 'GET')
      return {shortcuts:db.prepare('SELECT * FROM shortcuts ORDER BY label COLLATE NOCASE,id').all(),
        region:db.prepare("SELECT value FROM metadata WHERE name='vault-region'").get()?.value ?? 'com'};
    if (path === '/api/passwords/server' && method === 'PUT') {
      if (!['com','eu'].includes(body?.region)) reject(400,'Choose a supported Bitwarden server.');
      db.prepare("INSERT OR REPLACE INTO metadata VALUES('vault-region', ?)").run(body.region);
      return {region:body.region};
    }
    if (path === '/api/passwords' && method === 'POST') {
      const label = body?.label?.trim?.();
      if (typeof label !== 'string' || !label || label.length > 100) reject(400,'Enter a label of 1–100 characters.');
      const url = shortcutLink(body.url);
      const existing = db.prepare('SELECT id FROM shortcuts WHERE url=?').get(url);
      if (existing) reject(409,'That item already has a shortcut.');
      return db.prepare('INSERT INTO shortcuts(label,url) VALUES(?,?) RETURNING id,label,url').get(label,url);
    }
    if (/^\/api\/passwords\/\d+$/.test(path) && method === 'DELETE') {
      if (!db.prepare('DELETE FROM shortcuts WHERE id=?').run(Number(path.split('/').pop())).changes)
        reject(404,'Shortcut was already removed.');
      return {removed:true};
    }
  }
  return {emit,route,close:()=>db.close()};
}
