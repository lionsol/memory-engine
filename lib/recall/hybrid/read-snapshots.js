const CONFIDENCE_SQL = "SELECT chunk_id, confidence, last_confidence_update, base_tau, hit_count, is_protected, conflict_flag, category, is_archived FROM memory_confidence";

// Keep the projection and positional decoding together. SQLite array rows avoid
// repeated column-name decoding. Object-only adapters retain their original path.
export function readConfidenceRows(db) {
  const statement = db.prepare(CONFIDENCE_SQL);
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

// Only existence is consumed by the two access decisions. In SQLite's binary
// ordering, all text lies between the empty string and the empty blob.
// Keep NULL separate and retain the original value for the JS classifiers.
export function readCoreInvariantRows(db) {
  if (db.readonly !== true || typeof db.pragma !== "function") return readCoreIdRows(db);
  return db.prepare(`
    SELECT id FROM chunks
    WHERE id IS NULL
    UNION ALL SELECT id FROM chunks WHERE id COLLATE BINARY < ''
    UNION ALL SELECT id FROM chunks WHERE id COLLATE BINARY >= x''
    LIMIT 1`).all();
}

function indexedConfidenceReader(db) {
  // A single-column primary key guarantees the same identity semantics as Map.
  // The explicit binary comparison also prevents case-folded lookups.
  const columns = db.pragma("table_info(memory_confidence)");
  const keys = columns.filter(c => c.pk);
  if (keys.length !== 1 || keys[0].name !== "chunk_id" || keys[0].type.toUpperCase() !== "TEXT"
      || !columns.some(c => c.name === "is_archived" && c.type.toUpperCase() === "INTEGER")) return null;
  const invalid = db.prepare(`
    SELECT chunk_id FROM memory_confidence
    WHERE chunk_id IS NULL
    UNION ALL SELECT chunk_id FROM memory_confidence WHERE chunk_id COLLATE BINARY < ''
    UNION ALL SELECT chunk_id FROM memory_confidence WHERE chunk_id COLLATE BINARY >= x''
    LIMIT 1`).all();
  if (invalid.length) return null;

  const archived = db.prepare(`
    SELECT chunk_id FROM memory_confidence
    WHERE is_archived < 0
    UNION ALL SELECT chunk_id FROM memory_confidence WHERE is_archived > 0`);
  // Validate the projection during setup, even when all channels are skipped.
  db.prepare(CONFIDENCE_SQL + " LIMIT 0");
  return {
    archivedIds: () => archived.pluck(true).all(),
    forIds(ids) {
      const keys = [...new Set(ids.filter(id => typeof id === "string"))];
      const rows = new Map();
      for (let i = 0; i < keys.length; i += 256) {
        const batch = keys.slice(i, i + 256);
        const params = batch.map(() => "?").join(",");
        const stmt = db.prepare(CONFIDENCE_SQL + " WHERE chunk_id COLLATE BINARY IN (" + params + ")");
        for (const row of stmt.all(...batch)) rows.set(row.chunk_id, row);
      }
      return rows;
    },
  };
}

export function openConfidenceSnapshot(db, dedicated) {
  // Never borrow an outer transaction or hold a rollback-journal lock across
  // async vector work. The owner releases this WAL snapshot before selection.
  if (dedicated === true && db.readonly === true && !db.inTransaction
      && db.pragma("journal_mode", { simple: true }) === "wal") {
    db.exec("BEGIN DEFERRED");
    let retained = false;
    try {
      const confidenceMap = indexedConfidenceReader(db);
      if (confidenceMap) {
        retained = true;
        return { confidenceMap, invariantRows: [], close: () => db.exec("ROLLBACK") };
      }
    } finally {
      if (!retained) db.exec("ROLLBACK");
    }
  }
  const invariantRows = readConfidenceRows(db);
  const confidenceMap = new Map();
  for (const row of invariantRows) confidenceMap.set(row.chunk_id, row);
  return { confidenceMap, invariantRows };
}
