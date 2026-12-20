import { createHash } from "node:crypto";
import markers from "../../checkpoint/episode-items.cjs";
import {
  assertValidProjectionArtifact,
  explainProjectionArtifactValidation,
  projectCanonicalMemoryToDisclosureCardArtifact,
  PROJECTION_KINDS,
} from "../../canonical/projection-artifact.js";
import {
  deriveDisclosureAttestationBinding,
  ITEM_ADAPTER,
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

export function checkpointItems(memory) {
  return markers.episodeItems(memory.source.path, memory.source.text);
}

function clip(text, limit) {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "").trimEnd() + "…";
}

function itemPayload(memory, key, payload) {
  const entry = checkpointItems(memory)?.find(item => item.key === key);
  if (!entry) throw projectionError("checkpoint_item_unavailable");
  // card_id is hashed with the entire payload. Index alone is not unique.
  const digest = createHash("sha256").update(JSON.stringify([memory.memory_id, key])).digest("hex");
  const card_id = "item_" + digest;
  if (payload.risk_flags.length) return {
    ...payload, card_id, title: "Withheld checkpoint", summary: "Checkpoint content withheld.",
  };
  const body = entry.body.replace(/\s+/gu, " ").trim();
  const heading = /^(.{1,80}?)(?:：|:\s+)(.+)$/u.exec(body);
  const title = (heading?.[1] || body.split(/[。！？!?]/u)[0] || body).trim();
  return { ...payload, card_id, title: clip(title, 80), summary: clip((heading?.[2] || body).trim(), 220) };
}

/**
 * Builds the stable, Canonical-only projection used by Owner preview/assert.
 * No runtime candidate, retrieval evidence, or caller-supplied card fields are
 * accepted by this entry point.
 */
export function projectCanonicalMemoryToOwnerDisclosureCardArtifact(canonicalMemory, itemKey = null) {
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
  if (itemKey !== null) {
    artifact.payload = itemPayload(canonicalMemory, itemKey, artifact.payload);
    artifact.provenance.adapter = ITEM_ADAPTER;
  }
  const validation = explainProjectionArtifactValidation(artifact, canonicalMemory);
  if (!validation.valid) throw projectionError(validation.reason);
  if (artifact.surface !== OWNER_DISCLOSURE_PROJECTION_SURFACE) {
    throw projectionError("owner_projection_surface_mismatch");
  }
  if (artifact.projection_kind !== PROJECTION_KINDS.DISCLOSURE_CARD) {
    throw projectionError("owner_projection_kind_mismatch");
  }
  if (artifact.provenance?.adapter !== (itemKey === null ? OWNER_DISCLOSURE_PROJECTION_ADAPTER_VERSION : ITEM_ADAPTER)) {
    throw projectionError("owner_projection_adapter_mismatch");
  }
  return assertValidProjectionArtifact(artifact, canonicalMemory);
}

export function buildOwnerDisclosurePreview(canonicalMemory, itemKey = null) {
  const artifact = projectCanonicalMemoryToOwnerDisclosureCardArtifact(canonicalMemory, itemKey);
  const binding = deriveDisclosureAttestationBinding(canonicalMemory, artifact);
  if (!binding.valid) throw projectionError(binding.reason);
  return {
    artifact,
    binding: binding.binding,
    projection_hash: binding.binding.projection_hash,
  };
}
