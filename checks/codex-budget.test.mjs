import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { codexBudget, startCodexReservation, utcDay } from '../hub/workers/codex-budget.mjs';
import { openLedger, transact } from '../hub/workers/ledger.mjs';
import { workerRoute } from '../hub/workers/service.mjs';

const exec = promisify(execFile);
const model = 'gpt-5.4-mini-2026-03-17';
const options = {
  dailyCalls: 10, perItemMicroUsd: 401_001, dailyMicroUsd: 401_001,
  pricing: { [model]: {
    inputMicroUsdPerMillion: 1_000_001, outputMicroUsdPerMillion: 5_000_000,
    validThroughUtc: utcDay(Date.now() + 86_400_000),
  } },
};

test('pricing rounds up and budget setup refuses unknown, missing, underpriced or oversized reservations', () => {
  assert.equal(codexBudget(options, model, 200).microUsd, 401_001);
  assert.equal(codexBudget(options, model, 201), null);
  assert.equal(codexBudget(options, 'gpt-5.4-mini', 200), null);
  assert.equal(codexBudget({ ...options, pricing: {} }, model, 200), null);
  assert.equal(codexBudget({ ...options, perItemMicroUsd: 401_000 }, model, 200), null);
  const withPrice = patch => ({ ...options, pricing: { [model]: { ...options.pricing[model], ...patch } } });
  assert.equal(codexBudget(withPrice({ outputMicroUsdPerMillion: 4_499_999 }), model, 200), null);
  assert.equal(codexBudget(withPrice({ validThroughUtc: '2026-02-30' }), model, 200), null);
});

test('separate claim processes share a monetary cap and an active claim consumes its reservation only once', async t => {
  const directory = await realpath(await mkdtemp(join(process.env.WORKER_PROOF_TMP ?? tmpdir(), 'worker-budget-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keys = ['HUB_WORKER_FIXTURES', 'HUB_WORKER_ALLOW_LIVE_CODEX'];
  const env = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  delete process.env.HUB_WORKER_FIXTURES;
  process.env.HUB_WORKER_ALLOW_LIVE_CODEX = '1';
  const executable = join(directory, 'cli-stub');
  const keyFile = join(directory, 'fixture-key');
  await writeFile(executable, '#!/bin/sh\nexit 97\n', { mode: 0o700 });
  await writeFile(keyFile, 'synthetic-fixture-key-never-sent', { mode: 0o600 });
  const policies = {
    version: 1, hosts: [], codex: { ...options, executable, keyFile },
    workers: ['model.alpha', 'model.beta'].map(id => ({
      id, kind: 'codex', description: 'Synthetic model worker', model,
      instruction: '雪'.repeat(350), maxOutputTokens: 200,
    })),
  };
  const send = (method, path, body) => workerRoute({
    method, path: `/api/workers${path}`, body, directory, role: 'runtime',
  });
  const install = value => writeFile(join(directory, 'workers-policy.json'), JSON.stringify(value), { mode: 0o600 });
  await install({ ...policies, codex: { ...policies.codex, pricing: {
    [model]: { ...options.pricing[model], validThroughUtc: utcDay(Date.now() - 86_400_000) },
  } } });
  assert.equal((await send('GET', '/catalog')).workers[0].setup, 'codex_budget_setup_required');
  await install(policies);
  assert.equal((await send('GET', '/catalog')).workers[0].setup, 'ready');

  const input = (id, worker, text) => ({ id, worker, input: { text } });
  await assert.rejects(send('POST', '/runs', { runId: 'oversized', items: [
    input('a', 'model.alpha', '雪'.repeat(350)),
  ] }), { status: 400 });
  await send('POST', '/runs', { runId: 'budget', items: [
    input('a', 'model.alpha', 'ok'), input('b', 'model.beta', 'ok'),
  ] });
  const stepPath = item => `/runs/budget/items/${item}`;
  const child = `
    import assert from 'node:assert/strict';
    import { openLedger, transact } from ${JSON.stringify(new URL('../hub/workers/ledger.mjs', import.meta.url).href)};
    import { startCodexReservation } from ${JSON.stringify(new URL('../hub/workers/codex-budget.mjs', import.meta.url).href)};
    import { workerRoute } from ${JSON.stringify(new URL('../hub/workers/service.mjs', import.meta.url).href)};
    const [directory, path, itemId, validThrough] = process.argv.slice(1);
    let authorizationChecked = false;
    try {
      const { item } = await workerRoute({
        method: 'POST', path: '/api/workers' + path + '/step', role: 'runtime', body: { revision: 0 }, directory,
        emit(event) {
          if (event.runId !== 'budget' || event.itemId !== itemId || event.status !== 'running') return;
          const { db } = openLedger(directory);
          try {
            const { claim } = db.prepare('SELECT claim FROM model_reservations WHERE item_id = ?').get(itemId);
            const consume = expiry => transact(db, () => startCodexReservation(db, claim, expiry));
            assert.equal(consume('2000-01-01'), false);
            assert.equal(consume(validThrough), true);
            assert.equal(consume(validThrough), false);
            authorizationChecked = true;
          } finally {
            db.close();
          }
        },
      });
      assert.equal(authorizationChecked, true);
      console.log(item.error.code);
    } catch (error) { console.log(error.code); }
  `;
  const race = await Promise.all(['a', 'b'].map(item => exec(process.execPath, [
    '--input-type=module', '-e', child, directory, stepPath(item), item, options.pricing[model].validThroughUtc,
  ], { env: { HUB_WORKER_ALLOW_LIVE_CODEX: '1' }, timeout: 10_000 })));
  assert.deepEqual(race.map(result => result.stdout.trim()).sort(), ['CODEX_EXEC_FAILED', 'WORKER_MODEL_BUDGET']);
  const claimed = race[0].stdout.trim() === 'CODEX_EXEC_FAILED' ? 'a' : 'b';
  const replay = await send('POST', `${stepPath(claimed)}/step`, { revision: 0 });
  assert.equal(replay.item.attempt, 1);
  const { db } = openLedger(directory);
  try {
    const rows = db.prepare('SELECT claim, item_id, micro_usd, started_at FROM model_reservations').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].item_id, claimed);
    assert.equal(rows[0].micro_usd, 401_001);
    assert.equal(rows[0].started_at.slice(0, 10), utcDay());
    assert.equal(transact(db, () => startCodexReservation(db, rows[0].claim, options.pricing[model].validThroughUtc)), false);
    db.prepare('UPDATE model_budget SET calls = calls + 1 WHERE day = ?').run(utcDay());
  } finally {
    db.close();
  }
  const remaining = claimed === 'a' ? 'b' : 'a';
  await assert.rejects(send('POST', `${stepPath(remaining)}/step`, { revision: 0 }), {
    status: 429, code: 'WORKER_MODEL_BUDGET', message: /legacy model calls/,
  });
});
