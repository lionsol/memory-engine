import { createCardMatcher } from "./card-match.js";
import { ownerIdentityStatus } from "./auto-recall-debug-metadata.js";
import { randomUUID as createRandomUUID } from "node:crypto";

import {
  explainAutoRecallSkip,
  formatAutoRecallContext,
  parseCitedMemoryIds,
  shouldInjectCandidate,
  shouldUseAutoRecallCardRuntime,
} from "../../auto-recall.js";
import { stripPromptMetadataPrefix } from "../../query-utils.js";
import {
  batchReinforce as defaultBatchReinforce,
  buildRecallCompletedMetadata,
} from "../memory-confidence.js";
import {
  buildReinforcementAllowedIds,
  filterCitedIdsForReinforcement,
} from "./auto-recall-reinforcement.js";
import { buildAutoRecallDebugMetadata } from "./auto-recall-debug-metadata.js";
import { analyzeAutoRecallIntent } from "./auto-recall-intent.js";
import { evaluateAutoRecallRuntimeGate } from "./auto-recall-runtime-gate.js";
import {
  buildQ6ShadowAutoRecallDecisionV1,
  resolveAutoRecallShadowScope,
} from "./auto-recall-shadow.js";
import { createAutoRecallTurnStateManager } from "./auto-recall-turn-state.js";
import {
  MEMORY_CITE_NOT_AUTHORIZED,
  resolveAuthorizedMemoryIds,
} from "./cite-authority.js";
import { formatDirectCardContext } from "./disclosure/direct-card-formatter.js";
import { evaluateDirectCardProductionBoundary } from "./disclosure/direct-card-production-boundary.js";
import { DISCLOSURE_DECISIONS } from "./disclosure/disclosure-types.js";
import {
  buildHybridSearchRuntime,
  recordHybridRuntimeObservation,
} from "./hybrid/runtime-context.js";
import { createHybridTrafficOriginRegistry } from "./hybrid/traffic-origin.js";
import {
  awaitWithAutoRecallBudget,
  createAutoRecallRequestBudget,
  isAutoRecallCancellation,
} from "./request-budget.js";

const MEMORY_SUPPLEMENT_SENTINEL = "MEMORY_SUPPLEMENT_SENTINEL";
const MEMORY_SUPPLEMENT_BOUNDARY_START = "<!-- MEMORY_ENGINE_SUPPLEMENT_START -->";
const MEMORY_SUPPLEMENT_BOUNDARY_END = "<!-- MEMORY_ENGINE_SUPPLEMENT_END -->";
const MAX_DIRECT_CARD_DIAGNOSTIC_ITEMS = 3;
const MAX_DIRECT_CARD_DIAGNOSTIC_STRING_LENGTH = 96;

function boundedDirectCardDiagnosticMemoryId(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const id = String(value).slice(0, 16);
  return id || null;
}

function boundedDirectCardDiagnosticString(value) {
  if (typeof value !== "string") return null;
  const compact = value
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!compact || !/^[A-Za-z0-9_:-]+$/u.test(compact)) return null;
  return compact.slice(0, MAX_DIRECT_CARD_DIAGNOSTIC_STRING_LENGTH);
}

function directCardDiagnosticLimit(topK) {
  const numericTopK = Number(topK);
  if (!Number.isFinite(numericTopK) || numericTopK <= 0) return 0;
  return Math.min(Math.floor(numericTopK), MAX_DIRECT_CARD_DIAGNOSTIC_ITEMS);
}

function projectDirectCardDiagnosticRecords(value, fields, limit) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, limit)
    .map(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const projected = {};
      const memoryId = boundedDirectCardDiagnosticMemoryId(item.memory_id);
      if (memoryId !== null) projected.memory_id = memoryId;
      for (const field of fields) {
        const bounded = boundedDirectCardDiagnosticString(item[field]);
        if (bounded !== null) projected[field] = bounded;
      }
      return Object.keys(projected).length > 0 ? projected : null;
    })
    .filter(Boolean);
}

function classifyDirectCardBoundaryError(error) {
  const reason = boundedDirectCardDiagnosticString(error?.reason);
  return reason || "direct_card_boundary_error";
}

function hasDirectCardBoundaryError(result) {
  return Array.isArray(result?.capabilityResults) && result.capabilityResults.some(item => (
    item?.reason === "direct_card_boundary_error"
  ));
}

export function resolveAutoRecallHookSessionId(event, ctx) {
  return event?.sessionId ||
    event?.session_id ||
    ctx?.sessionId ||
    event?.sessionKey ||
    ctx?.sessionKey ||
    ctx?.runId ||
    null;
}

export function resolveAutoRecallHookSessionKey(event, ctx) {
  return event?.sessionKey ||
    event?.session_key ||
    ctx?.sessionKey ||
    ctx?.session_key ||
    null;
}

function buildMemoryPromptSupplement(turnState, params) {
  const sessionId = resolveAutoRecallHookSessionId(params, params?.ctx || params);
  const injected = sessionId ? (turnState.getTurnStateBySession(sessionId)?.injectedIds || []) : [];
  return [
    MEMORY_SUPPLEMENT_BOUNDARY_START,
    `${MEMORY_SUPPLEMENT_SENTINEL}: active`,
    `MEMORY_SUPPLEMENT_INJECTED_COUNT: ${injected.length}`,
    "## Memory Engine - 记忆置信度系统",
    "",
    "### 工作流",
    "1. **搜索记忆** → `memory_engine_search` query=`你的问题`",
    "2. **查看详情** → `memory_engine_get` id=`搜索结果中的id`",
    "3. **引用强化** → 只可调 `memory_engine` action=`cite` 强化本轮 Search 返回的 id，chunk_ids=[结果中的id]",
    "4. **存储新记忆** → 需要长期记住的事实，用 `memory_engine` action=`add`",
    "",
    "规则：引用搜索结果却不调 `cite`，那些记忆会随时间衰减消失。",
    "每次 `cite` 让记忆更牢固（hit+1, conf+0.1, 半衰期延长）。",
    MEMORY_SUPPLEMENT_BOUNDARY_END,
  ];
}

function recordSkippedRecall({
  recordMemoryEvent,
  prompt,
  result = null,
  skipReason,
  sessionId,
  traceId,
  startedAt,
  now,
}) {
  recordMemoryEvent({
    event_type: "auto_recall_debug",
    session_id: sessionId,
    trace_id: traceId,
    source: "autoRecall",
    metadata_json: buildAutoRecallDebugMetadata(prompt, result, skipReason),
  });
  recordMemoryEvent({
    event_type: "recall_completed",
    session_id: sessionId,
    trace_id: traceId,
    latency_ms: now() - startedAt,
    candidate_count: 0,
    injected_count: 0,
    source: "autoRecall",
    metadata_json: buildRecallCompletedMetadata({
      skipped: true,
      skip_reason: skipReason,
      candidate_count: 0,
      strict_count: 0,
      fallback_count: 0,
      post_rerank_count: 0,
    }),
  });
}

function requireFunction(value, name) {
  if (typeof value !== "function") {
    throw new TypeError(`createAutoRecallHookLifecycle requires ${name}`);
  }
  return value;
}

export function createAutoRecallHookLifecycle({
  api,
  autoRecallConfig,
  apiConfig = api?.config ?? null,
  recordMemoryEvent,
  withDb,
  batchReinforce = defaultBatchReinforce,
  now = () => Date.now(),
  randomUUID = createRandomUUID,
  turnState = createAutoRecallTurnStateManager(),
  trafficOriginRegistry = createHybridTrafficOriginRegistry(),
  evaluateDirectCardBoundary = evaluateDirectCardProductionBoundary,
} = {}) {
  const writeEvent = requireFunction(recordMemoryEvent, "recordMemoryEvent");
  const runWithDb = requireFunction(withDb, "withDb");
  const reinforceBatch = requireFunction(batchReinforce, "batchReinforce");
  const currentTime = requireFunction(now, "now");
  const createTraceId = requireFunction(randomUUID, "randomUUID");
  const evaluateDirectCard = requireFunction(evaluateDirectCardBoundary, "evaluateDirectCardBoundary");
  let registered = false;

  const recordQ6ShadowDecision = ({ sessionId, traceId, envelope }) => {
    if (!envelope || envelope.mode !== "shadow") return;
    writeEvent({
      event_type: "auto_recall_debug",
      session_id: sessionId,
      trace_id: traceId,
      source: "autoRecall",
      metadata_json: envelope,
    });
  };

  const resolveTrafficOriginContext = (toolCallId, surface = null) => (
    trafficOriginRegistry.consume(toolCallId, surface)
  );

  const resolveExplicitSearchRuntimeContext = toolCallId => {
    turnState.cleanupExpired();
    const scope = toolCallId ? turnState.getToolInvocationScope(toolCallId) : null;
    if (!scope?.sessionId) return null;
    return Object.freeze({
      source: "openclaw_runtime",
      sessionIdentity: scope.sessionId,
      runIdentity: scope.runId || null,
      requestIdentity: toolCallId || null,
    });
  };

  const onMemoryEngineGetSuccess = (memoryId, params) => {
    const toolCallId = params?._toolCallId || null;
    const scope = toolCallId ? turnState.getToolInvocationScope(toolCallId) : null;
    if (!scope?.runId) {
      writeEvent({
        event_type: "auto_recall_debug",
        session_id: scope?.sessionId || null,
        trace_id: null,
        source: "autoRecall.tool_bridge",
        metadata_json: {
          debug_type: "memory_engine_get_scope_missing",
          reason: toolCallId ? "tool_call_scope_not_found" : "tool_call_id_missing",
          tool_call_id: toolCallId,
          memory_id: String(memoryId || "").slice(0, 16),
        },
      });
      return;
    }
    turnState.recordMemoryEngineGet({
      runId: scope.runId,
      memoryId,
    });
    turnState.deleteToolInvocationScope(toolCallId);
  };

  const onMemoryEngineSearchSuccess = (result, invocation = {}) => {
    turnState.cleanupExpired();
    const toolCallId = invocation?.toolCallId || null;
    const scope = toolCallId ? turnState.getToolInvocationScope(toolCallId) : null;
    if (!scope?.runId || !turnState.getTurnState(scope.runId)) {
      if (toolCallId) turnState.deleteToolInvocationScope(toolCallId);
      return false;
    }
    const memoryIds = Array.isArray(result?.results)
      ? result.results.map(item => item?.memory_id || item?.chunk_id)
        .filter(id => typeof id === "string")
      : [];
    const recorded = turnState.recordMemoryEngineSearch({
      runId: scope.runId,
      memoryIds,
    });
    turnState.deleteToolInvocationScope(toolCallId);
    return recorded;
  };

  const authorizeMemoryEngineCite = (toolCallId, requestedIds) => {
    turnState.cleanupExpired();
    const scope = toolCallId ? turnState.getToolInvocationScope(toolCallId) : null;
    const state = scope?.runId ? turnState.getTurnState(scope.runId) : null;
    if (toolCallId) turnState.deleteToolInvocationScope(toolCallId);
    const servedIds = state?.memoryEngineSearchExactIds instanceof Set
      ? [...state.memoryEngineSearchExactIds]
      : Array.isArray(state?.memoryEngineSearchExactIds)
        ? state.memoryEngineSearchExactIds
        : [];
    const resolution = state
      ? resolveAuthorizedMemoryIds(requestedIds, servedIds)
      : null;
    if (!resolution?.authorized) {
      const code = resolution?.code || resolution?.error || MEMORY_CITE_NOT_AUTHORIZED;
      return { authorized: false, error: code, code };
    }
    return { authorized: true, resolved_ids: resolution.resolved_ids };
  };

  const register = (hybridRuntimeContext) => {
    if (registered) return false;
    registered = true;

    if (typeof api?.on === "function") {
      api.on("before_tool_call", async (event, ctx) => {
        turnState.cleanupExpired();
        const toolName = event?.toolName || ctx?.toolName || null;
        if (toolName !== "memory_engine" && toolName !== "memory_engine_search") return;
        const toolCallId = event?.toolCallId || ctx?.toolCallId || null;
        const runId = ctx?.runId || event?.runId || null;
        const sessionId = ctx?.sessionId || resolveAutoRecallHookSessionId(event, ctx);
        if (toolCallId && runId && !turnState.getTurnState(runId)) {
          turnState.createTurnState({ runId, sessionId });
        }
        if (toolCallId && runId) {
          turnState.recordToolInvocationScope({ toolCallId, runId, sessionId });
        }
        trafficOriginRegistry.recordBeforeToolCall({
          event,
          ctx,
          surface: toolName === "memory_engine_search"
            ? "memory_engine_search"
            : "memory_engine_action_search",
        });
      });
    }

    if (autoRecallConfig?.enabled && typeof api?.on === "function") {
      const autoRecallTopK = autoRecallConfig.topK;
      const autoRecallTimeoutMs = autoRecallConfig.timeoutMs;
      console.log(`[memory-engine] autoRecall hook registered topK=${autoRecallTopK} timeoutMs=${autoRecallTimeoutMs}`);

      api.on("before_prompt_build", async (event, ctx) => {
        const requestBudget = createAutoRecallRequestBudget(autoRecallTimeoutMs);
        let cancellationRecorded = false;
        let requestRunKey = null;
        let requestTraceId = null;
        const recordCancellation = (error, result = null) => {
          if (cancellationRecorded) return;
          cancellationRecorded = true;
          const debug = result?.debug && typeof result.debug === "object" ? result.debug : {};
          const vectorTimingKeys = [
            "vector_ready_wait_ms",
            "vector_embedding_wait_ms",
            "vector_lancedb_search_ms",
            "vector_lancedb_collect_ms",
            "vector_candidate_postprocess_ms",
          ];
          const vectorTimings = Object.fromEntries(vectorTimingKeys
            .filter(key => Number.isFinite(Number(debug[key])) && Number(debug[key]) >= 0)
            .map(key => [key, Math.min(3_600_000, Number(debug[key]))]));
          writeEvent({
            event_type: "auto_recall_debug",
            session_id: resolveAutoRecallHookSessionId(event, ctx),
            trace_id: debug.trace_id || requestTraceId || event?.traceId || ctx?.traceId || null,
            source: "autoRecall",
            metadata_json: {
              debug_type: "auto_recall_cancellation",
              request_cancelled: true,
              cancellation_status: "cancelled",
              cancellation_stage: String(
                debug.cancellation_stage || error?.stage || requestBudget?.cancellationStage || "request",
              ).slice(0, 64),
              ...(Object.keys(vectorTimings).length > 0 ? { hybrid_vector_timings: vectorTimings } : {}),
            },
          });
        };
        try {
          turnState.cleanupExpired();
          const prompt = String(event?.prompt || "").trim();
          const traceId = createTraceId();
          requestTraceId = traceId;
          const startedAt = currentTime();
          const sessionId = resolveAutoRecallHookSessionId(event, ctx);
          const sessionKey = resolveAutoRecallHookSessionKey(event, ctx);
          const shadowScope = resolveAutoRecallShadowScope(
            autoRecallConfig,
            sessionId,
            sessionKey,
          );
          const runKey = ctx?.runId || event?.runId || null;
          requestRunKey = runKey;
          if (runKey) {
            turnState.createTurnState({
              runId: runKey,
              sessionId,
              traceId,
            });
          }

          const runtimeGate = evaluateAutoRecallRuntimeGate({ event, ctx, config: autoRecallConfig });
          if (!runtimeGate.allowed) {
            if (shadowScope.active) {
              recordQ6ShadowDecision({
                sessionId,
                traceId,
                envelope: buildQ6ShadowAutoRecallDecisionV1({
                  runtimeGate,
                  searchExecuted: false,
                  focusedQueryUsed: false,
                  originalInputChars: prompt.length,
                  focusedQueryChars: 0,
                  status: "runtime_gate_denied",
                }),
              });
            }
            recordSkippedRecall({
              recordMemoryEvent: writeEvent,
              prompt,
              skipReason: runtimeGate.reason,
              sessionId,
              traceId,
              startedAt,
              now: currentTime,
            });
            return;
          }

          const skipReason = explainAutoRecallSkip(prompt);
          if (skipReason) {
            if (shadowScope.active) {
              recordQ6ShadowDecision({
                sessionId,
                traceId,
                envelope: buildQ6ShadowAutoRecallDecisionV1({
                  runtimeGate,
                  structuralSkipReason: skipReason,
                  searchExecuted: false,
                  focusedQueryUsed: false,
                  originalInputChars: prompt.length,
                  focusedQueryChars: 0,
                }),
              });
            }
            recordSkippedRecall({
              recordMemoryEvent: writeEvent,
              prompt,
              skipReason,
              sessionId,
              traceId,
              startedAt,
              now: currentTime,
            });
            return;
          }

          const recallIntent = analyzeAutoRecallIntent(prompt);
          // Candidate-first AutoRecall: deterministic intent classification is
          // advisory only. It may focus a long query and remains observable in
          // debug metadata, but it no longer has authority to suppress
          // retrieval before candidate evidence exists.
          const focusedQuery = String(recallIntent.focused_query || "").trim();
          const searchPrompt = recallIntent.long_input_detected && focusedQuery
            ? focusedQuery
            : prompt;
          if (!String(searchPrompt || "").trim()) {
            if (shadowScope.active) {
              recordQ6ShadowDecision({
                sessionId,
                traceId,
                envelope: buildQ6ShadowAutoRecallDecisionV1({
                  runtimeGate,
                  structuralSkipReason: "focused_query_empty",
                  searchExecuted: false,
                  focusedQueryUsed: true,
                  originalInputChars: prompt.length,
                  focusedQueryChars: 0,
                }),
              });
            }
            const intentResult = {
              results: [],
              debug: {
                recall_intent_should_recall: recallIntent.should_recall,
                recall_intent_reason: "focused_query_empty",
                long_input_detected: recallIntent.long_input_detected,
                generic_task_detected: recallIntent.generic_task_detected,
                task_intent: recallIntent.task_intent,
                recall_intent: recallIntent.recall_intent,
                focused_query: recallIntent.focused_query,
                focused_query_chars: recallIntent.focused_query_chars,
                original_input_chars: recallIntent.original_input_chars,
                skipped_by_recall_intent: false,
              },
            };
            recordSkippedRecall({
              recordMemoryEvent: writeEvent,
              prompt,
              result: intentResult,
              skipReason: "focused_query_empty",
              sessionId,
              traceId,
              startedAt,
              now: currentTime,
            });
            return;
          }

          writeEvent({
            event_type: "recall_started",
            session_id: sessionId,
            trace_id: traceId,
            source: "autoRecall",
            metadata_json: {
              prompt_chars: prompt.length,
              topK: autoRecallTopK,
              focused_query_chars: String(searchPrompt || "").length,
              focused_query_used: searchPrompt !== prompt,
              recall_intent_reason: recallIntent.intent_reason,
              task_intent: recallIntent.task_intent,
              recall_intent: recallIntent.recall_intent,
            },
          });
          const autoRecallTrustedRuntimeContext = {
            source: "openclaw_runtime",
            agentIdentity: ctx?.agentIdentity ?? ctx?.agentId ?? event?.agentId ?? null,
            sessionIdentity: sessionId,
            requestIdentity: traceId,
            agentId: ctx?.agentId ?? ctx?.agent_id ?? ctx?.agentIdentity ?? event?.agentId ?? null,
            runId: runKey,
            sessionId,
            trigger: ctx?.trigger ?? event?.trigger ?? null,
          };
          const cardFirstRuntimeEnabled = shouldUseAutoRecallCardRuntime(autoRecallConfig, runtimeGate);
          const ownerTrust = autoRecallConfig.disclosurePolicyMode === "owner_trust";
          if (ownerTrust && !cardFirstRuntimeEnabled) return;
          const pool = cardFirstRuntimeEnabled ? autoRecallConfig.candidateTopK ?? autoRecallTopK : autoRecallTopK;
          const retrievalStartedAt = currentTime();
          const matches = new WeakMap();
          const matcher = cardFirstRuntimeEnabled && event?.senderIsOwner === true
            ? createCardMatcher(stripPromptMetadataPrefix(searchPrompt), apiConfig, requestBudget)
            : null;
          const result = await hybridRuntimeContext.retrievalPolicy.hybridSearch(
            searchPrompt,
            { topK: pool },
            {
              ...buildHybridSearchRuntime(hybridRuntimeContext, {
                trustedRuntimeContext: autoRecallTrustedRuntimeContext,
                requestBudget,
              }),
              ...(matcher ? { onCanonical: (row, memory) => matches.set(row, matcher.match(row, memory)) } : {}),
            },
          );
          if (result?.debug?.request_cancelled === true) {
            if (requestRunKey) {
              turnState.deleteTurnState(requestRunKey);
              turnState.deleteToolInvocationScopesByRunId(requestRunKey);
            }
            recordCancellation(null, result);
            return;
          }
          requestBudget?.throwIfCancelled("after_hybrid_search");
          const retrievalElapsedMs = Math.max(0, currentTime() - retrievalStartedAt);
          requestBudget?.throwIfCancelled("before_observation");
          recordHybridRuntimeObservation(hybridRuntimeContext, {
            surface: "auto_recall",
            result,
            sessionId,
            traceId,
            trafficOriginContext: {
              source: "before_prompt_build",
              agentId: autoRecallTrustedRuntimeContext.agentId,
              runId: runKey,
              sessionId,
              trigger: autoRecallTrustedRuntimeContext.trigger,
            },
          });
          result.debug = {
            ...(result?.debug || {}),
            recall_intent_should_recall: recallIntent.should_recall,
            recall_intent_reason: recallIntent.intent_reason,
            long_input_detected: recallIntent.long_input_detected,
            generic_task_detected: recallIntent.generic_task_detected,
            task_intent: recallIntent.task_intent,
            recall_intent: recallIntent.recall_intent,
            focused_query: recallIntent.focused_query,
            focused_query_chars: recallIntent.focused_query_chars,
            original_input_chars: recallIntent.original_input_chars,
            skipped_by_recall_intent: false,
          };

          const hits = result?.results?.length || 0;
          const gateDebug = {
            candidate_count_before_gate: hits,
            candidate_count_after_gate: 0,
            rejected_candidates: [],
            gate_decisions: [],
            injected_count: 0,
          };
          const gateQuery = String(result?.debug?.query_stripped || stripPromptMetadataPrefix(searchPrompt));
          const gateDecisionById = new Map();
          const exactId = memory => memory?.memory_id?.trim() || memory?.chunk_id?.trim();
          const ranks = new Map();
          const gatedResults = (Array.isArray(result?.results) ? result.results : []).filter((candidate, index) => {
            ranks.set(candidate, index + 1);
            const evidence = matches.get(candidate);
            const gate = evidence?.gate ?? shouldInjectCandidate(candidate, gateQuery, apiConfig);
            const category = String(candidate?.category || "raw_log").toLowerCase();
            const id = String(candidate?.id || "").slice(0, 16);
            const finalScoreRaw = gate.final_score;
            const finalScore = Number.isFinite(finalScoreRaw) ? Number(finalScoreRaw.toFixed(6)) : null;
            const decision = {
              id,
              gate_passed: Boolean(gate?.inject),
              ...(evidence?.checkVisible ? {
                match_scope: evidence.key ? "checkpoint_item" : "body_window",
                window_start: evidence.offset,
              } : {}),
              injected: false,
              allowed: gate?.allowed !== false,
              rejection_reason: gate?.reason || null,
              rejected_reason: gate?.rejected_reason || gate?.reason || null,
              deny_reasons: Array.isArray(gate?.deny_reasons) ? gate.deny_reasons : [],
              risk_reasons: Array.isArray(gate?.risk_reasons) ? gate.risk_reasons : [],
              reinforcement_allowed: gate?.reinforcement_allowed !== false,
              matched_key_classes: Array.isArray(gate?.matched_key_classes) ? gate.matched_key_classes : [],
              threshold_used: gate.threshold_used,
              category,
              final_score: finalScore,
            };
            gateDebug.gate_decisions.push(decision);
            if (gate.inject) {
              if (exactId(candidate)) gateDecisionById.set(exactId(candidate), decision);
              return true;
            }
            gateDebug.rejected_candidates.push({
              id,
              category,
              reason: gate?.reason || "gated",
              rejected_reason: gate?.rejected_reason || gate?.reason || "gated",
              deny_reasons: Array.isArray(gate?.deny_reasons) ? gate.deny_reasons : [],
              risk_reasons: Array.isArray(gate?.risk_reasons) ? gate.risk_reasons : [],
              reinforcement_allowed: gate?.reinforcement_allowed !== false,
              matched_key_classes: Array.isArray(gate?.matched_key_classes) ? gate.matched_key_classes : [],
              ...(!cardFirstRuntimeEnabled ? { preview: String(candidate?.text || "").slice(0, 120) } : {}),
            });
            return false;
          });
          gateDebug.candidate_count_after_gate = gatedResults.length;
          gateDebug.injected_count = Math.min(gatedResults.length, autoRecallTopK);

          result.debug = {
            ...(result?.debug || {}),
            ...gateDebug,
            card_first_runtime_enabled: cardFirstRuntimeEnabled,
            auto_recall_disclosure_mode: cardFirstRuntimeEnabled ? "memory_card" : "raw_text",
          };
          let selectedDirectCards = [];
          let directCardResult = null;
          let directCardDecisionMs = 0;
          if (cardFirstRuntimeEnabled) {
            let directCardBoundaryError = null;
            const directCardStartedAt = currentTime();
            try {
              requestBudget?.setActiveStage("direct_card");
              directCardResult = await awaitWithAutoRecallBudget(
                () => evaluateDirectCard({
                  event,
                  ctx, ownerTrust,
                  candidates: gatedResults,
                  ranks, matches, matcher,
                  runtimeAgentScope: runtimeGate.agentId,
                  withHybridDbAccessScope: hybridRuntimeContext.dataAccess?.withHybridDbAccessScope,
                }),
                requestBudget,
                "direct_card",
              );
              directCardBoundaryError = hasDirectCardBoundaryError(directCardResult)
                ? "direct_card_boundary_error"
                : null;
              const seen = new Set();
              const eligible = Array.isArray(directCardResult?.selected) ? directCardResult.selected : [];
              selectedDirectCards = eligible.filter(item => {
                if (item?.decision !== DISCLOSURE_DECISIONS.DISCLOSE_CARD ||
                    !Number.isSafeInteger(item.candidate_index)) return false;
                const memory = gatedResults[item.candidate_index];
                const id = exactId(memory);
                if (!id || item.memory_id !== id || seen.has(id) ||
                    item.canonical_id !== memory.canonical_id) return false;
                seen.add(id);
                return true;
              }).sort((a, b) => a.candidate_index - b.candidate_index).slice(0, autoRecallTopK);
            } catch (error) {
              directCardBoundaryError = classifyDirectCardBoundaryError(error);
              selectedDirectCards = [];
            }
            requestBudget?.throwIfCancelled("after_direct_card");
            directCardDecisionMs = Math.max(0, currentTime() - directCardStartedAt);
            const diagnosticLimit = directCardDiagnosticLimit(pool);
            result.debug = {
              ...(result?.debug || {}),
              owner_identity_status: ownerIdentityStatus(event),
              direct_card_event_sender_is_owner: event?.senderIsOwner === true,
              direct_card_owner_audience_authenticated:
                directCardResult?.ownerAudienceAuthenticated === true ||
                directCardResult?.ownerAudienceAuthenticated === false
                  ? directCardResult.ownerAudienceAuthenticated
                  : null,
              injected_count: selectedDirectCards.length,
              direct_card_selected_count: selectedDirectCards.length,
              direct_card_capability_results: projectDirectCardDiagnosticRecords(
                directCardResult?.capabilityResults,
                ["capability", "reason"],
                diagnosticLimit,
              ),
              direct_card_selections: projectDirectCardDiagnosticRecords(
                directCardResult?.selections,
                ["decision", "reason"],
                diagnosticLimit,
              ),
              direct_card_boundary_error: directCardBoundaryError,
            };
          }
          const displayed = cardFirstRuntimeEnabled
            ? selectedDirectCards.map(card => gatedResults[card.candidate_index])
            : gatedResults.slice(0, autoRecallTopK);
          if (!shadowScope.active) {
            for (const row of displayed) gateDebug.gate_decisions[ranks.get(row) - 1].injected = true;
          }
          const debugInfo = result?.debug || {};
          const postRerankCount = Array.isArray(debugInfo.post_rerank_topK) ? debugInfo.post_rerank_topK.length : 0;
          const debugResult = shadowScope.active
            ? { ...result, debug: { ...debugInfo, injected_count: 0 } }
            : result;
          requestBudget?.throwIfCancelled("before_debug_event");
          writeEvent({
            event_type: "auto_recall_debug",
            session_id: sessionId,
            trace_id: traceId,
            source: "autoRecall",
            metadata_json: buildAutoRecallDebugMetadata(prompt, debugResult, null, { searchExecuted: true }),
          });
          const sessionIdForEvents = resolveAutoRecallHookSessionId(event, ctx);
          result.results.slice(0, Math.max(3, pool)).forEach((memory, index) => {
            const id = String(memory.id || "").slice(0, 16);
            writeEvent({
              event_type: "memory_candidate_retrieved",
              session_id: sessionIdForEvents,
              trace_id: traceId,
              memory_id: id,
              final_score: memory.final_score ?? memory.rrf_score,
              source: "autoRecall",
              metadata_json: {
                rank: index + 1,
                category: memory.category,
                confidence: memory.confidence,
                confidence_mode: memory.confidence_mode || "managed",
                source_type: memory.source_type || "memory-engine-managed",
                external_badge: Boolean(memory.external_badge),
                decay_eligible: Boolean(memory.decay_eligible),
                archive_eligible: Boolean(memory.archive_eligible),
                sources: memory.sources,
              },
            });
          });

          const gateDecisions = Array.isArray(debugInfo.gate_decisions) ? debugInfo.gate_decisions : [];
          const selectedEntries = cardFirstRuntimeEnabled
            ? selectedDirectCards
              .map(selection => ({
                selection,
                memory: gatedResults[Number(selection.candidate_index)],
              }))
              .filter(entry => entry.memory)
            : gatedResults.slice(0, autoRecallTopK).map(memory => ({ memory, selection: null }));
          const exactMemoryIdForEntry = ({ memory, selection }) => {
            const candidates = cardFirstRuntimeEnabled
              ? [selection?.memory_id, selection?.chunk_id, memory?.memory_id, memory?.chunk_id]
              : [memory?.memory_id, memory?.chunk_id, selection?.memory_id, selection?.chunk_id];
            return candidates.find(value => typeof value === "string" && value.trim())?.trim() || null;
          };
          const injectedIds = cardFirstRuntimeEnabled
            ? selectedEntries.map(({ selection }) => String(selection.memory_id || "").slice(0, 16))
            : selectedEntries.map(({ memory }) => String(memory.id || "").slice(0, 16));
          const reinforcementAllowedEntries = selectedEntries.filter(entry => {
            const id = exactMemoryIdForEntry(entry);
            return id && id === exactId(entry.memory) && gateDecisionById.get(id)?.reinforcement_allowed === true;
          });
          const reinforcementAllowedExactIds = reinforcementAllowedEntries
            .map(exactMemoryIdForEntry)
            .filter(Boolean);
          const reinforcementAllowedIds = reinforcementAllowedExactIds.map(id => id.slice(0, 16));

          if (shadowScope.active) {
            requestBudget?.throwIfCancelled("before_shadow_event");
            recordQ6ShadowDecision({
              sessionId: sessionIdForEvents,
              traceId,
              envelope: buildQ6ShadowAutoRecallDecisionV1({
                runtimeGate,
                searchExecuted: true,
                focusedQueryUsed: searchPrompt !== prompt,
                originalInputChars: prompt.length,
                focusedQueryChars: String(searchPrompt || "").length,
                candidates: gatedResults.slice(0, autoRecallTopK),
                candidateCount: hits,
                candidateCountAfterGate: gatedResults.length,
                gateDecisions,
                capabilityResults: directCardResult?.capabilityResults,
                selections: directCardResult?.selections,
                wouldInjectEntries: cardFirstRuntimeEnabled ? selectedEntries : [],
                timings: {
                  retrieval_ms: retrievalElapsedMs,
                  decision_ms: directCardDecisionMs,
                  total_ms: Math.max(0, currentTime() - startedAt),
                },
                status: cardFirstRuntimeEnabled ? null : "unsupported_disclosure_mode",
              }),
            });
            writeEvent({
              event_type: "recall_completed",
              session_id: sessionIdForEvents,
              trace_id: traceId,
              latency_ms: currentTime() - startedAt,
              candidate_count: hits,
              injected_count: 0,
              source: "autoRecall",
              metadata_json: buildRecallCompletedMetadata({
                skipped: false,
                skip_reason: null,
                candidate_count: hits,
                candidate_count_before_gate: Number(debugInfo.candidate_count_before_gate ?? hits),
                candidate_count_after_gate: Number(debugInfo.candidate_count_after_gate ?? gatedResults.length),
                strict_count: Number(debugInfo.strict_count ?? 0),
                fallback_count: Number(debugInfo.fallback_count ?? 0),
                post_rerank_count: postRerankCount,
                injected_count: 0,
              }),
            });
            return;
          }

          const prependContext = cardFirstRuntimeEnabled
            ? formatDirectCardContext(selectedDirectCards, { topK: autoRecallTopK, ownerTrust })
            : formatAutoRecallContext(gatedResults, { topK: autoRecallTopK });
          requestBudget?.throwIfCancelled("before_context_injection");
          if (!prependContext) {
            writeEvent({
              event_type: "recall_completed",
              session_id: sessionIdForEvents,
              trace_id: traceId,
              latency_ms: currentTime() - startedAt,
              candidate_count: hits,
              injected_count: 0,
              source: "autoRecall",
              metadata_json: buildRecallCompletedMetadata({
                skipped: false,
                skip_reason: null,
                candidate_count: hits,
                candidate_count_before_gate: Number(debugInfo.candidate_count_before_gate ?? hits),
                candidate_count_after_gate: Number(debugInfo.candidate_count_after_gate ?? 0),
                strict_count: Number(debugInfo.strict_count ?? 0),
                fallback_count: Number(debugInfo.fallback_count ?? 0),
                post_rerank_count: postRerankCount,
                injected_count: 0,
              }),
            });
            return;
          }

          requestBudget?.throwIfCancelled("before_gate_events");
          gateDecisions.forEach(item => {
            requestBudget?.throwIfCancelled("gate_event");
            writeEvent({
              event_type: "auto_recall_debug",
              session_id: sessionIdForEvents,
              trace_id: traceId,
              memory_id: String(item?.id || null),
              source: "autoRecall",
              metadata_json: {
                debug_type: "gate_decision",
                gate_passed: item.gate_passed,
                ...(item.match_scope ? { match_scope: item.match_scope, window_start: item.window_start } : {}),
                injected: Boolean(item?.injected),
                allowed: item?.allowed !== false,
                rejection_reason: item?.rejection_reason || null,
                rejected_reason: item?.rejected_reason || item?.rejection_reason || null,
                deny_reasons: Array.isArray(item?.deny_reasons) ? item.deny_reasons : [],
                risk_reasons: Array.isArray(item?.risk_reasons) ? item.risk_reasons : [],
                reinforcement_allowed: item?.reinforcement_allowed !== false,
                matched_key_classes: Array.isArray(item?.matched_key_classes) ? item.matched_key_classes : [],
                threshold_used: item?.threshold_used || null,
                category: String(item?.category || "raw_log"),
                final_score: Number(item?.final_score ?? 0),
              },
            });
          });
          requestBudget?.throwIfCancelled("before_injection_events");
          selectedEntries.forEach(({ memory, selection }) => {
            requestBudget?.throwIfCancelled("injection_event");
            const id = cardFirstRuntimeEnabled
              ? String(selection.memory_id || "").slice(0, 16)
              : String(memory.id || "").slice(0, 16);
            const decision = gateDecisionById.get(exactId(memory));
            const category = String(memory.category || decision?.category || "raw_log").toLowerCase();
            const thresholdUsed = decision?.threshold_used ?? null;
            const finalScoreRaw = Number(memory.final_score ?? memory.finalScore ?? memory.rrf_score ?? decision?.final_score ?? 0);
            const finalScore = Number.isFinite(finalScoreRaw) ? Number(finalScoreRaw.toFixed(6)) : 0;
            writeEvent({
              event_type: "memory_injected",
              session_id: sessionIdForEvents,
              trace_id: traceId,
              memory_id: id,
              final_score: finalScore,
              source: "autoRecall",
              metadata_json: {
                injected: true,
                rejection_reason: null,
                deny_reasons: Array.isArray(decision?.deny_reasons) ? decision.deny_reasons : [],
                risk_reasons: Array.isArray(decision?.risk_reasons) ? decision.risk_reasons : [],
                reinforcement_allowed: decision?.reinforcement_allowed !== false,
                threshold_used: thresholdUsed,
                category,
                final_score: finalScore,
                confidence: memory.confidence,
                confidence_mode: memory.confidence_mode || "managed",
                source_type: memory.source_type || "memory-engine-managed",
                external_badge: Boolean(memory.external_badge),
                decay_eligible: Boolean(memory.decay_eligible),
                archive_eligible: Boolean(memory.archive_eligible),
                original_rank: ranks.get(memory),
                backfilled: ranks.get(memory) > autoRecallTopK,
                card_first_runtime_enabled: cardFirstRuntimeEnabled,
                disclosure_mode: cardFirstRuntimeEnabled ? "memory_card" : "raw_text",
              },
            });
          });
          requestBudget?.throwIfCancelled("before_recall_completed");
          writeEvent({
            event_type: "recall_completed",
            session_id: sessionIdForEvents,
            trace_id: traceId,
            latency_ms: currentTime() - startedAt,
            candidate_count: hits,
            injected_count: selectedEntries.length,
            source: "autoRecall",
            metadata_json: buildRecallCompletedMetadata({
              skipped: false,
              skip_reason: null,
              candidate_count: hits,
              candidate_count_before_gate: Number(debugInfo.candidate_count_before_gate ?? hits),
              candidate_count_after_gate: Number(debugInfo.candidate_count_after_gate ?? gatedResults.length),
              strict_count: Number(debugInfo.strict_count ?? 0),
              fallback_count: Number(debugInfo.fallback_count ?? 0),
              post_rerank_count: postRerankCount,
              injected_count: selectedEntries.length,
            }),
          });
          requestBudget?.throwIfCancelled("before_turn_state");
          if (runKey) {
            turnState.updateTurnRecallState({
              runId: runKey,
              sessionId: sessionIdForEvents,
              traceId,
              injectedIds,
              reinforcementAllowedIds,
              reinforcementAllowedExactIds,
            });
          }
          return { prependContext };
        } catch (error) {
          if (isAutoRecallCancellation(error) || requestBudget?.isCancelled?.()) {
            if (requestRunKey) {
              turnState.deleteTurnState(requestRunKey);
              turnState.deleteToolInvocationScopesByRunId(requestRunKey);
            }
            recordCancellation(error);
            return;
          }
          api.logger?.warn?.(`memory-engine autoRecall skipped: ${error.message}`);
          return;
        } finally {
          requestBudget?.dispose();
        }
      }, { timeoutMs: autoRecallTimeoutMs });

      api.on("before_tool_call", async (event, ctx) => {
        try {
          turnState.cleanupExpired();
          if (event?.toolName !== "memory_engine_get") return;
          const toolCallId = event?.toolCallId || ctx?.toolCallId || null;
          const runId = ctx?.runId || event?.runId || null;
          if (!toolCallId || !runId) return;
          turnState.recordToolInvocationScope({
            toolCallId,
            runId,
            sessionId: ctx?.sessionId || resolveAutoRecallHookSessionId(event, ctx),
          });
        } catch (error) {
          api.logger?.warn?.(`memory-engine autoRecall tool scope bridge skipped: ${error.message}`);
        }
      });

      api.on("before_agent_finalize", async (event, ctx) => {
        const runId = event?.runId || ctx?.runId || null;
        try {
          turnState.cleanupExpired();
          const text = event?.lastAssistantMessage || "";
          const citedIds = parseCitedMemoryIds(text);
          if (citedIds.length === 0) return;
          const sessionId = resolveAutoRecallHookSessionId(event, ctx);
          const activeTurnState = turnState.getTurnState(runId);
          const allowlist = buildReinforcementAllowedIds({
            traceState: activeTurnState,
            currentTurnMemoryEngineGetIds: [...(activeTurnState?.memoryEngineGetIds || [])],
            currentTurnMemoryEngineGetExactIds: [...(activeTurnState?.memoryEngineGetExactIds || [])],
          });
          const filtered = filterCitedIdsForReinforcement(
            citedIds,
            allowlist.reinforcement_allowed_ids,
            allowlist.reinforcement_allowed_exact_ids,
          );
          const authorized = resolveAuthorizedMemoryIds(
            filtered.reinforced_ids,
            allowlist.reinforcement_allowed_exact_ids,
          );
          const idsToReinforce = authorized.authorized ? authorized.resolved_ids : [];
          writeEvent({
            event_type: "auto_recall_debug",
            session_id: sessionId,
            trace_id: activeTurnState?.traceId || event?.runId || ctx?.runId || null,
            source: "autoRecall.finalize",
            metadata_json: {
              debug_type: "reinforcement_gate",
              cited_memory_ids: citedIds.map(id => String(id || "").slice(0, 16)),
              auto_recall_reinforcement_allowed_ids: allowlist.auto_recall_reinforcement_allowed_ids,
              current_turn_memory_engine_get_ids: allowlist.current_turn_memory_engine_get_ids,
              reinforcement_allowed_ids: allowlist.reinforcement_allowed_ids,
              reinforced_ids: filtered.reinforced_ids,
              ignored_cited_ids: filtered.ignored_cited_ids,
              ignored_reasons: filtered.ignored_reasons,
            },
          });
          if (idsToReinforce.length === 0) return;
          const fullIds = runWithDb(db => {
            const reinforcedIds = [];
            const count = reinforceBatch(db, idsToReinforce, Math.floor(currentTime() / 1000), {
              onReinforced: id => reinforcedIds.push(id),
            });
            return reinforcedIds.length > 0
              ? [...new Set(reinforcedIds)]
              : count === idsToReinforce.length
                ? idsToReinforce
                : [];
          });
          const reinforcedShortIds = fullIds.map(id => String(id || "").slice(0, 16));
          for (const id of fullIds) {
            const metadata = {
              cited_memory_ids: citedIds.map(value => String(value || "").slice(0, 16)),
              auto_recall_reinforcement_allowed_ids: allowlist.auto_recall_reinforcement_allowed_ids,
              current_turn_memory_engine_get_ids: allowlist.current_turn_memory_engine_get_ids,
              reinforcement_allowed_ids: allowlist.reinforcement_allowed_ids,
              reinforced_ids: reinforcedShortIds,
              ignored_cited_ids: filtered.ignored_cited_ids,
              ignored_reasons: filtered.ignored_reasons,
              runId: event?.runId || ctx?.runId || null,
            };
            writeEvent({
              event_type: "memory_cited",
              session_id: sessionId,
              trace_id: activeTurnState?.traceId || event?.runId || ctx?.runId || null,
              memory_id: id.slice(0, 16),
              cited_count: 1,
              source: "autoRecall.finalize",
              metadata_json: metadata,
            });
            writeEvent({
              event_type: "memory_reinforced",
              session_id: sessionId,
              trace_id: activeTurnState?.traceId || event?.runId || ctx?.runId || null,
              memory_id: id.slice(0, 16),
              source: "autoRecall.finalize",
              metadata_json: { ...metadata },
            });
          }
        } catch (error) {
          api.logger?.warn?.(`memory-engine autoRecall citation finalize skipped: ${error.message}`);
        } finally {
          if (runId) {
            turnState.deleteTurnState(runId);
            turnState.deleteToolInvocationScopesByRunId(runId);
          }
        }
      });
    }

    if (typeof api?.registerMemoryPromptSupplement === "function") {
      api.registerMemoryPromptSupplement(params => buildMemoryPromptSupplement(turnState, params));
    }
    return true;
  };

  return Object.freeze({
    register,
    resolveTrafficOriginContext,
    resolveExplicitSearchRuntimeContext,
    onMemoryEngineGetSuccess,
    onMemoryEngineSearchSuccess,
    authorizeMemoryEngineCite,
    turnState,
  });
}
