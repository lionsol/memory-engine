"use strict";

// Read-only reasons for current lifecycle gaps. A reason never authorizes repair.
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { classifyQualityScope } = require("./quality/quality-scope.js");
const { inventory, matchesRange } = require("./checkpoint/episode-projection.cjs");
const { parseCanonicalSmartAddBlocks } = require("./checkpoint/smart-add-entry-identity.js");

const REASONS = [
  "episode_noncanonical_path", "episode_empty", "episode_incomplete", "episode_timeout",
  "episode_no_published_projection", "episode_source_projection_mismatch",
  "episode_header_only", "episode_partial_chunk", "episode_summary_pending_review",
  "smart_add_mixed_source", "smart_add_pending_review", "source_unavailable",
  "source_chunk_mismatch", "evidence_error", "details_unavailable",
];

function collectConfidenceGaps(coreDb, rows, { memoryDir, episodesDir = memoryDir && join(memoryDir, "episodes") } = {}) {
  const tracked = new Set(rows.confidenceRows.map(row => String(row.chunk_id)));
  const pending = rows.coreRows.filter(row => !tracked.has(String(row.id))
    && classifyQualityScope(row.path).owner === "memory_engine_lifecycle");
  const counts = Object.fromEntries(REASONS.map(reason => ["confidence_gap_" + reason, 0]));
  const sources = new Map(), projections = new Map();
  const details = coreDb.prepare("SELECT * FROM chunks WHERE id=?");
  const cached = (map, key, read) => {
    if (!map.has(key)) {
      try { map.set(key, { value: read() }); }
      catch (error) { map.set(key, { error }); }
    }
    const result = map.get(key);
    if (result.error) throw result.error;
    return result.value;
  };
  function classify(row) {
    const episode = row.path.startsWith("memory/episodes/");
    const match = /^memory\/(episodes|smart-add)\/(\d{4}-\d{2}-\d{2})\.md$/.exec(row.path);
    if (!match) return episode ? "episode_noncanonical_path" : "smart_add_pending_review";
    if (!memoryDir || !episodesDir) return "details_unavailable";
    let source;
    try {
      source = cached(sources, row.path, () => readFileSync(
        episode ? join(episodesDir, match[2] + ".md") : join(memoryDir, "smart-add", match[2] + ".md"), "utf8"));
    } catch { return "source_unavailable"; }
    const chunk = details.get(row.id);
    if (!chunk || typeof chunk.text !== "string" || !Number.isSafeInteger(chunk.start_line)
      || !Number.isSafeInteger(chunk.end_line) || chunk.start_line < 1 || chunk.end_line < chunk.start_line) {
      return "details_unavailable";
    }
    const lines = source.split(/\r?\n/);
    const exact = chunk.end_line <= lines.length
      && chunk.text.trim() === lines.slice(chunk.start_line - 1, chunk.end_line).join("\n").trim();
    if (!episode) {
      if (!exact) return "source_chunk_mismatch";
      const blocks = parseCanonicalSmartAddBlocks(source)
        .filter(block => block.startLine <= chunk.end_line && block.endLine >= chunk.start_line);
      return new Set(blocks.map(block => block.provenance + ":" + block.category)).size > 1
        ? "smart_add_mixed_source" : "smart_add_pending_review";
    }
    // Inspect the generated body opening, never arbitrary quoted summary text.
    const body = source.split(/\r?\n\s*\r?\n/).slice(2).join("\n\n").trimStart();
    if (/^status: empty$/m.test(source.split(/\r?\n\s*\r?\n/)[1] || "")
      && /^source_type: checkpoint_empty$/m.test(source)) return "episode_empty";
    if (/^⚠️ \*\*数据不完整/.test(body)) return "episode_incomplete";
    if (/^⚠️ llm超时/.test(body)) return "episode_timeout";
    let published;
    try {
      published = cached(projections, match[2], () => inventory(memoryDir, match[2])
        .filter(file => file.doc.payload.publication_status === "published"));
    } catch { return "evidence_error"; }
    if (!published.length) return "episode_no_published_projection";
    const projection = published.find(file => file.doc.payload.text === source);
    if (!projection) return "episode_source_projection_mismatch";
    if (!exact) return matchesRange(projection.lines, chunk.start_line, chunk.end_line, chunk.text)
      ? "episode_partial_chunk" : "source_chunk_mismatch";
    if (!projection.itemLines.some(item => item.line >= chunk.start_line && item.line <= chunk.end_line)) {
      return "episode_header_only";
    }
    // The repairer must still check vector, identity, time and size constraints.
    return "episode_summary_pending_review";
  }
  for (const row of pending) counts["confidence_gap_" + classify(row)]++;
  return { confidence_gap_lifecycle_total: pending.length, ...counts };
}

module.exports = { collectConfidenceGaps };
