import { fillCanonicalHybridResults } from "./hybrid/canonical-backfill.js";
import { createHybridWarnings } from "./hybrid/debug.js";
import { executeExplicitSearchRerankProfile } from "./hybrid/explicit-search-rerank-profile.js";
import { runHybridSearchPipeline } from "./hybrid/pipeline.js";

export { inferCategoryFromPath } from "./hybrid/normalize-candidate.js";
export { validateSearchNowSec, resolveSearchNowSec } from "./hybrid/pipeline.js";

const warnings = createHybridWarnings();

function selectCanonicalResults({ onCanonical, fusedSorted, topK, withCoreDb, withEngineDb, requestBudget, debugInfo }) {
  const projection = fillCanonicalHybridResults(fusedSorted, topK, { withCoreDb, withEngineDb, onCanonical }, requestBudget);
  debugInfo.canonical_result_projection = projection.summary;
  return { results: projection.results };
}

async function selectExplicitRerankResults({ decision, query, fusedSorted, topK, withCoreDb, withEngineDb, debugInfo }, profile) {
  // Keep retrieval previews out of explicit rerank diagnostics.
  debugInfo.pre_rerank_top = debugInfo.pre_rerank_top.map(({ preview: _preview, ...item }) => item);
  debugInfo.post_rerank_top = debugInfo.post_rerank_top.map(({ preview: _preview, ...item }) => item);
  // Preserve canonical exclusions and bounded diagnostics even on a local bypass.
  if (decision && decision !== "rerank") profile = { ...profile, mode: "control" };
  const explicit = await executeExplicitSearchRerankProfile({ query, fusedSorted, topK, profile, withCoreDb, withEngineDb });
  debugInfo.explicit_search_rerank = explicit.debug;
  if (explicit.canonicalProjection) debugInfo.canonical_result_projection = explicit.canonicalProjection;
  const selection = { results: explicit.results };
  if (!explicit.ok) {
    selection.error = explicit.error;
    selection.code = explicit.code;
  }
  return selection;
}

export async function hybridSearch(text, options, runtime = {}) {
  const profile = runtime?.explicitSearchRerankProfile;
  const selectResults = profile
    ? input => selectExplicitRerankResults(input, profile)
    : input => selectCanonicalResults({ ...input, onCanonical: runtime?.onCanonical });
  return runHybridSearchPipeline(text, options, runtime, () => selectResults, warnings);
}
