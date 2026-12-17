import { createHybridWarnings } from "../../recall/hybrid/debug.js";
import { runHybridSearchPipeline } from "../../recall/hybrid/pipeline.js";
import {
  executeOfflineHybridRerankProfile,
  validateOfflineHybridRerankProfile,
} from "./offline-rerank-profile.js";

const warnings = createHybridWarnings();

export async function runOfflineHybridSearch(text, options, runtime, profile) {
  return runHybridSearchPipeline(text, options, runtime, (queryText, topK) => {
    const validated = validateOfflineHybridRerankProfile(profile, topK);
    if (typeof queryText !== "string" || queryText.trim().length === 0) {
      throw new TypeError("offline_hybrid_rerank_query_must_be_nonempty_string");
    }

    return async ({ query, fusedSorted, withCoreDb, withEngineDb, debugInfo }) => {
      const offline = await executeOfflineHybridRerankProfile({
        query, fusedSorted, topK, profile: validated, withCoreDb, withEngineDb,
      });
      debugInfo.offline_rerank = {
        ...offline.debug,
        projection_metadata: offline.projectionMetadata || [],
        projection_total_code_points: offline.totalCodePoints || 0,
      };
      debugInfo.canonical_result_projection = offline.canonicalProjection;
      return { results: offline.results };
    };
  }, warnings);
}
