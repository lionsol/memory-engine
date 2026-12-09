"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const batching = require("../lib/checkpoint/derived-summary-batches.cjs");
const archive = require("../lib/checkpoint/summary-memory-archive.cjs");
const lab = require("../lib/checkpoint/summary-comparison-lab.cjs");
const { MERGE_STRUCTURE_OVERHEAD_CHARS, mergedSummaryBudgetChars } =
  require("../lib/checkpoint/summary-budget.cjs");
const DATE = "2026-12-04";
function logsFor(texts) {
  const logs = texts.map((text, index) => ({ source: "conversation", category: "raw_log",
    entry_id: "entry-" + index, text: "**User:** " + text }));
  logs.segmentedInput = { targetDate: DATE, entries: logs.map((log, index) => ({
    ...log, entryId: log.entry_id, sessionId: "session-" + index, role: "user",
    provenance: "session_flush" })), unchanged: () => true };
  return logs;
}
function replyFor(request, text) {
  const packet = JSON.parse(request.prompt);
  const units = packet.SOURCE.sources.flatMap(source => source.units);
  return { summary: { version: packet.version, target_date: packet.target_date,
    binding: packet.binding, items: units.map((unit, index) => ({ topic: "事项" + index,
      text, evidence: [unit[0]], corrects: [] })) },
  generator: { model: "offline-fixture", transport: "test" } };
}
async function mergedRun() {
  const logs = logsFor(["甲".repeat(5000), "乙".repeat(5000)]);
  const plan = batching.planBatches(logs, DATE, { maxInputChars: 9000 });
  assert.equal(plan.batches.length, 2);
  const directory = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "merge-budget-")), "episodes");
  const result = await batching.runBatches({ directory, snapshotId: "a".repeat(64), plan,
    budget: plan.budget, active: () => {}, generator: async request => replyFor(request, "摘".repeat(15000)) });
  return { logs, plan, directory, result };
}
test("merge budget is completed leaves times the per-leaf hard cap plus structure allowance", () => {
  assert.equal(MERGE_STRUCTURE_OVERHEAD_CHARS, 2000);
  assert.equal(mergedSummaryBudgetChars(1), 22000);
  assert.equal(mergedSummaryBudgetChars(4), 82000);
  assert.throws(() => mergedSummaryBudgetChars(-1), TypeError);
  assert.throws(() => mergedSummaryBudgetChars(1.5), TypeError);
});
test("merged summaries may exceed 20k while each leaf remains capped at 20k", async () => {
  const { plan, directory, result } = await mergedRun();
  try {
    assert.equal(result.info.completed, 2);
    assert.equal(result.info.total, 2);
    assert.equal(result.summaryMaxChars, 42000);
    assert.ok(result.summaryBodyChars > 20000);
    assert.equal(result.info.summary_budget_chars, 42000);
    assert.equal(result.info.summary_body_chars, result.summaryBodyChars);
    assert.throws(() => lab.validateSummary(plan.input, result.summary, 20000,
      { allowDuplicateReferences: true }), { code: "comparison_summary_budget" });
    assert.ok(lab.validateSummary(plan.input, result.summary, 42000,
      { allowDuplicateReferences: true }).bodyChars > 20000);
  } finally { fs.rmSync(path.dirname(directory), { recursive: true, force: true }); }
});
test("archive persistence uses the merge budget and still verifies leaf coverage", async () => {
  const { logs, plan, directory, result } = await mergedRun();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "merge-archive-"));
  try {
    assert.ok(result.summaryBodyChars > 20000);
    const stored = archive.createArchive({ rawLogs: logs, targetDate: DATE,
      sourceInput: plan.input, batchInfo: result.info, summary: result.summary,
      generator: result.generator, summaryMaxChars: result.summaryMaxChars,
      qualityFindings: [] });
    assert.equal(stored.payload.summary_max_chars, 42000);
    assert.ok(stored.payload.body.length > 20000);
    archive.persistArchive(path.join(root, "checkpoint-archives"), stored);
    const loaded = archive.loadArchive(path.join(root, "checkpoint-archives"), stored.archive_id);
    assert.equal(loaded.payload.body, stored.payload.body);
    assert.throws(() => archive.createArchive({ rawLogs: logs, targetDate: DATE,
      sourceInput: plan.input, batchInfo: result.info, summary: result.summary,
      generator: result.generator, summaryMaxChars: 20000, qualityFindings: [] }),
    { code: "comparison_summary_budget" });
  } finally {
    fs.rmSync(path.dirname(directory), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
