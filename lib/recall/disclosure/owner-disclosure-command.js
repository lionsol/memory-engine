import { inspectOwnerCardSafety } from "./disclosure-capability.js";
import { getCanonicalMemoryById } from "../../canonical/read-adapter.js";
import {
  ITEM_POLICY,
  assertDisclosureAttestation,
  getDisclosureAttestationById,
  getDisclosureAttestationsByMemoryId,
  revokeDisclosureAttestation,
  validateDisclosureAttestationRecord,
} from "./owner-attestation.js";
import { buildOwnerDisclosurePreview, checkpointItems } from "./owner-attestable-projection.js";

const HASH = /^[0-9a-f]{64}$/u;
const ATTESTATION_ID = /^datt_[0-9a-f]{64}$/u;
const MAX_MEMORY_ID_LENGTH = 256;

function reply(value) {
  return { text: JSON.stringify(value) };
}

function failure(reason) {
  return reply({ ok: false, reason });
}

function validExactMemoryId(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_MEMORY_ID_LENGTH &&
    value.trim() === value &&
    !/\s/u.test(value) &&
    !/[?*]/u.test(value) &&
    value.toLowerCase() !== "all";
}

import { setDisclosureBlock, isBlocked } from "./owner-trust.js";

function parseArgs(args) {
  const tokens = String(args || "").trim().split(/\s+/u).filter(Boolean);
  const operation = tokens[0] || "";
  if (!["preview", "assert", "status", "revoke", "block", "unblock", "block-status"].includes(operation)) {
    return { ok: false, reason: "invalid_operation" };
  }

  const expectedCount = operation === "assert" ? 3 : 2;
  const locator = ["assert", "preview"].includes(operation) && tokens.length === expectedCount + 1
    ? tokens.pop() : undefined;
  if (locator !== undefined && !/^(?:[a-f0-9]{64}:)?(?:0|[1-9]\d{0,15})$/u.test(locator)) {
    return { ok: false, reason: "invalid_arguments" };
  }
  if (tokens.length !== expectedCount) return { ok: false, reason: "invalid_arguments" };
  if (operation === "revoke") {
    if (!ATTESTATION_ID.test(tokens[1])) return { ok: false, reason: "invalid_attestation_id" };
    return { ok: true, operation, attestation_id: tokens[1] };
  }
  if (!validExactMemoryId(tokens[1])) return { ok: false, reason: "invalid_memory_id" };
  if (operation === "assert" && !HASH.test(tokens[2])) {
    return { ok: false, reason: "invalid_projection_hash" };
  }
  return {
    ok: true,
    operation,
    memory_id: tokens[1],
    locator,
    ...(operation === "assert" ? { projection_hash: tokens[2] } : {}),
  };
}

function boundedBinding(preview) {
  return {
    memory_id: preview.binding.memory_id,
    canonical_id: preview.binding.canonical_id,
    source_content_hash: preview.binding.source_content_hash,
    surface: preview.binding.surface,
    projection_schema_version: preview.binding.projection_schema_version,
    projection_kind: preview.binding.projection_kind,
    projection_hash: preview.binding.projection_hash,
    projection_adapter_version: preview.binding.projection_adapter_version,
    authority_kind: preview.binding.authority_kind,
    audience_scope: preview.binding.audience_scope,
    attestation_schema_version: preview.binding.attestation_schema_version,
    policy_version: preview.binding.policy_version,
    attestation_id: preview.binding.attestation_id,
  };
}

function boundedPreview(preview) {
  return {
    ...boundedBinding(preview),
    payload: preview.artifact.payload,
  };
}

function boundedStatus(row) {
  return {
    attestation_id: row.attestation_id,
    memory_id: row.memory_id,
    canonical_id: row.canonical_id,
    source_content_hash: row.source_content_hash,
    surface: row.surface,
    projection_schema_version: row.projection_schema_version,
    projection_kind: row.projection_kind,
    projection_hash: row.projection_hash,
    projection_adapter_version: row.projection_adapter_version,
    authority_kind: row.authority_kind,
    audience_scope: row.audience_scope,
    attestation_schema_version: row.attestation_schema_version,
    policy_version: row.policy_version,
    state: row.state,
    asserted_at: row.asserted_at,
    revoked_at: row.revoked_at,
  };
}

export function createOwnerDisclosureCommandHandler({
  getCanonicalMemoryById: getCanonical = getCanonicalMemoryById,
  withCoreDb,
  withEngineDbReadonly,
  withEngineDbWritable,
  now = () => Date.now(),
} = {}) {
  function readCanonical(memoryId) {
    try {
      const result = getCanonical(memoryId, {
        withCoreDb,
        withEngineDb: withEngineDbReadonly,
      });
      if (!result?.ok || !result.memory) return { ok: false, reason: "canonical_not_available" };
      return result;
    } catch {
      return { ok: false, reason: "canonical_not_available" };
    }
  }

  function currentPreview(memoryId, locator) {
    const canonical = readCanonical(memoryId);
    if (!canonical.ok) return canonical;
    try {
      const items = checkpointItems(canonical.memory) || [];
      const matches = items.filter(item => item.key === locator || String(item.index) === locator);
      if (locator !== undefined && matches.length !== 1) {
        return { ok: false, reason: "checkpoint_item_unavailable_or_ambiguous" };
      }
      const key = matches[0]?.key ?? null;
      return {
        ok: true, canonical: canonical.memory, preview: buildOwnerDisclosurePreview(canonical.memory, key),
        key, items,
      };
    } catch {
      return { ok: false, reason: "projection_invalid" };
    }
  }

  function attestationStatus(binding) {
    try {
      return withEngineDbReadonly(db => {
        // Look up the exact binding even if it falls outside the history window.
        const exact = getDisclosureAttestationById(db, binding.attestation_id);
        if (exact) {
          if (!validateDisclosureAttestationRecord(exact, binding).valid) return "invalid";
          return exact.state === "active" ? "active_exact" : "revoked";
        }
        const { rows } = getDisclosureAttestationsByMemoryId(db, binding.memory_id);
        if (!rows.length) return "missing";
        if (rows.some(row => !validateDisclosureAttestationRecord(row).valid)) return "invalid";
        return rows.some(row => row.policy_version === binding.policy_version)
          ? "binding_changed" : "legacy_version";
      });
    } catch {
      return "unavailable";
    }
  }

  return async function handleOwnerDisclosureCommand(ctx = {}) {
    if (ctx.isAuthorizedSender !== true || ctx.senderIsOwner !== true) {
      return failure("owner_authorization_required");
    }

    const parsed = parseArgs(ctx.args);
    if (!parsed.ok) return failure(parsed.reason);

    if (["block","unblock","block-status"].includes(parsed.operation)) {
      const found = readCanonical(parsed.memory_id);
      // Original IDs can disappear on reindex. Only remove anchors owned by this exact ID.
      if (!found.ok && parsed.operation === "unblock") {
        try {
          const removed = withEngineDbWritable(db =>
            db.prepare("DELETE FROM disclosure_blocks WHERE memory_id=?").run(parsed.memory_id).changes);
          return removed ? reply({ ok: true, operation: "unblock", removed_anchors: removed }) : failure(found.reason);
        } catch { return failure("block_store_unavailable"); }
      }
      if (!found.ok) return failure(found.reason);
      try {
        const blocked = parsed.operation === "block-status"
          ? withEngineDbReadonly(db => isBlocked(db,found.memory,false))
          : withEngineDbWritable(db => setDisclosureBlock(db,found.memory,parsed.operation === "block"));
        return reply({ ok: true, operation: parsed.operation, do_not_disclose: blocked });
      } catch { return failure("block_store_unavailable"); }
    }

    if (parsed.operation === "preview") {
      const current = currentPreview(parsed.memory_id, parsed.locator);
      if (!current.ok) return failure(current.reason);
      const safety = inspectOwnerCardSafety(current.canonical, current.preview.artifact);
      const blocking = [];
      if (!safety.lifecycle_eligible) blocking.push("blocked_lifecycle");
      if (!safety.riskFlags) blocking.push("risk_evidence_unavailable");
      else if (!safety.risk_eligible) blocking.push("unsafe_risk");
      return reply({
        ok: true, operation: "preview", preview: boundedPreview(current.preview),
        ...(current.items.length ? {
          item_key: current.key,
          checkpoint_items: current.items.slice(0, 16).map(({ key, index }) => {
            const { binding } = buildOwnerDisclosurePreview(current.canonical, key);
            return { key, index, attestation_status: attestationStatus(binding) };
          }),
          items_truncated: current.items.length > 16,
        } : {}),
        eligibility: {
          lifecycle_eligible: safety.lifecycle_eligible,
          risk_eligible: safety.risk_eligible,
          attestation_status: attestationStatus(current.preview.binding),
          blocking_reasons: blocking,
          pending_runtime_checks: ["agent_scope", "retrieval_evidence", "runtime_owner_audience"],
        },
      });
    }

    if (parsed.operation === "assert") {
      const current = currentPreview(parsed.memory_id, parsed.locator);
      if (!current.ok) return failure(current.reason);
      if (current.preview.projection_hash !== parsed.projection_hash) {
        return failure("projection_hash_mismatch");
      }
      if (current.key !== null) {
        const safety = inspectOwnerCardSafety(current.canonical, current.preview.artifact);
        if (!safety.lifecycle_eligible || !safety.risk_eligible) return failure("checkpoint_item_blocked");
      }
      if (typeof withEngineDbWritable !== "function") return failure("attestation_store_unavailable");
      try {
        const result = withEngineDbWritable(db => assertDisclosureAttestation(
          db,
          current.preview.binding,
          { now: now() },
        ));
        if (!result?.ok || !result.attestation) return failure("attestation_store_unavailable");
        return reply({
          ok: true,
          operation: "assert",
          changed: result.changed === true,
          attestation: boundedStatus(result.attestation),
        });
      } catch {
        return failure("attestation_store_unavailable");
      }
    }

    if (parsed.operation === "status") {
      if (typeof withEngineDbReadonly !== "function") return failure("attestation_store_unavailable");
      try {
        const result = withEngineDbReadonly(db => getDisclosureAttestationsByMemoryId(db, parsed.memory_id));
        for (const row of result.rows) {
          const validation = validateDisclosureAttestationRecord(row);
          if (!validation.valid) return failure(validation.reason);
        }
        const locators = new Map();
        if (result.rows.some(row => row.policy_version === ITEM_POLICY)) {
          const source = readCanonical(parsed.memory_id);
          if (source.ok) {
            for (const { key } of (checkpointItems(source.memory) || []).slice(0, 16)) {
              const { binding } = buildOwnerDisclosurePreview(source.memory, key);
              locators.set(binding.attestation_id, key);
            }
          }
        }
        return reply({
          ok: true,
          operation: "status",
          memory_id: parsed.memory_id,
          truncated: result.truncated,
          attestations: result.rows.map(row => row.policy_version === ITEM_POLICY
            ? { ...boundedStatus(row), item_key: locators.get(row.attestation_id) ?? null }
            : boundedStatus(row)),
        });
      } catch {
        return failure("attestation_store_unavailable");
      }
    }

    if (typeof withEngineDbWritable !== "function") return failure("attestation_store_unavailable");
    try {
      const result = withEngineDbWritable(db => revokeDisclosureAttestation(
        db,
        parsed.attestation_id,
        { now: now() },
      ));
      if (!result?.ok) return failure(result?.reason || "attestation_store_unavailable");
      return reply({
        ok: true,
        operation: "revoke",
        changed: result.changed === true,
        attestation: boundedStatus(result.attestation),
      });
    } catch {
      return failure("attestation_store_unavailable");
    }
  };
}
