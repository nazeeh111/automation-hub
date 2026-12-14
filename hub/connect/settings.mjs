import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { problem } from './engine.mjs';

const limit = 64 * 1024; // Same format and limit as the macOS startup loader.
const unsafeFile = () => problem(409, 'connect_private_settings', 'The Hub settings file must be private before you can connect. See Advanced setup.');
export const stale = () => problem(409, 'connect_stale', 'Setup changed while this form was open. Check the connection again before saving.');

export function readSettings(directory) {
  const path = join(directory, 'service.env');
  let descriptor;
  try {
    const owner = lstatSync(directory);
    if (!owner.isDirectory() || owner.uid !== process.getuid() || (owner.mode & 0o077)) throw unsafeFile();
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(descriptor, { bigint: true });
    if (!file.isFile() || file.uid !== BigInt(process.getuid()) || (file.mode & 0o7777n) !== 0o600n ||
        file.nlink !== 1n || file.size > BigInt(limit)) throw unsafeFile();
    const text = readFileSync(descriptor, 'utf8');
    if (Buffer.byteLength(text) !== Number(file.size)) throw unsafeFile();
    return { path, text, values: parseEnv(text), stamp: `${file.dev}:${file.ino}:${file.ctimeNs}:${file.mtimeNs}` };
  } catch (error) {
    if (error.code === 'ENOENT' && lstatSync(directory).isDirectory()) {
      return { path, text: '', values: {}, stamp: 'absent' };
    }
    throw unsafeFile();
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function connectionState({ values }, env, engine) {
  if (env.HUB_N8N_API_KEY) return 'configured';
  if (values.HUB_N8N_API_KEY) return 'restart_required';
  if (!engine) return 'unavailable';
  // A URL-only template can be completed in place on the same target.
  for (const source of [values, env]) {
    const url = source.HUB_N8N_URL;
    if (url && url !== engine.origin && url !== `${engine.origin}/`) return 'configured';
  }
  return 'ready';
}

export function publicationState({ values }, env, engine) {
  if (env.HUB_AUTHOR_N8N_API_KEY) return 'configured';
  if (values.HUB_AUTHOR_N8N_API_KEY) return 'restart_required';
  if (!engine?.scheduleVersion) return 'unavailable';
  for (const source of [values, env]) {
    const url = source.HUB_AUTHOR_N8N_URL;
    if (url && url !== engine.origin && url !== engine.origin + '/') return 'configured';
    if (source.HUB_AUTHOR_N8N_CONTAINER && source.HUB_AUTHOR_N8N_CONTAINER !== 'automation-hub-engine-local-n8n-1') return 'configured';
  }
  return 'ready';
}

const mcpSetting = 'HUB_N8N_MCP_TOKEN';

export function mcpConnectionState({ values }, env, engine) {
  if (!env.HUB_N8N_API_KEY && !values.HUB_N8N_API_KEY) return 'observer_required';
  if (!engine?.scheduleVersion) return 'unavailable';
  const observerUrl = env.HUB_N8N_API_KEY ? env.HUB_N8N_URL : (env.HUB_N8N_URL || values.HUB_N8N_URL);
  if (observerUrl?.replace(/\/$/, '') !== engine.origin ||
      (values.HUB_N8N_URL && values.HUB_N8N_URL.replace(/\/$/, '') !== engine.origin)) {
    return 'observer_mismatch';
  }
  if (values[mcpSetting] && values[mcpSetting] !== env[mcpSetting]) return 'restart_required';
  if (env[mcpSetting]) return values[mcpSetting] ? 'configured' : 'external';
  return 'ready';
}

export function saveMcpConnection(directory, previous, env, engine, key, state) {
  appendSettings(directory, previous, env, engine, { [mcpSetting]: key }, mcpConnectionState,
    state === 'configured' ? mcpSetting : null);
}

export function saveSettings(directory, previous, env, engine, readKey) {
  const { values } = previous;
  const scheduleSetting = 'HUB_N8N_SCHEDULE_VERSION';
  const setSchedule = engine.scheduleVersion && !Object.hasOwn(env, scheduleSetting) && !Object.hasOwn(values, scheduleSetting);
  const next = {
    HUB_N8N_URL: engine.origin,
    HUB_N8N_TIMEZONE: engine.timezone,
    HUB_N8N_API_KEY: readKey,
    ...(setSchedule && { [scheduleSetting]: engine.scheduleVersion }),
  };
  appendSettings(directory, previous, env, engine, next, connectionState);
}

export function savePublication(directory, previous, env, engine, key) {
  appendSettings(directory, previous, env, engine, {
    HUB_AUTHOR_N8N_URL: engine.origin,
    HUB_AUTHOR_N8N_CONTAINER: 'automation-hub-engine-local-n8n-1',
    HUB_AUTHOR_N8N_API_KEY: key,
  }, publicationState);
}

function appendSettings(directory, previous, env, engine, next, stateOf, replace = null) {
  const { path, text, values, stamp } = previous;
  const entries = Object.entries(next).filter(([name]) => name === replace || (!env[name] && !values[name]));
  let updated = text;
  if (replace) {
    const lines = text.split('\n');
    const target = lines.indexOf(`${replace}=${values[replace]}`);
    if (target === -1) throw unsafeFile();
    lines.splice(target, 1);
    updated = lines.join('\n');
  }
  const separator = updated && !updated.endsWith('\n') ? '\n' : '';
  const content = `${updated}${separator}${entries.map(([name, value]) => `${name}=${value}\n`).join('')}`;
  if (Buffer.byteLength(content) > limit) throw unsafeFile();
  const parsed = parseEnv(content);
  // Appending must not change the meaning of existing settings, including
  // quoted multiline values and private settings the wizard does not own.
  if (entries.some(([name, value]) => parsed[name] !== value) ||
      Object.entries(values).some(([name, value]) => value !== parsed[name] && !entries.some(([added]) => name === added))) {
    throw unsafeFile();
  }

  const temporary = join(directory, `.service.env-connect-${randomBytes(16).toString('hex')}`);
  let created = false;
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    created = true;
    try {
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const current = readSettings(directory);
    if (current.stamp !== stamp || current.text !== text || stateOf(current, env, engine) !== (replace ? 'configured' : 'ready')) throw stale();
    if (stamp === 'absent') {
      // Unlike rename, link cannot replace an operator's newly created file.
      linkSync(temporary, path);
    } else {
      renameSync(temporary, path);
      created = false;
    }
  } catch (error) {
    if (error.code === 'EEXIST') throw stale();
    if (error.status) throw error;
    throw problem(500, 'connect_save_failed', 'The Hub could not save the connection. Check that its private data directory is writable.');
  } finally {
    if (created) unlinkSync(temporary);
  }
}
