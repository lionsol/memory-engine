import {
  assignStableMemoryIdentity,
  isStableMemoryIdentityReady,
  markMissingCoreSnapshotsUnknown,
} from "./db/stable-memory-identity.cjs";
import { createIndexedSmartAddMetadataReader } from "./smart-add-index-metadata.js";

const CONFIDENCE_BACKFILL_BATCH_SIZE = 500;
const CONFIDENCE_BACKFILL_LIMIT = 500;

export function createBackfillConfidenceForIndexedChunks({
  catParams,
  inferCategoryFromChunk,
  memoryRoot,
  withCoreDb,
  withEngineDb,
} = {}) {
  if (typeof withCoreDb !== "function" || typeof withEngineDb !== "function") {
    throw new TypeError("confidence backfill requires withCoreDb and withEngineDb");
  }

  return function backfillConfidenceForIndexedChunks(nowSec, access = {}) {
    const coreDbWrapper = access.withCoreDb || withCoreDb;
    const engineDbWrapper = access.withEngineDb || withEngineDb;
    // Do not apply the limit here: existing Engine rows must be filtered first.
    const coreRows = coreDbWrapper(db => {
      const columns = memoryRoot ? db.prepare("PRAGMA table_info(chunks)").all() : [];
      const hasLineRange = ["start_line", "end_line"].every(name => (
        columns.some(column => column.name === name)
      ));
      const lineRange = hasLineRange ? ", c.start_line, c.end_line" : "";
      return db.prepare(`
        SELECT c.id, c.path, c.text${lineRange}
        FROM chunks c
        WHERE c.path LIKE 'memory/smart-add/%'
           OR c.path LIKE 'memory/episodes/%'
        ORDER BY c.updated_at DESC
      `).all();
    });
    if (coreRows.length === 0) {
      return engineDbWrapper(db => {
        const stableIdentityReady = isStableMemoryIdentityReady(db);
        const lifecycle = stableIdentityReady
          ? markMissingCoreSnapshotsUnknown(db, [], { nowSec })
          : { changed: 0 };
        return {
          scanned: 0,
          inserted: 0,
          stable_identity_state: stableIdentityReady ? "migrated" : "unmigrated",
          unknown_reindexed: lifecycle.changed,
        };
      });
    }

    return engineDbWrapper(db => {
      const stableIdentityReady = isStableMemoryIdentityReady(db);
      const lifecycle = stableIdentityReady
        ? markMissingCoreSnapshotsUnknown(db, coreRows.map(row => row.id), { nowSec })
        : { changed: 0, entityIds: [] };
      const existingIds = new Set();
      for (let offset = 0; offset < coreRows.length; offset += CONFIDENCE_BACKFILL_BATCH_SIZE) {
        const batch = coreRows
          .slice(offset, offset + CONFIDENCE_BACKFILL_BATCH_SIZE)
          .map(row => row.id);
        if (batch.length === 0) continue;
        const placeholders = batch.map(() => "?").join(", ");
        const existingRows = db.prepare(`
          SELECT chunk_id
          FROM memory_confidence
          WHERE chunk_id IN (${placeholders})
        `).all(...batch);
        for (const row of existingRows) existingIds.add(row.chunk_id);
        if (stableIdentityReady) {
          // A migrated row may retain the historical Engine chunk_id while
          // its current Core snapshot uses a different id.  The stable
          // snapshot is the authoritative existence check in that case;
          // looking only at memory_confidence.chunk_id would create a second
          // confidence row for the same entity_id.
          const identityRows = db.prepare(`
            SELECT core_chunk_id_snapshot AS chunk_id
            FROM memory_identity
            WHERE core_chunk_id_snapshot IN (${placeholders})
              AND state IN ('active', 'recovered')
          `).all(...batch);
          for (const row of identityRows) existingIds.add(row.chunk_id);
        }
      }

      const rows = coreRows
        .filter(row => !existingIds.has(row.id))
        .slice(0, CONFIDENCE_BACKFILL_LIMIT);
      if (rows.length === 0) {
        return {
          scanned: 0,
          inserted: 0,
          stable_identity_state: stableIdentityReady ? "migrated" : "unmigrated",
          unknown_reindexed: lifecycle.changed,
        };
      }

      const readSmartAddMetadata = createIndexedSmartAddMetadataReader(memoryRoot);
      const pendingRows = rows.map(row => {
        const metadata = readSmartAddMetadata(row);
        const categoryText = metadata?.category ? `Category: ${metadata.category}` : row.text;
        const category = inferCategoryFromChunk(row.path, categoryText);
        return { row, category, isProtected: metadata?.isProtected ?? false };
      });
      let inserted = 0;
      const txn = db.transaction(() => {
        const legacyInsert = stableIdentityReady ? null : db.prepare(`
          INSERT OR IGNORE INTO memory_confidence
            (chunk_id, initial_confidence, confidence, last_confidence_update,
             base_tau, hit_count, is_archived, is_protected, conflict_flag, category)
          VALUES (?, ?, ?, ?, ?, 0, 0, ?, 0, ?)
        `);
        for (const { row, category, isProtected } of pendingRows) {
          const { conf, tau } = catParams(category, isProtected);
          if (stableIdentityReady) {
            const result = assignStableMemoryIdentity(db, {
              skipSchema: true,
              chunkId: row.id,
              path: row.path,
              source: "core",
              text: row.text,
              initialConfidence: conf,
              confidence: conf,
              lastConfidenceUpdate: nowSec,
              baseTau: tau,
              isProtected,
              category,
            });
            if (result.created && result.confidence?.created) inserted += 1;
          } else if (Number(legacyInsert.run(
            row.id,
            conf,
            conf,
            nowSec,
            tau,
            isProtected ? 1 : 0,
            category,
          )?.changes || 0) > 0) {
            inserted += 1;
          }
        }
      });
      txn();
      return {
        scanned: rows.length,
        inserted,
        stable_identity_state: stableIdentityReady ? "migrated" : "unmigrated",
        unknown_reindexed: lifecycle.changed,
      };
    });
  };
}

function changedIndexPaths(previous, current) {
  const changed = [];
  for (const [path, signature] of current) {
    if (previous?.get(path) !== signature) changed.push(path);
  }
  for (const path of previous?.keys() ?? []) {
    if (!current.has(path)) changed.push(path);
  }
  return changed;
}

function runIndexSyncStage(stage, run) {
  try {
    return run();
  } catch (error) {
    if (error instanceof Error && Object.isExtensible(error)) {
      error.index_sync_stage = stage;
    }
    throw error;
  }
}

export function createIndexSyncRuntime({
  memoryRoot,
  watchDirs,
  withCoreDb,
  withEngineDb,
  getSharedMemoryManager,
  collectIndexedFiles,
  readIndexedPathState,
  backfillConfidenceForIndexedChunks,
} = {}) {
  let lastSuccessfulFiles = null;
  let inFlight = null;

  async function runSync(reason, files) {
    const nowSec = Math.floor(Date.now() / 1000);
    const scannedPaths = [...files.keys()];
    const changedPaths = changedIndexPaths(lastSuccessfulFiles, files);
    const needsSync = lastSuccessfulFiles === null || changedPaths.length > 0;
    const readState = stage => runIndexSyncStage(stage, () => (
      withCoreDb(db => readIndexedPathState(db, scannedPaths))
    ));
    const beforeState = readState("core_read_before");
    let synced = false;
    let managerDirtyBefore = null;
    let forceSync = false;
    let failureStage = null;

    if (needsSync) {
      failureStage = "manager_get";
      try {
        const { manager } = (await getSharedMemoryManager()) ?? {};
        if (manager) {
          failureStage = "manager_sync";
          managerDirtyBefore = typeof manager.status === "function" && Boolean(manager.status()?.dirty);
          forceSync = changedPaths.length > 0 && !managerDirtyBefore;
          await manager.sync(forceSync ? { reason, force: true } : { reason });
          lastSuccessfulFiles = files;
          synced = true;
          failureStage = null;
        }
      } catch {
        // Only a successful Manager sync acknowledges the scanned file generation.
      }
    }

    const afterState = needsSync ? readState("core_read_after") : beforeState;
    const backfill = runIndexSyncStage("engine_backfill", () => (
      backfillConfidenceForIndexedChunks(nowSec, { withCoreDb, withEngineDb })
    ));
    return {
      synced,
      reason: synced ? reason : (needsSync ? "manager_unavailable" : "fresh"),
      memory_root: memoryRoot,
      watch_dirs: [...watchDirs],
      files: files.size,
      scanned_paths: scannedPaths,
      indexed_paths_before: beforeState.paths,
      indexed_paths_after: afterState.paths,
      skipped_paths: scannedPaths.filter(path => !afterState.paths.includes(path)),
      updated_at: afterState.updatedAt,
      changed_paths: changedPaths,
      manager_dirty_before: synced ? managerDirtyBefore : null,
      force_sync: synced && forceSync,
      backfill,
      ...(failureStage ? { ok: false, failure_stage: failureStage, retry_pending: true } : {}),
    };
  }

  return async function syncIndexIfNeeded(reason = "autoRecall") {
    const files = new Map(collectIndexedFiles(memoryRoot, watchDirs).map(file => [
      file.relPath, [file.mtimeMs, file.ctimeMs, file.size].join(":"),
    ]));
    if (inFlight) {
      if (changedIndexPaths(inFlight.files, files).length === 0) return inFlight.promise;
      await inFlight.promise.catch(() => {});
      return syncIndexIfNeeded(reason);
    }

    const promise = runSync(reason, files).finally(() => { inFlight = null; });
    inFlight = { files, promise };
    return promise;
  };
}
