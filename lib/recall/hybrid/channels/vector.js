import { createHash } from "node:crypto";

const BOUNDED_MULTI_QUERY_RRF_K = 60;
const RECALL_HINT_VECTOR_EXECUTION_SEQUENTIAL = "sequential";
const RECALL_HINT_VECTOR_EXECUTION_PARALLEL = "parallel";

function normalizeRecallHintVectorExecutionMode(value) {
  return value === RECALL_HINT_VECTOR_EXECUTION_PARALLEL
    ? RECALL_HINT_VECTOR_EXECUTION_PARALLEL
    : RECALL_HINT_VECTOR_EXECUTION_SEQUENTIAL;
}

function uniqueById(items = []) {
  const map = new Map();
  for (const item of items) {
    if (!item || !item.id) continue;
    if (!map.has(item.id)) map.set(item.id, item);
  }
  return Array.from(map.values());
}

async function collectLanceRows(rawLance) {
  if (!rawLance) return [];
  if (typeof rawLance[Symbol.asyncIterator] === "function") {
    const rows = [];
    for await (const batch of rawLance) {
      for (const row of batch) rows.push(row);
    }
    return rows;
  }
  if (Array.isArray(rawLance)) return rawLance;
  return [];
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function maxFiniteNumber(...values) {
  const finite = values.map(value => Number(value)).filter(Number.isFinite);
  return finite.length > 0 ? Math.max(...finite) : null;
}

export const VECTOR_CHUNK_METADATA_SQL = `
WITH selected AS (
  SELECT CAST(value AS TEXT) AS id
  FROM json_each(?)
)
SELECT
  c.id,
  c.path,
  c.updated_at
FROM chunks c
JOIN selected s
  ON c.id = s.id`;

function normalizeCandidateIds(ids = []) {
  return [...new Set(
    (Array.isArray(ids) ? ids : [])
      .map(id => String(id ?? "").trim())
      .filter(Boolean),
  )].sort();
}

export function loadVectorChunkMetaByIds({ withCoreDb, ids = [] } = {}) {
  const normalizedIds = normalizeCandidateIds(ids);
  if (normalizedIds.length === 0 || typeof withCoreDb !== "function") return new Map();
  const rows = withCoreDb(db => db.prepare(VECTOR_CHUNK_METADATA_SQL).all(JSON.stringify(normalizedIds)));
  const metadata = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = String(row?.id ?? "").trim();
    if (!id) continue;
    metadata.set(id, {
      id,
      path: row?.path,
      updated_at: row?.updated_at,
    });
  }
  return metadata;
}

const STABLE_VECTOR_SERVING_SQL = `
SELECT
  mi.entity_id,
  mi.core_chunk_id_snapshot,
  mi.doc_uuid,
  mi.state,
  mc.chunk_id,
  mc.confidence,
  mc.last_confidence_update,
  mc.base_tau,
  mc.hit_count,
  mc.is_protected,
  mc.conflict_flag,
  mc.is_archived,
  mc.category
FROM memory_identity mi
LEFT JOIN memory_confidence mc
  ON mc.entity_id = mi.entity_id
WHERE mi.entity_id IN (`;

function hasTable(db, tableName) {
  try {
    const statement = db?.prepare?.(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    );
    return Boolean(statement?.get?.(tableName));
  } catch {
    return false;
  }
}

export function loadStableVectorServingMetaByIds({ withCoreDb, withEngineDb, ids = [] } = {}) {
  const normalizedIds = normalizeCandidateIds(ids);
  if (normalizedIds.length === 0 || typeof withEngineDb !== "function") return new Map();
  const stableResult = withEngineDb(db => {
    if (!hasTable(db, "memory_identity") || !hasTable(db, "memory_confidence")) return [];
    const columns = new Set(db.prepare("PRAGMA table_info(memory_confidence)").all().map(row => String(row.name)));
    if (!columns.has("entity_id")) return [];
    const aliases = new Map();
    if (hasTable(db, "memory_identity_migration_map")) {
      const mapColumns = new Set(db.prepare("PRAGMA table_info(memory_identity_migration_map)").all().map(row => String(row.name)));
      if (mapColumns.has("lance_id") && mapColumns.has("entity_id")) {
        const aliasPlaceholders = normalizedIds.map(() => "?").join(", ");
        for (const row of db.prepare(
          `SELECT lance_id, entity_id FROM memory_identity_migration_map WHERE lance_id IN (${aliasPlaceholders})`,
        ).all(...normalizedIds)) {
          const lanceId = String(row?.lance_id || "").trim();
          const entityId = String(row?.entity_id || "").trim();
          if (lanceId && entityId) aliases.set(lanceId, entityId);
        }
      }
    }
    const canonicalIds = [...new Set(normalizedIds.map(id => aliases.get(id) || id))];
    const placeholders = canonicalIds.map(() => "?").join(", ");
    return {
      aliases,
      rows: db.prepare(`${STABLE_VECTOR_SERVING_SQL}${placeholders})`).all(...canonicalIds),
    };
  });
  const stableRows = Array.isArray(stableResult) ? stableResult : stableResult?.rows;
  if (!Array.isArray(stableRows) || stableRows.length === 0) return new Map();
  const aliases = Array.isArray(stableResult) ? new Map() : stableResult.aliases;
  const coreIds = stableRows.map(row => row?.core_chunk_id_snapshot).filter(Boolean);
  const coreMetadata = loadVectorChunkMetaByIds({ withCoreDb, ids: coreIds });
  const metadata = new Map();
  for (const row of stableRows) {
    const entityId = String(row?.entity_id || "").trim();
    if (!entityId) continue;
    const coreId = String(row?.core_chunk_id_snapshot || "").trim();
    const core = coreMetadata.get(coreId);
    metadata.set(entityId, {
      id: entityId,
      stable_entity_id: entityId,
      core_chunk_id: coreId || null,
      doc_uuid: row?.doc_uuid || null,
      state: row?.state || null,
      core_found: Boolean(core),
      path: core?.path || "",
      updated_at: core?.updated_at || 0,
      confidence: row?.confidence ?? null,
      last_confidence_update: row?.last_confidence_update,
      base_tau: row?.base_tau,
      hit_count: row?.hit_count,
      is_protected: row?.is_protected,
      conflict_flag: row?.conflict_flag,
      is_archived: Number(row?.is_archived || 0) || (row?.state === "active" || row?.state === "recovered" ? 0 : 1),
      category: row?.category,
    });
  }
  for (const [lanceId, entityId] of aliases) {
    const canonical = metadata.get(entityId);
    if (canonical) metadata.set(lanceId, { ...canonical, id: lanceId, stable_entity_id: entityId, lance_alias: lanceId });
  }
  return metadata;
}

export function normalizeLanceCandidates(lanceRows, ctx, { deterministicTieBreak = false } = {}) {
  const {
    confidenceMap,
    chunkMetaMap,
    withCoreDb,
    withEngineDb,
    normalizeCandidate,
    filterForRerank,
    vectorTopK,
  } = ctx;
  const ids = lanceRows.map(row => row?.id);
  const coreMetadata = chunkMetaMap || loadVectorChunkMetaByIds({ withCoreDb, ids });
  const stableMetadata = loadStableVectorServingMetaByIds({ withCoreDb, withEngineDb, ids });
  const candidates = lanceRows
      .map(row => {
        const id = String(row?.id || "").trim();
        if (!id) return null;
        const stableMeta = stableMetadata.get(id);
        if (stableMeta) {
          if (!stableMeta.core_found) return null;
          return normalizeCandidate({
            ...stableMeta,
            id: stableMeta.core_chunk_id || id,
            entity_id: stableMeta.stable_entity_id,
            text: String(row?.text || ""),
            path: stableMeta.path || "",
            created_at: stableMeta.updated_at || row?.timestamp || 0,
            similarity: row?._distance !== undefined ? (1 - Number(row._distance)) : 0.6,
          });
        }
        const meta = confidenceMap.get(id) || {};
        const chunkMeta = coreMetadata.get(id) || {};
        return normalizeCandidate({
          id,
          text: String(row?.text || ""),
          path: chunkMeta.path || "",
          created_at: chunkMeta.updated_at || row?.timestamp || 0,
          similarity: row?._distance !== undefined ? (1 - Number(row._distance)) : 0.6,
          ...meta,
        });
      })
      .filter(Boolean)
      .filter(item => Number.isFinite(item.semantic_score))
      .filter(filterForRerank);
  candidates.sort((a, b) => deterministicTieBreak
    ? b.semantic_score - a.semantic_score || a.id.localeCompare(b.id)
    : b.semantic_score - a.semantic_score);
  return uniqueById(candidates.slice(0, vectorTopK));
}

function validateEmbeddingVector(vector) {
  const isArrayLikeVector = Array.isArray(vector) || ArrayBuffer.isView(vector);
  const vectorLength = Number(vector?.length || 0);
  if (!isArrayLikeVector) return "invalid embedding dimension";
  if (vectorLength === 0) return "empty embedding";
  if (!Array.from(vector).every(value => Number.isFinite(value))) return "invalid embedding dimension";
  return null;
}

function resolveVectorQueryInputs(vectorQueryPlan, strippedQuery) {
  const plannerQueries = vectorQueryPlan && typeof vectorQueryPlan === "object"
    ? vectorQueryPlan.queries
    : null;
  const isRecallHintPlan = vectorQueryPlan?.mode === "recall_hint_v1";
  if (!Array.isArray(plannerQueries)) return null;
  if (isRecallHintPlan) {
    if (plannerQueries.length < 1 || plannerQueries.length > 2) return null;
  } else if (plannerQueries.length !== 2) {
    // Historical/H2 shape is intentionally strict for benchmark compatibility.
    return null;
  }
  const queries = [strippedQuery, ...plannerQueries];
  if (queries.some(query => typeof query !== "string" || query.trim().length === 0)) {
    return null;
  }
  const trimmedQueries = queries.map(query => query.trim());
  if (new Set(trimmedQueries).size !== queries.length) return null;
  return { mode: isRecallHintPlan ? "recall_hint_v1" : "bounded_multi_query", queries: trimmedQueries };
}

function initializeMultiQueryDebug(debug, mode, queries = [], executionMode = RECALL_HINT_VECTOR_EXECUTION_SEQUENTIAL) {
  debug.vector_query_mode = mode;
  debug.vector_query_count = queries.length;
  debug.vector_query_execution = executionMode;
  debug.vector_search_count = 0;
  debug.vector_query_fusion = "rrf";
  debug.vector_query_rrf_k = BOUNDED_MULTI_QUERY_RRF_K;
  debug.vector_raw_total = 0;
  debug.vector_unique_count = 0;
  debug.vector_query_input_sha256s = queries.map(query => sha256(query));
  debug.vector_query_candidate_counts = [];
}

function markBoundedMultiQueryFailure(debug, stage, error, toDebugErrorMessage) {
  debug.vector_multi_query_failed = true;
  debug.vector_error_stage = stage;
  debug.vector_error = typeof error === "string" ? error : toDebugErrorMessage(error);
  debug.vector_stage = stage === "query_embedding" ? "embedding" : "lancedb_search";
  return false;
}

async function collectBoundedMultiQueryCandidatesSequential(ctx, queries, lancedbTable) {
  const {
    channels,
    debug,
    candidateCounts,
    generateEmbeddingRuntime,
    vectorTopK,
    toDebugErrorMessage,
  } = ctx;
  const fusion = new Map();

  for (let queryIndex = 0; queryIndex < queries.length; queryIndex += 1) {
    const query = queries[queryIndex];
    debug.vector_query_candidate_counts.push(0);
    let queryVec;
    try {
      queryVec = await generateEmbeddingRuntime(query);
    } catch (error) {
      return markBoundedMultiQueryFailure(debug, "query_embedding", error, toDebugErrorMessage);
    }
    const vectorError = validateEmbeddingVector(queryVec);
    if (vectorError) return markBoundedMultiQueryFailure(debug, "query_embedding", vectorError, toDebugErrorMessage);

    debug.vector_search_count += 1;
    let rawLance;
    try {
      rawLance = await lancedbTable.search(queryVec).limit(vectorTopK).execute();
    } catch (error) {
      return markBoundedMultiQueryFailure(debug, "vector_search", error, toDebugErrorMessage);
    }
    let lanceRows;
    try {
      lanceRows = await collectLanceRows(rawLance);
    } catch (error) {
      return markBoundedMultiQueryFailure(debug, "vector_search", error, toDebugErrorMessage);
    }
    debug.vector_raw_total += lanceRows.length;
    candidateCounts.vector_raw += lanceRows.length;
    const scored = normalizeLanceCandidates(lanceRows, ctx, { deterministicTieBreak: true });
    debug.vector_query_candidate_counts[queryIndex] = scored.length;

    for (const [rank, item] of scored.entries()) {
      const queryRrfScore = 1 / (BOUNDED_MULTI_QUERY_RRF_K + rank + 1);
      const existing = fusion.get(item.id);
      if (!existing) {
        fusion.set(item.id, {
          ...item,
          vector_query_rrf_score: queryRrfScore,
        });
        continue;
      }
      existing.vector_query_rrf_score += queryRrfScore;
      const maxSemanticScore = maxFiniteNumber(existing.semantic_score, item.semantic_score);
      if (maxSemanticScore !== null) existing.semantic_score = maxSemanticScore;
      const maxSimilarity = maxFiniteNumber(existing.similarity, item.similarity);
      if (maxSimilarity !== null) existing.similarity = maxSimilarity;
    }
  }

  const candidates = [...fusion.values()]
    .sort((left, right) => {
      const rrfDelta = right.vector_query_rrf_score - left.vector_query_rrf_score;
      if (rrfDelta !== 0) return rrfDelta;
      const leftSemantic = Number.isFinite(Number(left.semantic_score)) ? Number(left.semantic_score) : -Infinity;
      const rightSemantic = Number.isFinite(Number(right.semantic_score)) ? Number(right.semantic_score) : -Infinity;
      return rightSemantic - leftSemantic || left.id.localeCompare(right.id);
    })
    .slice(0, vectorTopK);
  candidateCounts.vector_after_conf_filter = candidates.length;
  debug.vector_unique_count = candidates.length;
  debug.vector_backend = "lancedb";
  debug.vector_stage = "lancedb_search";
  if (candidates.length > 0) channels.vector = candidates;
  return true;
}

async function executeParallelVectorQuery(ctx, query, queryIndex, lancedbTable) {
  const {
    generateEmbeddingRuntime,
    vectorTopK,
  } = ctx;
  let queryVec;
  try {
    queryVec = await generateEmbeddingRuntime(query);
  } catch (error) {
    return { ok: false, queryIndex, stage: "query_embedding", error, searchAttempted: false };
  }
  const vectorError = validateEmbeddingVector(queryVec);
  if (vectorError) {
    return { ok: false, queryIndex, stage: "query_embedding", error: vectorError, searchAttempted: false };
  }

  let rawLance;
  try {
    rawLance = await lancedbTable.search(queryVec).limit(vectorTopK).execute();
  } catch (error) {
    return { ok: false, queryIndex, stage: "vector_search", error, searchAttempted: true };
  }
  try {
    const lanceRows = await collectLanceRows(rawLance);
    return {
      ok: true,
      queryIndex,
      searchAttempted: true,
      lanceRows,
      scored: normalizeLanceCandidates(lanceRows, ctx, { deterministicTieBreak: true }),
    };
  } catch (error) {
    return { ok: false, queryIndex, stage: "vector_search", error, searchAttempted: true };
  }
}

async function collectRecallHintParallelCandidates(ctx, queries, lancedbTable) {
  const {
    channels,
    debug,
    candidateCounts,
    vectorTopK,
    toDebugErrorMessage,
  } = ctx;
  const results = await Promise.all(
    queries.map((query, queryIndex) => executeParallelVectorQuery(ctx, query, queryIndex, lancedbTable)),
  );
  debug.vector_search_count = results.reduce((sum, row) => sum + Number(row.searchAttempted), 0);
  debug.vector_query_candidate_counts = results.map(row => row.ok ? row.scored.length : 0);

  const failure = results.find(row => !row.ok);
  if (failure) {
    return markBoundedMultiQueryFailure(debug, failure.stage, failure.error, toDebugErrorMessage);
  }

  const fusion = new Map();
  for (const row of results) {
    debug.vector_raw_total += row.lanceRows.length;
    candidateCounts.vector_raw += row.lanceRows.length;
    for (const [rank, item] of row.scored.entries()) {
      const queryRrfScore = 1 / (BOUNDED_MULTI_QUERY_RRF_K + rank + 1);
      const existing = fusion.get(item.id);
      if (!existing) {
        fusion.set(item.id, {
          ...item,
          vector_query_rrf_score: queryRrfScore,
        });
        continue;
      }
      existing.vector_query_rrf_score += queryRrfScore;
      const maxSemanticScore = maxFiniteNumber(existing.semantic_score, item.semantic_score);
      if (maxSemanticScore !== null) existing.semantic_score = maxSemanticScore;
      const maxSimilarity = maxFiniteNumber(existing.similarity, item.similarity);
      if (maxSimilarity !== null) existing.similarity = maxSimilarity;
    }
  }

  const candidates = [...fusion.values()]
    .sort((left, right) => {
      const rrfDelta = right.vector_query_rrf_score - left.vector_query_rrf_score;
      if (rrfDelta !== 0) return rrfDelta;
      const leftSemantic = Number.isFinite(Number(left.semantic_score)) ? Number(left.semantic_score) : -Infinity;
      const rightSemantic = Number.isFinite(Number(right.semantic_score)) ? Number(right.semantic_score) : -Infinity;
      return rightSemantic - leftSemantic || left.id.localeCompare(right.id);
    })
    .slice(0, vectorTopK);
  candidateCounts.vector_after_conf_filter = candidates.length;
  debug.vector_unique_count = candidates.length;
  debug.vector_backend = "lancedb";
  debug.vector_stage = "lancedb_search";
  if (candidates.length > 0) channels.vector = candidates;
  return true;
}

export async function collectVectorCandidates(ctx) {
  const {
    channels,
    debug,
    candidateCounts,
    shouldSkipVector,
    getLancedbRuntimeRuntime,
    getLancedbTableRuntime,
    vectorReadyTimeoutMs,
    generateEmbeddingRuntime,
    strippedQuery,
    vectorTopK,
    confidenceMap,
    chunkMetaMap,
    normalizeCandidate,
    filterForRerank,
    toDebugErrorMessage,
    warnVectorChannelOnce,
    cfg,
    getMemorySearchManagerFn,
    vectorQueryPlan,
    recallHintVectorExecutionMode,
  } = ctx;

  let lancedbTable = null;
  let lancedbReadyState = "disabled";
  let lancedbInitError = null;
  let lancedbTimedOut = false;
  const vectorStartMs = Date.now();
  const multiQueryEnabled = vectorQueryPlan !== null && vectorQueryPlan !== undefined;
  const recallHintMultiQuery = vectorQueryPlan?.mode === "recall_hint_v1";
  const recallHintExecutionMode = recallHintMultiQuery
    ? normalizeRecallHintVectorExecutionMode(recallHintVectorExecutionMode)
    : RECALL_HINT_VECTOR_EXECUTION_SEQUENTIAL;
  let multiQueryInputs = null;
  if (multiQueryEnabled) {
    const resolved = resolveVectorQueryInputs(vectorQueryPlan, strippedQuery);
    multiQueryInputs = resolved?.queries || null;
    initializeMultiQueryDebug(
      debug,
      resolved?.mode || "bounded_multi_query",
      multiQueryInputs || [],
      recallHintExecutionMode,
    );
    if (!multiQueryInputs) {
      markBoundedMultiQueryFailure(
        debug,
        "vector_query_plan",
        recallHintMultiQuery
          ? "recall_hint_v1 plan must contain one or two distinct non-empty expansion queries"
          : "bounded multi-query plan must contain exactly two distinct non-empty planner queries",
        toDebugErrorMessage,
      );
      if (recallHintMultiQuery) {
        debug.vector_hint_fallback_original = true;
        await collectVectorCandidates({ ...ctx, vectorQueryPlan: null });
        return;
      }
      debug.vector_ms = Date.now() - vectorStartMs;
      return;
    }
  }
  debug.vector_backend_attempted = shouldSkipVector ? null : "lancedb";

  if (shouldSkipVector) {
    debug.vector_skipped = true;
    debug.vector_skip_reason = "lexical_confidence_threshold_met";
    debug.vector_stage = "skipped";
    debug.vector_ready_state = "skipped";
    debug.vector_backend = "skipped";
    debug.vector_ms = Date.now() - vectorStartMs;
    return;
  }

  if (typeof getLancedbRuntimeRuntime === "function") {
    try {
      const runtimeInfo = await getLancedbRuntimeRuntime({ timeoutMs: vectorReadyTimeoutMs });
      if (runtimeInfo && typeof runtimeInfo === "object" && !Array.isArray(runtimeInfo)) {
        lancedbTable = runtimeInfo.table || null;
        lancedbReadyState = String(runtimeInfo.readyState || (lancedbTable ? "ready" : "disabled"));
        if (runtimeInfo.initError !== undefined && runtimeInfo.initError !== null) {
          lancedbInitError = String(runtimeInfo.initError);
        }
        lancedbTimedOut = Boolean(runtimeInfo.timedOut);
      } else {
        lancedbTable = runtimeInfo || null;
        lancedbReadyState = lancedbTable ? "ready" : "disabled";
      }
    } catch (e) {
      lancedbReadyState = "failed";
      lancedbInitError = e?.message ? String(e.message) : String(e);
      warnVectorChannelOnce("lancedb_runtime_error", e);
    }
  } else if (typeof getLancedbTableRuntime === "function") {
    lancedbTable = getLancedbTableRuntime();
    lancedbReadyState = lancedbTable ? "ready" : "disabled";
  }

  debug.vector_ready_state = lancedbReadyState;
  if (lancedbReadyState === "failed" && lancedbInitError) {
    debug.vector_init_error = lancedbInitError;
  }

  let vectorHandled = false;
  if (!lancedbTable) {
    if (lancedbReadyState === "pending" && lancedbTimedOut) {
      warnVectorChannelOnce("lancedb_pending_timeout");
    } else if (lancedbReadyState === "failed") {
      warnVectorChannelOnce("lancedb_init_failed", lancedbInitError ? new Error(lancedbInitError) : null);
    } else {
      warnVectorChannelOnce("lancedb_table_null");
    }
    debug.vector_stage = "fallback";
    if (multiQueryEnabled) {
      markBoundedMultiQueryFailure(debug, "vector_store", "temporary LanceDB table unavailable", toDebugErrorMessage);
    }
  } else if (typeof generateEmbeddingRuntime !== "function") {
    warnVectorChannelOnce("lancedb_embedding_unavailable");
    debug.vector_stage = "fallback";
    debug.vector_error = "embedding runtime unavailable";
    if (multiQueryEnabled) {
      markBoundedMultiQueryFailure(debug, "query_embedding", "embedding runtime unavailable", toDebugErrorMessage);
    }
  } else {
    debug.vector_stage = "embedding";
    if (multiQueryEnabled) {
      vectorHandled = recallHintMultiQuery && recallHintExecutionMode === RECALL_HINT_VECTOR_EXECUTION_PARALLEL
        ? await collectRecallHintParallelCandidates(ctx, multiQueryInputs, lancedbTable)
        : await collectBoundedMultiQueryCandidatesSequential(ctx, multiQueryInputs, lancedbTable);
      if (!vectorHandled && recallHintMultiQuery) {
        debug.vector_hint_fallback_original = true;
        await collectVectorCandidates({ ...ctx, vectorQueryPlan: null });
        return;
      }
    } else {
      let queryVec = null;
      let embeddingFailed = false;
      try {
        queryVec = await generateEmbeddingRuntime(strippedQuery);
      } catch (e) {
        embeddingFailed = true;
        debug.vector_error = toDebugErrorMessage(e);
        warnVectorChannelOnce("lancedb_embedding_error", e);
      }
      if (!embeddingFailed && queryVec !== null && queryVec !== undefined) {
        const isArrayLikeVector = Array.isArray(queryVec) || ArrayBuffer.isView(queryVec);
        const queryVecLength = Number(queryVec.length || 0);
        if (!isArrayLikeVector) {
          debug.vector_error = "invalid embedding dimension";
          warnVectorChannelOnce("lancedb_embedding_invalid_dimension");
        } else if (queryVecLength === 0) {
          debug.vector_error = "empty embedding";
          warnVectorChannelOnce("lancedb_embedding_empty");
        } else if (!Array.from(queryVec).every(v => Number.isFinite(v))) {
          debug.vector_error = "invalid embedding dimension";
          warnVectorChannelOnce("lancedb_embedding_invalid_dimension");
        } else {
          debug.vector_stage = "lancedb_search";
          try {
            const rawLance = await lancedbTable.search(queryVec).limit(vectorTopK).execute();
            const lanceRows = await collectLanceRows(rawLance);
            vectorHandled = true;
            debug.vector_backend = "lancedb";
            candidateCounts.vector_raw = lanceRows.length;
            if (lanceRows.length > 0) {
              const scored = normalizeLanceCandidates(lanceRows, ctx);
              candidateCounts.vector_after_conf_filter = scored.length;
              if (scored.length > 0) channels.vector = scored;
            }
          } catch (e) {
            debug.vector_error = toDebugErrorMessage(e);
            warnVectorChannelOnce("lancedb_search_error", e);
          }
        }
      } else if (!embeddingFailed) {
        debug.vector_error = "empty embedding";
        warnVectorChannelOnce("lancedb_embedding_empty");
      }
    }
  }

  if (!vectorHandled && recallHintMultiQuery) {
    debug.vector_hint_fallback_original = true;
    await collectVectorCandidates({ ...ctx, vectorQueryPlan: null });
    return;
  }

  if (!vectorHandled && !multiQueryEnabled) {
    if (debug.vector_stage === "ready_check") {
      debug.vector_stage = "fallback";
    }
    let vectorManager = null;
    try {
      const managerResult = cfg
        ? await getMemorySearchManagerFn({ cfg })
        : await getMemorySearchManagerFn();
      vectorManager = managerResult?.manager || null;
      if (!vectorManager) {
        warnVectorChannelOnce("manager_missing", managerResult?.error ? new Error(String(managerResult.error)) : null);
      }
    } catch (e) {
      warnVectorChannelOnce("manager_init_error", e);
    }

    if (vectorManager) {
      try {
        const raw = await vectorManager.search(strippedQuery, { limit: vectorTopK });
        const candidates = Array.isArray(raw)
          ? raw
          : (Array.isArray(raw?.entries) ? raw.entries : []);
        debug.vector_backend = "memory-core-sqlite";
        candidateCounts.vector_raw = candidates.length;
        const scored = uniqueById(
          candidates
            .map(c => {
              const id = c.id || c.chunkId;
              if (!id) return null;
              const meta = confidenceMap.get(id) || {};
              const chunkMeta = chunkMetaMap.get(id) || {};
              return normalizeCandidate({
                id,
                text: c.text || c.content || "",
                path: chunkMeta.path || "",
                created_at: chunkMeta.updated_at || 0,
                similarity: c.similarity ?? c.score ?? 0.5,
                ...meta,
              });
            })
            .filter(Boolean)
            .filter(item => Number.isFinite(item.semantic_score))
            .filter(filterForRerank)
            .sort((a, b) => b.semantic_score - a.semantic_score)
            .slice(0, vectorTopK)
        );
        candidateCounts.vector_after_conf_filter = scored.length;
        if (scored.length > 0) channels.vector = scored;
      } catch (e) {
        warnVectorChannelOnce("search_error", e);
      }
    }
  }
  debug.vector_ms = Date.now() - vectorStartMs;
}
