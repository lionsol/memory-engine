import { getCanonicalMemoriesByIds } from "../../canonical/read-adapter.js";
import { projectHybridResultFromCanonical } from "./canonical-result.js";

const CANONICAL_RESULT_FAILURE_REASONS = [
  "core_not_found",
  "core_ambiguous",
  "core_malformed",
  "engine_ambiguous",
  "engine_malformed",
  "invalid_db_topology",
];

function createCanonicalResultProjectionSummary(requestedCount) {
  return {
    attempted: true,
    requested_count: requestedCount,
    resolved_count: 0,
    dropped_count: 0,
    dropped_reasons: Object.fromEntries([
      ...CANONICAL_RESULT_FAILURE_REASONS,
    ].map(reason => [reason, 0])),
    category_mismatch_count: 0,
    path_mismatch_count: 0,
    management_mismatch_count: 0,
  };
}

function recordCanonicalDrop(summary, reason) {
  const normalizedReason = CANONICAL_RESULT_FAILURE_REASONS.includes(reason)
    ? reason
    : "core_malformed";
  summary.dropped_count += 1;
  summary.dropped_reasons[normalizedReason] += 1;
}

function projectCanonicalHybridResults(servedCandidates, { withCoreDb, withEngineDb, onCanonical }) {
  const summary = createCanonicalResultProjectionSummary(servedCandidates.length);
  const batch = getCanonicalMemoriesByIds(
    servedCandidates.map(item => item.id),
    { withCoreDb, withEngineDb },
  );
  if (!batch.ok) {
    const reason = batch.reason || "core_malformed";
    summary.dropped_count = servedCandidates.length;
    if (summary.dropped_reasons[reason] === undefined) summary.dropped_reasons[reason] = 0;
    summary.dropped_reasons[reason] += servedCandidates.length;
    return { results: [], summary, failed: true };
  }

  const results = [];
  for (const [index, item] of servedCandidates.entries()) {
    const resolved = batch.results[index];
    if (!resolved?.ok || !resolved.memory) {
      recordCanonicalDrop(summary, resolved?.reason);
      continue;
    }

    const canonical = resolved.memory;
    if (item.category !== canonical.classification.category) summary.category_mismatch_count += 1;
    if ((item.path || "") !== (canonical.source.path || "")) summary.path_mismatch_count += 1;
    const canonicalMode = canonical.lifecycle.management === "managed" ? "managed" : "external";
    if (item.confidence_mode !== canonicalMode) summary.management_mismatch_count += 1;

    let result;
    try {
      result = projectHybridResultFromCanonical(item, canonical);
    } catch {
      recordCanonicalDrop(summary, "core_malformed");
      continue;
    }
    onCanonical?.(result, canonical);
    results.push(result);
    summary.resolved_count += 1;
  }
  return { results, summary };
}

export function fillCanonicalHybridResults(candidates, topK, dbAccess, requestBudget) {
  const first = projectCanonicalHybridResults(candidates.slice(0, topK), dbAccess);
  const remaining = topK - first.results.length;
  if (remaining <= 0 || candidates.length <= topK || first.failed) return first;

  requestBudget?.throwIfCancelled("before_canonical_backfill");
  const reserve = candidates.slice(topK, topK * 2);
  const backfill = projectCanonicalHybridResults(reserve, dbAccess);
  requestBudget?.throwIfCancelled("after_canonical_backfill");
  const additional = backfill.results.slice(0, remaining);
  const summary = first.summary;
  for (const key of [
    "requested_count", "resolved_count", "dropped_count", "category_mismatch_count",
    "path_mismatch_count", "management_mismatch_count",
  ]) {
    summary[key] += backfill.summary[key];
  }
  for (const [reason, count] of Object.entries(backfill.summary.dropped_reasons)) {
    summary.dropped_reasons[reason] = (summary.dropped_reasons[reason] || 0) + count;
  }
  summary.backfill_served_count = additional.length;
  return { results: [...first.results, ...additional], summary };
}
