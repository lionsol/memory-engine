import { safeRelativePath } from "../../path-utils.js";
import { selectSmartAddCoreRows } from "../../smart-add-core-binding.js";
import { failedAddResult, pendingAddResult } from "./add-result.js";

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

export function prepareAddSource({
  autoRouteCategory, dateStrInTimeZone, SMART_ADD_TIME_ZONE, resolve, WORKSPACE, SMART_ADD_DIR,
  buildSmartAddFingerprint, runCoreDb,
}, { text, category, isProtected }) {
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
    return { result: failedAddResult(cat, "core_pre_snapshot_failed", error) };
  }
  const fingerprint = buildSmartAddFingerprint(text, cat, isProtected);
  return { text, cat, isProtected, fileDir, filePath, entryId, fileRel, beforeIds, fingerprint };
}

export function persistAddSource({ appendSmartAdd, syncIndexIfNeeded, runCoreDb }, source) {
  const { text, cat, isProtected, fileDir, filePath, entryId, fileRel, fingerprint } = source;
  return appendSmartAdd({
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
}

export function bindAddSource({ runCoreDb, catParams }, source, appendResult) {
  const { cat, isProtected, fileRel, beforeIds } = source;
  const deduped = !appendResult.appended;
  const entrySource = appendResult.entry_source;
  const dedupeResult = deduped ? { deduped: true, reason: appendResult.reason } : {};
  if (deduped && !entrySource) {
    return {
      result: {
        success: true,
        ...dedupeResult,
        category: cat,
        ...(Object.hasOwn(appendResult, "entry_source") ? {
          derived_state: "pending",
          needs_reconcile: true,
          reconcile_reason: "entry_identity_unverified",
        } : {}),
      },
    };
  }

  const { conf, tau } = catParams(cat, isProtected);
  const sync = appendResult.sync || null;
  const binding = { ...source, deduped, dedupeResult, entrySource, conf, tau, sync };
  if (sync && (sync.ok === false || sync.error)) {
    return { result: pendingAddResult(binding, "sync_failed") };
  }

  let afterRows;
  try {
    afterRows = readCoreChunkRowsForPath(runCoreDb, fileRel, Boolean(entrySource));
  } catch (error) {
    return { result: pendingAddResult(binding, "index_observation_failed", { derived_error: String(error?.message || error) }) };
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
    return { result: pendingAddResult(binding, pendingReason) };
  }
  return { ...binding, newCoreRows, chunksAdded, ambiguous: managed?.ambiguous };
}
