"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const batching = require("../lib/checkpoint/derived-summary-batches.cjs");
const { HARD_LIMITS, resolveSummaryBudget } = require("../lib/checkpoint/summary-budget.cjs");
const DATE = "2026-12-04";
function logsFor(units, sessionId = "S") {
  const text = "**User:** " + units.join("\n\n");
  const log = { source: "conversation", category: "raw_log", entry_id: "entry-0", text };
  const logs = [log];
  logs.segmentedInput = { targetDate: DATE, entries: [{ ...log, entryId: "entry-0",
    sessionId, role: "user", provenance: "session_flush" }], unchanged: () => true };
  return logs;
}
function packetFor(request) { return JSON.parse(request.prompt); }
function replyFor(request, generator = { model: "offline-fixture", transport: "test",
  usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  finish_reason: "stop", output_chars: 500, response_chars: 800, elapsed_ms: 20,
  request_budget: { max_tokens: 8192, timeout_ms: 120000, response_limit_chars: 65536 } }) {
  const packet = packetFor(request);
  const units = packet.SOURCE.sources.flatMap(source => source.units);
  return { summary: { version: packet.version, target_date: packet.target_date,
    binding: packet.binding, items: units.map((unit, index) => ({ topic: "事项" + index,
      text: "摘要", evidence: [unit[0]], corrects: [] })) }, generator };
}
function budgetError(budgetKind = "provider_tokens", overrides = {}) {
  return Object.assign(new Error("LLM output limit exceeded"), { code: "output_budget",
    budgetKind, providerFinishReason: budgetKind === "provider_tokens" ? "length" : null,
    observedOutputChars: 7000, observedResponseChars: 8000,
    outputLimitChars: 65536, responseLimitChars: 528384,
    usage: { prompt_tokens: 900, completion_tokens: 4096, total_tokens: 4996 },
    max_tokens: 8192, request_timeout_ms: 120000, ...overrides });
}
async function runFixture(units, generator, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "summary-budget-"));
  const directory = path.join(root, "episodes");
  const plan = batching.planBatches(logsFor(units), DATE, options.plan || {});
  try {
    const result = await batching.runBatches({ directory, snapshotId: "a".repeat(64),
      plan, generator, active: () => {}, budget: plan.budget, ...options.run });
    return { root, directory, plan, result };
  } catch (error) { fs.rmSync(root, { recursive: true, force: true }); throw error; }
}
test("hard budget defaults clamp stale deployment values", () => {
  assert.deepEqual(HARD_LIMITS, { inputCharsPerBatch: 60000, unitsPerBatch: 256,
    summaryTargetChars: 8000, summaryMaxChars: 20000, maxSplitDepth: 2,
    maxProviderCalls: 12, maxElapsedMs: 300000 });
  assert.deepEqual(resolveSummaryBudget({ MEMORY_ENGINE_CHECKPOINT_SUMMARY_INPUT_CHARS: "200000",
    MEMORY_ENGINE_CHECKPOINT_SUMMARY_OUTPUT_CHARS: "20000" }),
  { inputCharsPerBatch: 60000, unitsPerBatch: 256, summaryMaxChars: 20000,
    summaryTargetChars: 8000, maxSplitDepth: 2, maxProviderCalls: 12, maxElapsedMs: 300000 });
  assert.equal(resolveSummaryBudget({}, { inputCharsPerBatch: 30000 }).inputCharsPerBatch, 30000);
});
test("planner enforces 60k characters and 256 units per batch", () => {
  const units = Array.from({ length: 600 }, (_, index) => "段落" + index);
  const plan = batching.planBatches(logsFor(units), DATE, { maxInputChars: 200000 });
  assert.equal(plan.batches.length, 3);
  for (const batch of plan.batches) {
    assert.ok(batch.input.sources[0].units.length <= 256);
    assert.ok(batch.request.inputChars <= 60000);
    assert.equal(JSON.parse(batch.request.prompt).summary_target_chars, 8000);
  }
});
test("output token overflow splits by units, preserves ids and succeeds", async () => {
  const units = Array.from({ length: 128 }, (_, index) => "段落" + index);
  let failed = false;
  const { root, plan, result } = await runFixture(units, async request => {
    const count = packetFor(request).SOURCE.sources.flatMap(source => source.units).length;
    if (!failed && count === 64) { failed = true; throw budgetError("provider_tokens"); }
    return replyFor(request);
  }, { plan: { maxUnitsPerBatch: 64, maxInputChars: 60000 } });
  try {
    assert.equal(result.summary ? true : false, true);
    assert.equal(result.info.version, 2);
    assert.equal(result.info.split_events.length, 1);
    assert.equal(result.info.total, 3);
    assert.equal(result.info.completed, 3);
    const split = result.info.split_events[0];
    assert.equal(split.diagnostics.budget_kind, "provider_tokens");
    assert.equal(split.diagnostics.finish_reason, "length");
    assert.deepEqual(split.diagnostics.usage, { prompt_tokens: 900,
      completion_tokens: 4096, total_tokens: 4996 });
    assert.equal(split.diagnostics.request_budget.max_input_chars, 60000);
    assert.equal(split.diagnostics.request_budget.max_units_per_batch, 64);
    const ids = result.info.entries.flatMap(entry => entry.input.sources
      .flatMap(source => source.units.map(unit => unit.id)));
    assert.equal(ids.length, 128);
    assert.equal(new Set(ids).size, 128);
    const originalUnits = new Map(plan.input.sources.flatMap(source => source.units)
      .map(unit => [unit.id, unit]));
    for (const entry of result.info.entries) {
      for (const source of entry.input.sources) for (const unit of source.units) {
        const original = originalUnits.get(unit.id);
        assert.deepEqual({ start: unit.start, end: unit.end, text: unit.text },
          { start: original.start, end: original.end, text: original.text });
      }
    }
    const job = fs.readFileSync(path.join(root, "checkpoint-summary-jobs", result.info.job_id + ".json"), "utf8");
    assert.ok(!job.includes("SECRET_SOURCE_SENTINEL"));
    const complete = result.info.entries.find(entry => entry.status === "complete");
    assert.deepEqual(complete.diagnostics.usage, { prompt_tokens: 100,
      completion_tokens: 50, total_tokens: 150 });
    assert.equal(complete.diagnostics.finish_reason, "stop");
    assert.equal(complete.diagnostics.request_budget.max_tokens, 8192);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("content_type protocol overflow does not trigger a split", async () => {
  const units = Array.from({ length: 64 }, (_, index) => "段落" + index);
  const { root, result } = await runFixture(units, async request => {
    throw budgetError("content_type", { providerFinishReason: null, observedOutputChars: null });
  }, { plan: { maxUnitsPerBatch: 64 } });
  try {
    assert.equal(result.summary, undefined);
    assert.equal(result.info.split_events.length, 0);
    assert.equal(result.info.total, 1);
    assert.equal(result.info.calls, 1);
    assert.equal(result.info.entries[0].reason, "output_budget");
    assert.equal(result.info.entries[0].terminal, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("split depth is capped at two and exhausted failures are not retried verbatim", async () => {
  const units = Array.from({ length: 128 }, (_, index) => "段落" + index);
  let calls = 0;
  const failing = async () => { calls++; throw budgetError("provider_tokens"); };
  const first = await runFixture(units, failing, { plan: { maxUnitsPerBatch: 128 } });
  try {
    assert.equal(first.result.info.completed, 0);
    assert.equal(first.result.info.total, 4);
    assert.equal(first.result.info.split_events.length, 3);
    assert.equal(first.result.info.entries.every(entry => entry.terminal === true), true);
    assert.ok(first.result.info.entries.every(entry => entry.split_depth === 2));
    assert.equal(calls, 7);
    let retryCalls = 0;
    const second = await batching.runBatches({ directory: first.directory,
      snapshotId: "a".repeat(64), plan: first.plan, budget: first.plan.budget,
      generator: async request => { retryCalls++; return replyFor(request); }, active: () => {} });
    assert.equal(second.info.calls, 0);
    assert.equal(retryCalls, 0);
    assert.equal(second.info.completed, 0);
  } finally { fs.rmSync(first.root, { recursive: true, force: true }); }
});
test("global elapsed cap leaves remaining batches resumable without provider calls", async () => {
  const units = Array.from({ length: 128 }, (_, index) => "段落" + index);
  let clock = 0, calls = 0;
  const { root, directory, plan, result } = await runFixture(units, async request => {
    calls++; clock += 400000; return replyFor(request);
  }, { plan: { maxUnitsPerBatch: 64 }, run: { now: () => clock, maxElapsedMs: 300000 } });
  try {
    assert.equal(calls, 1);
    assert.equal(result.info.completed, 1);
    assert.equal(result.info.total, 2);
    assert.equal(result.info.entries[1].reason, "summary_deadline");
    assert.equal(result.info.entries[1].terminal, false);
    let resumedCalls = 0;
    const resumed = await batching.runBatches({ directory, snapshotId: "a".repeat(64), plan,
      generator: async request => { resumedCalls++; return replyFor(request); }, active: () => {},
      budget: plan.budget, maxElapsedMs: 300000, now: () => 0 });
    assert.equal(resumed.info.completed, 2);
    assert.equal(resumed.info.reused, 1);
    assert.equal(resumed.info.calls, 1);
    assert.equal(resumedCalls, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("global provider call cap stops further splits and keeps partial evidence", async () => {
  const units = Array.from({ length: 128 }, (_, index) => "段落" + index);
  const { root, result } = await runFixture(units, async () => { throw budgetError("provider_tokens"); },
    { plan: { maxUnitsPerBatch: 128 }, run: { maxProviderCalls: 3 } });
  try {
    assert.equal(result.info.calls, 3);
    assert.ok(result.info.split_events.length >= 1);
    assert.ok(result.info.total >= 3);
    assert.ok(result.info.entries.some(entry => entry.reason === "summary_request_budget"));
    assert.equal(result.summary, undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("elapsed budget reuses complete and split caches before marking only missing leaves pending", async () => {
  const units = ["段落0", "段落1", "段落2"];
  const { root, directory, plan, result } = await runFixture(units, async request => replyFor(request), {
    plan: { maxUnitsPerBatch: 1 }, run: { maxProviderCalls: 2, maxElapsedMs: 1000 },
  });
  try {
    assert.equal(result.info.completed, 2);
    assert.equal(result.info.calls, 2);
    const jobPath = path.join(root, "checkpoint-summary-jobs", result.info.job_id + ".json");
    const before = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    const cachedBefore = before.entries.filter(entry => entry.status === "complete");
    assert.equal(cachedBefore.length, 2);

    let nowCalls = 0;
    const expiredNow = () => ++nowCalls === 1 ? 0 : 1000;
    const expired = await batching.runBatches({ directory, snapshotId: "a".repeat(64), plan,
      generator: async () => { throw Error("cached path must not call provider"); }, active: () => {},
      budget: plan.budget, maxProviderCalls: 2, maxElapsedMs: 1000, now: expiredNow });
    assert.equal(expired.info.completed, 2);
    assert.equal(expired.info.reused, 2);
    assert.equal(expired.info.calls, 0);
    assert.equal(expired.info.entries.filter(entry => entry.status === "complete").length, 2);
    const afterExpired = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    assert.deepEqual(afterExpired.entries.slice(0, 2), cachedBefore);
    assert.equal(afterExpired.entries[2].reason, "summary_deadline");
    assert.equal(afterExpired.entries[2].terminal, false);

    const resumedCalls = [];
    const completed = await batching.runBatches({ directory, snapshotId: "a".repeat(64), plan,
      generator: async request => { resumedCalls.push(request.batchIndex); return replyFor(request); },
      active: () => {}, budget: plan.budget, maxProviderCalls: 2, maxElapsedMs: 1000, now: () => 0 });
    assert.equal(completed.info.completed, 3);
    assert.equal(completed.info.reused, 2);
    assert.equal(completed.info.calls, 1);
    assert.deepEqual(resumedCalls, [2]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("request exhaustion does not overwrite a later complete cache entry", async () => {
  const { root, directory, plan, result } = await runFixture(["段落0", "段落1", "段落2"],
    async request => replyFor(request), { plan: { maxUnitsPerBatch: 1 }, run: { maxProviderCalls: 1 } });
  try {
    assert.equal(result.info.completed, 1);
    const jobPath = path.join(root, "checkpoint-summary-jobs", result.info.job_id + ".json");
    const seeded = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    const complete = { ...seeded.entries[0], request_hash: seeded.entries[2].request_hash,
      reply: replyFor(plan.batches[2].request), input: plan.batches[2].input,
      source_ids: plan.batches[2].source_ids, input_chars: plan.batches[2].request.inputChars,
      attempt_history: [] };
    seeded.entries[1] = { ...seeded.entries[1], status: "failed", reason: "summary_response_json",
      terminal: false, attempt_history: [] };
    seeded.entries[2] = complete;
    fs.writeFileSync(jobPath, JSON.stringify(seeded));

    const cachedBefore = structuredClone(seeded.entries[2]);
    let calls = 0;
    const resumed = await batching.runBatches({ directory, snapshotId: "a".repeat(64), plan,
      generator: async () => { calls++; throw Object.assign(new Error("summary_response_json"), {
        code: "summary_response_json", parseErrorType: "SyntaxError", parseErrorPosition: 1,
      }); }, active: () => {}, budget: plan.budget, maxProviderCalls: 1 });
    assert.equal(calls, 1);
    assert.equal(resumed.info.completed, 2);
    assert.equal(resumed.info.reused, 2);
    assert.equal(resumed.info.calls, 1);
    const after = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    assert.deepEqual(after.entries[2], cachedBefore);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("elapsed budget preserves a persisted split and reuses its complete leaves", async () => {
  let failedRoot = false;
  const { root, directory, plan, result } = await runFixture(["甲", "乙", "丙", "丁"], async request => {
    const count = packetFor(request).SOURCE.sources.flatMap(source => source.units).length;
    if (count > 2 && !failedRoot) { failedRoot = true; throw budgetError("provider_tokens"); }
    return replyFor(request);
  }, { plan: { maxUnitsPerBatch: 4 }, run: { maxProviderCalls: 3, maxElapsedMs: 1000 } });
  try {
    assert.equal(result.info.completed, 2);
    const jobPath = path.join(root, "checkpoint-summary-jobs", result.info.job_id + ".json");
    const before = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    const parentBefore = before.entries.find(entry => entry.status === "split");
    assert.ok(parentBefore);
    const childKeys = parentBefore.split_keys;

    let clockCalls = 0;
    const expiredNow = () => ++clockCalls === 1 ? 0 : 1000;
    const replay = await batching.runBatches({ directory, snapshotId: "a".repeat(64), plan,
      generator: async () => { throw Error("split cache must not call provider"); }, active: () => {},
      budget: plan.budget, maxProviderCalls: 3, maxElapsedMs: 1000, now: expiredNow });
    assert.ok(replay.summary);
    assert.equal(replay.info.completed, 2);
    assert.equal(replay.info.reused, 2);
    assert.equal(replay.info.calls, 0);
    const after = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    const parentAfter = after.entries.find(entry => entry.request_hash === parentBefore.request_hash);
    assert.equal(parentAfter.status, "split");
    assert.deepEqual(parentAfter.split_keys, childKeys);
    assert.deepEqual(after.entries.filter(entry => childKeys.includes(entry.request_hash)),
      before.entries.filter(entry => childKeys.includes(entry.request_hash)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
