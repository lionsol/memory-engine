// Calibrated only for the two-channel, Top-3 explicit search experiment.
function normalize(rows) {
  if (!rows?.length) return null;
  const scores = new Map();
  let min = Infinity, max = -Infinity;
  for (const { id, semantic_score: score } of rows) {
    if (!id || scores.has(id) || !Number.isFinite(score)) return null;
    min = Math.min(min, score);
    max = Math.max(max, score);
    scores.set(id, score);
  }
  if (!Number.isFinite(max - min)) return null;
  for (const [id, score] of scores) {
    scores.set(id, min === max ? 0.5 : (score - min) / (max - min));
  }
  return { scores, max };
}

export function adaptiveFusion(channels, fused) {
  if (Object.values(channels).filter(rows => rows?.length).length !== 2) return null;
  const vector = normalize(channels.vector);
  const lexical = normalize(channels.fts);
  if (!vector || !lexical) return null;

  const weak = vector.max < 0.1;
  const items = new Map(fused.map(item => [item.id, item]));
  const ids = new Set([...vector.scores.keys(), ...lexical.scores.keys()]);
  if (ids.size !== items.size) return null;
  const candidates = [];
  // Map iteration preserves vector order first, then previously unseen FTS IDs.
  for (const id of ids) {
    const item = items.get(id);
    if (!item) return null;
    const semanticScore = (weak ? 0.5 : 0.7) * (vector.scores.get(id) ?? 0)
      + (weak ? 0.5 : 0.3) * (lexical.scores.get(id) ?? 0);
    const boost = item.categoryBoost + item.recencyBoost + item.confidenceBoost + item.externalBoost;
    const total = semanticScore + (item.rrfScore + Math.round(boost * 10000) / 10000);
    if (!Number.isFinite(total)) return null;
    candidates.push({ ...item, semanticScore, finalScore: Number(total.toFixed(4)) });
  }
  return { candidates, vectorWeight: weak ? 0.5 : 0.7 };
}

export function rerankDecision(strategy, sorted, applied) {
  if (!applied) return "unsupported_channels";
  if (strategy === "fast") return "fast";
  if (strategy === "accurate") return "rerank";
  if (strategy !== "balanced") return "disabled";
  if (sorted.length < 4) return "small_pool";
  const margin = Math.round((sorted[0].finalScore - sorted[3].finalScore) * 10000);
  return margin < 3500 ? "rerank" : "high_margin";
}
