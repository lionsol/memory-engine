import { composeCanonicalMemoryObject } from "../canonical/memory-object.js";
import derivedSummary from "../checkpoint/derived-summary-read.cjs";
import derivedLocator from "../checkpoint/derived-summary-locator.cjs";
import { buildLiteralPrefixGlob, resolveExactOrUniquePrefixRows } from "../id-prefix-resolution.js";
import { normalizeExternalMemory } from "../recall/hybrid/normalize-candidate.js";
import { normalizeHybridRuntimeContext } from "../recall/hybrid/runtime-context.js";

function chunkArray(values, size = 400) {
  const result = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function buildChunkColumnExpr(columns, name, fallback = "NULL") {
  return columns.has(name) ? `c.${name} AS ${name}` : `${fallback} AS ${name}`;
}

function readChunkColumns(db) {
  try {
    const rows = db.prepare("PRAGMA table_info(chunks)").all();
    return new Set(rows.map((row) => String(row.name || "")));
  } catch {
    return new Set();
  }
}

export function createGetRunner(runtime) {
  const getRuntime = runtime?.get || runtime || {};
  const hybridRuntime = normalizeHybridRuntimeContext(runtime?.hybrid || runtime);
  const { dataAccess, retrievalPolicy } = hybridRuntime;
  const withDb = getRuntime.withDb || dataAccess.withDb;
  const runCoreDb = getRuntime.withCoreDb || dataAccess.withCoreDb || withDb;
  const runEngineDb = getRuntime.withEngineDb || dataAccess.withEngineDb || withDb;
  const calcRealtimeConf = getRuntime.calcRealtimeConf || retrievalPolicy.calcRealtimeConf;
  const CATEGORY_MAP = getRuntime.CATEGORY_MAP || getRuntime.categoryMap || retrievalPolicy.categoryMap;
  const onMemoryEngineGetSuccess = getRuntime.onMemoryEngineGetSuccess;

  return async function runMemoryEngineGet(params = {}) {
    const lookupId = String(params.id || "").trim();
    if (!lookupId) return { error: "id required" };
    if (lookupId.startsWith("checkpoint:")) {
      try {
        if (!getRuntime.memoryDir) throw new Error("derived_memory_directory_unavailable");
        const result = derivedSummary.readDerivedSummary(lookupId.slice("checkpoint:".length), {
          directory: derivedSummary.archiveDirectory(getRuntime.memoryDir),
          purpose: params.purpose, itemIndex: params.item_index, sourceId: params.source_id,
        });
        return { found: true, memory: { id: lookupId, kind: "derived_summary", ...result } };
      } catch (error) {
        return { found: false, id: lookupId, code: "MEMORY_GET_DERIVED_INVALID",
          error: "derived archive read failed", reason: error.code || error.message };
      }
    }

    const coreRows = runCoreDb((db) => {
      const columns = readChunkColumns(db);
      const selectColumns = [
        "SELECT c.id,",
        buildChunkColumnExpr(columns, "path"),
        ",",
        buildChunkColumnExpr(columns, "source"),
        ",",
        buildChunkColumnExpr(columns, "start_line"),
        ",",
        buildChunkColumnExpr(columns, "end_line"),
        ",",
        buildChunkColumnExpr(columns, "updated_at", "0"),
        ",",
        buildChunkColumnExpr(columns, "hash"),
        ",",
        buildChunkColumnExpr(columns, "text", "''"),
        "FROM chunks c",
      ].join(" ");
      const exact = db.prepare(`${selectColumns} WHERE c.id = ? LIMIT 1`).all(lookupId)
        .find(row => String(row?.id ?? "") === lookupId);
      if (exact) return [exact];
      return db.prepare([
        selectColumns,
        "WHERE c.id GLOB ?",
        "ORDER BY c.id ASC",
        "LIMIT 2",
      ].join(" ")).all(buildLiteralPrefixGlob(lookupId));
    });
    if (coreRows.length === 0) {
      return {
        found: false,
        id: lookupId,
        error: "not found",
      };
    }

    const engineRows = runEngineDb((db) => {
      const rows = [];
      for (const batch of chunkArray(coreRows.map(row => row.id))) {
        const placeholders = batch.map(() => "?").join(", ");
        rows.push(...db.prepare([
          "SELECT chunk_id, initial_confidence, confidence, last_confidence_update, base_tau, hit_count,",
          "is_protected, conflict_flag, is_archived, category",
          `FROM memory_confidence WHERE chunk_id IN (${placeholders})`,
        ].join(" ")).all(...batch));
      }
      return rows;
    });
    const engineRowsById = new Map();
    for (const engineRow of engineRows) {
      const id = String(engineRow?.chunk_id ?? "");
      const group = engineRowsById.get(id) || [];
      group.push(engineRow);
      engineRowsById.set(id, group);
    }
    const rows = coreRows.map(row => {
      const matchingEngineRows = engineRowsById.get(String(row.id)) || [];
      const meta = matchingEngineRows.length === 1 ? matchingEngineRows[0] : null;
      return {
        ...row,
        confidence: meta?.confidence ?? null,
        last_confidence_update: meta?.last_confidence_update ?? null,
        base_tau: meta?.base_tau ?? 7.0,
        hit_count: meta?.hit_count ?? 0,
        is_protected: meta?.is_protected ?? 0,
        conflict_flag: meta?.conflict_flag ?? 0,
        is_archived: meta?.is_archived ?? 0,
        category: meta?.category ?? null,
        _managed: matchingEngineRows.length > 0,
      };
    }).sort((left, right) => {
      if (left._managed !== right._managed) return left._managed ? -1 : 1;
      const leftReinforced = Number(left.last_confidence_update ?? -Infinity);
      const rightReinforced = Number(right.last_confidence_update ?? -Infinity);
      if (leftReinforced !== rightReinforced) return rightReinforced - leftReinforced;
      const leftUpdated = Number(left.updated_at ?? 0);
      const rightUpdated = Number(right.updated_at ?? 0);
      if (leftUpdated !== rightUpdated) return rightUpdated - leftUpdated;
      return String(left.id).localeCompare(String(right.id));
    });
    const resolution = resolveExactOrUniquePrefixRows(rows, lookupId, "id");

    if (resolution.status === "ambiguous") {
      return {
        found: false,
        id: lookupId,
        error: "multiple matches",
        matches: resolution.matches.map((candidate) => String(candidate.id || "").slice(0, 16)),
      };
    }
    if (resolution.status !== "resolved" || !resolution.row) {
      return {
        found: false,
        id: lookupId,
        error: "not found",
      };
    }
    const row = resolution.row;
    const matchingEngineRows = engineRowsById.get(String(row.id)) || [];
    if (matchingEngineRows.length > 1) {
      return {
        found: false,
        id: String(row.id),
        error: "canonical read failed",
        code: "MEMORY_GET_CANONICAL_INVALID",
        reason: "engine_ambiguous",
      };
    }

    let canonical;
    try {
      canonical = composeCanonicalMemoryObject(row, matchingEngineRows[0] || null);
    } catch (error) {
      return {
        found: false,
        id: String(row.id || lookupId),
        error: "canonical read failed",
        code: "MEMORY_GET_CANONICAL_INVALID",
        reason: typeof error?.reason === "string" ? error.reason : "canonical_invalid",
      };
    }

    const lifecycle = canonical.lifecycle;
    const managed = lifecycle.management === "managed";
    const normalized = normalizeExternalMemory({
      id: canonical.memory_id,
      text: canonical.source.text,
      path: canonical.source.path,
      updated_at: canonical.source.updated_at,
      category: canonical.classification.category,
      confidence: managed ? lifecycle.confidence : null,
      last_confidence_update: managed ? lifecycle.last_confidence_update : null,
      base_tau: managed ? lifecycle.base_tau_days : null,
      hit_count: managed ? lifecycle.hit_count : 0,
      is_protected: managed && lifecycle.protected ? 1 : 0,
      conflict_flag: managed && lifecycle.conflict ? 1 : 0,
      is_archived: managed && lifecycle.archived ? 1 : 0,
    }, {
      nowSec: Math.floor(Date.now() / 1000),
      calcRealtimeConf,
      categoryMap: CATEGORY_MAP,
    }) || { id: canonical.memory_id };
    const startLine = canonical.source.line_start;
    const endLine = canonical.source.line_end;
    const result = {
      found: true,
      memory: {
        ...normalized,
        id: canonical.memory_id,
        memory_id: canonical.memory_id,
        canonical_id: canonical.canonical_id,
        kind: canonical.classification.kind,
        category_authority: canonical.classification.category_authority,
        source: canonical.source.core_source,
        start_line: startLine,
        end_line: endLine,
        line_range: { start: startLine, end: endLine },
        updated_at: canonical.source.updated_at,
        text: canonical.source.text,
      },
    };
    try {
      const linked = derivedLocator.resolveDerivedSnippet({ path: canonical.source.path,
        text: canonical.source.text, hash: canonical.source.core_hash,
        start_line: startLine, end_line: endLine }, { memoryDir: getRuntime.memoryDir,
        purpose: params.purpose, itemIndex: params.item_index, sourceId: params.source_id });
      if (linked) {
        result.memory.derived_memory = linked.metadata;
        if (linked.evidence) result.memory.derived_evidence = linked.evidence;
      }
    } catch (error) {
      return { found: false, id: String(row.id), code: "MEMORY_GET_DERIVED_INVALID",
        error: "derived archive read failed", reason: error.code || error.message };
    }
    if (typeof onMemoryEngineGetSuccess === "function") {
      onMemoryEngineGetSuccess(result.memory.id, params);
    }
    return result;
  };
}
