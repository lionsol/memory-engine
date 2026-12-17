import { calcDecayedBaseConfidence } from "../domain/confidence/decay.js";
import { buildLiteralPrefixGlob, resolveExactOrUniquePrefixRows } from "../id-prefix-resolution.js";

export function updateMemory({ withEngineDb, categoryMap }, { chunkId, category, hit, isProtected, nowSec }) {
  const lookupId = typeof chunkId === "string" ? chunkId.trim() : "";
  if (!lookupId) return { outcome: "invalid_id" };
  return withEngineDb(db => {
    const exact = db.prepare([
      "SELECT chunk_id FROM memory_confidence",
      "WHERE chunk_id = ? AND COALESCE(is_archived, 0) = 0",
      "LIMIT 1",
    ].join(" ")).all(lookupId)
      .find(row => String(row?.chunk_id ?? "") === lookupId);
    const matches = exact
      ? [exact]
      : db.prepare([
        "SELECT chunk_id FROM memory_confidence",
        "WHERE chunk_id GLOB ? AND COALESCE(is_archived, 0) = 0",
        "ORDER BY chunk_id ASC",
        "LIMIT 2",
      ].join(" ")).all(buildLiteralPrefixGlob(lookupId));
    const resolution = resolveExactOrUniquePrefixRows(matches, lookupId, "chunk_id");
    if (resolution.status === "not_found" || resolution.status === "invalid") {
      return { outcome: "not_found" };
    }
    if (resolution.status === "ambiguous") {
      return {
        outcome: "ambiguous",
        matches: resolution.matches.map(row => String(row.chunk_id)),
      };
    }
    const fullId = String(resolution.row.chunk_id);
    const current = db.prepare([
      "SELECT chunk_id, initial_confidence, confidence, last_confidence_update,",
      "base_tau, hit_count, is_archived, is_protected, conflict_flag, category",
      "FROM memory_confidence",
      "WHERE chunk_id = ?",
      "LIMIT 1",
    ].join(" ")).get(fullId);
    if (!current) return { outcome: "not_found" };

    const sets = [];
    const vals = [];
    const categoryRule = category ? categoryMap[category] : null;
    const hasMutation = Boolean(categoryRule) || Boolean(hit) || isProtected !== undefined;
    if (!hasMutation) return { outcome: "matched", id: fullId };

    const settledConfidence = Number(calcDecayedBaseConfidence(current, nowSec));
    sets.push("confidence = ?", "last_confidence_update = ?");
    vals.push(
      Number.isFinite(settledConfidence) ? settledConfidence : Number(current.confidence || 0),
      nowSec,
    );
    if (categoryRule) {
      sets.push("category = ?", "base_tau = ?");
      vals.push(category, categoryRule.tau);
    }
    if (hit) sets.push("hit_count = hit_count + 1");
    if (isProtected !== undefined) {
      sets.push("is_protected = ?");
      vals.push(isProtected ? 1 : 0);
    }
    vals.push(fullId);
    const updateResult = db.prepare(
      `UPDATE memory_confidence SET ${sets.join(", ")} WHERE chunk_id = ? AND COALESCE(is_archived, 0) = 0`,
    ).run(...vals);
    if (Number(updateResult?.changes || 0) !== 1) {
      return { outcome: "not_found" };
    }
    return { outcome: "matched", id: fullId };
  });
}
