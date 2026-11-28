export async function waitForStablePostgres(probe, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 250;
  const stableReads = options.stableReads ?? 3;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(intervalMs) || intervalMs <= 0
    || !Number.isSafeInteger(stableReads) || stableReads < 1) throw new TypeError('POSTGRES_READINESS_OPTIONS_INVALID');
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const deadline = Date.now() + timeoutMs;
  let previous;
  let consecutive = 0;
  while (Date.now() < deadline) {
    let current;
    try { current = await probe(); } catch { current = null; }
    if (typeof current === 'string' && current.length > 0 && current === previous) consecutive++;
    else { previous = current; consecutive = typeof current === 'string' && current.length > 0 ? 1 : 0; }
    if (consecutive >= stableReads) return;
    await sleep(intervalMs);
  }
  throw new Error('PG_POSTMASTER_DID_NOT_STABILIZE');
}
