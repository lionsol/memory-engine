import { validateRecallHintV1 } from "./recall-hint-v1.js";
import { buildRecallHintVectorQueryPlan } from "./recall-hint-query-plan.js";
import {
  evaluateRecallHintRuntimeCanaryV1,
  sanitizeRecallHintRuntimeContextV1,
} from "./recall-hint-runtime-canary-v1.js";
import { RECALL_HINT_RUNTIME_PROVIDER_RESULT_SCHEMA_V1 } from "./recall-hint-provider-contract-v1.js";

const RECALL_HINT_PROVIDER_TIMEOUT_MS = 100;

export function recallHintDebug({
  mode = "none",
  status,
  hint = null,
  expansionCount = 0,
  canaryDecision = null,
  providerTelemetry = null,
} = {}) {
  const providerLatency = Number(providerTelemetry?.latency_ms);
  const providerInputTokens = Number(providerTelemetry?.usage?.input_tokens);
  const providerOutputTokens = Number(providerTelemetry?.usage?.output_tokens);
  const debug = {
    mode,
    status,
    hint_entity_count: Array.isArray(hint?.entities) ? hint.entities.length : 0,
    hint_facet_count: Array.isArray(hint?.query_facets) ? hint.query_facets.length : 0,
    hint_has_project: typeof hint?.project === "string" && hint.project.length > 0,
    hint_time_relation: hint?.time_relation?.relation || null,
    hint_expansion_count: expansionCount,
    hint_canary_in_scope: canaryDecision?.in_scope === true,
    hint_canary_reason: canaryDecision?.reason || null,
    hint_vector_execution_mode: canaryDecision?.vector_execution_mode || "sequential",
  };
  if (canaryDecision?.execution_probe) {
    debug.hint_execution_probe = canaryDecision.execution_probe;
  }
  if (providerTelemetry) {
    debug.hint_provider_latency_ms = Number.isFinite(providerLatency) && providerLatency >= 0
      ? Math.min(60_000, providerLatency)
      : null;
    debug.hint_provider_input_tokens = Number.isSafeInteger(providerInputTokens) && providerInputTokens >= 0
      ? Math.min(100_000, providerInputTokens)
      : null;
    debug.hint_provider_output_tokens = Number.isSafeInteger(providerOutputTokens) && providerOutputTokens >= 0
      ? Math.min(10_000, providerOutputTokens)
      : null;
  }
  return debug;
}

export function resolveRecallHintCanaryDecision(retrievalPolicy, invocation = {}) {
  if (retrievalPolicy.recallHintRuntimeCanary === undefined) {
    return Object.freeze({
      configured: false,
      enabled: true,
      in_scope: true,
      provider_allowed: true,
      vector_execution_mode: retrievalPolicy.recallHintVectorExecutionMode === "parallel"
        ? "parallel"
        : "sequential",
      reason: "legacy_injected_provider",
      session_id_present: false,
    });
  }

  let runtimeContext = sanitizeRecallHintRuntimeContextV1(
    invocation.trustedRuntimeContext,
  );
  if (!runtimeContext && typeof retrievalPolicy.resolveExplicitSearchRuntimeContext === "function") {
    try {
      runtimeContext = sanitizeRecallHintRuntimeContextV1(
        retrievalPolicy.resolveExplicitSearchRuntimeContext(invocation.toolCallId || null),
      );
    } catch {
      runtimeContext = null;
    }
  }
  return Object.freeze({
    configured: true,
    ...evaluateRecallHintRuntimeCanaryV1({
      runtimeContext,
      config: retrievalPolicy.recallHintRuntimeCanary,
    }),
  });
}

export async function resolveRecallHint(retrievalPolicy, query, canaryDecision = null) {
  const provider = retrievalPolicy.recallHintProvider;
  if (provider === undefined || provider === null) {
    return {
      vectorQueryPlan: null,
      debug: recallHintDebug({ status: "provider_absent", canaryDecision }),
    };
  }
  if (typeof provider !== "function") {
    return {
      vectorQueryPlan: null,
      debug: recallHintDebug({ status: "provider_invalid", canaryDecision }),
    };
  }

  let output;
  try {
    output = await new Promise((resolve, reject) => {
      let settled = false;
      const controller = new AbortController();
      const providerDeadline = Number.isSafeInteger(provider.deadlineMs) && provider.deadlineMs > 0
        ? Math.min(60_000, provider.deadlineMs + 250)
        : RECALL_HINT_PROVIDER_TIMEOUT_MS;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const error = new Error("recall_hint_provider_timeout");
        error.code = "RECALL_HINT_PROVIDER_TIMEOUT";
        controller.abort(error);
        reject(error);
      }, providerDeadline);
      Promise.resolve()
        .then(() => provider({ query, signal: controller.signal }))
        .then(value => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }, error => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        });
    });
  } catch (error) {
    const timedOut = error?.code === "RECALL_HINT_PROVIDER_TIMEOUT"
      || /DEADLINE/i.test(String(error?.code || ""))
      || error?.name === "TimeoutError"
      || /timeout/i.test(String(error?.message || ""));
    return {
      vectorQueryPlan: null,
      debug: recallHintDebug({
        status: timedOut ? "provider_timeout" : "provider_error",
        canaryDecision,
      }),
    };
  }

  const providerTelemetry = output?.schema === RECALL_HINT_RUNTIME_PROVIDER_RESULT_SCHEMA_V1
    ? {
        latency_ms: output.latency_ms,
        usage: output.usage,
      }
    : null;
  const hintOutput = output?.schema === RECALL_HINT_RUNTIME_PROVIDER_RESULT_SCHEMA_V1
    ? output.hint
    : output;
  const validation = validateRecallHintV1(hintOutput);
  if (!validation.valid) {
    return {
      vectorQueryPlan: null,
      debug: recallHintDebug({
        mode: "recall_hint_v1",
        status: "invalid_hint",
        canaryDecision,
        providerTelemetry,
      }),
    };
  }
  const hint = validation.normalized;
  let vectorQueryPlan = null;
  try {
    vectorQueryPlan = buildRecallHintVectorQueryPlan(query, hint);
  } catch {
    vectorQueryPlan = null;
  }
  if (!vectorQueryPlan) {
    return {
      vectorQueryPlan: null,
      debug: recallHintDebug({
        mode: "recall_hint_v1",
        status: Object.keys(hint).length === 1 ? "empty_hint" : "no_expansion",
        hint,
        canaryDecision,
        providerTelemetry,
      }),
    };
  }
  return {
    vectorQueryPlan,
    debug: recallHintDebug({
      mode: "recall_hint_v1",
      status: "applied",
      hint,
      expansionCount: vectorQueryPlan.queries.length,
      canaryDecision,
      providerTelemetry,
    }),
  };
}
