import { assignStableMemoryIdentity, isStableMemoryIdentityReady } from "../../db/stable-memory-identity.cjs";
import { createAddPropagationCounters } from "./add-result.js";

export function propagateAddMetadata({ runEngineDb, getEmbeddingModel }, binding, nowSec) {
  const { newCoreRows, fileRel, conf, tau, isProtected, cat } = binding;
  const engineCounters = createAddPropagationCounters(newCoreRows.length);
  const stableIdentityByCoreId = new Map();
  let stableIdentityState = "unmigrated";
  try {
    runEngineDb(db => {
      const exists = db.prepare("SELECT 1 FROM memory_confidence WHERE chunk_id = ? LIMIT 1");
      const engineRowsToInsert = [];
      for (const row of newCoreRows) {
        if (exists.get(row.id)) engineCounters.engine_existing += 1;
        else engineRowsToInsert.push(row);
      }
      const stableIdentitySupported = isStableMemoryIdentityReady(db);
      stableIdentityState = stableIdentitySupported ? "migrated" : "unmigrated";
      if (stableIdentitySupported) {
        const txn = db.transaction(() => {
          for (const row of newCoreRows) {
            const assignment = assignStableMemoryIdentity(db, {
              skipSchema: true,
              chunkId: row.id,
              path: fileRel,
              source: "core",
              text: row.text,
              initialConfidence: conf,
              confidence: conf,
              lastConfidenceUpdate: nowSec,
              baseTau: tau,
              isProtected,
              category: cat,
              embeddingModel: getEmbeddingModel(),
              operation: "create",
            });
            stableIdentityByCoreId.set(String(row.id), assignment.entity);
          }
        });
        txn();
      } else if (engineRowsToInsert.length > 0) {
        const insert = db.prepare([
          "INSERT INTO memory_confidence",
          "(chunk_id, initial_confidence, confidence, last_confidence_update,",
          "base_tau, hit_count, is_archived, is_protected, conflict_flag, category)",
          "VALUES (?, ?, ?, ?, ?, 0, 0, ?, 0, ?)"
        ].join(" "));
        const txn = db.transaction(() => {
          for (const row of engineRowsToInsert) {
            insert.run(row.id, conf, conf, nowSec, tau, isProtected ? 1 : 0, cat);
          }
        });
        txn();
      }
    });
    engineCounters.engine_written = newCoreRows.length - engineCounters.engine_existing;
    engineCounters.engine_ready = newCoreRows.length;
    engineCounters.engine_pending = 0;
  } catch (error) {
    console.warn("[memory-engine] canonical add persisted but Engine metadata write failed:", error.message);
    return { succeeded: false, error: error.message, engineCounters, stableIdentityState };
  }
  return { succeeded: true, engineCounters, stableIdentityState, stableIdentityByCoreId };
}
