import { safeRelativePath } from "../path-utils.js";
import { citeMemory } from "../application/cite-memory.js";
import { createGetRunner } from "../application/get-memory.js";
import { archiveMemory } from "../application/lifecycle/archive-memory.js";
import { bridgeKnowledgeGraph } from "../application/lifecycle/kg-bridge.js";
import { readMemoryStatus } from "../application/memory-status.js";
import { createSearchRunner } from "../application/search-memory.js";
import { updateMemory } from "../application/update-memory.js";
import { projectMemoryEngineSearchToolResult } from "./search-result.js";
import { toLegacyActionError, toLegacyStatusResult, toLegacyUpdateResult } from "./tool-result.js";
import { selectSmartAddCoreRows } from "../smart-add-core-binding.js";
import { readCoreEmbeddingForProjection } from "../canonical/core-embedding.cjs";
import derivedEvidenceConsumer from "../checkpoint/derived-evidence-consumer.cjs";
import { getCanonicalMemoryById } from "../canonical/read-adapter.js";
import {
  materializeCanonicalLanceRow,
  projectCanonicalMemoryToVectorProjection,
} from "../canonical/vector-projection.js";
import { MEMORY_CITE_NOT_AUTHORIZED } from "../recall/cite-authority.js";
import { sanitizeRecallHintRuntimeContextV1 } from "../recall/hint/recall-hint-runtime-canary-v1.js";
import { normalizeHybridRuntimeContext } from "../recall/hybrid/runtime-context.js";
import { detectRelatedConflictsIsolated } from "../lifecycle/operations.js";
import {
  INVALID_TOP_K,
  validateTopK,
} from "../recall/top-k-policy.js";
import lanceMembership from "../checkpoint/lance-membership.cjs";
import {
  assignStableMemoryIdentity,
  embeddingFingerprint,
  isStableMemoryIdentityReady,
  validateEmbeddingVector,
} from "../db/stable-memory-identity.cjs";

const { readScopedLanceIds } = lanceMembership;
const MAX_VECTOR_ERRORS = 20;

async function readVectorDimension(table) {
  if (typeof table?.schema !== "function") return null;
  const schema = await table.schema();
  const field = (schema?.fields || []).find(item => String(item?.name || "") === "vector");
  const candidate = field?.type?.listSize ?? field?.type?.list_size ?? null;
  return Number.isInteger(Number(candidate)) && Number(candidate) > 0 ? Number(candidate) : null;
}

async function readLanceFingerprintSchema(table) {
  if (!table) {
    return {
      status: "unverified",
      reason: "lancedb_unavailable",
      hasColumn: false,
    };
  }
  if (typeof table.schema !== "function") {
    return {
      status: "unverified",
      reason: "schema_unavailable",
      hasColumn: false,
    };
  }
  try {
    const schema = await table.schema();
    const hasColumn = (schema?.fields || []).some(field => (
      String(field?.name || "") === "embedding_fingerprint"
    ));
    return {
      status: hasColumn ? "verified" : "unverified",
      reason: hasColumn ? null : "fingerprint_column_missing",
      hasColumn,
    };
  } catch (error) {
    return {
      status: "unverified",
      reason: "schema_query_failed",
      hasColumn: false,
      error,
    };
  }
}

async function readLanceEmbeddingFingerprint(table, id) {
  try {
    if (typeof table?.query !== "function") {
      return { status: "unverified", reason: "fingerprint_query_unavailable" };
    }
    let query = table.query();
    if (typeof query?.where !== "function") {
      return { status: "unverified", reason: "fingerprint_query_unavailable" };
    }
    query = query.where(`id = '${String(id).replace(/'/g, "''")}'`) || query;
    if (typeof query.select === "function") {
      query = query.select(["id", "embedding_fingerprint"]) || query;
    }
    if (typeof query.limit === "function") query = query.limit(1) || query;
    const rows = typeof query.toArray === "function"
      ? await query.toArray()
      : typeof query.execute === "function"
        ? await query.execute()
        : [];
    const fingerprint = rows?.[0]?.embedding_fingerprint;
    if (!fingerprint) {
      return { status: "unverified", reason: "fingerprint_value_missing" };
    }
    return { status: "verified", reason: null, fingerprint: String(fingerprint) };
  } catch (error) {
    return { status: "unverified", reason: "fingerprint_query_failed", error };
  }
}

function createAddPropagationCounters(chunksAdded = 0) {
  const pending = Math.max(0, Number(chunksAdded) || 0);
  return {
    engine_existing: 0,
    engine_written: 0,
    engine_ready: 0,
    engine_pending: pending,
    lance_existing: 0,
    lance_written: 0,
    lance_ready: 0,
    lance_pending: pending,
    vector_errors: [],
    vector_error: null,
  };
}

function boundedVectorError(error, fallback = "vector_propagation_failed") {
  const message = String(error?.message || error || "").trim().replace(/\s+/g, " ");
  if (message === "lancedb_unavailable" || message === "vector offline") return message;
  if (message === "embedding_fingerprint_conflict") return message;
  if (/^canonical_lookup_[a-z0-9_-]+$/.test(message)) return message.slice(0, 120);
  if (/^[A-Z][A-Z0-9_:-]{1,79}$/.test(message)) return message;
  return fallback;
}

function readCoreChunkRowsForPath(runCoreDb, fileRel, sourceBound = false) {
  const rows = runCoreDb(db => {
    if (sourceBound) {
      try {
        return db.prepare("SELECT id, text, start_line, end_line FROM chunks WHERE path = ? ORDER BY id ASC").all(fileRel);
      } catch (error) {
        if (!/no such column: (start_line|end_line)\b/i.test(error?.message || "")) throw error;
        return db.prepare("SELECT id, text FROM chunks WHERE path = ? ORDER BY id ASC").all(fileRel);
      }
    }
    const idRows = db.prepare(
      "SELECT id FROM chunks WHERE path = ? ORDER BY id ASC"
    ).all(fileRel);
    if (!Array.isArray(idRows)) throw new Error("core_chunk_rows_malformed");
    let textById = null;
    try {
      const textRows = idRows.map(row => db.prepare(
        "SELECT text FROM chunks WHERE id = ?"
      ).get(row.id));
      textById = new Map(textRows.map((row, index) => [String(idRows[index].id), row?.text ?? null]));
    } catch {
      // Older read-only test doubles and historical Core snapshots may expose
      // only ids.  Stable identity assignment then remains safe but leaves
      // content_hash unset until a trusted content-bearing reconciliation.
      textById = new Map();
    }
    return idRows.map(row => ({ ...row, text: textById.get(String(row.id)) ?? null }));
  });
  return rows.map((row, index) => {
    if (!row || row.id == null) throw new Error(`core_chunk_id_missing_at_${index}`);
    return {
      id: String(row.id),
      text: row.text == null ? null : String(row.text),
      start_line: row.start_line ?? null,
      end_line: row.end_line ?? null,
    };
  });
}

function readCoreChunkIdsForPath(runCoreDb, fileRel) {
  return runCoreDb(db => db.prepare(
    "SELECT id FROM chunks WHERE path = ? ORDER BY id ASC",
  ).all(fileRel)).map((row, index) => {
    if (row?.id == null) throw new Error(`core_chunk_id_missing_at_${index}`);
    return String(row.id);
  });
}

export function createMemoryEngineExecute(runtime) {
  const actionRuntime = runtime?.action || runtime || {};
  const hybridRuntime = normalizeHybridRuntimeContext(runtime?.hybrid || runtime);
  const { dataAccess, retrievalPolicy, telemetry } = hybridRuntime;
  const {
    autoRouteCategory,
    dateStrInTimeZone,
    SMART_ADD_TIME_ZONE = actionRuntime.smartAddTimeZone,
    resolve,
    WORKSPACE = actionRuntime.workspaceDir,
    SMART_ADD_DIR = actionRuntime.smartAddDir,
    buildSmartAddFingerprint,
    appendSmartAdd,
    syncIndexIfNeeded = retrievalPolicy.syncIndexIfNeeded,
    catParams,
    withDb = dataAccess.withDb,
    withCoreDb,
    withEngineDb,
    withEngineDbReadonly,
    getLancedbTable = dataAccess.getLancedbTable,
    generateEmbedding = retrievalPolicy.generateEmbedding,
    getCanonicalMemoryById: resolveCanonicalMemory = getCanonicalMemoryById,
    projectCanonicalMemoryToVectorProjection: projectVector = projectCanonicalMemoryToVectorProjection,
    materializeCanonicalLanceRow: materializeLanceRow = materializeCanonicalLanceRow,
    now: nowProvider = () => Date.now(),
    recordMemoryEvent = telemetry.recordMemoryEvent,
    calcRealtimeConf = retrievalPolicy.calcRealtimeConf,
    existsSync,
    readFileSync,
    KG_PATH = actionRuntime.kgPath,
    batchReinforce,
    authorizeMemoryEngineCite,
    CATEGORY_MAP = retrievalPolicy.categoryMap,
    calcTau,
  } = actionRuntime;
  const runCoreDb = withCoreDb || dataAccess.withCoreDb || withDb;
  const runEngineDb = withEngineDb || dataAccess.withEngineDb || withDb;
  const runEngineDbReadonly = withEngineDbReadonly || dataAccess.withEngineDbReadonly;
  const apiConfig = actionRuntime.apiConfig
    ?? actionRuntime.api?.config
    ?? retrievalPolicy.apiConfig
    ?? null;
  const runMemoryEngineSearch = createSearchRunner(hybridRuntime);
  const addCompletionByEntry = new Map();

  const executeMemoryEngineAction = async function (_toolCallId, params, signal) {
        const {
          action,
          text,
          category,
          protected: isProtected,
          chunk_id,
          chunk_ids,
          hit,
          top_k,
        } = params;
        const nowMs = Number(nowProvider());
        const nowSec = Math.floor((Number.isFinite(nowMs) ? nowMs : Date.now()) / 1000);
        let releaseAdd;

        try {
          if (action === "search" && !validateTopK(top_k).valid) {
            return { error: INVALID_TOP_K, code: INVALID_TOP_K };
          }
          if (action === "cite") {
            if (!Array.isArray(chunk_ids) || chunk_ids.length === 0) {
              return { error: "chunk_ids array required" };
            }
            const citeAuthorization = typeof authorizeMemoryEngineCite === "function"
              ? authorizeMemoryEngineCite(_toolCallId, chunk_ids)
              : null;
            if (
              citeAuthorization?.authorized !== true ||
              !Array.isArray(citeAuthorization.resolved_ids) ||
              citeAuthorization.resolved_ids.length === 0 ||
              citeAuthorization.resolved_ids.some(id => typeof id !== "string" || !id.trim())
            ) {
              return {
                error: citeAuthorization?.code || citeAuthorization?.error || MEMORY_CITE_NOT_AUTHORIZED,
                code: citeAuthorization?.code || citeAuthorization?.error || MEMORY_CITE_NOT_AUTHORIZED,
              };
            }
            const authorizedCiteIds = [...new Set(citeAuthorization.resolved_ids.map(id => id.trim()))];
            const { reinforced, ids } = await citeMemory(
              { withEngineDb: runEngineDb, batchReinforce, recordMemoryEvent },
              authorizedCiteIds,
              nowSec,
            );
            return { success: true, reinforced, ids: ids.map(id => id.slice(0, 16)) };
          }
          if (action === "search") {
            const result = await runMemoryEngineSearch(
              { text, top_k },
              { toolCallId: _toolCallId, action: "memory_engine.search" },
            );
            return projectMemoryEngineSearchToolResult(result);
          }
          if (action === "add") {
            if (!text) return { error: "text required for add" };
            // ── Auto-route category via rule engine ──
            const cat = autoRouteCategory(text, { category });
            const now = new Date();
            const dateStr = dateStrInTimeZone(0, SMART_ADD_TIME_ZONE, now);
            const ts = now.toISOString().replace(/[:.]/g, "").slice(0, 15);
            const entryId = `${ts}_${cat}`;
            const fileDir = resolve(WORKSPACE, SMART_ADD_DIR);
            const filePath = resolve(fileDir, `${dateStr}.md`);
            let fileRel;
            let beforeIds;
            try {
              fileRel = safeRelativePath(WORKSPACE, filePath);
              if (!fileRel) {
                throw new Error(`failed to derive workspace-relative path for ${filePath}`);
              }
              beforeIds = new Set(readCoreChunkIdsForPath(runCoreDb, fileRel));
            } catch (error) {
              return {
                success: false,
                error: "core_pre_snapshot_failed",
                category: cat,
                canonical_written: false,
                derived_state: "failed",
                needs_reconcile: false,
                ...createAddPropagationCounters(0),
                derived_error: String(error?.message || error),
              };
            }
            const fingerprint = buildSmartAddFingerprint(text, cat, isProtected);
            const key = JSON.stringify([fileRel, fingerprint]);
            const previous = addCompletionByEntry.get(key);
            const completion = Promise.withResolvers();
            addCompletionByEntry.set(key, completion.promise);
            releaseAdd = () => {
              if (addCompletionByEntry.get(key) === completion.promise) addCompletionByEntry.delete(key);
              completion.resolve();
            };
            if (previous) await previous;

            let appendResult;
            try {
              appendResult = await appendSmartAdd({
                fileDir,
                filePath,
                entryId,
                category: cat,
                isProtected,
                text,
                fingerprint,
                bindCore: true,
                syncCli: true,
                syncRunner: context => {
                  if (context?.deduped && context.entrySource) {
                    const indexed = readCoreChunkRowsForPath(runCoreDb, fileRel, true);
                    const coverage = selectSmartAddCoreRows(indexed, context.entrySource);
                    if (!coverage.bodyComplete) {
                      return syncIndexIfNeeded("memory_engine.add", { force: true, backfillPaths: [fileRel] });
                    }
                  }
                  return syncIndexIfNeeded("memory_engine.add");
                },
              });
            } catch (error) {
              return {
                success: false,
                error: "source_persistence_failed",
                category: cat,
                canonical_written: false,
                derived_state: "failed",
                needs_reconcile: false,
                ...createAddPropagationCounters(0),
                derived_error: String(error?.message || error),
              };
            }
            const deduped = !appendResult.appended;
            const entrySource = appendResult.entry_source;
            const dedupeResult = deduped ? { deduped: true, reason: appendResult.reason } : {};
            if (deduped && !entrySource) {
              return {
                success: true,
                ...dedupeResult,
                category: cat,
                ...(Object.hasOwn(appendResult, "entry_source") ? {
                  derived_state: "pending",
                  needs_reconcile: true,
                  reconcile_reason: "entry_identity_unverified",
                } : {}),
              };
            }

            const { conf, tau } = catParams(cat, isProtected);
            const sync = appendResult.sync || null;
            const syncFailed = Boolean(sync && (sync.ok === false || sync.error));
            if (syncFailed) {
              return {
                success: true,
                ...dedupeResult,
                canonical_written: true,
                chunks_added: 0,
                category: cat,
                confidence: conf,
                tau,
                derived_state: "pending",
                needs_reconcile: true,
                reconcile_reason: "sync_failed",
                ...createAddPropagationCounters(0),
                sync,
              };
            }

            let afterRows;
            try {
              afterRows = readCoreChunkRowsForPath(runCoreDb, fileRel, Boolean(entrySource));
            } catch (error) {
              return {
                success: true,
                ...dedupeResult,
                canonical_written: true,
                chunks_added: 0,
                category: cat,
                confidence: conf,
                tau,
                derived_state: "pending",
                needs_reconcile: true,
                reconcile_reason: "index_observation_failed",
                ...createAddPropagationCounters(0),
                derived_error: String(error?.message || error),
                sync,
              };
            }

            const managed = entrySource
              ? selectSmartAddCoreRows(afterRows, entrySource)
              : (Object.hasOwn(appendResult, "entry_source") ? { rows: [], ambiguous: true } : null);
            // Older injected writers have no source-binding contract.
            const newCoreRows = managed?.rows ?? afterRows.filter(row => !beforeIds.has(String(row.id)));
            const chunksAdded = deduped ? 0 : newCoreRows.filter(row => !beforeIds.has(row.id)).length;
            if (newCoreRows.length === 0 || (entrySource && !managed.bodyComplete)) {
              const pendingReason = managed?.observed && !managed.bodyComplete
                ? "entry_body_incomplete"
                : (managed?.ambiguous ? "entry_identity_ambiguous" : "index_not_observed");
              return {
                success: true,
                ...dedupeResult,
                canonical_written: true,
                chunks_added: 0,
                category: cat,
                confidence: conf,
                tau,
                derived_state: "pending",
                needs_reconcile: true,
                reconcile_reason: pendingReason,
                ...createAddPropagationCounters(0),
                sync,
              };
            }

            const engineCounters = createAddPropagationCounters(newCoreRows.length);
            const stableIdentityByCoreId = new Map();
            let stableIdentityState = "unmigrated";
            let engineTransactionSucceeded = false;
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
                        embeddingModel: actionRuntime.embeddingModel || "Qwen/Qwen3-Embedding-4B",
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
              engineTransactionSucceeded = true;
            } catch (error) {
              console.warn("[memory-engine] canonical add persisted but Engine metadata write failed:", error.message);
              return {
                success: true,
                ...dedupeResult,
                canonical_written: true,
                chunks_added: chunksAdded,
                category: cat,
                confidence: conf,
                tau,
                derived_state: "partial",
                needs_reconcile: true,
                reconcile_reason: "engine_write_failed",
                derived_error: error.message,
                stable_identity_state: stableIdentityState,
                ...engineCounters,
                sync,
              };
            }

            const vectorState = new Map();
            const vectorErrors = [];
            const addVectorError = (row, lanceState, error, fallback) => {
              const reason = boundedVectorError(error, fallback);
              const id = String(row.id);
              vectorState.set(id, {
                lance_state: lanceState,
                lance_written: 0,
                vector_error: reason,
              });
              if (vectorErrors.length < MAX_VECTOR_ERRORS) {
                vectorErrors.push({ id: id.slice(0, 16), reason });
              }
            };

            const addLancedbTable = getLancedbTable();
            let expectedEmbeddingDimension = Number(actionRuntime.embeddingDimension);
            if (!Number.isInteger(expectedEmbeddingDimension) || expectedEmbeddingDimension <= 0) {
              expectedEmbeddingDimension = null;
              try {
                expectedEmbeddingDimension = await readVectorDimension(addLancedbTable);
              } catch {
                expectedEmbeddingDimension = null;
              }
            }
            const fingerprintSchema = await readLanceFingerprintSchema(addLancedbTable);
            let fingerprintVerification = fingerprintSchema.status;
            let fingerprintVerificationReason = fingerprintSchema.reason;
            let existingLanceIds = new Set();
            let lanceMembershipReady = false;
            if (!addLancedbTable) {
              for (const row of newCoreRows) {
                addVectorError(row, "pending", "lancedb_unavailable", "lancedb_unavailable");
              }
            } else if (fingerprintSchema.status !== "verified") {
              for (const row of newCoreRows) {
                addVectorError(
                  row,
                  "pending",
                  fingerprintSchema.reason,
                  "embedding_metadata_unverified",
                );
              }
            } else {
              try {
                const lanceIdsByCoreId = newCoreRows.map(row => (
                  stableIdentityByCoreId.get(String(row.id))?.entity_id || String(row.id)
                ));
                existingLanceIds = await readScopedLanceIds(
                  addLancedbTable,
                  lanceIdsByCoreId,
                );
                lanceMembershipReady = true;
              } catch (error) {
                for (const row of newCoreRows) {
                  addVectorError(row, "pending", error, "lance_membership_unavailable");
                }
              }

              for (const row of lanceMembershipReady ? newCoreRows : []) {
                const stableIdentity = stableIdentityByCoreId.get(String(row.id)) || null;
                const coreId = String(row.id);
                const exactId = stableIdentity?.entity_id || coreId;
                if (existingLanceIds.has(exactId)) {
                  let metadataReady = true;
                  let metadataState = "existing";
                  let metadataError = null;
                  if (stableIdentity && typeof runEngineDb === "function") {
                    const expectedModel = actionRuntime.embeddingModel || "Qwen/Qwen3-Embedding-4B";
                    if (stableIdentity.embedding_model
                      && String(stableIdentity.embedding_model) !== String(expectedModel)) {
                      metadataReady = false;
                      metadataError = "embedding_model_mismatch";
                    } else try {
                      const fingerprintResult = await readLanceEmbeddingFingerprint(addLancedbTable, exactId);
                      if (fingerprintResult.status === "verified") {
                        const existingFingerprint = fingerprintResult.fingerprint;
                        if (stableIdentity.embedding_fingerprint
                          && String(stableIdentity.embedding_fingerprint) !== String(existingFingerprint)) {
                          fingerprintVerification = "conflict";
                          fingerprintVerificationReason = "embedding_fingerprint_conflict";
                          throw new Error("embedding_fingerprint_conflict");
                        }
                        runEngineDb(db => {
                          db.prepare(`
                            UPDATE memory_identity
                            SET embedding_model = COALESCE(?, embedding_model),
                                embedding_fingerprint = ?, updated_at = ?
                            WHERE entity_id = ?
                          `).run(
                            expectedModel,
                            existingFingerprint,
                            nowSec,
                            stableIdentity.entity_id,
                          );
                          db.prepare(`
                            UPDATE memory_confidence
                            SET embedding_model = COALESCE(?, embedding_model), embedding_fingerprint = ?
                            WHERE entity_id = ?
                          `).run(
                            expectedModel,
                            existingFingerprint,
                            stableIdentity.entity_id,
                          );
                        });
                      } else {
                        metadataReady = false;
                        fingerprintVerification = "unverified";
                        fingerprintVerificationReason = fingerprintResult.reason;
                        metadataState = "existing_unverified";
                        metadataError = fingerprintResult.reason;
                      }
                    } catch (error) {
                      metadataReady = false;
                      metadataError = boundedVectorError(error, "embedding_metadata_unverified");
                    }
                  }
                  vectorState.set(coreId, {
                    lance_state: metadataReady ? metadataState : "pending",
                    lance_written: 0,
                    vector_error: metadataReady
                      ? (metadataState === "existing_unverified" ? "embedding_metadata_unverified" : null)
                      : (metadataError || "engine_identity_metadata_pending"),
                  });
                  continue;
                }

                try {
                  const canonicalResult = await resolveCanonicalMemory(coreId, {
                    withCoreDb: runCoreDb,
                    withEngineDb: runEngineDbReadonly,
                  });
                  if (!canonicalResult?.ok || !canonicalResult.memory) {
                    throw new Error(`canonical_lookup_${canonicalResult?.reason || "invalid_result"}`);
                  }
                  if (canonicalResult.memory.memory_id !== coreId) {
                    throw new Error("canonical_lookup_memory_id_mismatch");
                  }

                  const projection = projectVector(canonicalResult.memory);
                  let cachedVector = null;
                  try {
                    cachedVector = runCoreDb(db => readCoreEmbeddingForProjection(db, coreId, projection.embedding_input,
                      actionRuntime.embeddingModel || "Qwen/Qwen3-Embedding-4B"));
                  } catch { /* Older Core schemas may not expose a cached embedding. */ }
                  const vec = cachedVector || await generateEmbedding(projection.embedding_input);
                  const embeddingValidation = validateEmbeddingVector(vec, {
                    expectedDimension: expectedEmbeddingDimension,
                  });
                  if (!embeddingValidation.ok) {
                    throw new Error(`invalid embedding for LanceDB write: ${embeddingValidation.reason}`);
                  }
                  const vectorFingerprint = embeddingFingerprint(vec);
                  if (stableIdentity?.embedding_fingerprint
                    && String(stableIdentity.embedding_fingerprint) !== String(vectorFingerprint)) {
                    throw new Error("embedding_fingerprint_conflict");
                  }
                  const lanceRow = materializeLanceRow(projection, {
                    vector: vec,
                    timestamp: nowProvider(),
                    ...(stableIdentity ? {
                      entityId: stableIdentity.entity_id,
                      docUuid: stableIdentity.doc_uuid,
                      embeddingFingerprint: vectorFingerprint,
                    } : {}),
                  });
                  if (String(lanceRow?.id) !== exactId) {
                    throw new Error("lance_row_id_mismatch");
                  }
                  if (stableIdentity && typeof addLancedbTable.mergeInsert === "function") {
                    await addLancedbTable.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute([lanceRow]);
                  } else {
                    await addLancedbTable.add([lanceRow]);
                  }
                  if (stableIdentity && typeof runEngineDb === "function") {
                    runEngineDb(db => {
                      db.prepare(`
                        UPDATE memory_identity
                        SET embedding_model = COALESCE(?, embedding_model),
                            embedding_fingerprint = ?, updated_at = ?
                        WHERE entity_id = ?
                      `).run(
                        actionRuntime.embeddingModel || "Qwen/Qwen3-Embedding-4B",
                        vectorFingerprint,
                        nowSec,
                        stableIdentity.entity_id,
                      );
                      db.prepare(`
                        UPDATE memory_confidence
                        SET embedding_model = COALESCE(?, embedding_model), embedding_fingerprint = ?
                        WHERE entity_id = ?
                      `).run(
                        actionRuntime.embeddingModel || "Qwen/Qwen3-Embedding-4B",
                        vectorFingerprint,
                        stableIdentity.entity_id,
                      );
                    });
                  }
                  vectorState.set(coreId, {
                    lance_state: "written",
                    lance_written: 1,
                    vector_error: null,
                  });
                } catch (error) {
                  if (String(error?.message || error) === "embedding_fingerprint_conflict") {
                    fingerprintVerification = "conflict";
                    fingerprintVerificationReason = "embedding_fingerprint_conflict";
                  }
                  addVectorError(row, "failed", error);
                  console.warn(
                    `[memory-engine] canonical add persisted but LanceDB write failed for ${exactId.slice(0, 16)}: ${boundedVectorError(error)}`,
                  );
                }
              }
            }

            const lanceExisting = [...vectorState.values()]
              .filter(state => state.lance_state === "existing").length;
            const lanceExistingUnverified = [...vectorState.values()]
              .filter(state => state.lance_state === "existing_unverified").length;
            const lanceWritten = [...vectorState.values()]
              .filter(state => state.lance_state === "written").length;
            const lanceReady = lanceExisting + lanceExistingUnverified + lanceWritten;
            const lancePending = newCoreRows.length - lanceReady;
            const allReady = engineTransactionSucceeded
              && engineCounters.engine_ready === newCoreRows.length
              && lanceReady === newCoreRows.length;
            const fullyReady = allReady && lanceExistingUnverified === 0 && !managed?.ambiguous;
            const derivedState = fullyReady ? "committed" : "partial";
            const needsReconcile = !fullyReady;
            const reconcileReason = fullyReady
              ? null
              : managed?.ambiguous
                ? "entry_identity_ambiguous"
              : engineCounters.engine_ready < newCoreRows.length
                ? "engine_write_failed"
                : fingerprintVerification === "conflict"
                  ? "embedding_fingerprint_conflict"
                  : addLancedbTable && fingerprintVerification === "unverified"
                    ? "embedding_metadata_unverified"
                : lanceExistingUnverified > 0
                  ? "embedding_metadata_unverified"
                  : "vector_pending";

            let creationEventPending = false;
            for (const row of newCoreRows) {
              if (!entrySource && (deduped || beforeIds.has(row.id))) continue;
              const state = vectorState.get(String(row.id)) || {
                lance_state: "pending",
                lance_written: 0,
                vector_error: "vector_propagation_failed",
              };
              const memoryId = stableIdentityByCoreId.get(String(row.id))?.entity_id || row.id;
              const event = {
                event_type: "memory_created",
                memory_id: memoryId,
                source: "memory_engine.add",
                metadata_json: {
                  category: cat,
                  confidence: conf,
                  tau,
                  engine_ready: true,
                  lance_state: state.lance_state,
                  lance_written: state.lance_written,
                  derived_state: derivedState,
                  needs_reconcile: needsReconcile,
                  vector_error: state.vector_error,
                },
              };
              try {
                const recorded = recordMemoryEvent(event, { legacyMemoryId: row.id });
                if (recorded === false) creationEventPending = true;
              } catch {
                creationEventPending = true;
              }
            }
            return {
              success: true,
              ...dedupeResult,
              canonical_written: true,
              chunks_added: chunksAdded,
              category: cat,
              confidence: conf,
              tau,
              engine_existing: engineCounters.engine_existing,
              engine_written: engineCounters.engine_written,
              engine_ready: engineCounters.engine_ready,
              engine_pending: engineCounters.engine_pending,
              lance_existing: lanceExisting,
              lance_existing_unverified: lanceExistingUnverified,
              lance_written: lanceWritten,
              lance_ready: lanceReady,
              lance_pending: lancePending,
              derived_state: creationEventPending ? "partial" : derivedState,
              needs_reconcile: needsReconcile || creationEventPending,
              reconcile_reason: reconcileReason ?? (creationEventPending ? "creation_event_pending" : null),
              ...(creationEventPending ? { creation_event_pending: true } : {}),
              stable_identity_state: stableIdentityState,
              fingerprint_verification: fingerprintVerification,
              fingerprint_verification_reason: fingerprintVerificationReason,
              vector_errors: vectorErrors,
              vector_error: vectorErrors[0]?.reason || null,
              sync,
            };
          }

          if (action === "update") {
            const result = await updateMemory(
              { withEngineDb: runEngineDb, categoryMap: CATEGORY_MAP },
              { chunkId: chunk_id, category, hit, isProtected, nowSec },
            );
            return toLegacyUpdateResult(result);
          }

          if (action === "status") {
            const result = await readMemoryStatus({
              withCoreDb: runCoreDb,
              withEngineDb: runEngineDb,
              getLancedbTable,
              getLancedbRuntime: typeof dataAccess.getLancedbRuntime === "function"
                ? options => dataAccess.getLancedbRuntime(options)
                : undefined,
            }, signal);
            return toLegacyStatusResult(result);
          }

          if (action === "archive") {
            return archiveMemory({ withEngineDb: runEngineDb, apiConfig, calcTau }, nowSec);
          }

          if (action === "kg-bridge") {
            const { found, result } = bridgeKnowledgeGraph({
              withEngineDb: runEngineDb,
              existsSync,
              readFileSync,
              kgPath: KG_PATH,
            });
            return found ? result : { error: "knowledge-graph.json not found" };
          }

          if (action === "detect-conflicts") {
            return detectRelatedConflictsIsolated({
              withEngineDb: runEngineDb,
              withCoreDb: runCoreDb,
            });
          }

          return { error: "unknown action", available: ["add", "search", "cite", "update", "status", "archive", "kg-bridge", "detect-conflicts"] };
        } catch (e) {
          return toLegacyActionError(e);
        } finally {
          releaseAdd?.();
        }
  };
  // This host-only policy is never read from model/tool params. No policy keeps
  // the original executor and behavior, including its existing authorization.
  if (actionRuntime.derivedEvidencePolicy === undefined) return executeMemoryEngineAction;
  const guarded = derivedEvidenceConsumer.wrapDerivedEvidenceConsumer({
    memoryDir: actionRuntime.memoryDir,
    toolName: "memory_engine",
    resolveDeclaration: actionRuntime.derivedEvidencePolicy,
    execute: (toolCallId, params, _evidence, { signal }) => executeMemoryEngineAction(toolCallId, params, signal),
  });
  return async function executeGuardedMemoryEngineAction(toolCallId, params, signal) {
    try { return await guarded(toolCallId, params, { signal }); }
    catch (error) {
      if (!(error instanceof derivedEvidenceConsumer.DerivedEvidenceBoundaryError)) throw error;
      return { success: false, error: error.code, code: error.code, reason: error.reason };
    }
  };
}

export function createMemoryEngineSearchExecute(runtime) {
  const runMemoryEngineSearch = createSearchRunner(runtime);
  return async function executeMemoryEngineSearch(_toolCallId, params, trustedRuntimeContext = null) {
    const boundedTrustedRuntimeContext = sanitizeRecallHintRuntimeContextV1({
      ...(trustedRuntimeContext && typeof trustedRuntimeContext === "object"
        ? trustedRuntimeContext
        : {}),
      requestIdentity: _toolCallId || null,
    });
    const result = await runMemoryEngineSearch(params, {
      toolCallId: _toolCallId,
      action: "memory_engine_search",
      surface: "memory_engine_search",
      trustedRuntimeContext: boundedTrustedRuntimeContext,
    });
    return projectMemoryEngineSearchToolResult(result, { exactPrimaryId: true });
  };
}

export function createMemoryEngineGetExecute(runtime) {
  const runMemoryEngineGet = createGetRunner(runtime);
  return async function executeMemoryEngineGet(_toolCallId, params) {
    return runMemoryEngineGet({
      ...params,
      _toolCallId,
    });
  };
}
