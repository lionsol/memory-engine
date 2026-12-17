import test from "node:test";
import assert from "node:assert/strict";
import { resolveEffectiveHybridRuntimeConfig } from "../lib/config/effective-hybrid-runtime-config.js";
import { createSearchRunner } from "../lib/application/search-memory.js";
import { buildHybridSearchRuntime } from "../lib/recall/hybrid/runtime-context.js";
import { createExplicitSearchRerankProviderPolicy } from "../lib/recall/hybrid/explicit-search-rerank-provider-policy.js";
import { rerankDecision } from "../lib/recall/hybrid/adaptive-fusion.js";
import { fuseHybridCandidates } from "../lib/recall/hybrid/result-fusion.js";

function candidates(top) {
  return {
    vector: [{ id: "a", semantic_score: top }, { id: "b", semantic_score: -1 }],
    fts: [{ id: "b", semantic_score: 15 }, { id: "a", semantic_score: 5 }],
  };
}

function fuse(channels, strategy = "balanced", backend = "lancedb") {
  return fuseHybridCandidates({
    channels, debug: { vector_backend: backend }, rrfK: 60, nowSec: 1800000000,
  }, strategy);
}

test("explicit dual-channel ranking preserves boosts, RRF and stable vector tie order", () => {
  const channels = candidates(0.1);
  channels.vector[0].confidence = 0.8;
  const before = structuredClone(channels);
  const result = fuse(channels);
  assert.deepEqual(channels, before);
  const first = result.fusedSorted[0];
  assert.equal(first.id, "a");
  assert.equal(first.semanticScore, 0.7);
  assert.equal(first.finalScore, Number((0.7 + first.rrfScore + 0.08).toFixed(4)));
  assert.equal(result.debugInfo.post_rerank_top[0].id, first.id);
  const weak = fuse(candidates(-0.01));
  assert.equal(weak.debugInfo.explicit_ranking.vector_weight, 0.5);
  assert.deepEqual(weak.fusedSorted.map(x => x.id), ["a", "b"]);
});

test("constant channels get half credit, missing membership gets zero", () => {
  const r = fuse({ vector: [{ id: "v", semantic_score: 0.8 }], fts: [{ id: "f", semantic_score: 9 }] });
  assert.deepEqual(r.fusedSorted.map(x => x.semanticScore), [0.35, 0.15]);
});

test("single, extra, fallback, duplicate and malformed channels retain legacy scores", () => {
  const c = candidates(0.3);
  for (const [channels, backend] of [
    [{ fts: c.fts }], [{ vector: c.vector }], [c, "memory-core-sqlite"],
    [{ ...c, kg: c.fts }], [{ ...c, recent: c.fts }],
    [{ ...c, vector: [...c.vector, c.vector[0]] }], [candidates(NaN)],
  ]) {
    const legacy = fuse(channels, "legacy", backend);
    const r = fuse(channels, "accurate", backend);
    assert.equal(legacy.debugInfo.explicit_ranking, undefined);
    assert.equal(r.debugInfo.explicit_ranking.decision, "unsupported_channels");
    assert.deepEqual(r.fusedSorted, legacy.fusedSorted);
  }
});

test("balanced uses the first to fourth gap strictly below 0.35", () => {
  const items = [1.1, 1, 0.9, 0.75].map(finalScore => ({ finalScore }));
  assert.equal(rerankDecision("balanced", items, true), "high_margin");
  assert.equal(rerankDecision("accurate", items, true), "rerank");
  items[3].finalScore += 0.0001;
  assert.equal(rerankDecision("balanced", items, true), "rerank");
  assert.equal(rerankDecision("fast", items, true), "fast");
  assert.equal(rerankDecision("balanced", items.slice(0, 3), true), "small_pool");
});

test("strategy only reads trusted settings and cannot enable a provider by itself", () => {
  const resolve = pluginConfig => resolveEffectiveHybridRuntimeConfig({ pluginConfig });
  const make = config => createExplicitSearchRerankProviderPolicy(config, { apiKey: "stub" });
  const provider = { explicitSearchRerankProvider: { enabled: true } };
  assert.equal(resolve({ explicitSearchStrategy: "nope" }).valid, false);
  assert.equal(make(resolve({ explicitSearchStrategy: "accurate" })), null);
  assert.equal(make(resolve({ ...provider, explicitSearchStrategy: "fast" })), null);
  assert.equal(make(resolve(provider)).candidateDepth, 20);
  const policy = make(resolve({ ...provider, explicitSearchStrategy: "balanced" }));
  assert.equal(policy.candidateDepth, 10);
  assert.equal(policy.adapterIdentity.model, "Qwen/Qwen3-Reranker-8B");
  assert.equal(createExplicitSearchRerankProviderPolicy(resolve(provider)), null);
});

test("only explicit Top-3 sees the trusted strategy, caller and shared runtime cannot enable it", async () => {
  for (const strategy of [undefined, "balanced", "fast"]) {
    const seen = [];
    const runtime = {
      explicitSearchStrategy: strategy,
      getLancedbTable: () => null,
      recordHybridSearchObservation: () => {},
      hybridSearch: async (_, options, r) => { seen.push(r.explicitSearchStrategy); return { results: [] }; },
    };
    assert.equal(buildHybridSearchRuntime(runtime).explicitSearchStrategy, undefined);
    const search = createSearchRunner(runtime);
    for (const top_k of [3, 2]) await search({ query: "example", top_k, explicitSearchStrategy: "accurate" });
    assert.deepEqual(seen, [strategy, undefined]);
  }
});
