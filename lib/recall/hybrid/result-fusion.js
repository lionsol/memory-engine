import { adaptiveFusion, rerankDecision } from "./adaptive-fusion.js";
import { fuseChannels } from "./fusion.js";

const MAX_CHANNEL_PROVENANCE_IDS = 32;
const MAX_FUSION_PROVENANCE_IDS = 8;
const BOUNDED_MEMORY_ID_LENGTH = 16;

function toBoundedMemoryId(candidate) {
  const id = candidate && typeof candidate === "object" ? candidate.id : candidate;
  if (typeof id !== "string" && typeof id !== "number") return null;
  const boundedId = String(id).slice(0, BOUNDED_MEMORY_ID_LENGTH);
  return boundedId || null;
}

function buildChannelCandidateProvenance(channels, names) {
  return Object.fromEntries(names.map(name => {
    const candidates = Array.isArray(channels[name]) ? channels[name] : [];
    const ids = candidates
      .slice(0, MAX_CHANNEL_PROVENANCE_IDS)
      .map(toBoundedMemoryId)
      .filter(Boolean);
    return [name, {
      count: candidates.length,
      captured_count: ids.length,
      truncated: candidates.length > ids.length,
      ids,
    }];
  }));
}

function buildFusionCandidateProvenance(preRerank, postRerank) {
  return {
    pre_rerank_ids: preRerank
      .slice(0, MAX_FUSION_PROVENANCE_IDS)
      .map(toBoundedMemoryId)
      .filter(Boolean),
    post_rerank_ids: postRerank
      .slice(0, MAX_FUSION_PROVENANCE_IDS)
      .map(toBoundedMemoryId)
      .filter(Boolean),
  };
}

export function fuseHybridCandidates({ channels, rrfK, nowSec, rankingConfig, debug, recordFinalTimings }, strategy) {
  const { names, fused: original } = fuseChannels(channels, { rrfK, nowSec, rankingConfig });
  const enabled = ["fast", "balanced", "accurate"].includes(strategy);
  const adaptive = enabled && debug.vector_backend === "lancedb" ? adaptiveFusion(channels, original) : null;
  const fused = adaptive?.candidates ?? original;
  const channelCandidateProvenance = buildChannelCandidateProvenance(channels, names);
  if (names.length === 0) {
    recordFinalTimings();
    const emptyResponse = {
      pool: 0,
      results: [],
      channels: [],
      channel_sizes: {},
      debug: {
        ...debug,
        channel_sizes: {},
        channel_candidate_provenance: {},
        fusion_candidate_provenance: {
          pre_rerank_ids: [],
          post_rerank_ids: [],
        },
        source_breakdown: {},
        category_breakdown: {},
        pre_rerank_top: [],
        post_rerank_top: [],
      },
      note: "no channels returned results",
    };
    return { emptyResponse };
  }

  const preRerank = [...fused]
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, 8)
    .map(item => ({
      id: item.id.slice(0, 16),
      score: item.rrfScore,
      category: item.category,
      confidence_mode: item.confidence_mode,
      source_type: item.source_type,
      external_badge: item.external_badge,
      decay_eligible: item.decay_eligible,
      archive_eligible: item.archive_eligible,
      sources: item.sources,
      path: item.path,
      preview: String(item.text || "").slice(0, 100),
    }));

  const postRerank = [...fused]
    .sort((a, b) => b.finalScore - a.finalScore)
    .slice(0, 8)
    .map(item => ({
      id: item.id.slice(0, 16),
      score: item.finalScore,
      semantic_score: item.semanticScore,
      rrf_score: item.rrfScore,
      recency_boost: item.recencyBoost,
      category_boost: item.categoryBoost,
      confidence_boost: item.confidenceBoost,
      external_boost: item.externalBoost,
      category: item.category,
      confidence_mode: item.confidence_mode,
      source_type: item.source_type,
      external_badge: item.external_badge,
      decay_eligible: item.decay_eligible,
      archive_eligible: item.archive_eligible,
      sources: item.sources,
      path: item.path,
      preview: String(item.text || "").slice(0, 100),
    }));

  const sourceBreakdown = {};
  const categoryBreakdown = {};
  for (const item of fused) {
    for (const src of item.sources) {
      sourceBreakdown[src] = (sourceBreakdown[src] || 0) + 1;
    }
    const cat = item.category || "unknown";
    categoryBreakdown[cat] = (categoryBreakdown[cat] || 0) + 1;
  }

  const fusedSorted = [...fused].sort((a, b) => b.finalScore - a.finalScore);
  const decision = enabled ? rerankDecision(strategy, fusedSorted, Boolean(adaptive)) : undefined;
  const debugInfo = {
    ...debug,
    ...(enabled ? { explicit_ranking: {
      strategy,
      vector_weight: adaptive?.vectorWeight ?? null,
      decision,
    } } : {}),
    channel_sizes: Object.fromEntries(names.map(name => [name, channels[name].length])),
    channel_candidate_provenance: channelCandidateProvenance,
    fusion_candidate_provenance: buildFusionCandidateProvenance(preRerank, postRerank),
    source_breakdown: sourceBreakdown,
    category_breakdown: categoryBreakdown,
    pre_rerank_top: preRerank,
    post_rerank_top: postRerank,
  };

  return { names, fusedSorted, debugInfo, decision };
}
