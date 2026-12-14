// Execute imported inactive workflows with the actual pinned n8n CLI, offline.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { localDockerSocket, verifiedImage } from '../hub/author/n8n.mjs';
import { run } from '../hub/author/support.mjs';
import { nativeRecipes, recipeWorkflow } from '../hub/recipes/workflows.mjs';
import { authoringRecipes } from '../hub/ui/authoring-recipes.mjs';

const asOf = '2026-12-08';
const url = path => `https://example.invalid/${path}`;
const opportunity = (title, deadline, extras) => ({
  title, deadline, url: url(title), category: 'internship', eligibilityTags: ['student'], ...extras,
});
const paper = (id, publicationDate, extras) => ({
  title: 'ENERGY STORAGE ' + id, publicationDate, sourceUrl: url(id), ...extras,
});
const thread = (threadId, lastIncomingDate, extras) => ({
  threadId, lastIncomingDate, replyNeeded: true, relationshipTags: ['collaborator'], body: 'Synthetic withheld content', ...extras,
});
const editorial = (title, extras) => ({
  title, url: url(title), topic: 'research', editorialStatus: 'approved', ...extras,
});
const idea = (id, link, tags) => ({ id, title: id, url: link, tags });
const task = (id, state, dueDate, lastUpdated) => ({ id, state, dueDate, lastUpdated });

const cases = [];
function add(id, name, settings, records, verify) {
  const config = nativeRecipes[id];
  const overrides = settings === null ? {} : {
    rules: { ...config.rules, ...settings },
    fixture: { ...config.fixture, records },
  };
  const workflow = recipeWorkflow(id, overrides);
  assert.equal(workflow.active, false);
  assert.equal(Object.hasOwn(workflow, 'id'), false, 'Downloads have no ID that could overwrite a workflow.');
  assert(workflow.nodes.every(node => !node.credentials));
  cases.push({ name, workflow: settings === null ? workflow : { ...workflow, name }, verify });
}

assert.deepEqual(Object.keys(nativeRecipes), authoringRecipes.map(({ id }) => id));
for (const [id, expectDefault] of Object.entries({
  opportunities: output => assert.deepEqual([output.count, output.exceptions.length], [2, 1]),
  research: output => assert.equal(output.count, 1),
  inbox: output => assert.deepEqual(output.queue.map(item => item.threadId), ['fixture-thread-ready']),
  newsletters: output => assert.equal(output.status, 'draft'),
  ideas: output => assert.equal(output.count, 2),
  'project-monitor': output => assert.deepEqual(output.counts, { open: 2, blocked: 1, overdue: 1, stale: 1 }),
})) add(id, `${id}: shipped download`, null, null, expectDefault);

add('opportunities', 'opportunities: UTC bounds, eligibility, dedup and edited cap', { daysAhead: 2, limit: 3 }, [
  opportunity('after-window', '2026-12-11'),
  opportunity('boundary', '2026-12-10'),
  opportunity('middle', '2026-12-09'),
  opportunity('same-url', '2026-12-09', { url: url('first') }),
  opportunity('expired', '2026-12-07'),
  opportunity('first', asOf),
  opportunity('other-tag', asOf, { eligibilityTags: ['other'] }),
  opportunity('other-category', asOf, { category: 'grant' }),
  opportunity('also-boundary-but-over-cap', '2026-12-10'),
  opportunity('invalid-date', '2026-02-31'),
], output => {
  assert.deepEqual(output.shortlist.map(item => item.title), ['first', 'middle', 'boundary']);
  assert.deepEqual(output.exceptions, [{ index: 9, title: 'invalid-date', reason: 'missing_or_invalid_deadline' }]);
});
add('research', 'research: title/abstract match, DOI normalization, URL fallback and edited lookback', { phrase: 'heat pump', daysBack: 3 }, [
  paper('duplicate', '2026-12-06', { title: 'Heat pump analysis', doi: '10.0000/x' }),
  paper('newest', asOf, { title: 'Abstract match', abstract: 'Evidence for a HEAT PUMP in a synthetic record.', doi: 'HTTPS://DOI.ORG/10.0000/X' }),
  paper('boundary', '2026-12-05', { title: 'Heat pump boundary', sourceUrl: url('fallback') }),
  paper('same-url', '2026-12-05', { title: 'Heat pump duplicate URL', sourceUrl: url('fallback') }),
  paper('outside', '2026-12-04', { title: 'Heat pump outside' }),
  paper('future', '2026-12-09', { title: 'Heat pump future' }),
  paper('wrong-phrase', asOf),
], output => {
  assert.deepEqual(output.digest.map(item => [item.title, item.sourceUrl]), [
    ['Abstract match', url('newest')], ['Heat pump boundary', url('fallback')],
  ]);
  assert.match(output.digest[0].excerpt, /HEAT PUMP/);
});
add('inbox', 'inbox: edited age, stale duplicates, exclusions and output minimization', { minAgeDays: 2 }, [
  thread('due', '2026-12-06'),
  thread('older', '2026-12-05'),
  thread('older', '2026-12-03'),
  thread('too-new', '2026-12-07'),
  thread('now-closed', '2026-12-01'),
  thread('now-closed', '2026-12-04', { closed: true }),
  thread('opted-out', '2026-12-01', { optedOut: true }),
  thread('automated', '2026-12-01', { automated: true }),
  thread('wrong-tag', '2026-12-01', { relationshipTags: ['other'] }),
  thread('replied', '2026-12-01', { replyNeeded: false }),
], output => {
  assert.deepEqual(output.queue, [
    { threadId: 'older', dueDate: '2026-12-07', reason: 'awaiting_reply' },
    { threadId: 'due', dueDate: asOf, reason: 'awaiting_reply' },
  ]);
  assert(!JSON.stringify(output).includes('Synthetic withheld content'));
});
add('newsletters', 'newsletters: edited cap, per-section order, review and approval', { perSection: 2 }, [
  editorial('first'),
  editorial('duplicate', { url: url('first') }),
  editorial('unapproved', { editorialStatus: 'pending' }),
  editorial('second'),
  editorial('over-cap'),
  editorial('unknown', { topic: 'other' }),
  editorial('missing', { url: null }),
  editorial('community', { topic: 'community' }),
], output => {
  assert.equal(output.status, 'draft');
  assert.equal(output.count, 3);
  assert.equal(output.markdown, `## Research\n\n- [first](<${url('first')}>)\n- [second](<${url('second')}>)\n\n## Community\n\n- [community](<${url('community')}>)`);
  assert.deepEqual(output.review.map(item => item.reasons), [['unknown_topic'], ['missing_or_invalid_url']]);
});
add('newsletters', 'newsletters: no approved content', {}, [editorial('unapproved', { editorialStatus: 'pending' })], output => {
  assert.deepEqual(output, { status: 'no_content', count: 0, markdown: '', review: [] });
});
add('ideas', 'ideas: ordered routes, first original URL, normalized query and distinct note IDs', {
  routes: [{ tag: 'reading', group: 'Reading' }, { tag: 'project', group: 'Projects' }],
}, [
  idea('first', 'https://EXAMPLE.invalid:443/idea?keep=yes&utm_medium=fixture#one', ['project', 'reading']),
  idea('duplicate', url('idea?keep=yes#two'), ['project']),
  idea('different-query', url('idea?keep=no'), ['project']),
  idea('note-a', null, []), idea('note-a', null, ['project']), idea('note-b', null, []),
], output => {
  assert.deepEqual(Object.fromEntries(Object.entries(output.groups).map(([group, items]) => [group, items.map(item => item.id)])),
    { Reading: ['first'], Projects: ['different-query'], Unsorted: ['note-a', 'note-b'] });
  assert.equal(output.groups.Reading[0].url, 'https://EXAMPLE.invalid:443/idea?keep=yes&utm_medium=fixture#one');
});
const activeTasks = [
  task('overdue', 'open', '2026-12-07', '2026-12-07'),
  task('stale', 'open', '2026-12-10', '2026-12-05'),
  task('complete', 'done', '2026-12-01', '2026-12-01'),
  task('invalid', 'open', '2026-12-35', '2026-12-05'),
];
add('project-monitor', 'project monitor: edited stale threshold, precedence, dedup and malformed review', { staleDays: 3 }, [
  ...activeTasks,
  task('overdue', 'open', '2026-12-07', '2026-12-06'),
  task('blocked', 'blocked', asOf, asOf),
], output => {
  assert.equal(output.status, 'blocked');
  assert.equal(output.summary, '3 open, 1 blocked, 1 overdue, 1 stale');
  assert.deepEqual(output.counts, { open: 3, blocked: 1, overdue: 1, stale: 1 });
  assert.deepEqual(output.attentionIds, ['overdue', 'stale', 'blocked']);
  assert.deepEqual(output.malformed, [{ index: 3, id: 'invalid', reason: 'invalid_task' }]);
});
add('project-monitor', 'project monitor: unblocked overdue and stale tasks need attention', { staleDays: 3 }, activeTasks,
  output => assert.equal(output.status, 'needs_attention'));
add('project-monitor', 'project monitor: completed tasks do not affect health', {}, [activeTasks[2]], output => {
  assert.equal(output.status, 'healthy');
  assert.deepEqual(output.counts, { open: 0, blocked: 0, overdue: 0, stale: 0 });
});
add('project-monitor', 'project monitor: empty snapshot reports no data', {}, [],
  output => assert.equal(output.status, 'no_data'));

const socket = await localDockerSocket();
const root = resolve('.data', 'author-fixture');
await mkdir(root, { recursive: true, mode: 0o700 });
const directory = await mkdtemp(join(root, 'native-recipes-'));
const name = `automation-hub-recipes-${randomUUID()}`;
const { DOCKER_HOST, DOCKER_CONTEXT, ...env } = process.env;
const docker = (...args) => run('docker', ['--host', socket, ...args], { timeout: 75_000, maxBuffer: 2_000_000, env });
let container;
try {
  const fixture = join(directory, 'recipes.json');
  await writeFile(fixture, JSON.stringify(cases.map(item => item.workflow)), { mode: 0o600 });
  container = (await docker('run', '-d', '--pull', 'never', '--network', 'none', '--name', name,
    '-e', 'N8N_DIAGNOSTICS_ENABLED=false', '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
    '-e', 'N8N_PERSONALIZATION_ENABLED=false', '-e', 'N8N_RUNNERS_ENABLED=true',
    '--entrypoint', 'sh', verifiedImage, '-c', 'sleep 3600')).trim();
  const [inspection] = JSON.parse(await docker('inspect', container));
  assert.equal(inspection.Name, `/${name}`);
  assert.equal(inspection.HostConfig.NetworkMode, 'none');
  assert.deepEqual(inspection.Mounts, []);
  console.log(`Disposable pinned n8n ${await docker('exec', container, 'n8n', '--version')}`.trim());
  await docker('cp', fixture, `${container}:/tmp/recipes.json`);
  await docker('exec', '-u', 'root', container, 'chown', 'node:node', '/tmp/recipes.json');
  await docker('exec', container, 'n8n', 'import:workflow', '--input=/tmp/recipes.json');
  await docker('exec', container, 'n8n', 'export:workflow', '--all', '--output=/tmp/imported.json');
  const persisted = JSON.parse(await docker('exec', container, 'cat', '/tmp/imported.json'));
  assert.equal(persisted.length, cases.length);
  assert(persisted.every(workflow => workflow.active === false));
  for (const { name: caseName, workflow, verify } of cases) {
    const saved = persisted.find(record => record.name === workflow.name);
    assert(saved?.id, `${caseName}: n8n did not assign an ID to the imported workflow.`);
    const raw = await docker('exec', container, 'n8n', 'execute', `--id=${saved.id}`, '--rawOutput');
    const start = raw.search(/^\{\s*$/m);
    assert(start >= 0, `${caseName}: n8n did not return execution output.`);
    const execution = JSON.parse(raw.slice(start, raw.lastIndexOf('}') + 1));
    assert.equal(execution.status, 'success', `${caseName}: ${execution.data?.resultData?.error?.message}`);
    const runData = execution.data.resultData.runData;
    assert.deepEqual(Object.keys(runData), workflow.nodes.map(node => node.name));
    verify(runData[workflow.nodes.at(-1).name][0].data.main[0][0].json);
    console.log(`PASS ${caseName}`);
  }
  await docker('exec', container, 'n8n', 'export:workflow', '--all', '--output=/tmp/imported.json');
  assert(JSON.parse(await docker('exec', container, 'cat', '/tmp/imported.json')).every(workflow => workflow.active === false));
} finally {
  try { if (container) await docker('rm', '-f', '-v', container); }
  finally { await rm(directory, { recursive: true, force: true }); }
}
