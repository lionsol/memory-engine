const test = require("node:test");
const assert = require("node:assert/strict");
const { summarizeManagedRows } = require("../lib/storage-status.cjs");

test("current coverage excludes historical rows and averages the same current set", () => {
  const result = summarizeManagedRows([{ id: "a" }, { id: "b" }], [
    { chunk_id: "a", confidence: 0.8, category: "raw_log", is_archived: 0 },
    { chunk_id: "retired", confidence: 0.1, category: "old", is_archived: 0 },
  ], [{ state: "unknown_legacy" }]);
  assert.equal(result.confidence_tracked, 1);
  assert.equal(result.engine_confidence_total, 2);
  assert.equal(result.engine_confidence_orphaned, 1);
  assert.equal(result.chunks_missing_confidence, 1);
  assert.equal(result.avg_confidence, 0.8);
  assert.deepEqual(result.by_category, [{ category: "raw_log", count: 1 }]);
  assert.equal(result.chunks_total, result.confidence_tracked + result.chunks_missing_confidence);
});

test("confidence coverage distinguishes lifecycle gaps, quarantine and Core-owned memory", () => {
  const result = summarizeManagedRows([
    { id: "tracked", path: "memory/smart-add/2026-11-12.md" },
    { id: "smart", path: "memory/smart-add/2026-08-19.md" },
    { id: "episode", path: "memory/episodes/2026-11-10.md" },
    { id: "quarantine", path: "memory/quarantined-episode-drift/2026-06-29/old.md" },
    { id: "propagation", path: "memory/quarantined-smart-add-propagation/2026-06-24.md" },
    { id: "daily", path: "memory/2026-11-12.md" },
    { id: "unknown", path: "memory/unclassified.md" },
    { id: "old-caller" },
  ], [{ chunk_id: "tracked", is_archived: 0 }]);
  assert.equal(result.chunks_missing_confidence, 7);
  assert.equal(result.chunks_missing_confidence_lifecycle, 2);
  assert.equal(result.chunks_missing_confidence_unclassified, 2);
  assert.equal(result.chunks_missing_confidence_outside_lifecycle, 3);
  const { classifyQualityScope } = require("../lib/quality/quality-scope.js");
  for (const path of ["memory/quarantined-episode-drift/old.md", "memory/quarantined-smart-add-propagation/old.md"]) {
    assert.equal(classifyQualityScope(path).retrieval_visible, false);
    assert.equal(classifyQualityScope(path).expected_confidence, false);
  }
});
