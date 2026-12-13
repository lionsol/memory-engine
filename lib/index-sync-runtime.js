import {
  assignStableMemoryIdentity,
  isStableMemoryIdentityReady,
  markMissingCoreSnapshotsUnknown,
} from "./db/stable-memory-identity.cjs";
import { createIndexedSmartAddMetadataReader } from "./smart-add-index-metadata.js";

const CONFIDENCE_BACKFILL_BATCH_SIZE = 500;
const CONFIDENCE_BACKFILL_LIMIT = 500;
const FULL_BACKFILL_INTERVAL_MS = 15 * 60 * 1000;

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

  let deferredCursor = null;
  const pendingProtection = new Map();

  function withPendingProtection(summary) {
    if (pendingProtection.size === 0) return summary;
    return {
      ...summary,
      protection_pending: pendingProtection.size,
      protection_pending_paths: [...new Set(pendingProtection.values())].sort(),
    };
  }

  return function backfillConfidenceForIndexedChunks(nowSec, access = {}) {
    const coreDbWrapper = access.withCoreDb || withCoreDb;
    const engineDbWrapper = access.withEngineDb || withEngineDb;
    const paths = Array.isArray(access.paths) ? [...new Set(access.paths)] : null;
    const ids = paths?.length === 0 ? [] : coreDbWrapper(db => {
      const scope = paths ? `AND c.path IN (${paths.map(() => "?").join(", ")})` : "";
      return db.prepare(`
        SELECT c.id
        FROM chunks c
        WHERE (c.path LIKE 'memory/smart-add/%' OR c.path LIKE 'memory/episodes/%')
        ${scope}
        ORDER BY c.updated_at DESC, c.id ASC
      `).all(...(paths || [])).map(row => row.id);
    });

    if (pendingProtection.size > 0) {
      const indexedIds = new Set(ids);
      const scopedPaths = paths && new Set(paths);
      for (const [id, path] of pendingProtection) {
        if ((!scopedPaths || scopedPaths.has(path)) && !indexedIds.has(id)) pendingProtection.delete(id);
      }
    }

    const scopeKey = paths ? JSON.stringify([...paths].sort()) : null;
    const cursor = deferredCursor?.scopeKey === scopeKey ? deferredCursor : null;
    // Starting a repair rewinds an ordinary sweep once. Later passes resume it.
    const start = cursor && (!access.repair || cursor.repair)
      ? ids.indexOf(cursor.afterId) + 1
      : 0;
    const { pendingIds, summary } = engineDbWrapper(db => {
      const stableIdentityReady = isStableMemoryIdentityReady(db);
      const lifecycle = stableIdentityReady && paths?.length !== 0
        ? markMissingCoreSnapshotsUnknown(db, ids, { nowSec, paths })
        : { changed: 0 };
      const pendingIds = [];
      for (let offset = start; offset < ids.length && pendingIds.length < CONFIDENCE_BACKFILL_LIMIT;
        offset += CONFIDENCE_BACKFILL_BATCH_SIZE) {
        const batch = ids.slice(offset, offset + CONFIDENCE_BACKFILL_BATCH_SIZE);
        const placeholders = batch.map(() => "?").join(", ");
        const existing = new Set(db.prepare(`
          SELECT chunk_id
          FROM memory_confidence
          WHERE chunk_id IN (${placeholders})
        `).all(...batch).map(row => row.chunk_id));
        if (stableIdentityReady) {
          // A migrated row may retain the historical Engine chunk_id.
          const matches = db.prepare(`
            SELECT core_chunk_id_snapshot AS chunk_id
            FROM memory_identity
            WHERE core_chunk_id_snapshot IN (${placeholders})
              AND state IN ('active', 'recovered')
          `).all(...batch);
          for (const row of matches) existing.add(row.chunk_id);
        }
        for (const id of existing) pendingProtection.delete(id);
        pendingIds.push(...batch.filter(id => !existing.has(id)));
      }
      return {
        pendingIds: pendingIds.slice(0, CONFIDENCE_BACKFILL_LIMIT),
        summary: {
          scanned: 0,
          inserted: 0,
          stable_identity_state: stableIdentityReady ? "migrated" : "unmigrated",
          unknown_reindexed: lifecycle.changed,
        },
      };
    });
    if (pendingIds.length === 0) {
      deferredCursor = null;
      return withPendingProtection(summary);
    }

    const rows = coreDbWrapper(db => {
      const columns = memoryRoot ? db.prepare("PRAGMA table_info(chunks)").all() : [];
      const hasLineRange = ["start_line", "end_line"].every(name => (
        columns.some(column => column.name === name)
      ));
      const lineRange = hasLineRange ? ", c.start_line, c.end_line" : "";
      const placeholders = pendingIds.map(() => "?").join(", ");
      return db.prepare(`
        SELECT c.id, c.path, c.text${lineRange}
        FROM chunks c
        WHERE c.id IN (${placeholders})
        ORDER BY c.updated_at DESC, c.id ASC
      `).all(...pendingIds);
    });
    const readSmartAddMetadata = createIndexedSmartAddMetadataReader(memoryRoot);
    const pendingRows = [];
    let deferredInBatch = false;
    for (const row of rows) {
      const metadata = readSmartAddMetadata(row);
      if (row.path.startsWith("memory/smart-add/") && metadata === null) {
        pendingProtection.set(row.id, row.path);
        deferredInBatch = true;
        continue;
      }
      const categoryText = metadata?.category ? `Category: ${metadata.category}` : row.text;
      const category = inferCategoryFromChunk(row.path, categoryText);
      pendingRows.push({ row, category, isProtected: metadata?.isProtected ?? false });
    }

    const result = pendingRows.length === 0 ? summary : engineDbWrapper(db => {
      const stableIdentityReady = isStableMemoryIdentityReady(db);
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
        ...summary,
        inserted,
        stable_identity_state: stableIdentityReady ? "migrated" : "unmigrated",
      };
    });
    for (const { row } of pendingRows) pendingProtection.delete(row.id);
    // Advance past deferred rows within this sweep. The next sweep can reassess them.
    deferredCursor = deferredInBatch && pendingIds.length === CONFIDENCE_BACKFILL_LIMIT
      ? { scopeKey, afterId: pendingIds.at(-1), repair: Boolean(access.repair || cursor?.repair) }
      : null;
    return withPendingProtection({ ...result, scanned: rows.length });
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
  let nextFullBackfillAt = 0;
  let lastBackfill = null;
  const pendingBackfillPaths = new Set();
  let repairRequested = false;

  async function runSync(reason, files, force, backfillPaths) {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const scannedPaths = [...files.keys()];
    const changedPaths = changedIndexPaths(lastSuccessfulFiles, files);
    const needsSync = force || lastSuccessfulFiles === null || changedPaths.length > 0;
    const readState = stage => runIndexSyncStage(stage, () => (
      withCoreDb(db => readIndexedPathState(db, scannedPaths))
    ));
    const beforeState = readState("core_read_before");
    let synced = false;
    let managerDirtyBefore = null;
    let forceSync = false;
    let failureStage = null;
    let failureCode = null;

    if (needsSync) {
      failureStage = "manager_get";
      try {
        const { manager } = (await getSharedMemoryManager()) ?? {};
        if (manager) {
          failureStage = "manager_sync";
          managerDirtyBefore = typeof manager.status === "function" && Boolean(manager.status()?.dirty);
          forceSync = force || (changedPaths.length > 0 && !managerDirtyBefore);
          await manager.sync(forceSync ? { reason, force: true } : { reason });
          lastSuccessfulFiles = files;
          for (const path of changedPaths) pendingBackfillPaths.add(path);
          if (force) {
            const repairPaths = backfillPaths.length > 0
              ? backfillPaths
              : (lastBackfill?.protection_pending_paths ?? []);
            for (const path of repairPaths) pendingBackfillPaths.add(path);
            if (repairPaths.length > 0) repairRequested = true;
          }
          synced = true;
          failureStage = null;
        }
      } catch (error) {
        if (/^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || "")) failureCode = error.code;
      }
    }

    const afterState = needsSync ? readState("core_read_after") : beforeState;
    const paths = nowMs >= nextFullBackfillAt ? null : [...pendingBackfillPaths];
    const backfill = runIndexSyncStage("engine_backfill", () => {
      if (paths?.length === 0) {
        return { ...lastBackfill, scanned: 0, inserted: 0, unknown_reindexed: 0 };
      }
      const result = backfillConfidenceForIndexedChunks(nowSec, {
        withCoreDb, withEngineDb, paths, repair: repairRequested,
      });
      repairRequested = false;
      lastBackfill = result;
      if (result.scanned < CONFIDENCE_BACKFILL_LIMIT) {
        pendingBackfillPaths.clear();
        if (paths === null) nextFullBackfillAt = nowMs + FULL_BACKFILL_INTERVAL_MS;
      }
      return result;
    });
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
      ...(failureCode ? { failure_code: failureCode } : {}),
    };
  }

  return async function syncIndexIfNeeded(reason = "autoRecall", { force = false, backfillPaths = [] } = {}) {
    const targets = [...new Set(backfillPaths)];
    const files = new Map(collectIndexedFiles(memoryRoot, watchDirs).map(file => [
      file.relPath, [file.mtimeMs, file.ctimeMs, file.size].join(":"),
    ]));
    if (inFlight) {
      const sameForceScope = inFlight.force && targets.length === inFlight.targets.length
        && targets.every(path => inFlight.targets.includes(path));
      if ((!force || sameForceScope) && changedIndexPaths(inFlight.files, files).length === 0) return inFlight.promise;
      await inFlight.promise.catch(() => {});
      return syncIndexIfNeeded(reason, { force, backfillPaths: targets });
    }

    const promise = runSync(reason, files, force, targets).finally(() => { inFlight = null; });
    inFlight = { files, force, targets, promise };
    return promise;
  };
}
