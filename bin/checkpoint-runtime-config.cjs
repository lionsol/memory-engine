#!/usr/bin/env node
"use strict";
// Read-only check for the cron wrapper: no flush, model request, DB or publication.
const { resolve } = require("node:path");
const { spawnSync } = require("node:child_process");
const { getRuntime } = require("../lib/checkpoint/runtime");
const { resolveCodexSummaryConfig } = require("../lib/checkpoint/codex-summary.cjs");
const { resolveSummaryBudget } = require("../lib/checkpoint/summary-budget.cjs");
function inspect() {
  const runtime = getRuntime(), transport = process.env.MEMORY_ENGINE_CHECKPOINT_DERIVED_TRANSPORT ?? "http";
  if (!["derived", "legacy"].includes(runtime.checkpointSummaryMode)) throw Error("derived_mode_invalid");
  if (!["http", "codex-cli"].includes(transport)) throw Error("derived_transport_invalid");
  for (const key of ["MEMORY_ENGINE_CHECKPOINT_SUMMARY_INPUT_CHARS",
    "MEMORY_ENGINE_CHECKPOINT_SUMMARY_OUTPUT_CHARS", "MEMORY_ENGINE_CHECKPOINT_SUMMARY_TARGET_CHARS"]) {
    if (process.env[key] !== undefined) {
      const value = Number(process.env[key]);
      if (!Number.isSafeInteger(value) || value <= 0) throw Error("derived_budget_invalid");
    }
  }
  const budget = resolveSummaryBudget(process.env);
  let cli;
  if (runtime.checkpointSummaryMode === "derived" && transport === "codex-cli") {
    const cfg = resolveCodexSummaryConfig();
    const version = spawnSync(cfg.binary, ["--version"], { encoding: "utf8", timeout: 5000 });
    if (version.error || version.status !== 0) throw Error("derived_cli_unavailable");
    cli = { binary: cfg.binary, model: cfg.model, effort: cfg.effort,
      timeout_ms: cfg.timeoutMs, version: version.stdout.trim() };
  }
  return { status: "CONFIG_OK", entrypoint: resolve(__dirname, "session-checkpoint.js"),
    node: process.execPath, node_version: process.version, time_zone: runtime.timeZone,
    memory_dir: runtime.memoryDir, summary_mode: runtime.checkpointSummaryMode, transport,
    input_chars_per_batch: budget.inputCharsPerBatch, output_chars_per_batch: budget.summaryMaxChars,
    summary_target_chars: budget.summaryTargetChars, units_per_batch: budget.unitsPerBatch,
    max_split_depth: budget.maxSplitDepth, max_provider_calls: budget.maxProviderCalls,
    max_elapsed_ms: budget.maxElapsedMs, cli,
    proxy_env_keys: Object.keys(process.env).filter(key => /^(https?|all|no)_proxy$/i.test(key)),
    model_requests: 0, database_operations: 0, episode_writes: 0 };
}
if (require.main === module) {
  try { console.log(JSON.stringify(inspect(), null, 2)); }
  catch (error) { console.error(JSON.stringify({ status: "CONFIG_FAILED", error: error.code || error.message })); process.exitCode = 1; }
}
module.exports = { inspect };
