// Explicit rehearsals only: none of these commands uses a personal n8n workspace.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const groups = new Map([
  ['discovery', {
    proves: 'External n8n edits and runs, distinct versions, timezone behavior and offline observation',
    commands: [['checks/n8n-live.mjs']],
  }],
  ['studio', {
    proves: 'Editable briefs, exact revision selection and per-criterion evidence in the built UI',
    commands: [['--test', 'checks/authoring-recipes-browser.mjs', 'checks/criterion-evidence-browser.mjs',
      'checks/studio-source-context.test.mjs'], ['checks/author-proof.mjs', '--first-use']],
  }],
  ['http', {
    proves: 'Expected HTTP writes, their cardinality and native output assertions',
    commands: [['--test', '--test-concurrency=1', 'checks/studio-http.test.mjs', 'checks/studio-invocations.test.mjs',
      'checks/studio-polling.test.mjs']],
  }],
  ['credentials', {
    proves: 'Isolated testing, inactive credential setup and authenticated native execution',
    commands: [['checks/author-credentials-live.mjs', '--browser']],
  }],
  ['ingress', {
    proves: 'Actual webhook auth, multipart input and callback continuation after restart',
    commands: [['checks/native-ingress.mjs']],
  }],
  ['artifacts', {
    proves: 'Bounded polling, binary transformation, authorized delivery and independent destination readback',
    commands: [['checks/async-pipeline.mjs'], ['checks/transfers/rehearse.mjs'], ['checks/transfers/worker-n8n.mjs']],
  }],
  ['handoff', {
    proves: 'Local account takeover, approval, exact resume and a test-site receipt',
    commands: [['checks/browser-session-live.mjs'], ['checks/workers-journeys.mjs']],
  }],
  ['batch', {
    proves: '320-item partial failure, cancellation, selective recovery and restart',
    commands: [['checks/batch/run.mjs']],
  }],
  ['publication', {
    proves: 'Fixture Codex authoring, native publication, drift detection, cutover and rollback',
    commands: [['checks/author-proof.mjs', '--fixture-codex', '--browser']],
  }],
  ['models', {
    proves: 'OpenAI-compatible and Anthropic-style HTTP requests with separate credentials, rate limits and native output readback',
    commands: [['checks/model-endpoints.mjs']],
  }],
  ['providers', {
    proves: 'Provider CLI editing, exact workflow grants in the UI and isolated native tests',
    commands: [['--test', 'checks/author-provider.test.mjs', 'checks/provider-enrollment.test.mjs']],
  }],
  ['knowledge', {
    proves: 'Operator-only note retrieval, review in Settings and stale handoff rejection',
    commands: [['--test', 'checks/obsidian.test.mjs'], ['checks/obsidian-browser.mjs']],
  }],
  ['reporting', {
    proves: 'Authenticated, read-only delivery, lost acknowledgements and replay',
    commands: [['--test', 'checks/grokbot.test.mjs', 'checks/reporter-recovery.test.mjs'], ['checks/reporting-browser.mjs']],
  }],
  ['remote', {
    proves: 'Remote TLS workers, held local items, reconnect and reporting in isolated containers',
    commands: [['checks/remote-rehearsal.mjs'], ['checks/remote-authoring.mjs']],
  }],
  ['restore', {
    proves: 'Separate restoration of Hub state and encrypted n8n data, including a compatible upgrade',
    commands: [['--test', 'checks/backup-hub.test.mjs', 'checks/backup-n8n.test.mjs']],
  }],
]);
const args = process.argv.slice(2);
const root = fileURLToPath(new URL('..', import.meta.url));
if (!args.length || (args.length === 1 && args[0] === '--list')) {
  for (const [name, group] of groups) console.log(`${name.padEnd(12)} ${group.proves}`);
} else {
  const selected = args.length === 1 && args[0] === '--all' ? [...groups.keys()] : [...new Set(args)];
  if (selected.some(name => !groups.has(name))) {
    console.error('Unknown acceptance group. Use --list, --all or one or more listed names.');
    process.exit(2);
  }
  const env = { ...process.env };
  // A shell configured for live authoring or delivery must still run only the rehearsals.
  for (const key of Object.keys(env)) {
    if (key.startsWith('HUB_') || key.startsWith('GROKBOT_')) delete env[key];
  }
  env.HUB_CHECK_PROVIDER_BROWSER = '1';
  env.HUB_CHECK_PROVIDER_NATIVE = '1';
  env.HUB_STUDIO_PROOF = '1';
  env.HUB_STUDIO_CONTEXT_PROOF = '1';
  env.HUB_CHECK_N8N_UPGRADE = '1';
  function run(command, argv) {
    const result = spawnSync(command, argv, {cwd:root, env, stdio:'inherit'});
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  run('npm', ['run','build']);
  for (const name of selected) {
    const {proves, commands} = groups.get(name);
    console.log(`\n${name}: ${proves}`);
    for (const command of commands) run(process.execPath, command);
    console.log(`PASS ${name}`);
  }
}
