"use strict";
// Local snapshots and resumable batches. No provider, database or background worker.
const fs = require("node:fs"), path = require("node:path"), { createHash, randomUUID } = require("node:crypto");
const { buildFactInput } = require("./ordinary-summary-facts");
const lab = require("./summary-comparison-lab.cjs");
const { mergedSummaryBudgetChars, resolveSummaryBudget } = require("./summary-budget.cjs");
const { normalizeSummaryReferences } = require("./evidence-reference-normalizer.cjs");
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const copy = value => JSON.parse(JSON.stringify(value));
const isNoise = unit => ["HEARTBEAT_OK", "[OpenClaw heartbeat poll]"].includes(unit.text.trim());
const fail = code => { throw Object.assign(new Error(code), { code }); };
const ID = /^[a-f0-9]{64}$/;
function file(directory, id) {
  if (!ID.test(id)) fail("derived_snapshot_id");
  return path.join(directory, id + ".json");
}
function writeJson(target, value) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = target + "." + randomUUID() + ".tmp";
  try { fs.writeFileSync(temp, JSON.stringify(value)); fs.renameSync(temp, target); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}
function snapshotDirectory(directory) { return path.join(path.dirname(directory), "checkpoint-sources"); }
function saveSnapshot(directory, logs, targetDate) {
  const payload = { version: "checkpoint-source-snapshot-v1", target_date: targetDate,
    raw_records: copy(Array.from(logs)), segmented_input: logs.segmentedInput ? copy(logs.segmentedInput) : null };
  const doc = { snapshot_id: hash(payload), payload }, target = file(snapshotDirectory(directory), doc.snapshot_id);
  if (!fs.existsSync(target)) writeJson(target, doc);
  loadSnapshot(directory, doc.snapshot_id);
  return doc.snapshot_id;
}
function loadSnapshot(directory, id) {
  const doc = JSON.parse(fs.readFileSync(file(snapshotDirectory(directory), id), "utf8"));
  if (doc.snapshot_id !== id || hash(doc.payload) !== id
    || doc.payload?.version !== "checkpoint-source-snapshot-v1" || !Array.isArray(doc.payload.raw_records)) {
    fail("derived_snapshot_integrity");
  }
  return doc;
}
function readSnapshot(directory, id, { purpose = "recall", sourceId, itemIndex } = {}) {
  const p = loadSnapshot(directory, id).payload;
  if (itemIndex !== undefined) fail("archive_item");
  const records = p.raw_records.map((record, index) => ({ record, record_index: index }))
    .filter(row => typeof row.record?.text === "string" && row.record.text.trim());
  const source_catalog = records.map((row, index) => ({ source_id: "s" + index,
    record_index: row.record_index, source: row.record.source,
    entry_id: row.record.entry_id || row.record.chunk_id || null }));
  const original = index => ({ archive_id: id, source_id: "s" + index, ...copy(records[index]) });
  if (sourceId !== undefined) {
    const index = source_catalog.findIndex(source => source.source_id === sourceId);
    if (index < 0) fail("archive_source_id");
    return { kind: "raw_snapshot", ...original(index) };
  }
  return { kind: "raw_snapshot", archive_id: id, source_snapshot_id: id, target_date: p.target_date,
    source_catalog, items: [], body: "", summary_status: "not_available",
    original_records: purpose === "recall" ? [] : records.map((_, index) => original(index)),
    ...(purpose === "acceptance" && p.segmented_input?.source_audit
      ? { source_audit: copy(p.segmented_input.source_audit) } : {}) };
}
function requestFor(input, maxInputChars, summaryMaxChars, summaryTargetChars, maxUnitsPerBatch) {
  if (input.sources.reduce((n, source) => n + source.units.length, 0) > maxUnitsPerBatch) fail("summary_input_units");
  return lab.buildPrompt(input, "direct", { maxInputChars, summaryMaxChars, summaryTargetChars });
}
function subsetInput(input, pairs) {
  return { ...input, sources: input.sources.flatMap(source => {
    const units = pairs.filter(pair => pair.source === source.id).map(pair => pair.unit);
    return units.length ? [{ ...source, units }] : [];
  }) };
}
function batchPairs(batch) {
  const pairs = [];
  for (const source of batch.input.sources) {
    for (const unit of source.units) pairs.push({ source: source.id, unit });
  }
  return pairs;
}
function buildBatch(batch, pairs, budget, depth) {
  const input = subsetInput(batch.input, pairs);
  const request = requestFor(input, budget.inputCharsPerBatch, budget.summaryMaxChars,
    budget.summaryTargetChars, budget.unitsPerBatch);
  return { index: batch.index, input, request,
    source_ids: input.sources.map(source => source.id), depth };
}
// Split a batch by units only. Unit text, offsets, ids and source hashes are
// reused unchanged; the two children partition the parent's units.
function splitBatch(batch, budget) {
  const pairs = batchPairs(batch);
  if (pairs.length < 2) return null;
  const middle = Math.floor(pairs.length / 2);
  try {
    return [buildBatch(batch, pairs.slice(0, middle), budget, (batch.depth ?? 0) + 1),
      buildBatch(batch, pairs.slice(middle), budget, (batch.depth ?? 0) + 1)];
  } catch (_) { return null; }
}
function planBatches(logs, targetDate, options = {}) {
  const budget = resolveSummaryBudget(options.env, {
    inputCharsPerBatch: options.maxInputChars,
    summaryMaxChars: options.summaryMaxChars,
    summaryTargetChars: options.summaryTargetChars,
    unitsPerBatch: options.maxUnitsPerBatch,
  });
  const input = buildFactInput(logs, targetDate, { maxUnits: Infinity });
  const subset = pairs => subsetInput(input, pairs);
  const fits = pairs => {
    try {
      requestFor(subset(pairs), budget.inputCharsPerBatch, budget.summaryMaxChars,
        budget.summaryTargetChars, budget.unitsPerBatch);
      return true;
    } catch (error) {
      if (["comparison_input_budget", "summary_input_units"].includes(error.code)) return false;
      throw error;
    }
  };
  // Split only an oversized paragraph, retaining offsets into the complete original record.
  for (const source of input.sources) {
    const expanded = [];
    for (const unit of source.units) {
      if (isNoise(unit)) { expanded.push(unit); continue; }
      if (fits([{ source: source.id, unit }])) { expanded.push(unit); continue; }
      let start = 0, part = 0;
      while (start < unit.text.length) {
        const nonSpace = unit.text.slice(start).search(/\S/u);
        if (nonSpace < 0) break;
        start += nonSpace;
        let low = start + 1, high = unit.text.length, end = start;
        const piece = stop => ({ ...unit, id: part ? unit.id + ".c" + part : unit.id,
          start: unit.start + start, end: unit.start + stop, text: unit.text.slice(start, stop) });
        while (low <= high) {
          let middle = Math.floor((low + high) / 2);
          // Never cut between a UTF-16 surrogate pair.
          if (middle < unit.text.length && /[\uDC00-\uDFFF]/.test(unit.text[middle])
            && /[\uD800-\uDBFF]/.test(unit.text[middle - 1])) middle--;
          if (middle <= start) { low++; continue; }
          if (fits([{ source: source.id, unit: piece(middle) }])) { end = middle; low = Math.max(low + 1, middle + 1); }
          else high = middle - 1;
        }
        if (end === start) fail("comparison_input_budget");
        if (end < unit.text.length) {
          const newline = unit.text.lastIndexOf("\n", end - 1);
          if (newline > start + (end - start) / 2) end = newline + 1;
        }
        const segment = piece(end);
        // Whitespace between split segments remains in the saved raw record.
        if (segment.text.trim()) expanded.push(segment);
        start = end; part++;
      }
    }
    source.units = expanded;
  }
  input.sources.flatMap(source => source.units).forEach((unit, index) => { unit.index = index; });
  const groups = new Map(), evidence = logs.segmentedInput?.entries || [];
  for (const source of input.sources) {
    const entry = evidence.find(entry => (entry.entryId && entry.entryId === source.entry_id)
      || (entry.chunk_id && entry.chunk_id === source.entry_id));
    const key = entry?.sessionId || source.entry_id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(...source.units.filter(unit => !isNoise(unit))
      .map(unit => ({ source: source.id, unit })));
  }
  const chunks = [];
  let current = [];
  const flush = () => { if (current.length) chunks.push(current); current = []; };
  for (const group of groups.values()) {
    if (!group.length) continue;
    if (fits(group)) {
      if (current.length && !fits([...current, ...group])) flush();
      current.push(...group);
    } else {
      flush();
      for (const pair of group) {
        if (current.length && !fits([...current, pair])) flush();
        current.push(pair);
      }
      flush();
    }
  }
  flush();
  const batches = chunks.map((pairs, index) => {
    const batchInput = subset(pairs);
    const request = requestFor(batchInput, budget.inputCharsPerBatch, budget.summaryMaxChars,
      budget.summaryTargetChars, budget.unitsPerBatch);
    return { index, input: batchInput, request,
      source_ids: batchInput.sources.map(source => source.id) };
  });
  if (!batches.length) fail("comparison_input");
  return { input, batches, budget };
}
const SUMMARY_BUDGET_ECHO_FIELDS = ["summary_target_chars", "summary_max_chars"];

function normalizeReply(rawReply, input) {
  if (!rawReply || typeof rawReply !== "object" || Array.isArray(rawReply)) {
    const untouched = normalizeSummaryReferences(input, undefined);
    return { reply: rawReply, audit: untouched.audit, ignoredBudgetFields: [] };
  }
  // Use the validator's exact source packet (including its noise filtering).
  const normalized = normalizeSummaryReferences(lab.sourcePacket(input), rawReply.summary,
    { pruneUnknownEvidence: true });
  let { summary } = normalized;
  let ignoredBudgetFields = [];
  if (summary && typeof summary === "object" && !Array.isArray(summary)) {
    // These input-only fields cannot set the renderer's budget.
    ignoredBudgetFields = SUMMARY_BUDGET_ECHO_FIELDS.filter(field => Object.hasOwn(summary, field));
    if (ignoredBudgetFields.length > 0) {
      summary = { ...summary };
      for (const field of ignoredBudgetFields) delete summary[field];
    }
  }
  return { reply: { ...rawReply, summary }, audit: normalized.audit, ignoredBudgetFields };
}

// Keep the original reply alongside any normalization of the provider response.
function normalizationRecord(rawReply, normalization, { includeRaw = true } = {}) {
  if (!normalization) return {};
  const { audit, ignoredBudgetFields } = normalization;
  const ignoredBudget = ignoredBudgetFields.length > 0;
  return {
    reference_normalization: audit,
    ...(ignoredBudget ? { ignored_summary_budget_fields: ignoredBudgetFields } : {}),
    ...(includeRaw && (audit.applied || ignoredBudget) ? { raw_reply: copy(rawReply) } : {}),
  };
}
function validateReply(batch, reply, summaryMaxChars) {
  if (!reply?.generator || typeof reply.generator.model !== "string" || !reply.generator.model.trim()) fail("archive_input");
  if (reply.qualityFindings !== undefined && (!Array.isArray(reply.qualityFindings)
    || reply.qualityFindings.some(finding => typeof finding !== "string" || !finding.trim()))) {
    fail("derived_quality_findings");
  }
  return lab.validateSummary(batch.input, reply.summary, summaryMaxChars, { allowDuplicateReferences: true });
}
function requestKey(batch) { return hash(batch.request); }
function usageMetadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const usage = {};
  for (const key of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    const count = value[key];
    if (Number.isSafeInteger(count) && count >= 0) usage[key] = count;
  }
  return Object.keys(usage).length ? usage : null;
}
function safeInteger(value) { return Number.isSafeInteger(value) && value >= 0 ? value : null; }
function fixedFinishReason(value) {
  return ["stop", "length", "content_filter", "tool_calls", "function_call"].includes(value) ? value : null;
}
function baseDiagnostics(batch, limits) {
  return { input_chars: safeInteger(batch.request?.inputChars),
    source_count: batch.source_ids?.length ?? null,
    unit_count: batch.input?.sources?.reduce((n, source) => n + source.units.length, 0) ?? null,
    split_depth: batch.depth ?? 0,
    request_budget: { max_input_chars: limits.inputCharsPerBatch,
      max_units_per_batch: limits.unitsPerBatch,
      summary_target_chars: limits.summaryTargetChars,
      summary_max_chars: limits.summaryMaxChars,
      max_split_depth: limits.maxSplitDepth,
      max_provider_calls: limits.maxProviderCalls,
      max_elapsed_ms: limits.maxElapsedMs } };
}
function errorDiagnostics(error, batch, limits, elapsedMs) {
  const diagnostics = { ...baseDiagnostics(batch, limits), code: typeof error?.code === "string" ? error.code : null,
    budget_kind: ["content", "content_type", "response_envelope", "provider_tokens"].includes(error?.budgetKind)
      ? error.budgetKind : null,
    finish_reason: fixedFinishReason(error?.finish_reason ?? error?.providerFinishReason),
    usage: usageMetadata(error?.usage),
    output_chars: safeInteger(error?.observedOutputChars ?? error?.outputChars ?? error?.output_chars),
    response_chars: safeInteger(error?.observedResponseChars ?? error?.response_chars),
    output_limit_chars: safeInteger(error?.outputLimitChars ?? error?.output_limit_chars),
    response_limit_chars: safeInteger(error?.responseLimitChars ?? error?.response_limit_chars),
    elapsed_ms: safeInteger(error?.elapsed_ms) ?? safeInteger(elapsedMs) };
  if (error?.code === "summary_response_json") {
    diagnostics.parse_error_type = typeof error?.parseErrorType === "string" ? error.parseErrorType : null;
    diagnostics.parse_error_position = safeInteger(error?.parseErrorPosition);
  }
  if (Number.isSafeInteger(error?.max_tokens)) diagnostics.request_budget.max_tokens = error.max_tokens;
  if (Number.isSafeInteger(error?.request_timeout_ms)) diagnostics.request_budget.timeout_ms = error.request_timeout_ms;
  if (Number.isSafeInteger(error?.output_limit_chars ?? error?.outputLimitChars)) {
    diagnostics.request_budget.output_limit_chars = error.output_limit_chars ?? error.outputLimitChars;
  }
  if (Number.isSafeInteger(error?.response_limit_chars ?? error?.responseLimitChars)) {
    diagnostics.request_budget.response_limit_chars = error.response_limit_chars ?? error.responseLimitChars;
  }
  return diagnostics;
}
function successDiagnostics(reply, batch, limits, elapsedMs) {
  const generator = reply?.generator && typeof reply.generator === "object" ? reply.generator : {};
  const budget = generator.request_budget && typeof generator.request_budget === "object"
    ? generator.request_budget : {};
  const diagnostics = { ...baseDiagnostics(batch, limits), code: null, budget_kind: null,
    finish_reason: fixedFinishReason(generator.finish_reason),
    usage: usageMetadata(generator.usage),
    output_chars: safeInteger(generator.output_chars),
    response_chars: safeInteger(generator.response_chars),
    output_limit_chars: safeInteger(budget.output_limit_chars),
    response_limit_chars: safeInteger(budget.response_limit_chars),
    elapsed_ms: safeInteger(generator.elapsed_ms) ?? safeInteger(elapsedMs) };
  if (Number.isSafeInteger(budget.max_tokens)) diagnostics.request_budget.max_tokens = budget.max_tokens;
  if (Number.isSafeInteger(budget.timeout_ms)) diagnostics.request_budget.timeout_ms = budget.timeout_ms;
  return diagnostics;
}
function recoverNormalizedReply(batch, entry, limits) {
  if (entry?.status !== "failed" || entry.terminal === true
    || !["comparison_schema", "comparison_reference"].includes(entry.reason)) return null;
  const rawReply = entry.raw_reply ?? entry.reply;
  const normalized = normalizeReply(rawReply, batch.input);
  // A recovery must address the recorded failure, then pass every original gate.
  if (entry.reason === "comparison_schema" && normalized.ignoredBudgetFields.length === 0) return null;
  if (entry.reason === "comparison_reference" && normalized.audit.removed_evidence.length === 0) return null;
  try {
    validateReply(batch, normalized.reply, limits.summaryMaxChars);
  } catch (_) {
    return null;
  }
  return {
    status: "complete",
    request_hash: entry.request_hash,
    reply: copy(normalized.reply),
    diagnostics: successDiagnostics(normalized.reply, batch, limits, entry.diagnostics?.elapsed_ms),
    attempt_history: Array.isArray(entry.attempt_history) ? entry.attempt_history : [],
    recovered_from: entry.reason,
    ...normalizationRecord(rawReply, normalized),
  };
}

function upsertEntry(job, entry) {
  const index = job.entries.findIndex(item => item?.request_hash === entry.request_hash);
  if (index >= 0) job.entries[index] = entry; else job.entries.push(entry);
}
function leafEntry(batch, entry, index) {
  return { index, input: batch.input, source_ids: batch.source_ids,
    input_chars: batch.request.inputChars, split_depth: batch.depth ?? 0, ...entry };
}
async function runBatches({ directory, snapshotId, plan, generator, signal, active,
  summaryMaxChars, summaryTargetChars, maxInputChars, maxUnitsPerBatch,
  maxSplitDepth, maxProviderCalls, maxElapsedMs, budget,
  resumeKey = "default", onProgress = () => {}, now = () => Date.now() }) {
  const limits = resolveSummaryBudget(process.env, {
    inputCharsPerBatch: maxInputChars ?? budget?.inputCharsPerBatch,
    summaryMaxChars: summaryMaxChars ?? budget?.summaryMaxChars,
    summaryTargetChars: summaryTargetChars ?? budget?.summaryTargetChars,
    unitsPerBatch: maxUnitsPerBatch ?? budget?.unitsPerBatch,
    maxSplitDepth: maxSplitDepth ?? budget?.maxSplitDepth,
    maxProviderCalls: maxProviderCalls ?? budget?.maxProviderCalls,
    maxElapsedMs: maxElapsedMs ?? budget?.maxElapsedMs,
  });
  const startedAt = now();
  const jobId = hash({ version: 2, snapshotId, resumeKey,
    summaryMaxChars: limits.summaryMaxChars, summaryTargetChars: limits.summaryTargetChars,
    maxInputChars: limits.inputCharsPerBatch, maxUnitsPerBatch: limits.unitsPerBatch,
    maxSplitDepth: limits.maxSplitDepth, maxProviderCalls: limits.maxProviderCalls,
    maxElapsedMs: limits.maxElapsedMs,
    requests: plan.batches.map(batch => batch.request) });
  const target = file(path.join(path.dirname(directory), "checkpoint-summary-jobs"), jobId);
  let job = { version: 2, snapshot_id: snapshotId, entries: [] };
  if (fs.existsSync(target)) {
    job = JSON.parse(fs.readFileSync(target, "utf8"));
    if (job.snapshot_id !== snapshotId || !Array.isArray(job.entries)) fail("derived_job_invalid");
  }
  const queue = plan.batches.map(batch => ({ ...batch, depth: 0 }));
  const leaves = [], seen = new Set(), splitEvents = [];
  let calls = 0, reused = 0;
  const jsonFailuresThisRun = new Map();
  const findEntry = key => job.entries.find(entry => entry?.request_hash === key);
  const recordLeaf = (batch, entry) => {
    const leaf = leafEntry(batch, entry, leaves.length);
    leaves.push(leaf);
    return leaf;
  };
  const reportProgress = () => onProgress({
    completed: leaves.filter(entry => entry.status === "complete").length,
    total: leaves.length + queue.length, calls, reused });
  const markPending = (batch, reason) => {
    const key = requestKey(batch);
    if (seen.has(key)) return;
    const prior = findEntry(key);
    if (prior?.status === "complete") {
      seen.add(key);
      validateReply(batch, prior.reply, limits.summaryMaxChars);
      reused++;
      recordLeaf(batch, prior);
      reportProgress();
      return;
    }
    if (prior?.status === "split") {
      const children = splitBatch(batch, limits);
      if (children) {
        seen.add(key);
        queue.unshift(...children);
        return;
      }
      const failure = { status: "failed", request_hash: key, reason: "split_replay_unavailable", terminal: true,
        diagnostics: { ...baseDiagnostics(batch, limits), code: "split_replay_unavailable" } };
      seen.add(key);
      recordLeaf(batch, failure);
      reportProgress();
      return;
    }
    seen.add(key);
    const diagnostics = { ...baseDiagnostics(batch, limits), code: reason };
    const history = Array.isArray(prior?.attempt_history) ? prior.attempt_history : [];
    const entry = { status: "failed", request_hash: key, reason,
      terminal: false, diagnostics,
      attempt_history: [...history, { status: "failed", reason, diagnostics }] };
    upsertEntry(job, entry);
    recordLeaf(batch, entry);
  };

  while (queue.length) {
    if (signal?.aborted) throw fail("cancelled");
    const batch = queue.shift();
    const key = requestKey(batch);
    if (seen.has(key)) continue;
    seen.add(key);
    active();
    const existing = findEntry(key);
    const recovered = recoverNormalizedReply(batch, existing, limits);
    if (recovered || existing?.status === "complete") {
      if (recovered) {
        upsertEntry(job, recovered);
        writeJson(target, job);
      } else {
        validateReply(batch, existing.reply, limits.summaryMaxChars);
      }
      reused++;
      recordLeaf(batch, recovered ?? existing);
      reportProgress();
      continue;
    }
    if (existing?.status === "split") {
      const children = splitBatch(batch, limits);
      if (!children) {
        const entry = { status: "failed", request_hash: key, reason: "split_replay_unavailable", terminal: true,
          diagnostics: { ...baseDiagnostics(batch, limits), code: "split_replay_unavailable" } };
        recordLeaf(batch, entry);
        reportProgress();
        continue;
      }
      queue.unshift(...children);
      continue;
    }
    const resumableFailure = ["summary_response_json", "summary_request_budget", "summary_deadline"]
      .includes(existing?.reason);
    if (existing?.status === "failed" && existing.terminal === true && !resumableFailure) {
      recordLeaf(batch, existing);
      reportProgress();
      continue;
    }
    if (now() - startedAt >= limits.maxElapsedMs) {
      seen.delete(key);
      markPending(batch, "summary_deadline");
      writeJson(target, job);
      reportProgress();
      continue;
    }
    if (calls >= limits.maxProviderCalls) {
      seen.delete(key);
      markPending(batch, "summary_request_budget");
      writeJson(target, job);
      reportProgress();
      continue;
    }
    calls++;
    const attemptStarted = now();
    let rawReply, reply, normalization;
    const history = Array.isArray(existing?.attempt_history) ? existing.attempt_history : [];
    try {
      rawReply = await generator({ ...batch.request, targetDate: plan.input.target_date, signal,
        batchIndex: batch.index, batchCount: plan.batches.length });
      normalization = normalizeReply(rawReply, batch.input);
      reply = normalization.reply;
      active();
      validateReply(batch, reply, limits.summaryMaxChars);
      const entry = { status: "complete", request_hash: key, reply: copy(reply),
        diagnostics: successDiagnostics(reply, batch, limits, now() - attemptStarted),
        ...normalizationRecord(rawReply, normalization) };
      entry.attempt_history = [...history, { status: "complete", reply: entry.reply,
        diagnostics: entry.diagnostics, ...normalizationRecord(rawReply, normalization, { includeRaw: false }) }];
      upsertEntry(job, entry); writeJson(target, job);
      recordLeaf(batch, entry); reportProgress();
    } catch (error) {
      // Cancellation/source changes retain earlier progress but stop this run.
      if (signal?.aborted || ["source_version_changed", "derived_deadline"].includes(error.code || error.message)) throw error;
      const diagnostics = errorDiagnostics(error, batch, limits, now() - attemptStarted);
      const budgetKind = diagnostics.budget_kind;
      const lengthOverflow = error.code === "output_budget" && ["content", "provider_tokens"].includes(budgetKind);
      const isJsonFailure = error.code === "summary_response_json";
      const jsonFailuresBefore = jsonFailuresThisRun.get(key) || 0;
      if (isJsonFailure) jsonFailuresThisRun.set(key, jsonFailuresBefore + 1);
      const failureHistory = [...history, { status: "failed",
        ...(reply === undefined ? {} : { reply: copy(reply) }), reason: error.code || error.message || "derived_batch_failed",
        diagnostics, ...normalizationRecord(rawReply, normalization, { includeRaw: false }) }];
      if (isJsonFailure && jsonFailuresBefore === 0) {
        const retry = { status: "failed", request_hash: key, reason: error.code, terminal: false,
          diagnostics, attempt_history: failureHistory };
        upsertEntry(job, retry); writeJson(target, job);
        seen.delete(key);
        queue.unshift(batch);
        continue;
      }
      const retryExhaustedJson = isJsonFailure && jsonFailuresBefore >= 1;
      if ((lengthOverflow || retryExhaustedJson) && batch.depth < limits.maxSplitDepth) {
        const children = splitBatch(batch, limits);
        if (children) {
          const entry = { status: "split", request_hash: key, depth: batch.depth,
            split_keys: children.map(requestKey), reason: error.code, diagnostics,
            attempt_history: isJsonFailure
              ? [...failureHistory, { status: "split", reason: error.code, diagnostics }]
              : [...history, { status: "split", reason: error.code, diagnostics }] };
          upsertEntry(job, entry); writeJson(target, job);
          splitEvents.push({ request_hash: key, depth: batch.depth, reason: error.code,
            diagnostics, child_keys: entry.split_keys });
          queue.unshift(...children);
          continue;
        }
      }
      const failure = { status: "failed", request_hash: key,
        reason: error.code || error.message || "derived_batch_failed",
        terminal: lengthOverflow,
        diagnostics,
        ...(reply === undefined ? {} : { reply: copy(reply) }),
        ...normalizationRecord(rawReply, normalization) };
      failure.attempt_history = isJsonFailure ? failureHistory : [...history, { status: "failed",
        ...(reply === undefined ? {} : { reply: copy(reply) }), reason: failure.reason,
        diagnostics, ...normalizationRecord(rawReply, normalization, { includeRaw: false }) }];
      upsertEntry(job, failure); writeJson(target, job);
      recordLeaf(batch, failure); reportProgress();
    }
  }
  const completed = leaves.filter(entry => entry.status === "complete");
  const info = { version: 2, source_snapshot_id: snapshotId, job_id: jobId,
    total: leaves.length, completed: completed.length, calls, reused,
    summary_max_chars: limits.summaryMaxChars, summary_target_chars: limits.summaryTargetChars,
    budget: copy(limits), split_events: splitEvents, entries: leaves };
  if (!completed.length) return { info, reason: leaves[0]?.reason || "derived_batches_failed" };
  const base = lab.buildPrompt(plan.input, "direct", {
    maxInputChars: Number.MAX_SAFE_INTEGER, summaryMaxChars: limits.summaryMaxChars,
    summaryTargetChars: limits.summaryTargetChars });
  const summary = { ...completed[0].reply.summary, binding: base.binding,
    items: completed.flatMap(entry => entry.reply.summary.items) };
  const maxItems = completed.length * 256;
  const summaryBudgetChars = mergedSummaryBudgetChars(completed.length);
  const rendered = lab.validateSummary(plan.input, summary, summaryBudgetChars,
    { allowDuplicateReferences: true, maxItems });
  info.summary_budget_chars = summaryBudgetChars;
  info.summary_body_chars = rendered.bodyChars;
  const generatorInfo = completed.length === 1 ? completed[0].reply.generator
    : { model: "batch-concatenation", transport: "programmatic",
      batches: completed.map(entry => entry.reply.generator) };
  return { info, summary, generator: generatorInfo, summaryMaxChars: summaryBudgetChars,
    summaryBodyChars: rendered.bodyChars,
    qualityFindings: completed.flatMap(entry => entry.reply.qualityFindings || []),
    promptHash: hash(plan.batches.map(batch => ({ system: batch.request.system, prompt: batch.request.prompt }))) };
}
function verifyBatchInfo(info, input, summary) {
  if (![1, 2].includes(info?.version) || !Array.isArray(info.entries) || !info.entries.length
    || info.total !== info.entries.length || !ID.test(info.source_snapshot_id)) fail("archive_batches");
  const complete = info.entries.filter(entry => entry.status === "complete");
  if (complete.length !== info.completed) fail("archive_batches");
  for (const entry of complete) validateReply(entry, entry.reply, info.summary_max_chars);
  if (JSON.stringify(complete.flatMap(entry => entry.reply.summary.items)) !== JSON.stringify(summary.items)) fail("archive_batches");
  const units = new Map(input.sources.flatMap(source => source.units.filter(unit => !isNoise(unit))
    .map(unit => [unit.id, { source: source.id, unit }]))), visited = new Set();
  for (const entry of info.entries) {
    if (!["complete", "failed"].includes(entry.status)) fail("archive_batches");
    for (const source of entry.input.sources) for (const unit of source.units) {
      const original = units.get(unit.id);
      if (!original || original.source !== source.id || visited.has(unit.id)
        || JSON.stringify(original.unit) !== JSON.stringify(unit)) fail("archive_batches");
      visited.add(unit.id);
    }
  }
  if (visited.size !== units.size) fail("archive_batches");
}
module.exports = { saveSnapshot, loadSnapshot, readSnapshot, planBatches, runBatches, verifyBatchInfo };
