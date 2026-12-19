import {
  assertValidProjectionArtifact,
  explainProjectionArtifactValidation,
  projectCanonicalMemoryToDisclosureCardArtifact,
  PROJECTION_KINDS,
} from "../../canonical/projection-artifact.js";
import {
  deriveDisclosureAttestationBinding,
  DISCLOSURE_ATTESTATION_PROJECTION_ADAPTER_VERSION,
} from "./owner-attestation.js";

export const OWNER_DISCLOSURE_PROJECTION_SURFACE = "DISCLOSURE_CARD";
export const OWNER_DISCLOSURE_PROJECTION_ADAPTER_VERSION = DISCLOSURE_ATTESTATION_PROJECTION_ADAPTER_VERSION;
export const OWNER_DISCLOSURE_PRESENTATION_INPUT_VERSION = "canonical_source_text_v1";

function projectionError(reason) {
  const error = new TypeError(`invalid owner disclosure projection: ${reason}`);
  error.reason = reason;
  return error;
}

function ownerPresentationInput(canonicalMemory) {
  const sourceText = canonicalMemory?.source?.text;
  if (typeof sourceText !== "string" || sourceText.length === 0) {
    throw projectionError("invalid_canonical_source_text");
  }
  return { text: sourceText };
}

export function currentOwnerRiskFlags(canonicalMemory) {
  const artifact = projectCanonicalMemoryToDisclosureCardArtifact(
    canonicalMemory, ownerPresentationInput(canonicalMemory),
  );
  if (!Array.isArray(artifact?.payload?.risk_flags)) throw projectionError("missing_risk_flags");
  return artifact.payload.risk_flags;
}

function ownerSalienceReason(payload) {
  const category = typeof payload.category === "string" && payload.category.length > 0
    ? payload.category
    : "unknown";
  const reason = `Canonical source preview for ${category}.`;
  return reason.length <= 180 ? reason : `${reason.slice(0, 179).trimEnd()}…`;
}

/**
 * Builds the stable, Canonical-only projection used by Owner preview/assert.
 * No runtime candidate, retrieval evidence, or caller-supplied card fields are
 * accepted by this entry point.
 */
export function projectCanonicalMemoryToOwnerDisclosureCardArtifact(canonicalMemory) {
  const legacyArtifact = projectCanonicalMemoryToDisclosureCardArtifact(
    canonicalMemory,
    ownerPresentationInput(canonicalMemory),
  );
  const artifact = {
    ...legacyArtifact,
    payload: {
      ...legacyArtifact.payload,
      confidence_score: null,
      // Keep source-derived warnings. Lifecycle flags are evaluated independently.
      risk_flags: legacyArtifact.payload.risk_flags.filter(flag =>
        !["low_confidence", "conflict_flag", "archived", "quarantined", "stale_index_candidate"].includes(flag)),
      salience_reason: ownerSalienceReason(legacyArtifact.payload),
    },
    provenance: {
      canonical_schema_version: legacyArtifact.provenance?.canonical_schema_version,
      adapter: OWNER_DISCLOSURE_PROJECTION_ADAPTER_VERSION,
      presentation_input: OWNER_DISCLOSURE_PRESENTATION_INPUT_VERSION,
    },
  };
  const validation = explainProjectionArtifactValidation(artifact, canonicalMemory);
  if (!validation.valid) throw projectionError(validation.reason);
  if (artifact.surface !== OWNER_DISCLOSURE_PROJECTION_SURFACE) {
    throw projectionError("owner_projection_surface_mismatch");
  }
  if (artifact.projection_kind !== PROJECTION_KINDS.DISCLOSURE_CARD) {
    throw projectionError("owner_projection_kind_mismatch");
  }
  if (artifact.provenance?.adapter !== OWNER_DISCLOSURE_PROJECTION_ADAPTER_VERSION) {
    throw projectionError("owner_projection_adapter_mismatch");
  }
  return assertValidProjectionArtifact(artifact, canonicalMemory);
}

export function buildOwnerDisclosurePreview(canonicalMemory) {
  const artifact = projectCanonicalMemoryToOwnerDisclosureCardArtifact(canonicalMemory);
  const binding = deriveDisclosureAttestationBinding(canonicalMemory, artifact);
  if (!binding.valid) throw projectionError(binding.reason);
  return {
    artifact,
    binding: binding.binding,
    projection_hash: binding.binding.projection_hash,
  };
}
