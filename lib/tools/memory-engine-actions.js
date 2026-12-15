import { createAddMemory } from "../application/add/add-memory.js";
import { citeMemory } from "../application/cite-memory.js";
import { createGetRunner } from "../application/get-memory.js";
import { archiveMemory } from "../application/lifecycle/archive-memory.js";
import { bridgeKnowledgeGraph } from "../application/lifecycle/kg-bridge.js";
import { readMemoryStatus } from "../application/memory-status.js";
import { createSearchRunner } from "../application/search-memory.js";
import { updateMemory } from "../application/update-memory.js";
import derivedEvidenceConsumer from "../checkpoint/derived-evidence-consumer.cjs";
import { detectRelatedConflictsIsolated } from "../lifecycle/operations.js";
import { MEMORY_CITE_NOT_AUTHORIZED } from "../recall/cite-authority.js";
import { sanitizeRecallHintRuntimeContextV1 } from "../recall/hint/recall-hint-runtime-canary-v1.js";
import { normalizeHybridRuntimeContext } from "../recall/hybrid/runtime-context.js";
import { INVALID_TOP_K, validateTopK } from "../recall/top-k-policy.js";
import { projectMemoryEngineSearchToolResult } from "./search-result.js";
import { toLegacyActionError, toLegacyStatusResult, toLegacyUpdateResult } from "./tool-result.js";

export function createMemoryEngineExecute(runtime) {
  const actionRuntime = runtime?.action || runtime || {};
  const hybridRuntime = normalizeHybridRuntimeContext(runtime?.hybrid || runtime);
  const { dataAccess, retrievalPolicy, telemetry } = hybridRuntime;
  const {
    withDb = dataAccess.withDb,
    withCoreDb,
    withEngineDb,
    withEngineDbReadonly,
    getLancedbTable = dataAccess.getLancedbTable,
    now: nowProvider = () => Date.now(),
    recordMemoryEvent = telemetry.recordMemoryEvent,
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
  const addMemory = createAddMemory(actionRuntime, {
    runCoreDb, runEngineDb, runEngineDbReadonly, getLancedbTable, recordMemoryEvent, nowProvider, retrievalPolicy,
  });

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
            return await addMemory({ text, category, isProtected }, nowSec);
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
