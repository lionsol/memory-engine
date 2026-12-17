"use strict";

const path = require("node:path");
const archive = require("./summary-memory-archive.cjs");
const { readDerivedSummary } = require("./derived-summary-read.cjs");
const {
  episodeDate, renderDerivedItemLines, markedLines, inspectDerivedSnippet,
  formatDerivedSourceHint, isDerivedReadPurpose,
} = require("./derived-summary-markers.cjs");
const { resolveProjectionChunk } = require("./episode-projection.cjs");

const fail = code => { throw Object.assign(new Error(code), { code }); };

function resolveDerivedSnippet(candidate, { memoryDir, purpose = "recall", itemIndex, sourceId } = {}) {
  const info = inspectDerivedSnippet(candidate);
  if (!info) return null;
  if (!isDerivedReadPurpose(purpose)) fail("derived_read_purpose");
  if (info.status === "locator_conflict") fail("derived_locator_conflict");
  const projected = resolveProjectionChunk(candidate, {
    memoryDir, purpose, itemIndex, sourceId,
  });
  if (projected) return projected;
  if (info.status === "locator_unavailable") {
    if (purpose !== "recall" || itemIndex !== undefined || sourceId !== undefined) fail("derived_locator_unavailable");
    return { metadata: info };
  }
  if (typeof memoryDir !== "string" || !memoryDir) fail("derived_memory_directory_unavailable");
  const directory = path.resolve(memoryDir, "checkpoint-archives");
  const stored = archive.loadArchive(directory, info.archive_id);
  if (stored.payload.input.target_date !== episodeDate(candidate.path)) fail("derived_locator_date");
  const expected = renderDerivedItemLines(stored);
  for (const mark of markedLines(candidate.text)) {
    // Core may end a chunk midway through a long line. Only an exact prefix of
    // that immutable item's rendered line is accepted; added/changed text fails.
    if (!expected[mark.item_index]?.trimEnd().startsWith(mark.line.trimEnd())) fail("derived_locator_text");
  }
  if (itemIndex !== undefined && !info.item_indexes.includes(itemIndex)) fail("derived_locator_item");
  return { metadata: { ...info, status: "verified",
    previous_archive_id: stored.payload.previous_archive_id,
    quality_findings: [...stored.payload.quality_findings] },
    ...(purpose !== "recall" || sourceId !== undefined ? {
      evidence: readDerivedSummary(info.archive_id, { directory, purpose, itemIndex, sourceId }),
    } : {}) };
}

module.exports = { episodeDate, renderDerivedItemLines, inspectDerivedSnippet, resolveDerivedSnippet,
  formatDerivedSourceHint };
