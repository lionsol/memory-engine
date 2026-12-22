import test from "node:test";
import assert from "node:assert/strict";
import { createCardMatcher } from "../lib/recall/card-match.js";
import { resolveEffectiveHybridRuntimeConfig } from "../lib/config/effective-hybrid-runtime-config.js";

const path = "memory/episodes/2026-12-18.md";
const mark = i => "- [checkpoint-derived:v1 archive=" + "a".repeat(64) + " item=" + i + "] ";
const row = text => ({ text: text.slice(0, 240), path, category: "episodic", final_score: 1 });
function run(text, query, changes = {}) {
  return createCardMatcher(query).match({ ...row(text), ...changes }, {
    source: { path, text }, content_ref: { content_hash: "fixture" },
  });
}

for (const at of [239, 240, 599, 600, 901]) {
  test("body evidence remains local at " + at, () => {
    const text = " ".repeat(at) + "cobaltneedle";
    const match = run(text, "cobaltneedle");
    assert.equal(match.gate.inject, true);
    assert.equal(match.checkVisible, true);
    assert.equal(createCardMatcher("cobaltneedle").visible(row(text), {
      title: "old", summary: "irrelevant",
    }), false);
  });
}

test("checkpoint headers, neighboring items and path cannot supply item evidence", () => {
  const text = mark(1) + "neutral\n" + mark(2) + "longneedle";
  assert.equal(run(text, "checkpoint-derived").gate.inject, false);
  assert.equal(run(text, "longneedle").key, "a".repeat(64) + ":2");
  assert.equal(run(text, "unrelated").gate.inject, false);
  assert.equal(run(text, "longneedle", { conflict_flag: 1 }).gate.inject, false);
  assert.equal(run(text, "longneedle", { is_archived: 1 }).gate.inject, false);
  assert.equal(run(text, "longneedle", { final_score: NaN }).gate.inject, false);
});

test("deep session_id cannot relax the threshold or leak as gate metadata", () => {
  const text = "neutral ".repeat(110) + "session_id cobaltneedle";
  const match = run(text, "cobaltneedle", { path: "notes.md", category: "project" });
  assert.equal(match.gate.min_coverage, 0.5);
  assert.doesNotMatch(JSON.stringify(match), /session_id/);
});

test("deep matching respects cancellation", () => {
  const matcher = createCardMatcher("needle", null, {throwIfCancelled() { throw Error("cancelled"); }});
  assert.throws(() => matcher.match(row(""), {
    source: {path, text: mark(1) + "needle"}, content_ref: {content_hash:"x"},
  }), /cancelled/);
});

test("candidate depth has bounded, optional configuration", () => {
  const config = candidateTopK => resolveEffectiveHybridRuntimeConfig({
    pluginConfig: {autoRecall: {topK: 3, candidateTopK}},
  });
  assert.equal(config(8).autoRecall.candidateTopK, 8);
  assert.equal(config(undefined).autoRecall.candidateTopK, undefined);
  for (const bad of [2, 33, 3.1, "8", null]) {
    assert.equal(config(bad).valid, false);
    assert.equal(config(bad).autoRecall.candidateTopK, undefined);
  }
});
