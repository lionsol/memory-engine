export function recordAddCreation(recordMemoryEvent, binding, stableIdentityByCoreId, vectorState, propagation) {
  const { newCoreRows, entrySource, deduped, beforeIds, cat, conf, tau } = binding;
  const { derivedState, needsReconcile } = propagation;
  let creationEventPending = false;
  for (const row of newCoreRows) {
    if (!entrySource && (deduped || beforeIds.has(row.id))) continue;
    const state = vectorState.get(String(row.id)) || {
      lance_state: "pending",
      lance_written: 0,
      vector_error: "vector_propagation_failed",
    };
    const memoryId = stableIdentityByCoreId.get(String(row.id))?.entity_id || row.id;
    const event = {
      event_type: "memory_created",
      memory_id: memoryId,
      source: "memory_engine.add",
      metadata_json: {
        category: cat,
        confidence: conf,
        tau,
        engine_ready: true,
        lance_state: state.lance_state,
        lance_written: state.lance_written,
        derived_state: derivedState,
        needs_reconcile: needsReconcile,
        vector_error: state.vector_error,
      },
    };
    try {
      const recorded = recordMemoryEvent(event, { legacyMemoryId: row.id });
      if (recorded === false) creationEventPending = true;
    } catch {
      creationEventPending = true;
    }
  }
  return creationEventPending;
}
