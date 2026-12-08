const node = (id, name, type, typeVersion, position, parameters = {}) => ({
  id, name, type: `n8n-nodes-base.${type}`, typeVersion, position, parameters,
});
const manual = (name, position) => node('start', name, 'manualTrigger', 1, position);
const code = (id, name, position, jsCode) => node(id, name, 'code', 2, position, { jsCode });
const csv = (id, name, position, fileName) => node(id, name, 'convertToFile', 1, position, {
  operation: 'csv', options: { fileName },
});
const decide = (id, name, position, condition) => node(id, name, 'if', 2, position, {
  conditions: {
    options: { typeValidation: 'strict', caseSensitive: true, version: 2 },
    combinator: 'and',
    conditions: [{ leftValue: `={{ ${condition} }}`, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
  },
});
const settings = {
  timezone: 'Etc/UTC', executionOrder: 'v1', saveManualExecutions: true,
  saveDataSuccessExecution: 'all', saveDataErrorExecution: 'all',
};

function define(id, name, tag, nodes, wiring) {
  const byId = new Map(nodes.map(node => [node.id, node.name]));
  const connections = Object.fromEntries(wiring.map(([source, ...ports]) => [
    byId.get(source), { main: ports.map(port => port.map(target => ({ node: byId.get(target), type: 'main', index: 0 }))) },
  ]));
  return { tag, workflow: { id, name, nodes, connections, settings } };
}

const release = [
  [101, 'North depot', 12, 12], [102, 'North depot', 8, 8],
  [103, 'East depot', 20, 20], [104, 'East depot', 6, 6],
  [105, 'West depot', 9, 9], [106, 'West depot', 7, 7],
  [107, 'East depot', 10, 8], [108, 'North depot', 5, 0],
  [103, 'East depot', 20, 20], [106, 'West depot', 7, 7],
];
const held = [
  [201, 'North depot', 14, 11], [202, 'North depot', 8, 0],
  [203, 'East depot', 17, 9], [204, 'East depot', 7, 6],
  [205, 'West depot', 12, 9], [206, 'West depot', 3, 0],
  [202, 'North depot', 8, 0],
];

function dispatch(records) {
  return define('sample-dispatch', 'Reconcile dispatch receipts', 'dispatch', [
    manual('Open dispatch batch', [0, 0]),
    code('load', 'Load dispatch receipts', [240, 0], `
const rows = ${JSON.stringify(records)};
return rows.map(([receipt, label, expected, scanned]) => ({
  json: { receipt, label, expected, scanned },
}));`),
    code('dedupe', 'Drop duplicate scans', [480, 0], `
const seen = new Set();
return $input.all().filter(({ json }) => {
  if (seen.has(json.receipt)) return false;
  seen.add(json.receipt);
  return true;
});`),
    decide('match', 'Receipt matches?', [720, 0], '$json.expected === $json.scanned'),
    code('depot', 'Total pieces by depot', [970, -125], `
const depots = new Map();
for (const { json } of $input.all()) {
  const depot = depots.get(json.label) ?? { label: json.label, receipts: 0, pieces: 0 };
  depot.receipts++;
  depot.pieces += json.scanned;
  depots.set(json.label, depot);
}
return [...depots.values()].map(json => ({ json }));`),
    csv('csv', 'Build release CSV', [1210, -125], 'dispatch-release.csv'),
    code('release', 'Summarize release', [1450, -125], `
const depots = $('Total pieces by depot').all();
const receipts = depots.reduce((sum, item) => sum + item.json.receipts, 0);
const pieces = depots.reduce((sum, item) => sum + item.json.pieces, 0);
return [{ json: { status: 'Released', depots: depots.length, receipts, pieces } }];`),
    code('exceptions', 'Count short receipts', [970, 125], `
const receipts = $input.all();
const missing = receipts.reduce((sum, item) => sum + item.json.expected - item.json.scanned, 0);
return [{ json: { exceptions: receipts.length, missing, threshold: 3 } }];`),
    decide('threshold', 'Below hold threshold?', [1210, 125], '$json.exceptions < $json.threshold'),
    code('recheck', 'Prepare recheck queue', [1450, 70], `
const { exceptions, missing } = $input.first().json;
return [{ json: { status: 'Recheck queued', exceptions, missing, summary: 'Match slips against dock counts' } }];`),
    code('hold', 'Prepare dispatch hold', [1450, 270], `
const { exceptions, missing } = $input.first().json;
return [{ json: { status: 'Held', exceptions, missing, summary: 'Pause release pending a full recount' } }];`),
  ], [
    ['start', ['load']], ['load', ['dedupe']], ['dedupe', ['match']],
    ['match', ['depot'], ['exceptions']], ['depot', ['csv']], ['csv', ['release']],
    ['exceptions', ['threshold']], ['threshold', ['recheck'], ['hold']],
  ]);
}

const shelf = define('sample-shelf', 'Build shelf replenishment list', 'inventory', [
  manual('Start shelf review', [0, 0]),
  code('levels', 'Load shelf counts', [240, 0], `
const shelves = [
  [21, 'Fasteners', 18, 40], [22, 'Electrical', 34, 25],
  [23, 'Packing', 12, 50], [24, 'Safety', 8, 20], [25, 'Tools', 22, 15],
];
return shelves.map(([aisle, label, onHand, target]) => ({ json: { aisle, label, onHand, target } }));`),
  decide('low', 'Below shelf target?', [480, 0], '$json.onHand < $json.target'),
  code('picks', 'Calculate restock quantities', [740, -90], `
return $input.all().map(({ json }) => ({
  json: { aisle: json.aisle, label: json.label, replenish: json.target - json.onHand },
})).sort((left, right) => right.json.replenish - left.json.replenish);`),
  csv('export', 'Build restock CSV', [1000, -90], 'shelf-restock.csv'),
  code('healthy', 'Summarize ready aisles', [740, 110], `
return [{ json: { status: 'At target', aisles: $input.all().length } }];`),
], [
  ['start', ['levels']], ['levels', ['low']], ['low', ['picks'], ['healthy']], ['picks', ['export']],
]);

const ledger = define('sample-ledger', 'Audit transfer ledger', 'controls', [
  manual('Open transfer ledger', [0, 0]),
  code('entries', 'Load paired transfers', [240, 0], `
const rows = [[301, 12, 12], [302, 10, 10], [303, 6, 5], [304, 19, 19]];
return rows.map(([transfer, debited, credited]) => ({ json: { transfer, debited, credited } }));`),
  code('balance', 'Calculate net variance', [480, 0], `
const rows = $input.all();
const variance = rows.reduce((sum, item) => sum + item.json.debited - item.json.credited, 0);
return [{ json: { transfers: rows.length, variance } }];`),
  decide('balanced', 'Transfers balance?', [720, 0], '$json.variance === 0'),
  code('close', 'Prepare ledger close', [970, -90], `
return [{ json: { status: 'Balanced', ...$input.first().json } }];`),
  node('reject', 'Reject ledger close', 'stopAndError', 1, [970, 110], {
    errorType: 'errorMessage', errorMessage: 'Transfer debits and credits do not balance.',
  }),
], [['start', ['entries']], ['entries', ['balance']], ['balance', ['balanced']], ['balanced', ['close'], ['reject']]]);

export const initial = [dispatch(release), shelf, ledger];
export const revision = dispatch(held);
