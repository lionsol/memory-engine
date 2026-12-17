import {
  recallHintDebug,
  resolveRecallHint,
  resolveRecallHintCanaryDecision,
} from "../recall/hint/explicit-search-recall-hint.js";
import { resolveRhL3RuntimeProbeV1 } from "../recall/hint/rh-l3-runtime-probe-v1.js";
import {
  MEMORY_EXPLICIT_RERANK_CONFIG_INVALID,
  normalizeExplicitSearchRerankPolicy,
} from "../recall/hybrid/explicit-search-rerank-profile.js";
import {
  buildHybridSearchRuntime,
  normalizeHybridRuntimeContext,
  recordHybridRuntimeObservation,
} from "../recall/hybrid/runtime-context.js";
import { INVALID_TOP_K, validateTopK } from "../recall/top-k-policy.js";

function createResolverErrorProvider(message = "recent_canary_context_error") {
  return function recentCanaryResolverErrorProvider() {
    throw new Error(message);
  };
}

function sanitizeResolvedRecentCanaryContext(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.source !== "openclaw_runtime") return null;
  return {
    source: "openclaw_runtime",
    agentIdentity: value.agentIdentity ?? null,
    sessionIdentity: value.sessionIdentity ?? null,
    requestIdentity: value.requestIdentity ?? null,
    chatType: value.chatType ?? null,
  };
}

function resolveInjectedRecentCanaryContext({
  trustedRuntimeContext = null,
  recentCanaryProvider = null,
  resolveRecentCanaryContext = null,
} = {}) {
  if (typeof resolveRecentCanaryContext !== "function") {
    return {
      recentCanaryContext: null,
      recentCanaryProvider,
    };
  }

  try {
    const resolved = resolveRecentCanaryContext({
      trustedRuntimeContext,
    });
    return {
      recentCanaryContext: sanitizeResolvedRecentCanaryContext(resolved),
      recentCanaryProvider,
    };
  } catch {
    return {
      recentCanaryContext: null,
      recentCanaryProvider: createResolverErrorProvider(),
    };
  }
}

export function createSearchRunner(runtime) {
  const hybridRuntime = normalizeHybridRuntimeContext(runtime?.hybrid || runtime);
  const { dataAccess, retrievalPolicy, telemetry } = hybridRuntime;
  const defaultSurface = telemetry.hybridObservationSurface || "memory_engine_action_search";

  return async function runMemoryEngineSearch(params = {}, invocation = {}) {
    const topKResult = validateTopK(params.top_k);
    if (!topKResult.valid) {
      return { error: INVALID_TOP_K, code: INVALID_TOP_K };
    }
    const queryText = String(params.query || params.text || "").trim();
    if (!queryText) return { error: "query text required for search" };
    const topK = topKResult.value;
    const strategy = retrievalPolicy.explicitSearchStrategy;
    const adaptive = ["fast", "balanced", "accurate"].includes(strategy);
    let explicitSearchRerankProfile = null;
    try {
      explicitSearchRerankProfile = normalizeExplicitSearchRerankPolicy(
        adaptive && (topK !== 3 || strategy === "fast") ? null : retrievalPolicy.explicitSearchRerankPolicy,
        topK,
      );
    } catch (error) {
      const code = error?.code || MEMORY_EXPLICIT_RERANK_CONFIG_INVALID;
      return { error: code, code };
    }
    const lancedbTable = params.lancedbTable !== undefined
      ? params.lancedbTable
      : dataAccess.getLancedbTable();
    const {
      recentCanaryContext,
      recentCanaryProvider: recentCanaryProviderForCall,
    } = resolveInjectedRecentCanaryContext({
      trustedRuntimeContext: retrievalPolicy.trustedRuntimeContext,
      recentCanaryProvider: retrievalPolicy.recentCanaryProvider,
      resolveRecentCanaryContext: retrievalPolicy.resolveRecentCanaryContext,
    });
    const hybridSearchOverrides = {
      getLancedbTable: () => lancedbTable,
      recentCanaryProvider: recentCanaryProviderForCall,
      recentCanaryContext,
      trustedRuntimeContext: retrievalPolicy.trustedRuntimeContext,
    };
    if (adaptive && topK === 3) hybridSearchOverrides.explicitSearchStrategy = strategy;
    if (explicitSearchRerankProfile) {
      hybridSearchOverrides.explicitSearchRerankProfile = explicitSearchRerankProfile;
    }
    if (invocation.action === "memory_engine_search") {
      const recallHintCanary = resolveRecallHintCanaryDecision(retrievalPolicy, invocation);
      if (recallHintCanary.probe_allowed === true) {
        const probe = resolveRhL3RuntimeProbeV1({
          probeId: recallHintCanary.execution_probe,
          query: queryText,
        });
        hybridSearchOverrides.recallHintDebug = recallHintDebug({
          mode: probe.applied ? "recall_hint_v1" : "none",
          status: probe.reason,
          hint: probe.hint,
          expansionCount: probe.vectorQueryPlan?.queries?.length || 0,
          canaryDecision: recallHintCanary,
        });
        if (probe.vectorQueryPlan) {
          hybridSearchOverrides.vectorQueryPlan = probe.vectorQueryPlan;
          hybridSearchOverrides.recallHintVectorExecutionMode = recallHintCanary.vector_execution_mode;
        }
      } else if (recallHintCanary.provider_allowed === true) {
        const recallHint = await resolveRecallHint(retrievalPolicy, queryText, recallHintCanary);
        hybridSearchOverrides.recallHintDebug = recallHint.debug;
        if (recallHint.vectorQueryPlan) {
          hybridSearchOverrides.vectorQueryPlan = recallHint.vectorQueryPlan;
          hybridSearchOverrides.recallHintVectorExecutionMode = recallHintCanary.vector_execution_mode;
        }
      } else {
        hybridSearchOverrides.recallHintDebug = recallHintDebug({
          status: "canary_blocked",
          canaryDecision: recallHintCanary,
        });
      }
    }
    const result = await retrievalPolicy.hybridSearch(queryText, { topK }, buildHybridSearchRuntime(
      hybridRuntime,
      hybridSearchOverrides,
    ));
    recordHybridRuntimeObservation(hybridRuntime, {
      surface: invocation.surface || defaultSurface,
      result,
      traceId: invocation.toolCallId || null,
      toolCallId: invocation.toolCallId || null,
    });
    if (!result?.error && typeof telemetry.onMemoryEngineSearchSuccess === "function") {
      telemetry.onMemoryEngineSearchSuccess(result, invocation);
    }
    const projected = {
      pool: result.pool,
      channels: result.channels,
      channel_sizes: result.channel_sizes,
      debug: result.debug,
      results: result.results,
    };
    if (typeof result?.error === "string") projected.error = result.error;
    if (typeof result?.code === "string") projected.code = result.code;
    return projected;
  };
}
