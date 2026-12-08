import { request } from 'node:https';
import { lookup } from 'node:dns';
import { BlockList } from 'node:net';
export function workerFailure(code, message, retryable = false) {
  return Object.assign(new Error(message), { code, retryable });
}

const blocked = new BlockList();
for (const cidr of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) blocked.addSubnet(...cidr);

export function scopedResponse(url, { signal, body, headers = {}, types, limit = 64 * 1024 }) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = request(url, {
      signal, method: body ? 'POST' : 'GET', headers, agent: false,
      family: 4,
      lookup(host, _options, callback) {
        lookup(host, { family: 4, all: true }, (error, addresses) => {
          if (error) return callback(error);
          if (!addresses.length || addresses.some(({ address }) => blocked.check(address))) {
            return callback(workerFailure('NETWORK_SCOPE_DENIED', 'The hostname did not resolve to an allowed public address.'));
          }
          callback(null, addresses[0].address, 4);
        });
      },
    }, response => {
      const contentType = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
      if (response.statusCode < 200 || response.statusCode >= 300) {
        req.destroy(workerFailure('NETWORK_RESPONSE', 'The approved endpoint did not return a successful response.',
          [429, 500, 502, 503, 504].includes(response.statusCode)));
        return;
      }
      if (!types.includes(contentType) || (response.headers['content-encoding'] ?? 'identity') !== 'identity') {
        req.destroy(workerFailure('NETWORK_CONTENT_TYPE', 'The approved endpoint returned an unsupported media type.'));
        return;
      }
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > limit) req.destroy(workerFailure('NETWORK_RESPONSE_LIMIT', 'The endpoint response exceeded its byte limit.'));
        else chunks.push(chunk);
      });
      response.once('error', reject);
      response.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.once('error', exception => reject(exception.code?.startsWith('NETWORK_') ? exception
      : workerFailure('NETWORK_UNAVAILABLE', 'The approved HTTPS endpoint was unavailable.', true)));
    req.end(body);
  });
}
