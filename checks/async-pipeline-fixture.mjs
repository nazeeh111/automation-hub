import { createCipheriv, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

export const fixturePort = 8787;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function makeArtifact() {
  // A valid 24-bit BMP: deterministic high-entropy pixels exercise both transfer sizes.
  const side = 1600;
  const pixelBytes = side * side * 3;
  const header = Buffer.alloc(54);
  header.write('BM');
  header.writeUInt32LE(header.length + pixelBytes, 2);
  header.writeUInt32LE(header.length, 10);
  header.writeUInt32LE(40, 14);
  header.writeUInt32LE(side, 18);
  header.writeUInt32LE(side, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  header.writeUInt32LE(pixelBytes, 34);
  const pixels = createCipheriv('aes-256-ctr', Buffer.alloc(32), Buffer.alloc(16)).update(Buffer.alloc(pixelBytes));
  return Buffer.concat([header, pixels]);
}

async function body(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('Fixture request exceeded its size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function serve(credentialsFile) {
  const [writer, reader] = JSON.parse(await readFile(credentialsFile, 'utf8'));
  const source = makeArtifact();
  const jobs = new Map();
  const objects = new Map();
  const scenarios = ['success', 'receipt-mismatch', 'provider-failure', 'poll-limit', 'destination-denied'];
  const receiptFor = (jobId, archive) => ({
    status: 'stored', jobId, destination: 'approved', bytes: archive.length, sha256: sha256(archive),
  });

  const server = createServer(async (request, response) => {
    const json = (status, data) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    const { method, url, headers } = request;
    try {
      if (method === 'GET' && url === '/healthz') return json(200, { fixture: true });
      if (method === 'POST' && url === '/jobs') {
        const { scenario } = JSON.parse(await body(request, 1024));
        if (!scenarios.includes(scenario)) return json(400, { error: 'Unknown scenario' });
        const jobId = `fixture-${scenario}`;
        if (jobs.has(jobId)) {
          jobs.get(jobId).events.push('duplicate-submission');
          return json(409, { error: 'Duplicate job submission' });
        }
        jobs.set(jobId, { scenario, polls: [], events: ['accepted'], acceptedAt: performance.now() });
        return json(202, { jobId });
      }
      const route = /^(\/jobs\/|\/destinations\/approved\/objects\/|\/evidence\/)([\w-]+)(\/artifact)?$/.exec(url);
      const [, prefix, jobId, artifact] = route ?? [];
      const job = jobs.get(jobId);
      if (!job) return json(404, { error: 'Unknown job' });
      if (method === 'GET' && prefix === '/evidence/' && !artifact) {
        const archive = objects.get(jobId);
        return json(200, { ...job, ...(archive ? { receipt: receiptFor(jobId, archive) } : {}) });
      }
      if (method === 'GET' && prefix === '/jobs/') {
        const complete = job.polls.length >= 2 && !['provider-failure', 'poll-limit'].includes(job.scenario);
        if (artifact) {
          if (!complete) return json(409, { error: 'Job is not complete' });
          job.events.push('downloaded');
          return response.writeHead(200, {
            'content-type': 'image/bmp', 'content-disposition': 'attachment; filename="artifact.bmp"',
            'content-length': source.length,
          }).end(source);
        }
        const failed = job.polls.length >= 1 && job.scenario === 'provider-failure';
        const ready = job.polls.length >= 1 && job.scenario !== 'poll-limit' && !failed;
        const status = ready ? 'complete' : failed ? 'failed' : 'pending';
        job.polls.push({ at: performance.now(), status });
        job.events.push(status);
        return json(200, { jobId, status });
      }
      if (prefix === '/destinations/approved/objects/' && !artifact) {
        if (method === 'POST') {
          if (headers.authorization !== writer.data.value) {
            job.events.push('publish-denied');
            request.resume();
            return json(403, { error: 'Publish scope required' });
          }
          const archive = await body(request, 10 * 1024 * 1024);
          if (objects.has(jobId)) {
            job.events.push('duplicate-publication');
            return json(409, { error: 'Object already written' });
          }
          const original = gunzipSync(archive, { maxOutputLength: source.length });
          objects.set(jobId, archive);
          job.decoded = { bytes: original.length, sha256: sha256(original), exact: original.equals(source) };
          job.events.push('stored');
          return json(201, receiptFor(jobId, archive));
        }
        if (method === 'GET') {
          if (headers.authorization !== reader.data.value) return json(403, { error: 'Receipt scope required' });
          const archive = objects.get(jobId);
          if (!archive) return json(404, { error: 'Object missing' });
          job.events.push('receipt-read');
          const receipt = receiptFor(jobId, archive);
          if (job.scenario === 'receipt-mismatch') receipt.sha256 = '0'.repeat(64);
          return json(200, receipt);
        }
      }
      return json(404, { error: 'Unknown fixture route' });
    } catch {
      if (!response.headersSent) json(422, { error: 'Fixture could not process request' });
      else response.destroy();
    }
  });
  server.listen(fixturePort, '127.0.0.1');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await serve(process.argv[2]);
}
