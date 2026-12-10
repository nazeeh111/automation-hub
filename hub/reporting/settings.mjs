import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reject } from '../ledger.mjs';
import { readReport } from './client.mjs';
import { outbound, runGrokbot } from './grokbot.mjs';
import { acquireReportingLease, configurationFile, readManagedReporting } from './ownership.mjs';

const unavailable = 'Review the private reporting settings on the Hub host.';
const heldMessage = 'Delivery is held. Reconcile the receiver and feed before resuming.';
const useReceiverToken = 'Use a separate token issued by the receiver.';
const quoted = value => "'" + value.replaceAll("'", "'\\''") + "'";

export async function managedReporting(directory, isReservedToken) {
  let config, settingsError, running, controller, timer;
  let changing = false;
  let acknowledgedThrough = null;
  let deliveryError = '';
  try { config = await readManagedReporting(directory); }
  catch { settingsError = unavailable; }

  function save(next) {
    const temporary = join(directory, '.reporting-' + randomUUID());
    try {
      writeFileSync(temporary, JSON.stringify(next), { flag:'wx', mode:0o600 });
      renameSync(temporary, join(directory, configurationFile));
    } finally { rmSync(temporary, {force:true}); }
    config = next;
  }

  function status() {
    return {
      url:config?.url ?? null,
      revision:config?.revision ?? null,
      enabled:config?.enabled ?? false,
      held:config?.held ?? false,
      acknowledgedThrough,
      deliveryError:settingsError ?? (config?.held ? heldMessage : deliveryError),
      pullCommand:'HUB_DATA_DIR=' + quoted(directory) + ' node hub/report.mjs summary',
    };
  }

  function tick() {
    if (!config?.enabled || config.held || running) return;
    const selected = config;
    controller = new AbortController();
    const {signal} = controller;
    running = Promise.resolve().then(async()=>{
      if (await isReservedToken(selected.token)) throw new Error(useReceiverToken);
      signal.throwIfAborted();
      await runGrokbot({
        env:{
          HUB_DATA_DIR:directory,
          GROKBOT_STATE_DIR:join(directory, 'reporting-state-' + selected.stateId),
          GROKBOT_OUTBOUND_URL:selected.url,
          GROKBOT_OUTBOUND_TOKEN:selected.token,
        },
        managed:true, start:selected.start, signal,
        onCheckpoint:cursor=>{ acknowledgedThrough = cursor; },
      });
    }).then(()=>{ deliveryError = ''; }).catch(error=>{
      if (signal.aborted) return;
      if (error.retryable) {
        deliveryError = 'Delivery will retry with the same receipt keys.';
      } else if (config === selected) {
        // Never return raw errors because some originate in private files.
        try { save({...selected, held:true, revision:randomUUID()}); }
        catch { config = {...selected, held:true}; settingsError = unavailable; }
      }
    }).finally(()=>{ running = null; controller = null; });
  }

  async function route({role, method, path, body}) {
    if (path !== '/api/reporting') return;
    if (role !== 'ui') reject(403,'Reporting settings require an operator session.');
    if (method === 'GET') return status();
    if (method !== 'POST') return;
    if (settingsError) reject(409, settingsError);
    if (changing || body.revision !== (config?.revision ?? null)) reject(409,'Reporting settings changed. Refresh and review the receiver.');
    changing = true;
    let release;
    try {
      if (body.action === 'disable' && config?.enabled) {
        save({...config,enabled:false,held:false,revision:randomUUID()});
        controller?.abort();
        await running;
        deliveryError = '';
        return status();
      }
      if (body.action === 'save' && !config?.enabled) {
        if (typeof body.url !== 'string' || body.url.length > 1500) reject(400,'Enter a valid receiver URL.');
        let destination;
        try {
          destination = outbound({GROKBOT_OUTBOUND_URL:body.url,
            GROKBOT_OUTBOUND_TOKEN:body.token || (body.url === config?.url ? config.token : undefined)});
        } catch { reject(400,'Enter the exact HTTPS receiver URL (or HTTP on 127.0.0.1) and its private receiver token.'); }
        if (await isReservedToken(destination.token)) reject(400,useReceiverToken);
        const sameReceiver = destination.url === config?.url && destination.token === config?.token;
        save({
          ...destination, enabled:false, revision:randomUUID(),
          stateId:sameReceiver ? config.stateId : randomUUID(),
          ...(sameReceiver && config.start ? {start:config.start} : {}),
        });
        if (!sameReceiver) acknowledgedThrough = null;
        return status();
      }
      if (body.action !== 'enable' || !config || (config.enabled && !config.held) ||
          body.url !== config.url || body.approved !== true) reject(409,'Review and explicitly approve the saved receiver.');
      if (await isReservedToken(config.token)) reject(400,useReceiverToken);
      release = acquireReportingLease(directory);
      if (!release) reject(409,'Stop the separate reporting bridge on this host before enabling delivery here.');
      let start = config.start;
      if (!start) {
        try {
          const summary = await readReport(directory,'/api/summary');
          const query = new URLSearchParams({view:'grokbot',after:summary.through,feed:summary.feed,limit:1});
          const tail = await readReport(directory,'/api/events?' + query);
          // Select a recent boundary validated by the same feed. A record arriving
          // during approval can be included in the starting boundary.
          start = {feed:tail.feed,cursor:tail.nextCursor,anchor:tail.nextAnchor};
        } catch { reject(503,'The redacted reporting feed is unavailable. Review the feed before enabling delivery.'); }
      }
      save({...config,start,enabled:true,held:false,revision:randomUUID()});
      deliveryError = '';
    } finally {
      release?.();
      changing = false;
    }
    tick();
    return status();
  }

  return {
    route,
    start() {
      tick();
      timer = setInterval(tick, 5000);
      timer.unref();
    },
    async close() {
      clearInterval(timer);
      controller?.abort();
      await running;
    },
  };
}
