"use strict";
// Shared budget for the derived checkpoint summary path. Values are hard
// ceilings: deployment env may request less, but not more, without a code
// change. No tokenizer dependency is introduced; units and characters remain
// the load estimate until provider-usage evidence is available.
const MERGE_STRUCTURE_OVERHEAD_CHARS = 2000;
const HARD_LIMITS = Object.freeze({
  inputCharsPerBatch: 60000,
  unitsPerBatch: 256,
  summaryTargetChars: 8000,
  summaryMaxChars: 20000,
  maxSplitDepth: 2,
  maxProviderCalls: 12,
  maxElapsedMs: 300000,
});

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

// A merged summary is bounded by the per-leaf hard ceiling of every completed
// leaf plus a fixed allowance for join separators. This replaces the previous
// unbounded merge validation without imposing a daily global content cap.
function mergedSummaryBudgetChars(completedLeafCount) {
  if (!Number.isSafeInteger(completedLeafCount) || completedLeafCount < 0) {
    throw new TypeError("completedLeafCount");
  }
  return completedLeafCount * HARD_LIMITS.summaryMaxChars + MERGE_STRUCTURE_OVERHEAD_CHARS;
}

function resolveSummaryBudget(env = process.env, overrides = {}) {
  const requestedInput = positiveInteger(overrides.inputCharsPerBatch)
    ?? positiveInteger(env?.MEMORY_ENGINE_CHECKPOINT_SUMMARY_INPUT_CHARS)
    ?? HARD_LIMITS.inputCharsPerBatch;
  const requestedMaxChars = positiveInteger(overrides.summaryMaxChars)
    ?? positiveInteger(env?.MEMORY_ENGINE_CHECKPOINT_SUMMARY_OUTPUT_CHARS)
    ?? HARD_LIMITS.summaryMaxChars;
  const requestedTargetChars = positiveInteger(overrides.summaryTargetChars)
    ?? positiveInteger(env?.MEMORY_ENGINE_CHECKPOINT_SUMMARY_TARGET_CHARS)
    ?? HARD_LIMITS.summaryTargetChars;
  const summaryMaxChars = Math.min(requestedMaxChars, HARD_LIMITS.summaryMaxChars);
  return {
    inputCharsPerBatch: Math.min(requestedInput, HARD_LIMITS.inputCharsPerBatch),
    unitsPerBatch: Math.min(
      positiveInteger(overrides.unitsPerBatch) ?? HARD_LIMITS.unitsPerBatch,
      HARD_LIMITS.unitsPerBatch,
    ),
    summaryMaxChars,
    summaryTargetChars: Math.min(requestedTargetChars, summaryMaxChars),
    maxSplitDepth: Math.min(
      positiveInteger(overrides.maxSplitDepth) ?? HARD_LIMITS.maxSplitDepth,
      HARD_LIMITS.maxSplitDepth,
    ),
    maxProviderCalls: Math.min(
      positiveInteger(overrides.maxProviderCalls) ?? HARD_LIMITS.maxProviderCalls,
      HARD_LIMITS.maxProviderCalls,
    ),
    maxElapsedMs: Math.min(
      positiveInteger(overrides.maxElapsedMs) ?? HARD_LIMITS.maxElapsedMs,
      HARD_LIMITS.maxElapsedMs,
    ),
  };
}

module.exports = { HARD_LIMITS, MERGE_STRUCTURE_OVERHEAD_CHARS, mergedSummaryBudgetChars, resolveSummaryBudget };
