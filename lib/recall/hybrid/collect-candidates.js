import { openConfidenceSnapshot, readCoreInvariantRows } from "./read-snapshots.js";
import {
  buildFtsFallbackQuery,
  extractExactQueryFragments,
  extractFtsFallbackTerms,
  normalizeFtsQuery,
  stripPromptMetadataPrefix,
} from "../../../query-utils.js";
import { awaitWithAutoRecallBudget } from "../request-budget.js";
import { collectFtsCandidates } from "./channels/fts.js";
import { collectKgCandidates } from "./channels/kg.js";
import { collectRecentCandidates } from "./channels/recent.js";
import { collectVectorCandidates } from "./channels/vector.js";
import {
  createFtsChannelContext,
  createHybridChannelRuntime,
  createKgChannelContext,
  createRecentChannelContext,
  createVectorChannelContext,
} from "./channel-runtime.js";
import {
  createCandidateCounts,
  createHybridDebug,
  createHybridSetupTimings,
  createHybridStageTimings,
  monotonicNow,
  normalizeHybridStageTiming,
  toDebugErrorMessage,
} from "./debug.js";
import { computeRecencyBoost, fuseChannels } from "./fusion.js";
import { resolveKgFailClosedDecision } from "./kg-fail-closed-policy.js";
import { evaluateKgTextIdInvariant, resolveKgAccessDecision } from "./kg-id-invariant.js";
import { computeLexicalConfidence, enrichLexicalCandidate, tokenizeQuery } from "./lexical.js";
import {
  inferCategoryFromChunk,
  isCandidateAllowedForRerank,
  normalizeExternalMemory,
  normalizeUnixSeconds,
  round4,
  toFiniteNumber,
} from "./normalize-candidate.js";
import {
  evaluateRecentTextIdInvariant,
  inspectRecentIsolationTopology,
  resolveRecentAccessDecision,
} from "./recent-access.js";
import { resolveRecentCanaryDecision } from "./recent-canary-policy.js";
import { evaluateRecentFailClosedPolicy } from "./recent-fail-closed-policy.js";

function lexicalMatchScore(haystack, terms) {
  if (!Array.isArray(terms) || terms.length === 0) return 0;
  const raw = String(haystack || "").toLowerCase();
  let matched = 0;
  for (const term of terms) {
    if (!term) continue;
    if (raw.includes(term)) matched += 1;
  }
  if (matched === 0) return 0;
  return round4(matched / terms.length);
}

const RECENT_CHANNEL_NAMES = ["like", "recent", "episode", "recent_fallback"];

function hasServedRecentCandidates(channels = {}) {
  return RECENT_CHANNEL_NAMES.some(name => Array.isArray(channels[name]) && channels[name].length > 0);
}

export async function collectHybridCandidates(text, options) {
  let snapshot;
  try {
    return await collectInScope(text, options, () => {
      snapshot = options.withEngineDb(db => openConfidenceSnapshot(db, options.capabilities?.dedicatedEngineReader));
      return snapshot;
    });
  } finally {
    snapshot?.close?.();
  }
}

async function collectInScope(text, {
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
}, openSnapshot) {
  const { warnVectorChannelOnce, warnHybridSearchOnce } = warnings;
  const {
    calcRealtimeConf,
    categoryMap = null,
    cfg = null,
    getLancedbTable: getLancedbTableRuntime = null,
    getLancedbRuntime: getLancedbRuntimeRuntime = null,
    vectorReadyTimeoutMs = 400,
    generateEmbedding: generateEmbeddingRuntime = null,
    vectorQueryPlan: vectorQueryPlanRuntime = null,
    recallHintVectorExecutionMode: recallHintVectorExecutionModeRuntime = "sequential",
    recallHintDebug: recallHintDebugRuntime = null,
    getMemorySearchManager: getMemorySearchManagerRuntime = null,
    kgFailClosedMode = undefined,
    kgFailClosedCanary = null,
    recentFailClosedMode = undefined,
    recentFailClosedCanary = null,
    trustedRuntimeContext = null,
  } = runtime;

  requestBudget?.throwIfCancelled("hybrid_setup");
  const scopedExecutionStartedAt = monotonicNow();
  const hybridStageTimings = createHybridStageTimings();
  const hybridSetupTimings = createHybridSetupTimings();
  const getMemorySearchManagerFn = typeof getMemorySearchManagerRuntime === "function"
    ? getMemorySearchManagerRuntime
    : (await awaitWithAutoRecallBudget(
      import("openclaw/plugin-sdk/memory-core-engine-runtime"),
      requestBudget,
      "bootstrap",
    )).getMemorySearchManager;
  const rankingConfig = hybridRetrieval.ranking || {};
  const vectorTopK = recallConfig.vectorTopK;
  const ftsTopK = recallConfig.ftsTopK;
  const likePatternTopN = recallConfig.likePatternTopN;
  const likeTopK = recallConfig.likeTopK;
  const recentTopK = recallConfig.recentTopK;
  const recentRerankTopK = recallConfig.recentRerankTopK;
  const recentFallbackTopK = recallConfig.recentFallbackTopK;
  const rrfK = rankingConfig.rrfK;
  const nowSec = resolvedSearchNowSec;
  const minConfidence = hybridRetrieval.effectiveMinConfidence;
  const lexicalConfidenceThreshold = hybridRetrieval.effectiveLexicalConfidenceThreshold;
  const channels = {};
  const rawQuery = String(text || "");
  const strippedQuery = stripPromptMetadataPrefix(rawQuery);
  const normalizedQuery = normalizeFtsQuery(strippedQuery);
  const fallbackFtsQuery = buildFtsFallbackQuery(strippedQuery);
  const fallbackRerankTerms = extractFtsFallbackTerms(fallbackFtsQuery);
  const queryTerms = tokenizeQuery(normalizedQuery);
  const exactFragments = extractExactQueryFragments(strippedQuery, 8);
  const candidateCounts = createCandidateCounts();
  const debug = createHybridDebug({
    rawQuery,
    strippedQuery,
    normalizedQuery,
    queryTerms,
    candidateCounts,
    minConfidence,
    lexicalConfidenceThreshold,
    recallHintDebug: recallHintDebugRuntime,
  });
  debug.hybrid_stage_timings = hybridStageTimings;
  debug.hybrid_setup_timings = hybridSetupTimings;
  if (searchClockProvided) debug.search_now_sec = nowSec;

  debug.sync = {
    synced: false,
    reason: "read_only_search",
  };

  const confidenceSnapshotStartedAt = monotonicNow();
  hybridSetupTimings.bootstrap_ms = normalizeHybridStageTiming(
    confidenceSnapshotStartedAt - scopedExecutionStartedAt,
  );
  const { invariantRows: confidenceRows, confidenceMap } = openSnapshot();
  const chunkSnapshotStartedAt = monotonicNow();
  hybridSetupTimings.confidence_snapshot_ms = normalizeHybridStageTiming(
    chunkSnapshotStartedAt - confidenceSnapshotStartedAt,
  );
  const chunkDbWaitStartedAt = monotonicNow();
  const coreIdRows = withCoreDb(db => {
    const chunkDbCallbackStartedAt = monotonicNow();
    hybridSetupTimings.chunk_db_wait_ms = normalizeHybridStageTiming(
      chunkDbCallbackStartedAt - chunkDbWaitStartedAt,
    );
    const chunkQueryStartedAt = monotonicNow();
    const rows = readCoreInvariantRows(db);
    hybridSetupTimings.chunk_query_ms = normalizeHybridStageTiming(monotonicNow() - chunkQueryStartedAt);
    return rows;
  });
  const invariantStartedAt = monotonicNow();
  hybridSetupTimings.chunk_map_build_ms = 0;
  hybridSetupTimings.chunk_snapshot_ms = normalizeHybridStageTiming(
    invariantStartedAt - chunkSnapshotStartedAt,
  );
  const kgTextIdInvariant = evaluateKgTextIdInvariant({
    engineRows: confidenceRows,
    coreRows: coreIdRows,
  });
  const kgAccessDecision = resolveKgAccessDecision({
    isolatedKgCapability: capabilities?.isolatedKg,
    invariant: kgTextIdInvariant,
  });
  const recentTextIdInvariant = evaluateRecentTextIdInvariant({
    engineRows: confidenceRows,
    coreRows: coreIdRows,
  });
  const invariantCompletedAt = monotonicNow();
  hybridSetupTimings.invariant_ms = normalizeHybridStageTiming(
    invariantCompletedAt - invariantStartedAt,
  );
  let recentIsolationTopology = null;
  if (capabilities?.isolatedRecent === true) {
    const topologyStartedAt = monotonicNow();
    recentIsolationTopology = inspectRecentIsolationTopology({ withCoreDb, withEngineDb });
    hybridSetupTimings.topology_ms = normalizeHybridStageTiming(monotonicNow() - topologyStartedAt);
  }
  const runtimeBuildStartedAt = monotonicNow();
  const recentAccessDecision = resolveRecentAccessDecision({
    isolatedRecentCapability: capabilities?.isolatedRecent,
    invariant: recentTextIdInvariant,
    topology: recentIsolationTopology,
  });
  const recentFailClosedDecision = evaluateRecentFailClosedPolicy({
    runtimeContext: trustedRuntimeContext,
    config: {
      mode: recentFailClosedMode,
      canary: recentFailClosedCanary,
    },
  });
  const kgFailClosedDecision = resolveKgFailClosedDecision({
    mode: kgFailClosedMode,
    canary: kgFailClosedCanary,
    context: trustedRuntimeContext,
  });
  for (const [prefix, decision] of [
    ["kg", kgFailClosedDecision],
    ["recent", recentFailClosedDecision],
  ]) {
    if (decision?.eligible !== true || decision.mode !== "full_fail_closed") continue;
    debug[`${prefix}_runtime_mode`] = "full_fail_closed";
    debug[`${prefix}_rollout_scope`] = "full";
    debug[`${prefix}_scope_required`] = false;
    debug[`${prefix}_fail_closed_scope_match`] = null;
    debug[`${prefix}_fail_closed_applied`] = false;
    debug[`${prefix}_fail_closed_fallback_suppressed`] = false;
    debug[`${prefix}_fail_closed_empty_candidate`] = false;
  }
  let recentCanaryDecision = resolveRecentCanaryDecision({
    scope: runtime.recentCanaryContext,
    provider: runtime.recentCanaryProvider,
  });
  if (recentCanaryDecision.mode === "shadow" && recentAccessDecision.requested !== true) {
    recentCanaryDecision = {
      ...recentCanaryDecision,
      mode: "off",
      reason: "isolated_recent_unavailable",
      sampled: false,
    };
  }

  const normalizeCandidate = row => normalizeExternalMemory(row, {
    nowSec,
    calcRealtimeConf,
    categoryMap,
  });
  const filterForRerank = item => isCandidateAllowedForRerank(item, minConfidence);
  const channelRuntime = createHybridChannelRuntime({
    dataAccess: {
      withCoreDb,
      withEngineDb,
      confidenceMap,
      getLancedbRuntime: getLancedbRuntimeRuntime,
      getLancedbTable: getLancedbTableRuntime,
      getMemorySearchManager: getMemorySearchManagerFn,
    },
    query: {
      normalizedQuery,
      strippedQuery,
      fallbackFtsQuery,
      fallbackRerankTerms,
      queryTerms,
      exactFragments,
    },
    limits: {
      likePatternTopN,
      ftsTopK,
      likeTopK,
      recentTopK,
      recentRerankTopK,
      recentFallbackTopK,
      vectorTopK,
      vectorReadyTimeoutMs,
    },
    rankingPolicy: {
      nowSec,
      rankingConfig,
      categoryMap,
      normalizeCandidate,
      filterForRerank,
      enrichLexicalCandidate,
      inferCategoryFromChunk,
      lexicalMatchScore,
      computeRecencyBoost,
      normalizeUnixSeconds,
      toFiniteNumber,
    },
    accessPolicy: {
      ftsAccessMode: "isolated",
      kgAccessMode: kgAccessDecision.mode,
      kgIsolationRequested: kgAccessDecision.requested,
      kgIsolationFallbackReason: kgAccessDecision.fallback_reason,
      kgFailClosedDecision,
      recentAccessMode: recentAccessDecision.mode,
      recentIsolationRequested: recentAccessDecision.requested,
      recentIsolationFallbackReason: recentAccessDecision.fallback_reason,
      recentFailClosedDecision,
      recentCanaryDecision,
    },
    vectorRuntime: {
      generateEmbedding: generateEmbeddingRuntime,
      requestBudget,
      vectorQueryPlan: vectorQueryPlanRuntime,
      recallHintVectorExecutionMode: recallHintVectorExecutionModeRuntime,
      cfg,
    },
    telemetry: {
      toDebugErrorMessage,
      warnHybridSearchOnce,
      warnVectorChannelOnce,
    },
    state: {
      channels,
      debug,
      candidateCounts,
    },
  });
  debug.recent_canary_mode = recentCanaryDecision.mode;
  debug.recent_canary_reason = recentCanaryDecision.reason;
  debug.recent_canary_scope_class = recentCanaryDecision.scope_class;
  debug.recent_canary_sampled = recentCanaryDecision.sampled === true;
  debug.recent_canary_shadow_executed = false;
  debug.recent_canary_served_mode = "none";
  debug.recent_canary_policy_error = recentCanaryDecision.policy_error === true;
  hybridSetupTimings.runtime_build_ms = normalizeHybridStageTiming(monotonicNow() - runtimeBuildStartedAt);
  hybridStageTimings.setup_ms = normalizeHybridStageTiming(monotonicNow() - scopedExecutionStartedAt);

  requestBudget?.throwIfCancelled("before_kg");
  const kgStartedAt = monotonicNow();
  await collectKgCandidates(createKgChannelContext(channelRuntime));
  requestBudget?.throwIfCancelled("after_kg");
  hybridStageTimings.kg_ms = normalizeHybridStageTiming(monotonicNow() - kgStartedAt);
  const ftsStartedAt = monotonicNow();
  const { ftsIsEmpty } = await collectFtsCandidates(createFtsChannelContext(channelRuntime));
  requestBudget?.throwIfCancelled("after_fts");
  hybridStageTimings.fts_ms = normalizeHybridStageTiming(monotonicNow() - ftsStartedAt);

  const lexicalChannels = {};
  if (Array.isArray(channels.kg) && channels.kg.length > 0) lexicalChannels.kg = channels.kg;
  if (Array.isArray(channels.fts) && channels.fts.length > 0) lexicalChannels.fts = channels.fts;
  const lexicalFusion = fuseChannels(lexicalChannels, { rrfK, nowSec, rankingConfig });
  const lexicalFusedSorted = [...lexicalFusion.fused].sort((a, b) => b.finalScore - a.finalScore);
  Object.assign(debug, computeLexicalConfidence(lexicalFusedSorted));

  const shouldSkipVector = debug.lexical_confidence >= lexicalConfidenceThreshold && lexicalFusedSorted.length > 0;
  const vectorStartedAt = monotonicNow();
  await collectVectorCandidates(createVectorChannelContext(channelRuntime, { shouldSkipVector }));
  requestBudget?.throwIfCancelled("after_vector");
  const vectorChannelTiming = Number(debug.vector_ms);
  hybridStageTimings.vector_ms = debug.vector_ms !== null
    && debug.vector_ms !== undefined
    && Number.isFinite(vectorChannelTiming)
    && vectorChannelTiming >= 0
    ? normalizeHybridStageTiming(vectorChannelTiming)
    : normalizeHybridStageTiming(monotonicNow() - vectorStartedAt);
  const recentStartedAt = monotonicNow();
  await collectRecentCandidates(createRecentChannelContext(channelRuntime, { ftsIsEmpty }));
  requestBudget?.throwIfCancelled("after_recent");
  hybridStageTimings.recent_ms = normalizeHybridStageTiming(monotonicNow() - recentStartedAt);
  debug.recent_canary_served_mode = recentCanaryDecision.mode === "shadow"
    ? "none"
    : recentAccessDecision.mode === "isolated" && hasServedRecentCandidates(channels)
      ? "isolated"
      : "none";

  const finalizeStartedAt = monotonicNow();
  const recordFinalTimings = () => {
    hybridStageTimings.finalize_ms = normalizeHybridStageTiming(monotonicNow() - finalizeStartedAt);
    hybridStageTimings.total_ms = normalizeHybridStageTiming(monotonicNow() - scopedExecutionStartedAt);
  };
  return { strippedQuery, channels, rrfK, nowSec, rankingConfig, debug, recordFinalTimings };
}
