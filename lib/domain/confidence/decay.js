export function calcTau(hits, baseTau) {
  if (baseTau >= 365.0) return baseTau;
  return baseTau + (365.0 - baseTau) * (1 - Math.exp(-0.3 * hits));
}

export function calcDecayedBaseConfidence(row, now) {
  if (row?.is_protected) return row.confidence;
  if (!row?.last_confidence_update) {
    return row?.confidence;
  }
  const deltaDays = Math.max(0, now - row.last_confidence_update) / 86400;
  const tau = calcTau(row.hit_count, row.base_tau);
  return Math.max(0, row.confidence * Math.exp(-deltaDays / tau));
}
