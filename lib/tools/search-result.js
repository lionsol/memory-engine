import derivedLocator from "../checkpoint/derived-summary-locator.cjs";

const MEMORY_ENGINE_SEARCH_RESULT_FIELDS = Object.freeze([
  "id",
  "memory_id",
  "canonical_id",
  "text",
  "path",
  "category",
  "kind",
  "category_authority",
  "confidence_mode",
  "source_type",
  "external_badge",
  "semantic_score",
  "rrf_score",
  "final_score",
  "sources",
  "similarity",
  "confidence",
  "created_at",
]);

function projectMemoryEngineSearchSources(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  return value
    .filter(source => typeof source === "string")
    .slice(0, 16);
}

function projectMemoryEngineSearchResult(result = {}, { exactPrimaryId = false } = {}) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return {};
  const projected = {};
  for (const field of MEMORY_ENGINE_SEARCH_RESULT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(result, field)) continue;
    if (field === "id") {
      if (exactPrimaryId) {
        if (typeof result.memory_id === "string" && result.memory_id.trim().length > 0) {
          projected.id = result.memory_id;
        }
      } else {
        projected.id = result.id;
      }
      continue;
    }
    if (field === "text") {
      projected.text = String(result.text || "").slice(0, 240);
      continue;
    }
    if (field === "sources") {
      const sources = projectMemoryEngineSearchSources(result.sources);
      if (sources !== undefined) projected.sources = sources;
      continue;
    }
    projected[field] = result[field];
  }
  // Reconstruct from source text before snippet truncation; never trust a
  // retrieval result's claimed derived_memory object.
  const derived = derivedLocator.inspectDerivedSnippet(result);
  if (derived) projected.derived_memory = derived;
  return projected;
}

export function projectMemoryEngineSearchToolResult(result = {}, options = {}) {
  const projected = {
    results: Array.isArray(result?.results)
      ? result.results.map(item => projectMemoryEngineSearchResult(item, options))
      : [],
  };
  if (typeof result?.error === "string") projected.error = result.error;
  if (typeof result?.code === "string") projected.code = result.code;
  return projected;
}
