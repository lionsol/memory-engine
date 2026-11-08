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
