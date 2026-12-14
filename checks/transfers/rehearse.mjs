import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileLimit } from '../../hub/workers/browser-session/policy.mjs';
import { chunkBytes, maxBytes, resumeUpload } from '../../hub/transfers/resumable.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

if (process.send) {
  const spec = JSON.parse(process.argv[2]);
  try {
    process.send(await resumeUpload({ ...spec, bearer: process.env.TRANSFER_FIXTURE_TOKEN }));
  } catch (error) {
    process.send({ code: error.code, message: error.message });
  } finally {
    process.disconnect();
  }
} else {
  await rehearse();
}

async function rehearse() {
  const source = randomBytes(2 * chunkBytes + 411_017);
  const bearer = randomBytes(32).toString('hex');
  const root = await mkdtemp(join(process.env.HUB_DATA_DIR ?? tmpdir(), 'hub-transfer-'));
  const spec = {
    filePath: join(root, 'artifact.bin'), checkpointDir: join(root, 'checkpoints'),
    operationId: 'fixture-operation', accountId: 'fixture-account', objectId: 'fixture-object',
    receiptId: 'fixture-receipt', length: source.length, hash: sha256(source), allowInsecureLoopback: true,
  };
  const binding = {
    'upload-operation': spec.operationId, 'upload-account': spec.accountId, 'upload-object': spec.objectId,
  };
  const upload = `/uploads/${spec.operationId}`;
  const committed = Buffer.alloc(source.length);
  const requested = [];
  const ranges = [];
  const requests = [];
  const headHeaders = offset => ({
    ...binding, 'tus-resumable': '1.0.0', 'cache-control': 'no-store',
    'upload-length': source.length, 'upload-offset': offset, 'upload-prefix-sha256': sha256(committed.subarray(0, offset)),
  });
  let offset = 0;
  let headOverride = {};
  let headStatus = 200;
  let receiptOverride = {};
  let interrupt = true;
  let lostFinalAck = true;
  let writing = false;
  let signalInterruption;
  const interrupted = new Promise(resolve => { signalInterruption = resolve; });
  let releaseInterruption;
  const interruptionClosed = new Promise(resolve => { releaseInterruption = resolve; });

  const server = createServer(async (req, res) => {
    requests.push([req.method, req.url]);
    if (req.headers.authorization !== `Bearer ${bearer}` ||
        !Object.entries(binding).every(([name, value]) => req.headers[name] === value) ||
        req.headers['tus-resumable'] !== '1.0.0') {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'HEAD' && req.url === upload) {
      res.writeHead(headStatus, { ...headHeaders(offset), ...headOverride }).end();
      return;
    }
    if (req.method === 'GET' && req.url === `${upload}/receipt` && offset === source.length) {
      res.writeHead(204, {
        ...binding, 'cache-control': 'no-store', 'upload-length': offset, 'upload-sha256': sha256(committed),
        'upload-receipt': spec.receiptId, ...receiptOverride,
      }).end();
      return;
    }
    if (req.method !== 'PATCH' || req.url !== upload) {
      res.writeHead(405).end();
      return;
    }
    const start = Number(req.headers['upload-offset']);
    const length = Number(req.headers['content-length']);
    requested.push([start, length]);
    if (writing || start !== offset || length < 1 || length > chunkBytes ||
        length > committed.length - start || req.headers['content-type'] !== 'application/offset+octet-stream') {
      res.writeHead(409).end();
      return;
    }
    writing = true;
    const interruptedLength = 324_731;
    const partial = interrupt;
    const target = start + (partial ? interruptedLength : length);
    let disconnected;
    try {
      for await (const piece of req) {
        const accepted = piece.subarray(0, target - offset);
        accepted.copy(committed, offset);
        offset += accepted.length;
        if (interrupt && offset === target) {
          // Model a durable prefix with no reply. The test kills the uploader while PATCH is still outstanding.
          interrupt = false;
          ranges.push([start, offset]);
          disconnected = new Promise(resolve => req.socket.once('close', resolve));
          signalInterruption();
        }
      }
      if (partial) {
        await disconnected;
        return;
      }
      assert.equal(offset, target);
      ranges.push([start, offset]);
      if (offset === source.length && lostFinalAck) {
        lostFinalAck = false;
        res.destroy();
        return;
      }
      res.writeHead(204, { 'tus-resumable': '1.0.0', 'upload-offset': offset }).end();
    } catch {
      res.destroy();
    } finally {
      writing = false;
      if (partial) releaseInterruption();
    }
  });
  let child;
  try {
    await mkdir(spec.checkpointDir, { mode: 0o700 });
    await writeFile(spec.filePath, source, { mode: 0o600 });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    spec.origin = `http://127.0.0.1:${server.address().port}`;
    assert(source.length > fileLimit);

    child = fork(new URL(import.meta.url), [JSON.stringify(spec)], {
      env: { ...process.env, TRANSFER_FIXTURE_TOKEN: bearer },
    });
    const exited = once(child, 'exit');
    await Promise.race([
      interrupted,
      exited.then(() => assert.fail('Uploader exited before the destination accepted a prefix')),
    ]);
    assert(child.kill('SIGKILL'));
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    await interruptionClosed;
    child = undefined;
    assert.deepEqual(requested, [[0, chunkBytes]]);
    assert.deepEqual(ranges, [[0, 324_731]]);
    assert.deepEqual(committed.subarray(0, offset), source.subarray(0, offset));

    const run = overrides => resumeUpload({ ...spec, bearer, ...overrides });
    const held = async code => {
      const writes = requested.length;
      await assert.rejects(run(), { code });
      assert.equal(requested.length, writes, `${code} must not send another PATCH`);
    };
    const networkCalls = requests.length;
    await assert.rejects(run({ hash: '0'.repeat(64) }), { code: 'SOURCE_MISMATCH' });
    await assert.rejects(run({ allowInsecureLoopback: false }), { code: 'INVALID_APPROVAL' });
    await assert.rejects(run({ length: maxBytes + 1 }), { code: 'INVALID_APPROVAL' });
    assert.equal(requests.length, networkCalls);
    headStatus = 307;
    headOverride = { location: `${spec.origin}/unexpected` };
    await held('STATUS_REJECTED');
    assert.deepEqual(requests.slice(networkCalls), [['HEAD', upload]]);
    headStatus = 200;

    for (const [header, value] of [['upload-account', 'wrong-account'], ['upload-object', 'wrong-object'],
      ['upload-operation', 'wrong-operation'], ['upload-length', source.length + 1]]) {
      headOverride = { [header]: value };
      await held('BINDING_MISMATCH');
    }
    headOverride = headHeaders(chunkBytes + 1);
    await held('OFFSET_MISMATCH'); // Even a matching prefix proof cannot advance past the last offered byte.
    headOverride = { 'upload-prefix-sha256': '0'.repeat(64) };
    await held('OFFSET_MISMATCH');
    headOverride = {};
    await assert.rejects(run({ bearer: 'other-account-token' }), { code: 'STATUS_REJECTED' });
    assert.equal(requested.length, 1);
    console.log('PASS interrupted PATCH: 324,731 bytes committed; wrong account, object, operation, length, offset and prefix held');

    await assert.rejects(run(), { code: 'OUTCOME_UNKNOWN' });
    assert.equal(offset, source.length);
    assert.deepEqual(committed, source);
    assert.deepEqual(requested.map(([start]) => start), [0, 324_731, 1_373_307, 2_421_883]);
    assert.deepEqual(ranges, [[0, 324_731], [324_731, 1_373_307], [1_373_307, 2_421_883], [2_421_883, source.length]]);
    headOverride = headHeaders(2_421_882);
    await held('OFFSET_MISMATCH'); // Valid content proof but below a previously acknowledged checkpoint.
    headOverride = {};
    for (const [header, value] of [['upload-receipt', 'wrong-receipt'], ['upload-sha256', '0'.repeat(64)],
      ['upload-account', 'wrong-account'], ['upload-object', 'wrong-object'], ['upload-length', source.length + 1]]) {
      receiptOverride = { [header]: value };
      await held('RECEIPT_MISMATCH');
    }
    receiptOverride = {};
    for (let i = 0; i < 2; i++) {
      const verified = await run();
      assert.deepEqual(verified, {
        status: 'verified', operationId: spec.operationId, accountId: spec.accountId, objectId: spec.objectId,
        receiptId: spec.receiptId, length: source.length, hash: spec.hash,
      });
      assert.deepEqual(requests.slice(-2), [['HEAD', upload], ['GET', `${upload}/receipt`]]);
      assert.equal(requested.length, 4);
    }
    console.log(`PASS ${source.length.toLocaleString('en-US')} bytes (> ${fileLimit.toLocaleString('en-US')} browser limit); no accepted range replayed`);
    console.log('PASS lost final acknowledgement: exact stored bytes and receipt verified separately; rewind and bad receipts held');
  } finally {
    child?.kill('SIGKILL');
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
}
