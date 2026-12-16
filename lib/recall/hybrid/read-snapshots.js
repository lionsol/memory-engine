// Keep the projection and positional decoding together. SQLite array rows avoid
// repeated column-name decoding. Object-only adapters retain their original path.
export function readConfidenceRows(db) {
  const statement = db.prepare(
    "SELECT chunk_id, confidence, last_confidence_update, base_tau, hit_count, is_protected, conflict_flag, category, is_archived FROM memory_confidence"
  );
  if (typeof statement.raw !== "function") return statement.all();
  return statement.raw(true).all().map(([
    chunk_id, confidence, last_confidence_update, base_tau, hit_count,
    is_protected, conflict_flag, category, is_archived,
  ]) => ({
    chunk_id, confidence, last_confidence_update, base_tau, hit_count,
    is_protected, conflict_flag, category, is_archived,
  }));
}

export function readCoreIdRows(db) {
  const statement = db.prepare("SELECT id FROM chunks");
  if (typeof statement.pluck !== "function") return statement.all();
  // Preserve native ID types for both KG and Recent isolation checks.
  return statement.pluck(true).all().map(id => ({ id }));
}
