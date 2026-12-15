export function createAddPropagationCounters(chunksAdded = 0) {
  const pending = Math.max(0, Number(chunksAdded) || 0);
  return {
    engine_existing: 0,
    engine_written: 0,
    engine_ready: 0,
    engine_pending: pending,
    lance_existing: 0,
    lance_written: 0,
    lance_ready: 0,
    lance_pending: pending,
    vector_errors: [],
    vector_error: null,
  };
}

export function failedAddResult(cat, error, cause) {
  return {
    success: false,
    error,
    category: cat,
    canonical_written: false,
    derived_state: "failed",
    needs_reconcile: false,
    ...createAddPropagationCounters(0),
    derived_error: String(cause?.message || cause),
  };
}

export function pendingAddResult({ dedupeResult, cat, conf, tau, sync }, reconcileReason, details = {}) {
  return {
    success: true,
    ...dedupeResult,
    canonical_written: true,
    chunks_added: 0,
    category: cat,
    confidence: conf,
    tau,
    derived_state: "pending",
    needs_reconcile: true,
    reconcile_reason: reconcileReason,
    ...createAddPropagationCounters(0),
    ...details,
    sync,
  };
}

export function addEngineFailureResult(binding, metadata) {
  const { dedupeResult, chunksAdded, cat, conf, tau, sync } = binding;
  return {
    success: true,
    ...dedupeResult,
    canonical_written: true,
    chunks_added: chunksAdded,
    category: cat,
    confidence: conf,
    tau,
    derived_state: "partial",
    needs_reconcile: true,
    reconcile_reason: "engine_write_failed",
    derived_error: metadata.error,
    stable_identity_state: metadata.stableIdentityState,
    ...metadata.engineCounters,
    sync,
  };
}

export function summarizeAddPropagation({ newCoreRows, ambiguous }, { succeeded, engineCounters }, vector) {
  const { vectorState, fingerprintVerification, lanceAvailable } = vector;
  const lanceExisting = [...vectorState.values()]
    .filter(state => state.lance_state === "existing").length;
  const lanceExistingUnverified = [...vectorState.values()]
    .filter(state => state.lance_state === "existing_unverified").length;
  const lanceWritten = [...vectorState.values()]
    .filter(state => state.lance_state === "written").length;
  const lanceReady = lanceExisting + lanceExistingUnverified + lanceWritten;
  const lancePending = newCoreRows.length - lanceReady;
  const allReady = succeeded
    && engineCounters.engine_ready === newCoreRows.length
    && lanceReady === newCoreRows.length;
  const fullyReady = allReady && lanceExistingUnverified === 0 && !ambiguous;
  const derivedState = fullyReady ? "committed" : "partial";
  const needsReconcile = !fullyReady;
  let reconcileReason = null;
  if (ambiguous) reconcileReason = "entry_identity_ambiguous";
  else if (engineCounters.engine_ready < newCoreRows.length) reconcileReason = "engine_write_failed";
  else if (!fullyReady && fingerprintVerification === "conflict") reconcileReason = "embedding_fingerprint_conflict";
  else if (!fullyReady && ((lanceAvailable && fingerprintVerification === "unverified") || lanceExistingUnverified > 0)) {
    reconcileReason = "embedding_metadata_unverified";
  } else if (!fullyReady) reconcileReason = "vector_pending";

  return {
    lanceExisting, lanceExistingUnverified, lanceWritten, lanceReady, lancePending,
    derivedState, needsReconcile, reconcileReason,
  };
}

export function completedAddResult(binding, metadata, vector, propagation, creationEventPending) {
  const { dedupeResult, chunksAdded, cat, conf, tau, sync } = binding;
  const { engineCounters, stableIdentityState } = metadata;
  const { vectorErrors, fingerprintVerification, fingerprintVerificationReason } = vector;
  const {
    lanceExisting, lanceExistingUnverified, lanceWritten, lanceReady, lancePending, derivedState, needsReconcile, reconcileReason,
  } = propagation;
  return {
    success: true,
    ...dedupeResult,
    canonical_written: true,
    chunks_added: chunksAdded,
    category: cat,
    confidence: conf,
    tau,
    engine_existing: engineCounters.engine_existing,
    engine_written: engineCounters.engine_written,
    engine_ready: engineCounters.engine_ready,
    engine_pending: engineCounters.engine_pending,
    lance_existing: lanceExisting,
    lance_existing_unverified: lanceExistingUnverified,
    lance_written: lanceWritten,
    lance_ready: lanceReady,
    lance_pending: lancePending,
    derived_state: creationEventPending ? "partial" : derivedState,
    needs_reconcile: needsReconcile || creationEventPending,
    reconcile_reason: reconcileReason ?? (creationEventPending ? "creation_event_pending" : null),
    ...(creationEventPending ? { creation_event_pending: true } : {}),
    stable_identity_state: stableIdentityState,
    fingerprint_verification: fingerprintVerification,
    fingerprint_verification_reason: fingerprintVerificationReason,
    vector_errors: vectorErrors,
    vector_error: vectorErrors[0]?.reason || null,
    sync,
  };
}
