import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import { lookupPublic, workerFailure } from '../network.mjs';

// Chromium sends HTTPS credentials directly to the approved TLS origin. The
// proxy only permits that one CONNECT and never inspects decrypted traffic.
export async function browserProxy({ origin, loopback }) {
  const { hostname, port } = new URL(origin);
  const sockets = new Set();
  let received = 0;
  const server = createServer((_request, response) => response.writeHead(403).end());
  const retain = socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };
  server.on('connection', retain);
  server.on('connect', (request, socket, head) => {
    if (loopback || request.url !== `${hostname}:443` || sockets.size >= 20) return socket.destroy();
    const upstream = connect({ host: hostname, port: 443, family: 4, lookup: lookupPublic });
    retain(upstream);
    upstream.on('data', chunk => {
      received += chunk.length;
      if (received > 16 * 1024 * 1024) upstream.destroy();
    });
    upstream.setTimeout(15_000, () => upstream.destroy());
    upstream.once('close', () => socket.destroy());
    socket.once('close', () => upstream.destroy());
    upstream.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    proxy: {
      server: `http://127.0.0.1:${server.address().port}`,
      bypass: loopback ? `<-loopback>,127.0.0.1:${port}` : '<-loopback>',
    },
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

async function authenticatedRequest(context, options, path, { signal, headers, body, acceptable, limit, beforeWrite }) {
  const url = new URL(path, options.origin);
  if (url.origin !== options.origin) throw new Error('Invalid authenticated request origin');
  const cookies = await context.cookies(url.href);
  const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  if (cookie.length > 8192) throw new Error('Browser cookie header exceeds its limit');
  const failure = () => workerFailure('BROWSER_SESSION_RESPONSE', 'The approved site did not return the expected bounded response.', true);
  signal.throwIfAborted();
  beforeWrite?.();
  return new Promise((resolve, reject) => {
    const request = (options.loopback ? httpRequest : httpsRequest)(url, {
      method: body ? 'POST' : 'GET', signal, agent: false, family: 4, ...(options.loopback ? {} : { lookup: lookupPublic }),
      headers: { cookie, 'accept-encoding': 'identity', ...headers },
    }, response => {
      if (!acceptable(response) || Number(response.headers['content-length']) > limit
          || (response.headers['content-encoding'] ?? 'identity') !== 'identity') {
        request.destroy(failure());
        return;
      }
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > limit) request.destroy(failure());
        else chunks.push(chunk);
      });
      response.once('error', () => reject(failure()));
      response.once('aborted', () => reject(failure()));
      response.once('end', () => resolve(Buffer.concat(chunks)));
    });
    request.once('error', () => reject(failure()));
    request.end(body);
  });
}

export function getAuthenticated(context, options, path, { signal, mediaType, limit }) {
  return authenticatedRequest(context, options, path, {
    signal, limit, headers: { accept: mediaType },
    acceptable: response => response.statusCode === 200
      && response.headers['content-type']?.split(';')[0].trim().toLowerCase() === mediaType,
  });
}

export function sendUpload(context, options, form, file, key, { signal, beginEffect }) {
  const boundary = `hub-${randomUUID()}`;
  const parts = [];
  const part = (headers, value) => parts.push(Buffer.from(`--${boundary}\r\n${headers}\r\n\r\n`),
    Buffer.from(value), Buffer.from('\r\n'));
  const fields = form.key ? [...form.hidden, { name: form.key, value: key }] : form.hidden;
  for (const field of fields) {
    part(`Content-Disposition: form-data; name="${field.name}"`, field.value);
  }
  part(`Content-Disposition: form-data; name="${form.file}"; filename="${file.name}"\r\nContent-Type: ${file.mimeType}`, file.buffer);
  const body = Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)]);
  const direct = Boolean(options.operation.responseReceipt);
  return authenticatedRequest(context, options, options.operation.post, {
    signal, body, beforeWrite: beginEffect, limit: direct ? 4096 : 64 * 1024,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': body.length,
      origin: options.origin, referer: options.origin + options.operation.page,
      ...(direct && { accept: 'application/json' }) },
    acceptable: response => direct ? response.statusCode === 201
      && response.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json'
      : [200, 201, 202, 204, 303].includes(response.statusCode),
  });
}
