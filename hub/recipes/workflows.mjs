import { transforms } from './transforms.mjs';

const asOf = '2026-12-08';
const fixtureUrl = path => `https://example.invalid/${path}`;

export const nativeRecipes = {
  opportunities: {
    name: 'Shortlist opportunities',
    rules: { categories: ['internship', 'scholarship', 'fellowship'], eligibilityTag: 'student', daysAhead: 30, limit: 10 },
    fixture: { asOf, records: [
      { title: 'Winter internship', category: 'internship', url: fixtureUrl('internship'), deadline: '2026-12-12', eligibilityTags: ['student'] },
      { title: 'Scholarship at the window boundary', category: 'scholarship', url: fixtureUrl('scholarship'), deadline: '2027-01-07', eligibilityTags: ['student'] },
      { title: 'Fellowship with no posted deadline', category: 'fellowship', url: fixtureUrl('fellowship'), eligibilityTags: ['student'] },
    ] },
  },
  research: {
    name: 'Prepare a literature digest',
    rules: { phrase: 'energy storage', daysBack: 14, limit: 10 },
    fixture: { asOf, records: [
      { title: 'Energy storage for a fictional grid', abstract: 'Synthetic demonstration abstract.', publicationDate: '2026-12-06', doi: '10.0000/example', sourceUrl: fixtureUrl('paper') },
      { title: 'Unrelated fictional observation', publicationDate: '2026-12-05', sourceUrl: fixtureUrl('unrelated') },
    ] },
  },
  inbox: {
    name: 'Queue relationship follow-ups',
    rules: { relationshipTag: 'collaborator', minAgeDays: 3 },
    fixture: { asOf, records: [
      { threadId: 'fixture-thread-ready', relationshipTags: ['collaborator'], lastIncomingDate: '2026-12-05', replyNeeded: true },
      { threadId: 'fixture-thread-opted-out', relationshipTags: ['collaborator'], lastIncomingDate: '2026-12-01', replyNeeded: true, optedOut: true },
    ] },
  },
  newsletters: {
    name: 'Draft a newsletter',
    rules: { approvedStatus: 'approved', sections: { research: 'Research', community: 'Community' }, perSection: 3 },
    fixture: { records: [
      { title: 'Fictional research update', url: fixtureUrl('research'), topic: 'research', editorialStatus: 'approved', description: 'A synthetic item for the draft.' },
      { title: 'Fictional community update', url: fixtureUrl('community'), topic: 'community', editorialStatus: 'pending' },
    ] },
  },
  ideas: {
    name: 'Sort saved ideas',
    rules: { routes: [{ tag: 'project', group: 'Projects' }, { tag: 'reading', group: 'Reading' }],
      fallbackGroup: 'Unsorted', ignoredQueryPrefixes: ['utm_'] },
    fixture: { records: [
      { id: 'fixture-link', title: 'Prototype notes', url: fixtureUrl('prototype?utm_source=fixture#intro'), tags: ['project', 'reading'] },
      { id: 'fixture-duplicate', title: 'Duplicate link', url: fixtureUrl('prototype') },
      { id: 'fixture-note', title: 'Idea for later' },
    ] },
  },
  'project-monitor': {
    name: 'Report project health',
    rules: { completedStates: ['completed', 'done'], blockedStates: ['blocked'], staleDays: 7 },
    fixture: { asOf, records: [
      { id: 'fixture-blocked', title: 'Synthetic blocked task', state: 'blocked', dueDate: '2026-12-07', lastUpdated: '2026-12-07' },
      { id: 'fixture-stale', title: 'Synthetic stale task', state: 'open', dueDate: '2026-12-10', lastUpdated: '2026-12-01' },
      { id: 'fixture-complete', title: 'Synthetic completed task', state: 'completed', dueDate: '2026-12-01', lastUpdated: '2026-12-02' },
    ] },
  },
};

const addNotes = notes => ({ notes, notesInFlow: true });

export function recipeWorkflow(id, overrides = {}) {
  if (!Object.hasOwn(nativeRecipes, id)) throw new Error(`Unknown Studio recipe: ${id}`);
  const { name, fixture, rules } = nativeRecipes[id];
  const fixtureInput = overrides.fixture ?? fixture;
  const ruleSettings = overrides.rules ?? rules;
  const json = value => JSON.stringify(value, null, 2);
  const jsCode = `// The rule transform receives one batch (records, rules, and asOf when needed).
const { ${Object.hasOwn(fixture, 'asOf') ? 'asOf, ' : ''}rules, records = [] } = $json;
if (!Array.isArray(records)) throw Error('Supply records as an array in one input item.');
if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw Error('Supply rules from Edit rules.');

${transforms[id].slice(0, -1).join('\n\n')}

function transform() {
${transforms[id].at(-1).split('\n').map(line => line ? '  ' + line : '').join('\n')}
}

return { json: transform() };`;
  const nodes = [
    { id: 'start-manually', name: 'Start manually', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1,
      position: [0, 0], parameters: {} },
    { id: 'edit-fixtures', name: 'Edit fixture records', type: 'n8n-nodes-base.set', typeVersion: 3.5, position: [250, 0],
      parameters: { mode: 'raw', jsonOutput: json(fixtureInput), options: {} },
      ...addNotes('Synthetic examples. To connect another input source, replace this node and pass one item with a records array and asOf where shown.') },
    { id: 'edit-rules', name: 'Edit rules', type: 'n8n-nodes-base.set', typeVersion: 3.5, position: [500, 0],
      parameters: { mode: 'raw', jsonOutput: json({ rules: ruleSettings }), includeOtherFields: true, include: 'all', options: {} },
      ...addNotes('Change these settings to adjust the rule. Keep the incoming records and asOf fields.') },
    { id: 'apply-rules', name: name, type: 'n8n-nodes-base.code', typeVersion: 2, position: [750, 0],
      parameters: { mode: 'runOnceForEachItem', language: 'javaScript', jsCode },
      ...addNotes('Inspect this output in the execution. The transform performs no external actions.') },
  ];
  const connections = Object.fromEntries(nodes.slice(0, -1).map(({ name }, index) =>
    [name, { main: [[{ node: nodes[index + 1].name, type: 'main', index: 0 }]] }]));
  return { name, active: false, nodes, connections, settings: { executionOrder: 'v1', timezone: 'UTC' } };
}

export const recipeWorkflowJson = id => JSON.stringify(recipeWorkflow(id), null, 2) + '\n';
export const recipeFilename = id => `hub-recipe-${id}.json`;
