"use strict";

const { resolve } = require("node:path");
const { getRuntime } = require("./runtime");
const lab = require("./summary-comparison-lab.cjs");
const archive = require("./summary-memory-archive.cjs");
const batches = require("./derived-summary-batches.cjs");
const { isDerivedReadPurpose } = require("./derived-summary-markers.cjs");

function archiveDirectory(memoryDir = getRuntime().memoryDir) {
  return resolve(memoryDir, "checkpoint-archives");
}
function batchStatus(info) {
  return info && { total: info.total, completed: info.completed, calls: info.calls, reused: info.reused,
    source_snapshot_id: info.source_snapshot_id, job_id: info.job_id,
    summary_target_chars: info.summary_target_chars ?? null,
    summary_budget_chars: info.summary_budget_chars ?? null,
    summary_body_chars: info.summary_body_chars ?? null,
    budget: info.budget ?? null, splits: info.split_events ?? [],
    entries: info.entries.map(entry => ({ index: entry.index, status: entry.status,
      reason: entry.reason, source_ids: entry.source_ids, input_chars: entry.input_chars,
      split_depth: entry.split_depth ?? 0, terminal: entry.terminal === true,
      diagnostics: entry.diagnostics ?? null })) };
}
function readDerivedSummary(id, { purpose = "recall", itemIndex, sourceId,
  directory = archiveDirectory() } = {}) {
  if (!isDerivedReadPurpose(purpose)) {
    throw new Error("derived_read_purpose");
  }
  let stored;
  try { stored = archive.loadArchive(directory, id); }
  catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    return batches.readSnapshot(directory, id, { purpose, itemIndex, sourceId });
  }
  const p = stored.payload;
  if (sourceId !== undefined) {
    return { policy: p.policy, ...archive.readOriginalRecord(directory, id, sourceId) };
  }
  const indexes = itemIndex === undefined ? p.summary.items.map((_, i) => i) : [itemIndex];
  const resolved = indexes.map(i => archive.resolveItem(directory, id, i));
  const sources = resolved.flatMap(r => r.sources);
  const originalIds = [...new Set(sources.map(s => s.locator.source_id))];
  return { archive_id: id, target_date: p.input.target_date, created_at: p.created_at,
    previous_archive_id: p.previous_archive_id, generator: p.generator,
    policy: p.policy, quality_findings: p.quality_findings,
    ...(p.batches ? { batches: batchStatus(p.batches) } : {}),
    source_catalog: p.input.sources.map(source => ({ source_id: source.id,
      entry_id: source.entry_id, source_hash: source.source_hash,
      source: source.source, provenance: source.provenance,
      collected_timestamp_ms: source.collected_timestamp_ms })),
    body: lab.validateSummary(p.input, { ...p.summary,
      items: resolved.map(r => r.item) }, p.summary_max_chars,
    { allowDuplicateReferences: true, maxItems: p.batches ? p.batches.total * 256 : 256 }).body,
    items: resolved.map(r => ({ item_index: r.item_index, item: r.item, sources: r.sources })),
    original_records: purpose === "recall" ? [] : originalIds.map(source =>
      archive.readOriginalRecord(directory, id, source)),
    evidence_scope: "archived_collected_records_only; dialogue_is_not_independent_tool_verification" };
}

module.exports = { archiveDirectory, batchStatus, readDerivedSummary };
