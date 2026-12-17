"use strict";

const { classifyQualityScope } = require("./quality/quality-scope.js");

// Current Core coverage and historical Engine inventory are different sets.
function summarizeManagedRows(coreRows, confidenceRows, identities = []) {
  const coreIds = new Set(coreRows.map(row => String(row.id)));
  const current = confidenceRows.filter(row => coreIds.has(String(row.chunk_id)));
  const tracked = new Set(current.map(row => String(row.chunk_id)));
  const missing = coreRows.filter(row => !tracked.has(String(row.id)));
  const scopes = missing.map(row => row.path ? classifyQualityScope(row.path) : null);
  const lifecycleMissing = scopes.filter(scope => scope?.owner === "memory_engine_lifecycle").length;
  const unclassifiedMissing = scopes.filter(scope => !scope || scope.owner === "unknown").length;
  const average = key => current.length
    ? Math.round(current.reduce((sum, row) => sum + Number(row[key] || 0), 0) / current.length * 10000) / 10000 : 0;
  const categories = new Map();
  for (const row of current.filter(row => !Number(row.is_archived))) {
    categories.set(row.category, (categories.get(row.category) || 0) + 1);
  }
  return {
    chunks_total: coreIds.size,
    confidence_tracked: tracked.size,
    engine_confidence_total: confidenceRows.length,
    engine_confidence_orphaned: confidenceRows.filter(row => !coreIds.has(String(row.chunk_id))).length,
    chunks_missing_confidence: coreIds.size - tracked.size,
    chunks_missing_confidence_lifecycle: lifecycleMissing,
    chunks_missing_confidence_unclassified: unclassifiedMissing,
    chunks_missing_confidence_outside_lifecycle: missing.length - lifecycleMissing - unclassifiedMissing,
    identity_unknown_legacy: identities.filter(row => row.state === "unknown_legacy").length,
    archived: current.filter(row => Number(row.is_archived)).length,
    protected: current.filter(row => Number(row.is_protected)).length,
    conflicted: current.filter(row => Number(row.conflict_flag)).length,
    avg_confidence: average("confidence"), avg_tau: average("base_tau"), avg_hits: average("hit_count"),
    by_category: [...categories].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count),
  };
}

function readManagedRows(coreDb, engineDb) {
  const coreRows = coreDb.prepare("SELECT id, path FROM chunks").all();
  const tables = new Set(engineDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
  const confidenceRows = tables.has("memory_confidence")
    ? engineDb.prepare("SELECT * FROM memory_confidence").all() : [];
  const identities = tables.has("memory_identity")
    ? engineDb.prepare("SELECT * FROM memory_identity").all() : [];
  return { coreRows, confidenceRows, identities };
}

function collectManagedStatus(coreDb, engineDb) {
  const rows = readManagedRows(coreDb, engineDb);
  return summarizeManagedRows(rows.coreRows, rows.confidenceRows, rows.identities);
}

function currentIdentities({ coreRows, confidenceRows, identities }) {
  const coreIds = new Set(coreRows.map(row => String(row.id)));
  const managed = new Map(confidenceRows.filter(row => !Number(row.is_archived))
    .map(row => [String(row.chunk_id), row]));
  return identities.filter(row => ["active", "recovered"].includes(row.state)
    && coreIds.has(String(row.core_chunk_id_snapshot))
    && String(managed.get(String(row.core_chunk_id_snapshot))?.entity_id || "") === String(row.entity_id));
}

async function collectLanceStatus(table, rows, signal) {
  const { embeddingFingerprint } = require("./db/stable-memory-identity.cjs");
  signal?.throwIfAborted();
  const schema = await table.schema();
  signal?.throwIfAborted();
  const names = new Set(schema.fields.map(field => field.name));
  const count = await table.countRows();
  signal?.throwIfAborted();
  const select = ["id", "vector", "embedding_fingerprint"].filter(name => names.has(name));
  const lanceRows = count ? await table.query().select(select).limit(count).toArray() : [];
  signal?.throwIfAborted();
  const byId = new Map();
  for (const row of lanceRows) {
    const key = String(row.id);
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key).push(row);
  }
  const eligible = currentIdentities(rows);
  const currentIds = new Set(rows.coreRows.map(row => String(row.id)));
  const entityIds = new Set(eligible.map(row => String(row.entity_id)));
  let covered = 0, verified = 0, conflicts = 0, duplicates = 0;
  for (const identity of eligible) {
    const members = [...new Set([String(identity.entity_id), String(identity.core_chunk_id_snapshot)])]
      .flatMap(id => byId.get(id) || []);
    if (!members.length) continue;
    covered++;
    duplicates += Math.max(0, members.length - 1);
    const expected = identity.embedding_fingerprint;
    if (!expected) continue;
    if (members.every(row => row.embedding_fingerprint === expected
      && embeddingFingerprint(Array.from(row.vector || [])) === expected)) verified++;
    else conflicts++;
  }
  return {
    lance_rows: count, lance_eligible: eligible.length, lance_covered: covered,
    lance_missing: eligible.length - covered, lance_verified: verified,
    lance_unverified: covered - verified - conflicts, lance_conflicts: conflicts,
    lance_duplicate_members: duplicates,
    lance_unmapped_rows: lanceRows.filter(row => !currentIds.has(String(row.id)) && !entityIds.has(String(row.id))).length,
    lance_membership_complete: covered === eligible.length,
    lance_validation_complete: verified === eligible.length,
  };
}

module.exports = { summarizeManagedRows, readManagedRows, collectManagedStatus, currentIdentities, collectLanceStatus };
