export const defaultStartsPerMinute = 30;
const minute = 60_000;

// Use the limiting newest start so tightening the policy waits until enough starts age out.
export function workerStartRetry(db, workerId, limit) {
  const time = Date.now();
  const cutoff = new Date(time - minute).toISOString();
  const start = db.prepare(`
    SELECT transitions.at
    FROM transitions JOIN items ON items.run_id = transitions.run_id AND items.id = transitions.item_id
    WHERE transitions.status = 'running' AND transitions.at > ? AND items.worker = ?
    ORDER BY transitions.at DESC LIMIT 1 OFFSET ?
  `).get(cutoff, workerId, limit - 1);
  if (!start) return null;
  const retryTime = Date.parse(start.at) + minute;
  return {
    retryAt: new Date(retryTime).toISOString(),
    retryAfterSeconds: Math.ceil((retryTime - time) / 1000),
  };
}
