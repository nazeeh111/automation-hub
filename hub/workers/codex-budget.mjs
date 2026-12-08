// Only reviewed, immutable Responses snapshots have a known input ceiling.
// https://developers.openai.com/api/docs/models/gpt-5.4-mini
const models = new Map([
  ['gpt-5.4-mini-2026-03-17', { inputTokens: 400_000, inputRateFloor: 750_000, outputRateFloor: 4_500_000 }],
]);
const million = 1_000_000n;
const positive = value => Number.isSafeInteger(value) && value > 0;
export const utcDay = (time = Date.now()) => new Date(time).toISOString().slice(0, 10);
export const fitsCodexInput = (instruction, text) => Buffer.byteLength(instruction) + Buffer.byteLength(text) <= 2048;

export function codexBudget(policy, model, outputTokens) {
  const limits = models.get(model);
  const pricing = policy.pricing?.[model];
  const { perItemMicroUsd, dailyMicroUsd } = policy;
  if (!limits || !pricing || Array.isArray(pricing)
      || !positive(perItemMicroUsd) || !positive(dailyMicroUsd)) return null;
  const { inputMicroUsdPerMillion, outputMicroUsdPerMillion, validThroughUtc } = pricing;
  const expiry = typeof validThroughUtc === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(validThroughUtc)
    ? Date.parse(`${validThroughUtc}T00:00:00Z`) : NaN;
  if (Object.keys(pricing).some(key => !['inputMicroUsdPerMillion', 'outputMicroUsdPerMillion', 'validThroughUtc'].includes(key))
      || !positive(inputMicroUsdPerMillion) || inputMicroUsdPerMillion < limits.inputRateFloor
      || !positive(outputMicroUsdPerMillion) || outputMicroUsdPerMillion < limits.outputRateFloor
      || !Number.isFinite(expiry) || utcDay(expiry) !== validThroughUtc) return null;

  // Price the whole context window, including any provider framing, at the uncached rate.
  const numerator = BigInt(limits.inputTokens) * BigInt(inputMicroUsdPerMillion)
    + BigInt(outputTokens) * BigInt(outputMicroUsdPerMillion);
  const microUsd = (numerator + million - 1n) / million;
  if (microUsd > BigInt(perItemMicroUsd)) return null;
  return {
    inputTokens: limits.inputTokens, inputMicroUsdPerMillion, outputMicroUsdPerMillion,
    validThroughUtc, perItemMicroUsd, dailyMicroUsd, microUsd: Number(microUsd),
  };
}

export function initCodexBudget(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_reservations (
      run_id TEXT NOT NULL, item_id TEXT NOT NULL, claim TEXT NOT NULL UNIQUE,
      day TEXT NOT NULL, model TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
      input_rate INTEGER NOT NULL, output_rate INTEGER NOT NULL, micro_usd INTEGER NOT NULL,
      started_at TEXT,
      PRIMARY KEY (run_id, item_id),
      FOREIGN KEY (run_id, item_id) REFERENCES items(run_id, id)
    );
    CREATE INDEX IF NOT EXISTS model_reservations_by_day ON model_reservations(day);
  `);
}

// Called in the same BEGIN IMMEDIATE transaction as the item claim. Reservations are never refunded.
export function reserveCodexBudget(db, item, claim, options) {
  const day = utcDay();
  const { budget, dailyCalls, model, maxOutputTokens } = options;
  if (!budget || budget.validThroughUtc < day) return 'Live model pricing needs owner review.';
  if (item.attempt !== 0 || db.prepare('SELECT 1 FROM model_reservations WHERE run_id = ? AND item_id = ?')
    .get(item.run_id, item.id)) return 'This item already had a metered attempt.';
  const used = db.prepare('SELECT COUNT(*) AS calls, COALESCE(SUM(micro_usd), 0) AS spend FROM model_reservations WHERE day = ?')
    .get(day);
  const legacy = db.prepare('SELECT calls FROM model_budget WHERE day = ?').get(day)?.calls ?? 0;
  if (legacy !== used.calls) return 'This UTC day has legacy model calls without priced reservations.';
  if (used.calls >= dailyCalls) return 'The live model workers reached their shared UTC daily call limit.';
  if (budget.microUsd > budget.dailyMicroUsd - used.spend) {
    return 'The live model workers cannot fit this reservation within their shared UTC daily spending limit.';
  }
  db.prepare(`
    INSERT INTO model_reservations
      (run_id, item_id, claim, day, model, input_tokens, output_tokens, input_rate, output_rate, micro_usd)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(item.run_id, item.id, claim, day, model, budget.inputTokens, maxOutputTokens,
    budget.inputMicroUsdPerMillion, budget.outputMicroUsdPerMillion, budget.microUsd);
  db.prepare(`
    INSERT INTO model_budget(day, calls) VALUES (?, 1)
    ON CONFLICT(day) DO UPDATE SET calls = calls + 1
  `).run(day);
  return null;
}

// Consume the authorization before any provider request. Failure or process death cannot replay it.
export function startCodexReservation(db, claim, validThroughUtc) {
  const time = Date.now();
  const day = utcDay(time);
  return day <= validThroughUtc && db.prepare(`
    UPDATE model_reservations SET started_at = ?
    WHERE claim = ? AND day = ? AND started_at IS NULL AND EXISTS (
      SELECT 1 FROM items WHERE items.claim = model_reservations.claim AND status = 'running' AND lease_until > ?
    )
  `).run(new Date(time).toISOString(), claim, day, time).changes === 1;
}
