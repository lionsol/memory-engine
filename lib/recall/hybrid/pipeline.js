import { resolveEffectiveHybridRuntimeConfig } from "../../config/effective-hybrid-runtime-config.js";
import { awaitWithAutoRecallBudget, isAutoRecallCancellation } from "../request-budget.js";
import { PRODUCTION_DEFAULT_TOP_K, normalizeTopK, resolveTopKPolicy } from "../top-k-policy.js";
import { collectHybridCandidates } from "./collect-candidates.js";
import { HYBRID_ISOLATED_DB_SCOPE_REQUIRED, runWithHybridDbAccessScope } from "./db-access.js";
import { fuseHybridCandidates } from "./result-fusion.js";

export function validateSearchNowSec(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("hybrid_search_now_sec_must_be_positive_safe_integer");
  }
  return value;
}

export function resolveSearchNowSec(value, nowMs = Date.now) {
  if (value !== undefined) return validateSearchNowSec(value);
  const currentMs = nowMs();
  if (typeof currentMs !== "number" || !Number.isFinite(currentMs)) {
    throw new Error("hybrid_search_clock_unavailable");
  }
  return validateSearchNowSec(Math.floor(currentMs / 1000));
}

export async function runHybridSearchPipeline(
  text, { topK = PRODUCTION_DEFAULT_TOP_K } = {}, runtime = {}, prepareResultSelection, warnings,
) {
  const {
    calcRealtimeConf,
    cfg = null,
    hybridRetrieval: hybridRetrievalRuntime = null,
    trustedRuntimeContext = null,
    requestBudget = null,
  } = runtime;
  const topKPolicy = resolveTopKPolicy(runtime);
  const requestedTopK = normalizeTopK(topK, { policy: topKPolicy });
  const hybridRetrieval = hybridRetrievalRuntime
    || resolveEffectiveHybridRuntimeConfig({ apiConfig: cfg }).hybridRetrieval;
  const recallConfig = hybridRetrieval.recall || {};
  const configuredRecallTopK = normalizeTopK(recallConfig.topK, { policy: topKPolicy });
  const k = requestedTopK || configuredRecallTopK;
  const selectResults = prepareResultSelection(text, k);
  if (typeof runtime?.withHybridDbAccessScope !== "function") {
    const error = new Error(HYBRID_ISOLATED_DB_SCOPE_REQUIRED);
    error.code = HYBRID_ISOLATED_DB_SCOPE_REQUIRED;
    throw error;
  }
  if (typeof calcRealtimeConf !== "function") throw new Error("hybridSearch runtime.calcRealtimeConf is required");
  const searchClockProvided = Object.hasOwn(runtime, "searchNowSec");
  const resolvedSearchNowSec = searchClockProvided
    ? validateSearchNowSec(runtime.searchNowSec)
    : resolveSearchNowSec(undefined);
  const createCancellationResult = error => ({
    pool: 0,
    results: [],
    channels: [],
    channel_sizes: {},
    debug: {
      request_cancelled: true,
      cancellation_status: "cancelled",
      trace_id: typeof trustedRuntimeContext?.requestIdentity === "string"
        ? trustedRuntimeContext.requestIdentity.slice(0, 128)
        : null,
      cancellation_stage: String(
        requestBudget?.cancellationDiagnostics?.cancellation_stage
          || error?.stage
          || requestBudget?.cancellationStage
          || "request",
      ).slice(0, 64),
      vector_timing_status: "cancelled",
      ...(error?.vectorTimings && typeof error.vectorTimings === "object"
        ? error.vectorTimings
        : requestBudget?.cancellationDiagnostics?.timings || {}),
    },
    note: "auto recall request cancelled",
  });

  try {
    return await awaitWithAutoRecallBudget(
      runWithHybridDbAccessScope(runtime, async ({ withCoreDb, withEngineDb, capabilities }) => {
        const collected = await collectHybridCandidates(text, {
          runtime,
          withCoreDb,
          withEngineDb,
          capabilities,
          hybridRetrieval,
          recallConfig,
          resolvedSearchNowSec,
          searchClockProvided,
          requestBudget,
          warnings,
        });
        const strategy = k === 3 ? runtime.explicitSearchStrategy : undefined;
        const { names, fusedSorted, debugInfo, emptyResponse, decision } = fuseHybridCandidates(collected, strategy);
        if (emptyResponse) return emptyResponse;

        requestBudget?.throwIfCancelled("after_recent");
        const selected = await selectResults({
          decision,
          query: collected.strippedQuery,
          fusedSorted,
          topK: k,
          withCoreDb,
          withEngineDb,
          requestBudget,
          debugInfo,
        });
        const response = {
          pool: fusedSorted.length,
          channels: names,
          channel_sizes: Object.fromEntries(names.map(name => [name, collected.channels[name].length])),
          debug: debugInfo,
          ...selected,
        };
        collected.recordFinalTimings();
        return response;
      }),
      requestBudget,
      "hybrid_search",
      { trackStage: false },
    );
  } catch (error) {
    if (isAutoRecallCancellation(error) || requestBudget?.isCancelled?.()) {
      return createCancellationResult(error);
    }
    throw error;
  }
}
