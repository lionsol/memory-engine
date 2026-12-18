import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildFactInput } = require("../lib/checkpoint/ordinary-summary-facts");
const lab = require("../lib/checkpoint/summary-comparison-lab.cjs");
const {
  canonicalId, normalizeReferenceId, normalizeSummaryReferences,
} = require("../lib/checkpoint/evidence-reference-normalizer.cjs");
const { planBatches, runBatches } = require("../lib/checkpoint/derived-summary-batches.cjs");
// Regression coverage for the two observed evidence-id format failures:
//   s43.t0p3 -> s43.t0.p3        (missing dot separator)
//   s20.t2.0 -> s20.t2.p0        (missing paragraph marker)
// Normalization must stay format-only: canonical ids untouched, unresolvable ids
// still rejected, summary text never rewritten.

const TARGET_DATE = "2026-11-26";

function fixtureInput() {
  const records = [
    { text: "alpha\n\nbeta\n\ngamma\n\ndelta" },
    { text: "**User:** q0\n\n**Assistant:** a1\n\n**User:** q2\n\nq2more" },
  ];
  const entries = records.map((record, index) => ({ text: record.text,
    source: "dbRawLog", entryId: "e" + index, role: "other", chunk_id: "c" + index }));
  const logs = records.map((record, index) => ({ ...record, source: "dbRawLog", chunk_id: "c" + index }));
  logs.segmentedInput = { entries };
  return buildFactInput(logs, TARGET_DATE, { maxUnits: Infinity });
}

function bindingFor(input) {
  return lab.buildPrompt(input, "direct", { maxInputChars: 1000000, summaryMaxChars: 20000 }).binding;
}

function wire(input, items) {
  return { version: lab.VERSION, target_date: TARGET_DATE, binding: bindingFor(input), items };
}

function rejects(summary, input) {
  assert.throws(() => lab.validateSummary(input, summary, 20000, { allowDuplicateReferences: true }),
    (error) => error.code === "comparison_reference");
}

function accepts(summary, input) {
  assert.doesNotThrow(() => lab.validateSummary(input, summary, 20000, { allowDuplicateReferences: true }));
}

test("fixture exposes the canonical unit ids used by the regressions", () => {
  const input = fixtureInput();
  const ids = new Set(input.sources.flatMap((source) => source.units.map((unit) => unit.id)));
  assert.ok(canonicalId("s0.t0.p3"));
  assert.ok(ids.has("s0.t0.p3"));
  assert.ok(ids.has("s1.t2.p0"));
  assert.ok(!ids.has("s0.t0.3"));
});

test("regression: s43.t0p3 style (missing dot) is mapped and accepted", () => {
  const input = fixtureInput();
  const row = { topic: "alpha", text: "alpha paragraph", evidence: ["s0.t0p3"], corrects: [] };
  const summary = wire(input, [row]);
  rejects(summary, input);
  const { summary: normalized, audit } = normalizeSummaryReferences(input, summary);
  assert.deepEqual(audit.replacements, [{ item: 0, field: "evidence", from: "s0.t0p3", to: "s0.t0.p3" }]);
  assert.equal(audit.applied, true);
  assert.equal(normalized.items[0].text, row.text);
  assert.equal(normalized.items[0].topic, row.topic);
  accepts(normalized, input);
});

test("regression: s20.t2.0 style (missing p) is mapped and accepted", () => {
  const input = fixtureInput();
  const row = { topic: "q2", text: "q2 answer", evidence: ["s1.t2.0"], corrects: [] };
  rejects(wire(input, [row]), input);
  const { summary: normalized, audit } = normalizeSummaryReferences(input, wire(input, [row]));
  assert.deepEqual(audit.replacements.map((entry) => [entry.from, entry.to]),
    [["s1.t2.0", "s1.t2.p0"]]);
  accepts(normalized, input);
});

test("canonical references are never touched", () => {
  const input = fixtureInput();
  const summary = wire(input, [{ topic: "a", text: "b", evidence: ["s0.t0.p3"], corrects: [] }]);
  const { summary: normalized, audit } = normalizeSummaryReferences(input, summary);
  assert.equal(audit.applied, false);
  assert.deepEqual(audit.replacements, []);
  assert.deepEqual(audit.unmapped, []);
  assert.equal(normalized, summary);
  accepts(normalized, input);
});

test("unresolvable spellings stay rejected and are recorded as unmapped", () => {
  const input = fixtureInput();
  const summary = wire(input, [{ topic: "a", text: "b", evidence: ["s0.t0p9"], corrects: [] }]);
  const { summary: normalized, audit } = normalizeSummaryReferences(input, summary);
  assert.equal(audit.applied, false);
  assert.deepEqual(audit.unmapped, [{ item: 0, field: "evidence", id: "s0.t0p9",
    reason: "no_deterministic_target" }]);
  rejects(normalized, input);
});

test("canonical unknown IDs are diagnosed without changing format-only behavior", () => {
  const input = fixtureInput();
  const row = { topic: "a", text: "b", evidence: ["s0.t0.p0", "s0.t0.p9"], corrects: ["s1.t2.p9"] };
  const summary = wire(input, [row]);
  const { summary: normalized, audit } = normalizeSummaryReferences(input, summary);
  assert.equal(normalized, summary);
  assert.equal(audit.applied, false);
  assert.deepEqual(audit.unmapped, []);
  assert.deepEqual(audit.unknown_references, [
    { item: 0, field: "evidence", id: "s0.t0.p9" },
    { item: 0, field: "corrects", id: "s1.t2.p9" },
  ]);
  assert.deepEqual(audit.removed_evidence, []);
  rejects(normalized, input);
});

test("opt-in pruning preserves the entire row and leaves the original reply untouched", () => {
  const input = fixtureInput();
  const original = wire(input, [{ topic: "a", text: "b", evidence: ["s0.t0.p0", "s0.t0.p9"], corrects: [] }]);
  const { summary, audit } = normalizeSummaryReferences(input, original, { pruneUnknownEvidence: true });
  assert.deepEqual(summary.items[0], { ...original.items[0], evidence: ["s0.t0.p0"] });
  assert.deepEqual(original.items[0].evidence, ["s0.t0.p0", "s0.t0.p9"]);
  assert.deepEqual(audit.removed_evidence, [
    { item: 0, id: "s0.t0.p9", reason: "unknown_canonical_id_with_same_turn_support" },
  ]);
  assert.notEqual(audit.raw_summary_sha256, audit.normalized_summary_sha256);
  accepts(summary, input);
});

test("corrects lists get the same format mapping", () => {
  const input = fixtureInput();
  const summary = wire(input, [{ topic: "a", text: "b", evidence: ["s0.t0.p1"],
    corrects: ["s1.t2.0"] }]);
  rejects(summary, input);
  const { summary: normalized, audit } = normalizeSummaryReferences(input, summary);
  assert.deepEqual(audit.replacements, [{ item: 0, field: "corrects", from: "s1.t2.0", to: "s1.t2.p0" }]);
  accepts(normalized, input);
});

test("normalization does not fabricate support when a row has no surviving evidence", () => {
  const input = fixtureInput();
  const summary = wire(input, [{ topic: "a", text: "b", evidence: ["s0.t0.9"], corrects: [] }]);
  const { summary: normalized } = normalizeSummaryReferences(input, summary);
  rejects(normalized, input);
});

test("normalizeReferenceId requires the mapped id to exist", () => {
  const ids = new Set(["s0.t0.p3", "s1.t2.p0"]);
  assert.deepEqual(normalizeReferenceId("s0.t0p3", ids), { id: "s0.t0.p3", changed: true, from: "s0.t0p3" });
  assert.deepEqual(normalizeReferenceId("s1.t2.0", ids), { id: "s1.t2.p0", changed: true, from: "s1.t2.0" });
  assert.deepEqual(normalizeReferenceId("s2.t2.0", ids), { id: "s2.t2.0", changed: false, unmapped: true });
  assert.deepEqual(normalizeReferenceId("s0.t0.p3", ids), { id: "s0.t0.p3", changed: false });
});

test("malformed summary structure passes through for the schema validator", () => {
  const input = fixtureInput();
  const { summary, audit } = normalizeSummaryReferences(input, { items: "nope" });
  assert.deepEqual(summary, { items: "nope" });
  assert.equal(audit.applied, false);
  assert.equal(audit.policy, "evidence_id_format_only");
});

test("runBatches keeps raw reply, normalized reply and mapping audit together", async () => {
  const input = fixtureInput();
  const plan = planBatches((() => {
    const records = [{ text: "alpha\n\nbeta\n\ngamma\n\ndelta" },
      { text: "**User:** q0\n\n**Assistant:** a1\n\n**User:** q2\n\nq2more" }];
    const logs = records.map((record, index) => ({ ...record, source: "dbRawLog", chunk_id: "c" + index }));
    logs.segmentedInput = { entries: records.map((record, index) => ({ ...record, source: "dbRawLog",
      entryId: "e" + index, role: "other", chunk_id: "c" + index })) };
    return logs;
  })(), TARGET_DATE, { maxInputChars: 200000, summaryMaxChars: 20000 });
  const batch = plan.batches[0];
  const reply = {
    generator: { model: "fixture", provider: "fixture", transport: "fixture" },
    qualityFindings: [],
    summary: { version: lab.VERSION, target_date: TARGET_DATE, binding: batch.request.binding,
      items: [{ topic: "alpha", text: "alpha paragraph", evidence: ["s0.t0p3"], corrects: [] },
        { topic: "q2", text: "q2 answer", evidence: ["s1.t2.0"], corrects: [] }] },
  };
  const directory = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "refs-norm-")), "episodes");
  const result = await runBatches({ directory, snapshotId: "a".repeat(64), plan,
    summaryMaxChars: 20000, generator: async () => reply, active: () => {} });
  assert.equal(result.reason, undefined);
  const entry = result.info.entries[0];
  assert.equal(entry.status, "complete");
  assert.equal(entry.reference_normalization.applied, true);
  assert.equal(entry.reference_normalization.replacements.length, 2);
  assert.deepEqual(entry.raw_reply.summary.items.map((item) => item.evidence),
    [["s0.t0p3"], ["s1.t2.0"]]);
  assert.deepEqual(entry.reply.summary.items.map((item) => item.evidence),
    [["s0.t0.p3"], ["s1.t2.p0"]]);
  assert.deepEqual(result.summary.items.map((item) => item.evidence),
    [["s0.t0.p3"], ["s1.t2.p0"]]);
  const jobDir = path.join(path.dirname(directory), "checkpoint-summary-jobs");
  const stored = JSON.parse(fs.readFileSync(path.join(jobDir, result.info.job_id + ".json"), "utf8"));
  assert.equal(stored.entries[0].raw_reply.summary.items[0].evidence[0], "s0.t0p3");
  assert.equal(stored.entries[0].reply.summary.items[0].evidence[0], "s0.t0.p3");
  assert.equal(input.sources.length, 2);
});
