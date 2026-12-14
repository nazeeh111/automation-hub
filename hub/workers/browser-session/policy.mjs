import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { extname } from 'node:path';

const pathPattern = /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+$/;
const elementPattern = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const filenamePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const browserAnswer = 'RESUME LOCAL BROWSER';
export const fileLimit = 1024 * 1024;
export const contentType = filename => ({
  '.txt': 'text/plain', '.json': 'application/json', '.pdf': 'application/pdf',
})[extname(filename)];

function fields(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !required.every(key => Object.hasOwn(value, key))
      || !Object.keys(value).every(key => required.includes(key) || optional.includes(key))) {
    throw new Error('Invalid browser session configuration');
  }
}

function receiptMapping(value) {
  fields(value, ['id', 'sha256'], ['account']);
  for (const path of Object.values(value)) {
    if (!Array.isArray(path) || path.length < 1 || path.length > 8 || !path.every(segment =>
      typeof segment === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(segment) &&
      !['__proto__', 'constructor', 'prototype'].includes(segment))) {
      throw new Error('Invalid browser response receipt mapping');
    }
  }
}

export function browserSessionPolicy(value, hosts) {
  fields(value, ['origin', 'account', 'login', 'ready', 'accountElement', 'operation'],
    ['mfa', 'loopback', 'scriptRoutes', 'approval']);
  const { origin, account, login, mfa, ready, accountElement, operation, loopback = false,
    scriptRoutes = [], approval = 'per-item' } = value;
  const url = new URL(origin);
  if (url.origin !== origin || typeof loopback !== 'boolean' || !['per-item', 'standing'].includes(approval)
      || (loopback ? url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
        : url.protocol !== 'https:' || !!url.port || isIP(url.hostname) || !hosts.includes(url.hostname))
      || typeof account !== 'string' || !/^[A-Za-z0-9@_.+-]{1,100}$/.test(account)
      || typeof accountElement !== 'string' || !elementPattern.test(accountElement)) throw new Error('Invalid browser origin or account');
  const route = value => typeof value === 'string' && value.length <= 200 && pathPattern.test(value)
    && !value.split('/').some(segment => segment === '.' || segment === '..');
  if (!Array.isArray(scriptRoutes) || scriptRoutes.length > 12 || !scriptRoutes.every(route)) {
    throw new Error('Invalid browser script routes');
  }
  const { type, filename } = operation ?? {};
  if (typeof filename !== 'string' || !filenamePattern.test(filename) || !contentType(filename)) {
    throw new Error('Invalid browser file');
  }
  const paths = [login, ...(mfa === undefined ? [] : [mfa]), ready, ...scriptRoutes];
  if (type === 'upload') {
    const direct = Object.hasOwn(operation, 'responseReceipt');
    const receiptFields = direct ? ['responseReceipt'] : ['receipt', 'keyElement'];
    fields(operation, ['type', 'filename', 'sha256', 'page', 'post', 'fileElement', 'submitElement', ...receiptFields],
      ['hiddenElements']);
    paths.push(operation.page, operation.post);
    if (direct) receiptMapping(operation.responseReceipt);
    else paths.push(operation.receipt);
    if (typeof operation.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(operation.sha256)
        || ![operation.fileElement, operation.submitElement, ...(!direct ? [operation.keyElement] : [])]
          .every(id => typeof id === 'string' && elementPattern.test(id))) throw new Error('Invalid upload scope');
    if (operation.hiddenElements !== undefined && (!Array.isArray(operation.hiddenElements)
        || operation.hiddenElements.length > 6 || !operation.hiddenElements.every(id => typeof id === 'string' && elementPattern.test(id))
        || new Set(operation.hiddenElements).size !== operation.hiddenElements.length)) throw new Error('Invalid upload scope');
  } else if (type === 'download') {
    fields(operation, ['type', 'filename', 'path'], ['sha256']);
    if ((approval === 'standing' || operation.sha256 !== undefined)
        && (typeof operation.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(operation.sha256))) {
      throw new Error('Invalid download digest');
    }
    paths.push(operation.path);
  } else {
    throw new Error('Invalid browser file operation');
  }
  if (!paths.every(route) || new Set(paths).size !== paths.length) throw new Error('Invalid browser routes');
  return { origin, account, login, mfa, ready, accountElement, operation, loopback, scriptRoutes, approval };
}

export const profileId = ({ origin, account }) => sha256(JSON.stringify([origin, account]));
