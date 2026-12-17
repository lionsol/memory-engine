const { resolve } = require("node:path");
const { readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { getRuntime } = require("./runtime");
const lab = require("./summary-comparison-lab.cjs");
const archive = require("./summary-memory-archive.cjs");
const batches = require("./derived-summary-batches.cjs");
const { snapshotEpisode } = require("./episode-publication");
const { writeEpisodeFiles, renderEpisodeFile } = require("./episode-writer");
const { resolveSummaryBudget } = require("./summary-budget.cjs");
const { archiveDirectory, batchStatus, readDerivedSummary } = require("./derived-summary-read.cjs");
const { renderDerivedItemLines } = require("./derived-summary-markers.cjs");

function previousArchive(path, expected, directory, targetDate) {
  if (!expected.exists) return null;
  const metadata = readFileSync(path, "utf8").split(/\r?\n\r?\n/)[1] || "";
  const line = metadata.split(/\r?\n/).find(row => row.startsWith("derivedSummary: "));
  if (!line) return null;
  const prior = JSON.parse(line.slice("derivedSummary: ".length));
  const stored = archive.loadArchive(directory, prior.archive_id);
  if (stored.payload.input.target_date !== targetDate) throw new Error("derived_revision_date");
  return prior.archive_id;
}
function renderBatchLines(stored) {
  const lines = renderDerivedItemLines(stored);
  const info = stored.payload.batches;
  if (!info || info.total === 1) return lines.join("\n");
  let offset = 0;
  return info.entries.map(entry => {
    const heading = "### 第" + (entry.index + 1) + "批（来源 " + entry.source_ids.join(", ") + "）";
    if (entry.status !== "complete") return heading + "\n\n本批未完成；请回读原文或补跑。";
    const count = entry.reply.summary.items.length, body = lines.slice(offset, offset + count).join("\n");
    offset += count;
    return heading + "\n\n" + body;
  }).join("\n\n");
}
function cacheKey(key) {
  let config = "";
  try { config = readFileSync(getRuntime().configJsonPath, "utf8"); } catch (_) {}
  return createHash("sha256").update(JSON.stringify({ key, config,
    transport: process.env.MEMORY_ENGINE_CHECKPOINT_DERIVED_TRANSPORT ?? "http",
    model: process.env.MEMORY_ENGINE_CHECKPOINT_CODEX_MODEL ?? "gpt-6-luna",
    effort: process.env.MEMORY_ENGINE_CHECKPOINT_CODEX_EFFORT ?? "xhigh",
  })).digest("hex");
}
async function generateDerivedCheckpoint(rawLogs, { targetDate, generatedAt, diagnostics = {},
  rawLogStats, inputReady, conversationReady = true, generator, signal, parentDeadline,
  env = process.env, maxInputChars, summaryMaxChars, summaryTargetChars,
  maxUnitsPerBatch, maxSplitDepth, maxProviderCalls, maxElapsedMs,
  resumeKey = env.MEMORY_ENGINE_CHECKPOINT_SUMMARY_CACHE_KEY ?? "default" } = {}) {
  const limits = resolveSummaryBudget(env, { inputCharsPerBatch: maxInputChars,
    summaryMaxChars, summaryTargetChars, unitsPerBatch: maxUnitsPerBatch,
    maxSplitDepth, maxProviderCalls, maxElapsedMs });
  const writes = { file_written: 0, confidence_bound: 0, pending: 0, failed: 0 };
  let sourceSnapshotId, batchInfo, saved, publication;
  const stopped = reason => ({ status: "summary_invalid", reason, skipped: true,
    memories: 0, configs: 0, episode: false, writes, archive_id: saved?.archive_id,
    source_snapshot_id: sourceSnapshotId, batches: batchStatus(batchInfo),
    publication: { published: false, reason } });
  if (rawLogStats?.rawLogReadFailed || rawLogStats?.resetReadFailed
    || rawLogStats?.budgetCoverageComplete === false || inputReady !== true || !conversationReady) {
    return stopped("derived_input_incomplete");
  }
  try {
    const sourceEvidence = rawLogs.segmentedInput;
    const before = JSON.stringify(rawLogs), evidenceBefore = JSON.stringify(sourceEvidence);
    const logs = JSON.parse(before);
    if (sourceEvidence) logs.segmentedInput = JSON.parse(evidenceBefore);
    const unchanged = () => JSON.stringify(rawLogs) === before
      && rawLogs.segmentedInput === sourceEvidence
      && JSON.stringify(sourceEvidence) === evidenceBefore
      && (!sourceEvidence || (sourceEvidence.targetDate === targetDate
        && typeof sourceEvidence.unchanged === "function" && sourceEvidence.unchanged() === true));
    const active = () => {
      if (signal?.aborted) throw new Error("derived_cancelled");
      if (parentDeadline !== undefined && performance.now() >= parentDeadline) throw new Error("derived_deadline");
      if (!unchanged()) throw new Error("source_version_changed");
    };
    active();
    const directory = archiveDirectory();
    // This durable snapshot exists even if planning or every model call fails.
    sourceSnapshotId = batches.saveSnapshot(directory, logs, targetDate);
    const episodePath = resolve(getRuntime().episodesDir, targetDate + ".md");
    const expected = snapshotEpisode(episodePath);
    const previousArchiveId = previousArchive(episodePath, expected, directory, targetDate);
    const plan = batches.planBatches(logs, targetDate, { env,
      maxInputChars: limits.inputCharsPerBatch, summaryMaxChars: limits.summaryMaxChars,
      summaryTargetChars: limits.summaryTargetChars, maxUnitsPerBatch: limits.unitsPerBatch });
    if (typeof generator !== "function") return stopped("derived_generator_unavailable");
    const result = await batches.runBatches({ directory, snapshotId: sourceSnapshotId,
      plan, generator, signal, active, budget: limits, resumeKey: cacheKey(resumeKey) });
    batchInfo = result.info;
    if (!result.summary) return stopped(result.reason);
    active();
    const partial = batchInfo.completed !== batchInfo.total;
    const qualityFindings = ["Model summary is lossy and semantic correctness is not certified.",
      "Archive verifies collected statements, not independent tool execution.",
      ...result.qualityFindings];
    if (partial) qualityFindings.push("Partial summary: " + batchInfo.completed + "/" + batchInfo.total
      + " batches complete; unfinished sources remain available in the source snapshot.");
    // result.summaryMaxChars is the merge contract (completed leaves x per-leaf
    // hard cap + structure overhead), not the rendered body length.
    const candidate = archive.createArchive({ rawLogs: logs, targetDate,
      sourceInput: plan.input, batchInfo, summary: result.summary,
      generator: { ...result.generator, prompt_sha256: result.promptHash, protocol_version: lab.VERSION },
      createdAt: generatedAt, previousArchiveId, qualityFindings, summaryMaxChars: result.summaryMaxChars });
    saved = archive.persistArchive(directory, candidate);
    const stored = archive.loadArchive(directory, saved.archive_id);
    const episodeText = [
      "模型派生摘要（有损，事实正确性未认证）；具体参数、验收结论、争议判断或执行前须回查原文。",
      "回溯：memory_engine_get id=checkpoint:" + saved.archive_id
        + "；purpose=execution|exact_parameters|acceptance|disputed_claims 返回原文。",
      "完整原文快照：memory_engine_get id=checkpoint:" + sourceSnapshotId
        + "；source_id 可读取完整来源记录，包含未完成批次。",
      "批次完成：" + batchInfo.completed + "/" + batchInfo.total
        + (partial ? "（部分完成，不能视为全天摘要已完成）" : "")
        + "。item_index 从0开始；修订不覆盖原文。",
      renderBatchLines(stored),
    ].join("\n\n");
    const episodeOptions = { episodeDate: targetDate, generatedAt, episodeText,
      configs: [], diagnostics: { ...diagnostics, derivedSummary: {
        archive_id: saved.archive_id, previous_archive_id: previousArchiveId,
        source_snapshot_id: sourceSnapshotId, batches: batchStatus(batchInfo),
        kind: "derived_summary", lossy: true, semantic_correctness: "NOT_CERTIFIED",
        item_count: stored.payload.summary.items.length, quality_findings: stored.payload.quality_findings,
      } } };
    const projections = require("./episode-projection.cjs");
    const projection = projections.createProjection(stored, renderEpisodeFile(episodeOptions), "prepared");
    const preparedProjectionId = projections.persistProjection(getRuntime().memoryDir, projection);
    publication = writeEpisodeFiles({ ...episodeOptions, publication: { expected, unchanged, beforeCommit: () => {
      active(); archive.loadArchive(directory, saved.archive_id);
      projections.readProjection(getRuntime().memoryDir, targetDate, preparedProjectionId);
    } } });
    if (readFileSync(episodePath, "utf8") !== projection.payload.text) throw new Error("projection_publication_changed");
    const projectionId = projections.persistProjection(getRuntime().memoryDir,
      projections.createProjection(stored, projection.payload.text, "published"));
    publication.projection_registered = true;
    return { status: partial ? "partial_summary" : "valid_summary", memories: 0, configs: 0, episode: true,
      targetDate, generatedAt, archive_id: saved.archive_id, previous_archive_id: previousArchiveId,
      source_snapshot_id: sourceSnapshotId, batches: batchStatus(batchInfo),
      projection_id: projectionId, prepared_projection_id: preparedProjectionId,
      source_version_valid: true, semantic_correctness: "NOT_CERTIFIED",
      quality_findings: stored.payload.quality_findings, publication, writes };
  } catch (error) {
    return { ...stopped(error.code || error.message || "derived_summary_failed"),
      ...(publication ? { publication: { ...publication, projection_registered: false },
        episode: publication.published === true }
        : error.publication ? { publication: error.publication } : {}) };
  }
}
module.exports = { archiveDirectory, readDerivedSummary, generateDerivedCheckpoint };
