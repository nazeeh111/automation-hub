import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { fingerprint, workflowBody } from '../hub/author/support.mjs';
import { verifiedImage } from '../hub/author/n8n.mjs';
import { formFileLimit, nativeIngressInstance, origin, until } from '../hub/studio/native-ingress-instance.mjs';
import { nativeIngressRevision, nativeIngressTemplate } from '../hub/studio/native-ingress-workflow.mjs';

const id = value => {
  assert.ok(typeof value === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(value), 'Expected a native resource ID');
  return value;
};
const callbackPath = (value, executionId) => {
  const prefix = `${origin}/webhook-waiting/${id(executionId)}?signature=`;
  // Check the raw URL before use; aliases, additional query parameters, and
  // redirects are outside the fixture contract.
  assert.ok(typeof value === 'string' && value.startsWith(prefix) &&
    /^[a-zA-Z0-9_-]{16,256}$/.test(value.slice(prefix.length)),
  'Native callback URL must match this isolated origin and the exact waiting execution');
  return value.slice(origin.length);
};

async function verify(source) {
  const { paths, names, revision, binaryField, bind } = nativeIngressRevision(source);
  const instance = await nativeIngressInstance();
  try {
    const { request, api } = instance;
    const ingressSecret = randomBytes(24).toString('hex');
    const callbackSecret = randomBytes(24).toString('hex');
    async function credential(name, value) {
      const result = await api('credentials', {
        method: 'POST', json: { name, type: 'httpHeaderAuth', data: { name: 'X-Fixture-Auth', value } },
      });
      return { id: id(result.id), name };
    }
    const ingress = await credential('Disposable ingress', ingressSecret);
    const callback = await credential('Disposable callback', callbackSecret);
    const table = await api('data-tables', {
      method: 'POST', json: {
        name: 'Terminal verification receipts',
        columns: ['executionId', 'requestMarker', 'callbackMarker'].map(name => ({ name, type: 'string' })),
      },
    }, 201);
    const tableId = id(table.id);
    const rows = async () => {
      const { data, nextCursor } = await api(`data-tables/${tableId}/rows`);
      assert.equal(nextCursor, null, 'Complete terminal receipt count');
      return data;
    };

    const definition = bind({ ingress, callback, tableId });
    const definitionSha256 = fingerprint(definition);
    // Execution snapshots expand these defaults in the pinned engine; the
    // published readback above/below still compares the exact submitted body.
    const snapshotDefaults = {
      [names.json]: { multipleMethods: false, webhookNotice: '' },
      [names.multipart]: { multipleMethods: false, webhookNotice: '' },
      [names.acknowledge]: { enableResponseOutput: false, generalNotice: '', webhookNotice: '' },
      [names.readback]: { enableResponseOutput: false, generalNotice: '' },
      [names.wait]: { webhookNotice: '', responseCode: 200, limitWaitTime: false },
    };
    const snapshotSha256 = fingerprint({
      ...definition, nodes: definition.nodes.map(node => ({
        ...node, parameters: { ...snapshotDefaults[node.name], ...node.parameters },
      })),
    });
    const created = await api('workflows', { method: 'POST', json: definition });
    const workflowId = id(created.id);
    const versionId = id(created.versionId);
    await api(`workflows/${workflowId}/publish`, { method: 'POST', json: { versionId } });
    async function assertPublished() {
      const saved = await api(`workflows/${workflowId}`);
      assert.ok(saved.active && saved.versionId === versionId && saved.activeVersionId === versionId &&
        fingerprint(workflowBody(saved)) === definitionSha256, 'Published workflow must match the bound native revision');
    }
    await assertPublished();

    const allExecutions = async () => {
      const data = await api(`executions?workflowId=${workflowId}&limit=20`);
      assert.equal(data.nextCursor, null, 'Complete native execution count');
      return data.data;
    };
    const exactExecution = executionId => api(`executions/${id(executionId)}?includeData=true`);
    const runData = execution => execution.data.resultData.runData;
    const item = (execution, role) => runData(execution)[names[role]]?.[0]?.data?.main?.[0]?.[0];
    async function observe(executionId, status) {
      const execution = await until(`execution ${executionId} to become ${status}`, async () => {
        const current = await exactExecution(executionId);
        assert.notEqual(current.status, 'error', `Native execution ${executionId} failed at ${current.data?.resultData?.lastNodeExecuted}`);
        return current.status === status ? current : null;
      });
      assert.equal(execution.id, executionId);
      assert.equal(execution.workflowId, workflowId);
      assert.ok(fingerprint(workflowBody(execution.workflowData)) === snapshotSha256,
        'Captured execution graph must match the bound native revision and pinned defaults');
      const executedVersion = execution.workflowVersionId ?? execution.workflowData.versionId;
      assert.ok(executedVersion == null || executedVersion === versionId, 'Execution version must match if supplied');
      return execution;
    }

    const headers = value => ({ 'X-Fixture-Auth': value });
    const post = (path, auth, fixture) =>
      request(path, { method: 'POST', headers: headers(auth), json: { fixture } });
    const jsonPath = `/webhook/${paths.json}`;
    const multipartPath = `/webhook/${paths.multipart}`;
    const fixture = randomUUID();
    async function upload(auth, bytes) {
      return request(multipartPath, {
        method: 'POST', headers: headers(auth), multipart: { field: binaryField, marker: fixture, bytes: bytes.toString('base64') },
      });
    }
    const binary = randomBytes(4096);
    const rejected = {
      jsonAuth: (await post(jsonPath, callbackSecret, fixture)).status,
      jsonMethod: (await request(jsonPath, { headers: headers(ingressSecret) })).status,
      multipartAuth: (await upload(callbackSecret, binary)).status,
      multipartMethod: (await request(multipartPath, { headers: headers(ingressSecret) })).status,
      oversizedMultipart: (await upload(ingressSecret, Buffer.alloc(formFileLimit + 1))).status,
    };
    for (const key of ['jsonAuth', 'multipartAuth']) assert.ok([401, 403].includes(rejected[key]), key);
    for (const key of ['jsonMethod', 'multipartMethod']) assert.ok([404, 405].includes(rejected[key]), key);
    assert.equal(rejected.oversizedMultipart, 413, 'Native multipart file size limit');
    assert.equal((await allExecutions()).length, 0, 'Rejected ingress requests did not start executions');

    const uploaded = await upload(ingressSecret, binary);
    assert.equal(uploaded.status, 200);
    assert.ok(uploaded.mime?.startsWith('application/octet-stream'), 'Native binary response content type');
    assert.ok(uploaded.bytes.equals(binary), 'Native HTTP response must return the exact multipart file bytes');
    const binaryId = id((await allExecutions())[0]?.id);
    const uploadedRun = await observe(binaryId, 'success');
    const received = item(uploadedRun, 'multipart');
    assert.equal(received?.json.body.fixture, fixture, 'Native multipart field was read');
    const binaryMetadata = received?.binary?.[binaryField];
    assert.equal(binaryMetadata?.fileName, 'fixture.bin');
    assert.equal(binaryMetadata?.mimeType, 'application/octet-stream');
    assert.ok(binaryMetadata?.id?.startsWith('filesystem'), 'Native multipart file was stored in filesystem mode');

    async function startWait(marker) {
      const response = await post(jsonPath, ingressSecret, marker);
      assert.equal(response.status, 202);
      const ack = JSON.parse(response.bytes.toString('utf8'));
      assert.equal(ack.fixture, marker);
      const executionId = id(ack.executionId);
      const path = callbackPath(ack.resumeUrl, executionId);
      const persisted = await observe(executionId, 'waiting');
      assert.equal(item(persisted, 'json')?.json.body.fixture, marker);
      assert.equal(persisted.data.resultData.lastNodeExecuted, names.wait);
      assert.ok(persisted.waitTill && !item(persisted, 'effect'), 'Wait persisted before the terminal effect');
      return { executionId, path, marker, waitTill: persisted.waitTill, startedAt: persisted.startedAt };
    }

    const first = await startWait(randomUUID());
    const sibling = await startWait(randomUUID());
    assert.notEqual(first.executionId, sibling.executionId);
    assert.equal((await rows()).length, 0, 'No terminal effect before callback');
    const replacement = await instance.replace();
    await assertPublished();
    for (const pending of [first, sibling]) {
      const restored = await observe(pending.executionId, 'waiting');
      assert.equal(restored.waitTill, pending.waitTill);
      assert.equal(restored.startedAt, pending.startedAt);
      assert.equal(item(restored, 'json')?.json.body.fixture, pending.marker);
    }

    rejected.callbackAuth = (await post(first.path, ingressSecret, fixture)).status;
    rejected.callbackMethod = (await request(first.path, { headers: headers(callbackSecret) })).status;
    assert.ok([401, 403].includes(rejected.callbackAuth), 'Wrong callback header was refused');
    assert.ok([404, 405].includes(rejected.callbackMethod), 'Wrong callback method was refused');
    rejected.callbackSignature = (await post(first.path.split('?')[0], callbackSecret, fixture)).status;
    assert.equal(rejected.callbackSignature, 401, 'Missing native callback signature was refused');
    await observe(first.executionId, 'waiting');
    assert.equal((await rows()).length, 0, 'Rejected callbacks had no effect');

    const markers = [randomUUID(), randomUUID()];
    const deliveries = await Promise.all(markers.map(marker => post(first.path, callbackSecret, marker)));
    const concurrent = deliveries.map(result => result.status).sort((a, b) => a - b);
    assert.ok(concurrent[0] === 200 && [409, 500].includes(concurrent[1]), 'Exactly one duplicate delivery was accepted');
    const callbackMarker = markers[deliveries.findIndex(result => result.status === 200)];
    const finished = await observe(first.executionId, 'success');
    assert.equal(finished.startedAt, first.startedAt);
    assert.equal(item(finished, 'wait')?.json.body.fixture, callbackMarker);
    assert.equal(runData(finished)[names.effect]?.length, 1, 'Terminal node ran once on the resumed execution');
    const replay = (await post(first.path, callbackSecret, callbackMarker)).status;
    assert.equal(replay, 409, 'Terminal callback replay was rejected');
    await observe(sibling.executionId, 'waiting');
    const finalRows = await rows();
    assert.equal(finalRows.length, 1, 'Native Data Table contains exactly one terminal effect');
    assert.deepEqual(
      { executionId: finalRows[0].executionId, requestMarker: finalRows[0].requestMarker, callbackMarker: finalRows[0].callbackMarker },
      { executionId: first.executionId, requestMarker: first.marker, callbackMarker },
    );
    assert.deepEqual((await allExecutions()).map(execution => execution.id).sort(),
      [binaryId, first.executionId, sibling.executionId].sort(), 'Callbacks did not create new executions');

    return {
      passed: true,
      method: 'native-webhook-loopback',
      provenance: { sourceDefinitionSha256: revision, boundDefinitionSha256: definitionSha256, executionGraphSha256: snapshotSha256,
        image: verifiedImage, workflowId, versionId, initialInstance: instance.initialInstance, replacementInstance: replacement },
      ingress: { jsonStatus: 202, multipartStatus: uploaded.status, binaryExecutionId: binaryId,
        fileBytes: binary.length, fileSha256: createHash('sha256').update(binary).digest('hex'),
        multipartFileLimit: formFileLimit, exactBinaryReadback: true, rejected },
      callback: { executionId: first.executionId, siblingExecutionId: sibling.executionId, siblingStatus: 'waiting',
        persistedAcrossReplacement: true, concurrentStatuses: concurrent, replayStatus: replay, terminalEffects: finalRows.length },
    };
  } finally {
    await instance.close();
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--template') {
    console.log(JSON.stringify(nativeIngressTemplate(), null, 2));
  } else {
    assert.ok(args.length === 0 || (args.length === 2 && args[0] === '--workflow'),
      'Usage: node checks/native-ingress.mjs [--template | --workflow path]');
    let source = nativeIngressTemplate();
    if (args.length) {
      const info = await stat(args[1]);
      assert.ok(info.isFile() && info.size <= 64 * 1024, 'Workflow input must be a JSON file no larger than 64 KiB');
      const text = await readFile(args[1], 'utf8');
      try {
        source = JSON.parse(text);
      } catch {
        throw new Error('Workflow input is not valid JSON.');
      }
    }
    console.log(JSON.stringify(await verify(source), null, 2));
  }
} catch (error) {
  console.error(`Native ingress verification failed: ${error.message}`);
  process.exitCode = 1;
}
