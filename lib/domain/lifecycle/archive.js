export function shouldArchiveMemory(row, { nowSec, threshold, calcTau }) {
  if (!row.last_confidence_update) return false;
  const deltaDays = (nowSec - row.last_confidence_update) / 86400;
  const tau = calcTau(row.hit_count, row.base_tau);
  return Number(row.confidence || 0) * Math.exp(-deltaDays / tau) < threshold;
}
