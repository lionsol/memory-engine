const https = require("node:https");
const zlib = require("node:zlib");
const { StringDecoder } = require("node:string_decoder");
const checkpointConfig = require("./config");
const { buildCatalogSelectionPrompt, completeCatalogSelection } = require("./ordinary-summary-facts");
const DEFAULT_MODELS = {
  deepseek: "deepseek-chat",
  siliconflow: "deepseek-ai/DeepSeek-V3.2",
};
const LLM_TIMEOUT_PAYLOAD = {
  smart_memories: [],
  episode_summary: "",
  configs: [],
  error: "llm超时",
};

function usageMetadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const usage = {};
  for (const key of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    const count = value[key];
    if (Number.isSafeInteger(count) && count >= 0) usage[key] = count;
  }
  return Object.keys(usage).length ? usage : null;
}

function llmComplete(prompt, systemPrompt, options = {}) {
  const { provider = "siliconflow" } = options;
  const keyFn = provider === "deepseek" ? checkpointConfig.getDSKey : checkpointConfig.getSFKey;
  const baseFn = provider === "deepseek" ? checkpointConfig.getDSBaseUrl : checkpointConfig.getSFBaseUrl;
  const defaultModel = DEFAULT_MODELS[provider];

  const requestStartedAt = Date.now();
  return new Promise((resolve, reject) => {
    const apiKey = keyFn();
    if (!apiKey) return reject(new Error(`${provider} API key not found`));

    const baseUrl = baseFn();
    const url = new URL("/chat/completions", baseUrl);
    const model = options.model || defaultModel;
    const temperature = options.temperature ?? 0.1;
    const maxTokens = options.maxTokens ?? 1024;
    const requestTimeoutMs = options.timeoutMs ?? 45000;
    const responseLimitChars = options.maxResponseChars ? options.maxResponseChars * 8 + 4096 : null;
    const outputBudgetError = (message, budgetKind, observedResponseChars, content, finishReason) =>
      Object.assign(new Error(message), {
        code: "output_budget", budgetKind,
        outputLimitChars: options.maxResponseChars ?? null, responseLimitChars,
        observedResponseChars,
        observedOutputChars: typeof content === "string" ? content.length : null,
        providerFinishReason: ["stop", "length", "content_filter", "tool_calls", "function_call"].includes(finishReason)
          ? finishReason : null,
      });

    const body = JSON.stringify({
      model,
      messages: [
        ...(systemPrompt
          ? [{ role: "system", content: systemPrompt }]
          : []),
        { role: "user", content: prompt },
      ],
      temperature,
      max_tokens: maxTokens,
      stream: false,
    });

    if (options.signal?.aborted) return reject(new Error("LLM request cancelled"));
    let settled = false;
    let wallTimer;
    let responseStream;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error) reject(error); else resolve(value);
    };
    const onAbort = () => {
      req.destroy();
      responseStream?.destroy?.();
      finish(new Error("LLM request cancelled"));
    };
    const req = https.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
      },
      (res) => {
        let data = "";
        const decoder = new StringDecoder("utf8");
        const isGzip = res.headers["content-encoding"] === "gzip";
        const stream = isGzip ? res.pipe(zlib.createGunzip()) : res;
        responseStream = stream;
        stream.on("error", error => finish(error));
        stream.on("data", (chunk) => {
          if (settled) return;
          data += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          // Bound decompressed response memory as well as returned model text.
          if (responseLimitChars && data.length > responseLimitChars) {
            req.destroy();
            stream.destroy?.();
            const error = outputBudgetError("LLM response envelope limit exceeded", "response_envelope", data.length);
            error.elapsed_ms = Date.now() - requestStartedAt;
            error.response_chars = data.length;
            error.max_tokens = maxTokens;
            error.request_timeout_ms = requestTimeoutMs;
            finish(error);
          }
        });
        stream.on("end", () => {
          if (settled) return;
          try {
            data += decoder.end();
            const parsed = JSON.parse(data);
            if (parsed.error) return finish(new Error(parsed.error.message || JSON.stringify(parsed.error)));
            const content = parsed.choices?.[0]?.message?.content ?? "";
            const finishReason = parsed.choices?.[0]?.finish_reason;
            const receipt = {
              usage: usageMetadata(parsed.usage),
              finish_reason: ["stop", "length", "content_filter", "tool_calls", "function_call"].includes(finishReason)
                ? finishReason : null,
              output_chars: typeof content === "string" ? content.length : null,
              response_chars: data.length,
              elapsed_ms: Date.now() - requestStartedAt,
              max_tokens: maxTokens,
              request_timeout_ms: requestTimeoutMs,
              output_limit_chars: options.maxResponseChars ?? null,
              response_limit_chars: responseLimitChars,
            };
            try { options.onUsage?.(receipt); } catch (_) { /* metadata only */ }
            const withReceipt = error => Object.assign(error, receipt);
            if (typeof content !== "string" || (options.maxResponseChars && content.length > options.maxResponseChars)) {
              return finish(withReceipt(outputBudgetError("LLM output limit exceeded",
                typeof content === "string" ? "content" : "content_type", data.length, content, finishReason)));
            }
            if (options.maxResponseChars && finishReason === "length") {
              return finish(withReceipt(outputBudgetError("LLM token limit reached", "provider_tokens", data.length, content, finishReason)));
            }
            finish(null, content);
          } catch (e) {
            finish(new Error(`Parse failed: ${e.message} responseChars=${data.length}`));
          }
        });
      }
    );
    req.setTimeout(requestTimeoutMs, () => {
      req.destroy();
      finish(new Error(`LLM request timed out after ${requestTimeoutMs}ms`));
    });
    req.on("error", error => finish(error));
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) { onAbort(); return; }
    wallTimer = setTimeout(() => {
      req.destroy();
      responseStream?.destroy?.();
      finish(new Error("LLM wall deadline exceeded"));
    }, requestTimeoutMs);
    req.write(body);
    req.end();
  });
}

// Ordinary summaries use a source-bound fact protocol; instructions and data
// are separate chat messages. The segmented protocol is intentionally unchanged.

function quickHealthCheck(provider) {
  const keyFn = provider === "deepseek" ? checkpointConfig.getDSKey : checkpointConfig.getSFKey;
  if (!keyFn()) return false;

  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(false), 10000);
    llmComplete("回复 OK 即可", null, {
      provider,
      model: provider === "deepseek" ? "deepseek-chat" : "deepseek-ai/DeepSeek-V3.2",
      maxTokens: 10,
      timeoutMs: 10000,
    })
      .then(() => { clearTimeout(timeout); resolve(true); })
      .catch(() => { clearTimeout(timeout); resolve(false); });
  });
}

function quickDSHealthCheck() {
  if (!checkpointConfig.getDSKey()) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(false), 10000);
    llmComplete("回复 OK 即可", null, { provider: "deepseek", model: "deepseek-chat", maxTokens: 10, timeoutMs: 10000 })
      .then(() => { clearTimeout(timeout); resolve(true); })
      .catch(() => { clearTimeout(timeout); resolve(false); });
  });
}

async function llmNightlyExtract(input) {
  const llmRequestConfig = checkpointConfig.resolveCheckpointLlmRequestConfig();
  const { prompt, system } = buildCatalogSelectionPrompt(input, llmRequestConfig.maxInputChars);
  const { primaryProvider, fallbackProvider } = checkpointConfig.resolveCheckpointProviders();
  const requestOptions = {
    temperature: 0.1,
    maxTokens: llmRequestConfig.maxTokens,
    timeoutMs: llmRequestConfig.timeoutMs,
    maxResponseChars: llmRequestConfig.maxTokens * 8,
  };

  async function attemptProvider(provider) {
    const model = DEFAULT_MODELS[provider];
    console.log(
      `[checkpoint] LLM attempt provider=${provider} model=${model} chars=${input.sources.reduce((sum, source) => sum + source.units.reduce((n, unit) => n + unit.text.length, 0), 0)} maxTokens=${requestOptions.maxTokens} timeoutMs=${requestOptions.timeoutMs}`,
    );
    const startedAt = Date.now();
    try {
      const result = await llmComplete(prompt, system, {
        provider,
        model,
        ...requestOptions,
      });
      const durationMs = Date.now() - startedAt;
      console.log(`[checkpoint] LLM succeeded provider=${provider} durationMs=${durationMs}`);
      return { ok: true, provider, model, durationMs, result };
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      console.warn(`[checkpoint] LLM failed provider=${provider} model=${model} durationMs=${durationMs} error=${error.message}`);
      return { ok: false, provider, model, durationMs, error };
    }
  }

  async function finishExtraction(attempt) {
    // The one successful response is final. Never create a larger provisional pool,
    // request a selector, or repair a semantic/schema/budget failure with another call.
    return completeCatalogSelection(extractNightlyJson(attempt.result), input);
  }

  const primaryAttempt = await attemptProvider(primaryProvider);
  if (!primaryAttempt.ok) {
    if (primaryAttempt.error?.code === "output_budget") throw primaryAttempt.error;
    if (fallbackProvider === "none") {
      console.warn(`[checkpoint] LLM fallback disabled primary=${primaryProvider} fallback=none`);
      return { ...LLM_TIMEOUT_PAYLOAD };
    }
    if (fallbackProvider === primaryProvider) {
      console.warn(`[checkpoint] LLM fallback skipped primary=${primaryProvider} fallback=${fallbackProvider} reason=same-provider`);
      return { ...LLM_TIMEOUT_PAYLOAD };
    }

    const fallbackAttempt = await attemptProvider(fallbackProvider);
    if (!fallbackAttempt.ok) {
      if (fallbackAttempt.error?.code === "output_budget") throw fallbackAttempt.error;
      return { ...LLM_TIMEOUT_PAYLOAD };
    }
    console.log(`[checkpoint] LLM fallback succeeded provider=${fallbackProvider} durationMs=${fallbackAttempt.durationMs}`);
    return finishExtraction(fallbackAttempt);
  }

  return finishExtraction(primaryAttempt);
}

// One direct derived-summary response. Parse/reference/quality failures never
// trigger a repair or a legacy extraction.
async function llmDerivedSummary({ prompt, system, signal }) {
  const cfg = checkpointConfig.resolveCheckpointLlmRequestConfig();
  const { primaryProvider: provider } = checkpointConfig.resolveCheckpointProviders();
  const model = DEFAULT_MODELS[provider];
  let receipt = null;
  const raw = await llmComplete(prompt, system, {
    provider, model, signal, temperature: 0.1,
    maxTokens: cfg.maxTokens, timeoutMs: cfg.timeoutMs,
    maxResponseChars: cfg.maxTokens * 8,
    onUsage: value => { receipt = value; },
  });
  let summary;
  try { summary = extractDerivedJson(raw); }
  catch (error) {
    if (error?.code === "summary_response_json" && receipt) Object.assign(error, receipt);
    throw error;
  }
  return { summary, generator: {
    model, provider, transport: "chat-completions",
    model_identity: "requested_not_provider_verified",
    ...(receipt ? {
      usage: receipt.usage,
      finish_reason: receipt.finish_reason,
      output_chars: receipt.output_chars,
      response_chars: receipt.response_chars,
      elapsed_ms: receipt.elapsed_ms,
      request_budget: {
        max_tokens: receipt.max_tokens,
        timeout_ms: receipt.request_timeout_ms,
        output_limit_chars: receipt.output_limit_chars,
        response_limit_chars: receipt.response_limit_chars,
      },
    } : {}),
  }, qualityFindings: [] };
}

function parseErrorPosition(error) {
  if (Number.isSafeInteger(error?.position) && error.position >= 0) return error.position;
  const match = typeof error?.message === "string" ? /\bposition\s+(\d+)\b/i.exec(error.message) : null;
  return match ? Number(match[1]) : null;
}

function extractDerivedJson(result) {
  let parseError;
  try { return JSON.parse(result); }
  catch (error) { parseError = error; }

  const fence = typeof result === "string"
    ? /^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*\s*$/i.exec(result)
    : null;
  if (fence) {
    try { return JSON.parse(fence[1]); }
    catch (error) { parseError = error; }
  }
  throw Object.assign(new Error("summary_response_json"), {
    code: "summary_response_json",
    parseErrorType: typeof parseError?.name === "string" ? parseError.name : null,
    parseErrorPosition: parseErrorPosition(parseError),
  });
}

function generateDerivedSummary(request, options = {}) {
  const env = options.env || process.env;
  const transport = env.MEMORY_ENGINE_CHECKPOINT_DERIVED_TRANSPORT ?? "http";
  if (transport === "http") return llmDerivedSummary(request);
  if (transport === "codex-cli") {
    return require("./codex-summary.cjs").createCodexSummaryGenerator({ ...options, env })(request);
  }
  throw Object.assign(new Error("derived_transport_invalid"), { code: "derived_transport_invalid" });
}

function extractNightlyJson(result) {
  try { return JSON.parse(result); }
  catch (_) { throw Object.assign(new Error("summary_response_json"), { code: "summary_response_json" }); }
}

module.exports = {
  DEFAULT_MODELS,
  llmComplete,
  quickHealthCheck,
  quickDSHealthCheck,
  llmNightlyExtract,
  llmDerivedSummary,
  generateDerivedSummary,
};
