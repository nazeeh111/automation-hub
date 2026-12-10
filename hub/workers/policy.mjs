import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { browserSessionPolicy } from './browser-session/policy.mjs';
import { codexBudget, fitsCodexInput, utcDay } from './codex-budget.mjs';
import { defaultStartsPerMinute } from './start-rate.mjs';
import { transferPolicy } from '../transfers/worker.mjs';

export const validText = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 500;
export const keys = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => allowed.includes(key));
export const digest = value => createHash('sha256').update(value).digest('hex');
const idPattern = /^[a-z][a-z0-9_.-]{0,59}$/;

function readOwnerFile(file, size, privateOnly = false) {
  if (typeof file !== 'string' || !isAbsolute(file) || realpathSync(file) !== file) throw new Error('Invalid path');
  const handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(handle);
    if (!info.isFile() || info.nlink !== 1 || info.size > size
        || (typeof process.getuid === 'function' && info.uid !== process.getuid())
        || (info.mode & (privateOnly ? 0o077 : 0o022))) throw new Error('Invalid file permissions');
    const data = Buffer.alloc(size + 1);
    let bytes = 0;
    while (bytes < data.length) {
      const count = readSync(handle, data, bytes, data.length - bytes, null);
      if (count === 0) break;
      bytes += count;
    }
    if (bytes > size) throw new Error('File grew beyond its limit');
    return data.subarray(0, bytes).toString('utf8');
  } finally {
    closeSync(handle);
  }
}

export const readPrivateWorkerFile = (file, size) => readOwnerFile(file, size, true);

export function configuredEndpoint(value, hosts) {
  if (typeof value !== 'string' || value.length > 1000) throw new Error('Invalid HTTPS endpoint');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.search
      || isIP(url.hostname) || !hosts.includes(url.hostname)) throw new Error('Invalid HTTPS endpoint');
  return url.href;
}

export function modelKey(path) {
  const key = readOwnerFile(path, 1024, true).trim();
  if (!/^[A-Za-z0-9_-]{20,512}$/.test(key)) throw new Error('Invalid model key');
  return key;
}

export function scriptSource(path) {
  if (typeof path !== 'string' || !path.endsWith('.mjs')) throw new Error('Use an absolute .mjs script');
  return readOwnerFile(path, 128 * 1024);
}

function executable(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Use an absolute Codex executable');
  const info = lstatSync(realpathSync(path));
  if (!info.isFile() || !(info.mode & 0o111) || (info.mode & 0o022)) throw new Error('Invalid executable');
}

export function readPolicy(directory, { remote = false } = {}) {
  // Only process configuration enables fixtures; a request or policy cannot enable them.
  if (process.env.HUB_WORKER_FIXTURES === '1') return { fixtures: true };
  const path = join(directory, 'workers-policy.json');
  if (!lstatSync(path, { throwIfNoEntry: false })) return { setup: 'missing_policy', workers: {} };
  try {
    const policy = JSON.parse(readOwnerFile(path, 64 * 1024, true));
    if (!keys(policy, ['version', 'hosts', 'workers', 'codex']) || policy.version !== 1
        || !Array.isArray(policy.hosts) || policy.hosts.length > 30
        || !policy.hosts.every(host => typeof host === 'string' && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host))
        || !Array.isArray(policy.workers) || policy.workers.length > 50) throw new Error('Invalid manifest');
    if (policy.codex !== undefined && (!keys(policy.codex, [
      'executable', 'keyFile', 'dailyCalls', 'perItemMicroUsd', 'dailyMicroUsd', 'pricing',
    ])
        || !Number.isInteger(policy.codex.dailyCalls) || policy.codex.dailyCalls < 1
        || policy.codex.dailyCalls > 50 || typeof policy.codex.keyFile !== 'string'
        || !isAbsolute(policy.codex.keyFile))) throw new Error('Invalid Codex limits');
    const workers = Object.create(null);
    for (const definition of policy.workers) {
      const { id, kind, description, placement,
        maxStartsPerMinute = kind === 'resumable-transfer' ? 2 : defaultStartsPerMinute } = definition;
      const common = ['id', 'kind', 'description', 'placement', 'maxStartsPerMinute'];
      if (!idPattern.test(id) || typeof id !== 'string' || workers[id] || !validText(description)
          || !Number.isInteger(maxStartsPerMinute) || maxStartsPerMinute < 1 || maxStartsPerMinute > defaultStartsPerMinute
          || (placement !== undefined && !['local-only', 'remote'].includes(placement))) {
        throw new Error('Invalid worker definition');
      }
      let options;
      let valid = input => keys(input, []) && Object.keys(input).length === 0;
      let setup = 'ready';
      const held = remote && placement !== 'remote';
      switch (kind) {
        case 'script':
          if (!keys(definition, [...common, 'script']) || typeof definition.script !== 'string'
              || !isAbsolute(definition.script) || !definition.script.endsWith('.mjs')) throw new Error('Invalid script worker');
          options = { script: definition.script, scriptHash: held ? null : digest(scriptSource(definition.script)) };
          valid = input => keys(input, ['text']) && validText(input.text);
          break;
        case 'api':
        case 'browser':
          if (!keys(definition, [...common, 'url'])) throw new Error('Invalid public read worker');
          options = { url: configuredEndpoint(definition.url, policy.hosts) };
          break;
        case 'browser-session':
          if (placement === 'remote' || !keys(definition, [...common, 'session'])) {
            throw new Error('Browser sessions require the local operator');
          }
          options = browserSessionPolicy(definition.session, policy.hosts);
          break;
        case 'resumable-transfer':
          if (placement === 'remote' || maxStartsPerMinute > 4 || !keys(definition, common)) {
            throw new Error('Transfers require local installation and a bounded start rate');
          }
          try {
            if (!remote) options = transferPolicy(directory, id, policy.hosts, {
              readPrivate: readPrivateWorkerFile, endpoint: configuredEndpoint,
            });
          } catch {
            setup = 'transfer_setup_required';
          }
          valid = (input, runId, itemId) => Boolean(options) && keys(input, []) && Object.keys(input).length === 0
            && options.runId === runId && options.itemId === itemId;
          break;
        case 'codex':
          if (!policy.codex || !keys(definition, [...common, 'model', 'instruction', 'maxOutputTokens'])
              || typeof definition.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(definition.model)
              || !validText(definition.instruction) || !Number.isInteger(definition.maxOutputTokens)
              || definition.maxOutputTokens < 16 || definition.maxOutputTokens > 500) {
            throw new Error('Invalid live Codex worker');
          }
          options = {
            executable: policy.codex.executable,
            keyFile: policy.codex.keyFile,
            dailyCalls: policy.codex.dailyCalls,
            model: definition.model,
            instruction: definition.instruction,
            maxOutputTokens: definition.maxOutputTokens,
            budget: codexBudget(policy.codex, definition.model, definition.maxOutputTokens),
          };
          valid = input => keys(input, ['text']) && validText(input.text) && fitsCodexInput(options.instruction, input.text);
          if (held || process.env.HUB_WORKER_ALLOW_LIVE_CODEX !== '1') setup = 'live_model_disabled';
          else if (!options.budget || options.budget.validThroughUtc < utcDay()) setup = 'codex_budget_setup_required';
          else {
            try {
              executable(options.executable);
              modelKey(options.keyFile);
            } catch {
              setup = 'codex_setup_required';
            }
          }
          break;
        default: throw new Error('Unknown worker kind');
      }
      // A rate change applies to existing work; execution and placement changes still require a new run.
      const identity = placement === undefined ? [kind, options] : [kind, options, placement];
      workers[id] = {
        kind, description, valid, options, setup, maxStartsPerMinute, placement: placement ?? 'local-only',
        version: digest(JSON.stringify(identity)),
      };
    }
    return { setup: 'ready', workers };
  } catch {
    return { setup: 'invalid_policy', workers: {} };
  }
}
