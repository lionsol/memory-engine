import { applyKgBridge } from "../../lifecycle/operations.js";

export function bridgeKnowledgeGraph({ withEngineDb, existsSync, readFileSync, kgPath }) {
  if (!existsSync(kgPath)) return { found: false };
  const graph = JSON.parse(readFileSync(kgPath, "utf-8"));
  const result = withEngineDb(db => applyKgBridge(db, {
    nodes: graph.nodes || graph.concepts || [],
    edges: graph.edges || graph.relationships || [],
    limit: 10,
  }));
  return { found: true, result };
}
