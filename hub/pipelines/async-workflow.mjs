import { pathToFileURL } from 'node:url';

export function asyncPipelineWorkflow({
  providerOrigin = 'https://provider.example.invalid',
  destinationOrigin = 'https://destination.example.invalid',
  scenario = 'success',
  publishCredential,
  receiptCredential,
} = {}) {
  const nodes = [];
  const connections = {};
  const add = (name, type, typeVersion, position, parameters, extra = {}) => {
    nodes.push({
      id: name.toLowerCase().replaceAll(' ', '-').replace('?', ''),
      name, type: `n8n-nodes-base.${type}`, typeVersion, position, parameters, ...extra,
    });
  };
  const code = (name, position, source) => add(name, 'code', 2, position, { jsCode: source.trim() });
  const http = (name, position, method, url, { credential, response, ...body } = {}) => {
    const auth = credential !== undefined;
    add(name, 'httpRequest', 4.2, position, {
      method, url, ...body,
      ...(auth ? { authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth' } : {}),
      options: {
        timeout: 5000, redirect: { redirect: { followRedirects: false } },
        response: { response: response ?? { responseFormat: 'json' } },
      },
    }, auth && credential ? { credentials: { httpHeaderAuth: credential } } : {});
  };
  const chain = (...names) => names.slice(0, -1).forEach((name, index) => {
    connections[name] = { main: [[edge(names[index + 1])]] };
  });
  const edge = node => ({ node, type: 'main', index: 0 });
  const settings = "$('Pipeline settings').first().json";
  const jobId = "$('Confirm acceptance').first().json.jobId";
  const providerJob = `${settings}.providerOrigin + '/jobs/' + ${jobId}`;
  const destinationObject = `${settings}.destinationOrigin + '/destinations/approved/objects/' + ${jobId}`;

  add('Manual Trigger', 'manualTrigger', 1, [0, 0], {});
  add('Pipeline settings', 'set', 3.4, [220, 0], {
    assignments: {
      assignments: Object.entries({ providerOrigin, destinationOrigin, scenario, pollSeconds: 1, maxPolls: 3 })
        .map(([name, value]) => ({ id: name, name, value, type: typeof value })),
    },
    options: {},
  });
  http('Submit job', [440, 0], 'POST', `={{ ${settings}.providerOrigin + '/jobs' }}`, {
    sendBody: true, specifyBody: 'json', jsonBody: `={{ JSON.stringify({ scenario: ${settings}.scenario }) }}`,
    response: { fullResponse: true, responseFormat: 'json' },
  });
  code('Confirm acceptance', [660, 0], `
const { statusCode, body } = $input.first().json;
if (statusCode !== 202 || typeof body?.jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(body.jobId)) {
  throw new Error('Provider did not accept an identifiable job');
}
return [{ json: { jobId: body.jobId } }];
  `);
  add('Wait before polling', 'wait', 1.1, [880, 0], {
    resume: 'timeInterval', amount: `={{ ${settings}.pollSeconds }}`, unit: 'seconds',
  });
  http('Read job status', [1100, 0], 'GET', `={{ ${providerJob} }}`);
  code('Check job status', [1320, 0], `
const report = $input.first().json;
const jobId = ${jobId};
const attempt = $runIndex + 1;
if (report.jobId !== jobId) throw new Error('Provider job identity mismatch for ' + jobId);
if (report.status === 'failed') throw new Error('Provider job failed: ' + jobId);
const ready = report.status === 'complete';
if (!ready && report.status !== 'pending') throw new Error('Unexpected provider job state for ' + jobId);
if (!ready && attempt >= ${settings}.maxPolls) {
  throw new Error('Poll limit reached for ' + jobId);
}
return [{ json: { jobId, attempt, ready } }];
  `);
  add('Job complete?', 'if', 2.2, [1540, 0], {
    conditions: {
      options: { typeValidation: 'strict', version: 2 },
      conditions: [{
        id: 'complete', leftValue: '={{ $json.ready }}', rightValue: '',
        operator: { type: 'boolean', operation: 'true', singleValue: true },
      }],
      combinator: 'and',
    },
  });
  http('Download artifact', [1760, -100], 'GET', `={{ ${providerJob} + '/artifact' }}`, {
    response: { responseFormat: 'file', outputPropertyName: 'artifact' },
  });
  add('Compress artifact', 'compression', 1.1, [1980, -100], {
    operation: 'compress', binaryPropertyName: 'artifact', outputFormat: 'gzip', binaryPropertyOutput: 'archive',
  });
  code('Fingerprint archive', [2200, -100], `
const { createHash } = require('crypto');
const input = $input.first();
const archive = await this.helpers.getBinaryDataBuffer(0, 'archive');
return [{
  json: {
    jobId: ${jobId}, destination: 'approved', bytes: archive.length,
    sha256: createHash('sha256').update(archive).digest('hex'),
  },
  binary: input.binary,
}];
  `);
  http('Publish archive', [2420, -100], 'POST', `={{ ${destinationObject} }}`, {
    credential: publishCredential ?? null,
    sendBody: true, contentType: 'binaryData', inputDataFieldName: 'archive',
  });
  http('Read exact receipt', [2640, -100], 'GET', `={{ ${destinationObject} }}`, {
    credential: receiptCredential ?? null,
  });
  code('Verify receipt', [2860, -100], `
const receipt = $input.first().json;
const expected = $('Fingerprint archive').first().json;
const matches = ['jobId', 'destination', 'bytes', 'sha256'].every(key => receipt[key] === expected[key]);
if (receipt.status !== 'stored' || !matches) {
  throw new Error('Receipt mismatch for ' + expected.jobId + '; reconcile the existing object before retrying');
}
return [{ json: { status: 'verified', ...expected } }];
  `);

  chain('Manual Trigger', 'Pipeline settings', 'Submit job', 'Confirm acceptance', 'Wait before polling',
    'Read job status', 'Check job status', 'Job complete?');
  connections['Job complete?'] = { main: [[edge('Download artifact')], [edge('Wait before polling')]] };
  chain('Download artifact', 'Compress artifact', 'Fingerprint archive', 'Publish archive', 'Read exact receipt', 'Verify receipt');
  return {
    name: 'Publish and verify an asynchronous artifact',
    description: 'Submits one job, waits within a fixed poll budget, and verifies the exact object receipt after publishing.',
    active: false, settings: { executionOrder: 'v1', executionTimeout: 60 }, nodes, connections,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(asyncPipelineWorkflow(), null, 2));
}
