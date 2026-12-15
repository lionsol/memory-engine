import { batchReinforce as defaultBatchReinforce } from "../memory-confidence.js";

export function citeMemory({ withEngineDb, batchReinforce = defaultBatchReinforce, recordMemoryEvent }, fullIds, nowSec) {
  return withEngineDb(db => {
    const reinforcedIds = [];
    const count = batchReinforce(db, fullIds, nowSec, {
      onReinforced: id => reinforcedIds.push(id),
    });
    const eventIds = reinforcedIds.length > 0
      ? [...new Set(reinforcedIds)]
      : count === fullIds.length
        ? fullIds
        : [];
    for (const id of eventIds) {
      recordMemoryEvent({ event_type: "memory_cited", memory_id: id, cited_count: 1, source: "memory_engine.cite" });
      recordMemoryEvent({ event_type: "memory_reinforced", memory_id: id, source: "memory_engine.cite" });
    }
    return {
      reinforced: count,
      ids: eventIds,
    };
  });
}
