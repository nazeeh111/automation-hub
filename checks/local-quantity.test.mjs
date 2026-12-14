import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const workflow = JSON.parse(await readFile(new URL('../engine/examples/local-ollama.json', import.meta.url)));
const check = workflow.nodes.find(node => node.name === 'Check package count');
const expression = check.parameters.jsonOutput.slice('={{'.length, -'}}'.length);
const script = new vm.Script(expression);

test('the manual Ollama example ends with a source-checked result', () => {
  assert.equal(workflow.active, false);
  assert.equal(workflow.nodes[0].type, 'n8n-nodes-base.manualTrigger');
  assert.equal(workflow.connections['Extract quantity locally'].main[0][0].node, 'Pair proposal with source');
  assert.equal(workflow.connections['Pair proposal with source'].main[0][0].node, check.name);
  assert.equal(workflow.connections[check.name], undefined);
});

test('explicit quantities require independent source agreement', () => {
  const fixtures = [
    ['The warehouse received 12 packages.', { quantity: 12 }, 12],
    ['On shelf 14 there are seven packages.', { quantity: 7 }, 7],
    ['Dock 8 reported 0 packages.', { quantity: 0 }, 0],
    ['Dock 8 reported zero packages.', { quantity: 0 }, 0],
    ['Dock 8 is open. No package count was reported.', { quantity: 0 }, null],
    ['Received 8 packages, not 9 packages.', { quantity: 8 }, null],
    ['Received 3 packages. Received 6 packages.', { quantity: 3 }, null],
    ['Received 3 packages.', { quantity: 1 }, null],
    ['Received 0 packages.', { quantity: null }, null],
    ['Received 3 packages.', { quantity: '3' }, null],
    ['Received 3 packages.', { quantity: 3, extra: true }, null],
    ['Received 3 packages.', null, null],
    [null, { quantity: 3 }, null],
  ];
  for (const [text, prediction, expected] of fixtures) {
    const result = JSON.parse(script.runInNewContext({ $json: { text, prediction } }));
    assert.equal(result.quantity, expected, text);
    assert.equal(result.reviewRequired, expected === null, text);
  }
});
