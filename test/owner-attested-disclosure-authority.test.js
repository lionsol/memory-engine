import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import { composeCanonicalMemoryObject } from "../lib/canonical/memory-object.js";
import {
  ensureDisclosureAttestationsTable,
  ensureMemoryEngineTables,
} from "../lib/db/schema.js";
import {
  assertDisclosureAttestation,
  createDisclosureAttestationAuthorityProvider,
  deriveDisclosureAttestationBinding,
  getDisclosureAttestationById,
  validateDisclosureAttestationRecord,
} from "../lib/recall/disclosure/owner-attestation.js";
import {
  buildOwnerDisclosurePreview,
  OWNER_DISCLOSURE_PRESENTATION_INPUT_VERSION,
  OWNER_DISCLOSURE_PROJECTION_ADAPTER_VERSION,
  projectCanonicalMemoryToOwnerDisclosureCardArtifact,
} from "../lib/recall/disclosure/owner-attestable-projection.js";
import { createOwnerDisclosureCommandHandler } from "../lib/recall/disclosure/owner-disclosure-command.js";

const MEMORY_ID = "owner-attestation-memory-001";
const SAFE_SOURCE_PREFIX = "OWNER_SAFE_CANONICAL_PREFIX_20260823";
const FULL_SOURCE_SENTINEL = "OWNER_ATTESTATION_FULL_SOURCE_SENTINEL_20260823";
const LONG_SOURCE_TEXT = [
  `${SAFE_SOURCE_PREFIX} Owner-attestable disclosure preview content.`,
  "This synthetic canonical source is deliberately longer than the bounded card summary.",
  "The bounded representation must preserve the beginning while withholding the complete source.",
  "The complete source must remain outside the preview response.",
  FULL_SOURCE_SENTINEL,
].join(" ");

function canonicalMemory({
  memoryId = MEMORY_ID,
  text = LONG_SOURCE_TEXT,
  path = "memory/projects/owner-attestation.md",
  category = "project",
} = {}) {
  return composeCanonicalMemoryObject(
    {
      id: memoryId,
      path,
      source: "openclaw_core",
      start_line: 1,
      end_line: 4,
      hash: null,
      text,
      updated_at: 1755907200,
    },
    {
      chunk_id: memoryId,
      initial_confidence: 0.8,
      confidence: 0.8,
      last_confidence_update: 1755907200,
      base_tau: 90,
      hit_count: 0,
      is_archived: 0,
      is_protected: 0,
      conflict_flag: 0,
      category,
    },
  );
}

function authContext(args) {
  return {
    args,
    isAuthorizedSender: true,
    senderIsOwner: true,
  };
}

function readReply(result) {
  assert.equal(typeof result?.text, "string");
  return JSON.parse(result.text);
}

function createCommandFixture() {
  const db = new Database(":memory:");
  ensureDisclosureAttestationsTable(db);
  let currentCanonical = canonicalMemory();
  let clock = 100;
  const calls = {
    canonical: 0,
    readonly: 0,
    writable: 0,
  };
  const handler = createOwnerDisclosureCommandHandler({
    getCanonicalMemoryById(memoryId) {
      calls.canonical += 1;
      if (memoryId !== currentCanonical.memory_id) return { ok: false, reason: "core_not_found" };
      return { ok: true, memory: currentCanonical };
    },
    withEngineDbReadonly(fn) {
      calls.readonly += 1;
      return fn(db);
    },
    withEngineDbWritable(fn) {
      calls.writable += 1;
      return fn(db);
    },
    now: () => clock,
  });
  return {
    db,
    calls,
    handler,
    get canonical() {
      return currentCanonical;
    },
    setCanonical(next) {
      currentCanonical = next;
    },
    setClock(next) {
      clock = next;
    },
  };
}

test("disclosure attestation schema is Engine-owned, isolated, and idempotent", () => {
  const coreDb = new Database(":memory:");
  const engineDb = new Database(":memory:");
  try {
    ensureDisclosureAttestationsTable(engineDb);
    ensureDisclosureAttestationsTable(engineDb);

    assert.equal(
      engineDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'disclosure_attestations'").get()?.name,
      "disclosure_attestations",
    );
    assert.equal(
      coreDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'disclosure_attestations'").get(),
      undefined,
    );
    assert.deepEqual(
      engineDb.prepare("PRAGMA database_list").all().map(row => row.name),
      ["main"],
    );

    const columns = engineDb.prepare("PRAGMA table_info(disclosure_attestations)").all().map(row => row.name);
    assert.ok(columns.includes("projection_kind"));
    assert.ok(columns.includes("projection_adapter_version"));
    assert.ok(columns.includes("authority_kind"));
    assert.ok(columns.includes("audience_scope"));
    assert.ok(columns.includes("state"));
  } finally {
    coreDb.close();
    engineDb.close();
  }
});

test("ensureMemoryEngineTables adds no inferred attestation rows", () => {
  const db = new Database(":memory:");
  try {
    ensureMemoryEngineTables(db);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM disclosure_attestations").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_confidence").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_events").get().count, 0);
  } finally {
    db.close();
  }
});

test("Owner projection uses the actual legacy_memory_card_v1 kind and is deterministic", () => {
  const canonical = canonicalMemory();
  const before = structuredClone(canonical);
  const first = buildOwnerDisclosurePreview(canonical);
  const second = buildOwnerDisclosurePreview(canonical);

  assert.deepEqual(first, second);
  assert.equal(first.artifact.surface, "DISCLOSURE_CARD");
  assert.equal(first.artifact.projection_kind, "legacy_memory_card_v1");
  assert.notEqual(first.artifact.projection_kind, "DISCLOSURE_CARD");
  assert.equal(first.artifact.provenance.adapter, OWNER_DISCLOSURE_PROJECTION_ADAPTER_VERSION);
  assert.equal(first.artifact.provenance.presentation_input, OWNER_DISCLOSURE_PRESENTATION_INPUT_VERSION);
  assert.equal(first.binding.projection_kind, "legacy_memory_card_v1");
  assert.equal(first.binding.projection_adapter_version, OWNER_DISCLOSURE_PROJECTION_ADAPTER_VERSION);
  assert.ok(
    [first.artifact.payload.title, first.artifact.payload.summary]
      .some(value => value.includes(SAFE_SOURCE_PREFIX)),
  );
  assert.notEqual(first.artifact.payload.summary, "Memory item available for review.");
  assert.ok(first.artifact.payload.title.length <= 80);
  assert.ok(first.artifact.payload.summary.length <= 240);
  assert.ok(first.artifact.payload.salience_reason.length <= 180);
  assert.equal(JSON.stringify(first).includes(FULL_SOURCE_SENTINEL), false);
  assert.deepEqual(canonical, before);
  assert.equal(JSON.stringify(first).includes(canonical.source.text), false);
  assert.equal(Object.hasOwn(first.artifact.payload, "get_token"), false);
  assert.equal(Object.hasOwn(first.artifact.payload, "safe_to_disclose"), false);

  assert.doesNotThrow(() => projectCanonicalMemoryToOwnerDisclosureCardArtifact(canonical));
});

test("attestation assert, revoke, reassert, and exact-binding persistence are deterministic", () => {
  const db = new Database(":memory:");
  try {
    ensureDisclosureAttestationsTable(db);
    const canonical = canonicalMemory();
    const binding = buildOwnerDisclosurePreview(canonical).binding;

    const first = assertDisclosureAttestation(db, binding, { now: 100 });
    assert.equal(first.ok, true);
    assert.equal(first.changed, true);
    assert.equal(first.attestation.state, "active");
    assert.equal(first.attestation.projection_kind, "legacy_memory_card_v1");
    assert.equal(first.attestation.projection_adapter_version, OWNER_DISCLOSURE_PROJECTION_ADAPTER_VERSION);

    const repeat = assertDisclosureAttestation(db, binding, { now: 200 });
    assert.equal(repeat.changed, false);
    assert.equal(repeat.attestation.asserted_at, 100);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM disclosure_attestations").get().count, 1);

    const revoked = db.prepare("UPDATE disclosure_attestations SET state = 'revoked', revoked_at = 300, updated_at = 300 WHERE attestation_id = ?").run(binding.attestation_id);
    assert.equal(revoked.changes, 1);
    const reasserted = assertDisclosureAttestation(db, binding, { now: 400 });
    assert.equal(reasserted.changed, true);
    assert.equal(reasserted.attestation.state, "active");
    assert.equal(reasserted.attestation.asserted_at, 400);
    assert.equal(reasserted.attestation.revoked_at, null);

    const otherBinding = buildOwnerDisclosurePreview(canonicalMemory({ memoryId: "owner-attestation-memory-002" })).binding;
    assert.notEqual(otherBinding.attestation_id, binding.attestation_id);
    assert.equal(getDisclosureAttestationById(db, otherBinding.attestation_id), null);
  } finally {
    db.close();
  }
});

test("attestation validator fails closed for every binding, state, and artifact mismatch", () => {
  const db = new Database(":memory:");
  try {
    ensureDisclosureAttestationsTable(db);
    const canonical = canonicalMemory();
    const preview = buildOwnerDisclosurePreview(canonical);
    const asserted = assertDisclosureAttestation(db, preview.binding, { now: 100 }).attestation;

    const mutations = [
      ["memory_id", "wrong-memory"],
      ["canonical_id", "cmem:core:wrong"],
      ["source_content_hash", "sha256:wrong"],
      ["surface", "RAW_REFERENCE"],
      ["projection_schema_version", 99],
      ["projection_kind", "fake_projection_v1"],
      ["projection_kind", "DISCLOSURE_CARD"],
      ["projection_hash", "f".repeat(64)],
      ["projection_adapter_version", "fake_adapter_v1"],
      ["authority_kind", "CALLER_ASSERTION"],
      ["audience_scope", "SHARED"],
      ["attestation_schema_version", 99],
      ["policy_version", "old_policy_v0"],
    ];
    for (const [field, value] of mutations) {
      const result = validateDisclosureAttestationRecord(
        { ...asserted, [field]: value },
        preview.binding,
      );
      assert.equal(result.valid, false, `${field} must fail closed`);
      assert.ok(!result.reason.includes(LONG_SOURCE_TEXT));
    }

    assert.equal(
      validateDisclosureAttestationRecord({ ...asserted, state: "pending" }).valid,
      false,
    );
    assert.equal(
      validateDisclosureAttestationRecord({ ...asserted, state: "revoked", revoked_at: 200 }, preview.binding, { activeOnly: true }).valid,
      false,
    );
    assert.equal(
      deriveDisclosureAttestationBinding(canonical, {
        ...preview.artifact,
        payload: { ...preview.artifact.payload, text: LONG_SOURCE_TEXT },
      }).valid,
      false,
    );
    assert.equal(
      deriveDisclosureAttestationBinding(canonical, {
        ...preview.artifact,
        projection_schema_version: 99,
      }).valid,
      false,
    );
  } finally {
    db.close();
  }
});

test("source and payload changes invalidate old exact authority without loose matching", () => {
  const db = new Database(":memory:");
  try {
    ensureDisclosureAttestationsTable(db);
    const original = canonicalMemory();
    const originalPreview = buildOwnerDisclosurePreview(original);
    assertDisclosureAttestation(db, originalPreview.binding, { now: 100 });
    const provider = createDisclosureAttestationAuthorityProvider({
      withEngineDbReadonly: fn => fn(db),
    });

    const changedSource = canonicalMemory({
      text: LONG_SOURCE_TEXT.replace(SAFE_SOURCE_PREFIX, `${SAFE_SOURCE_PREFIX}_CHANGED`),
    });
    const changedSourcePreview = buildOwnerDisclosurePreview(changedSource);
    assert.notDeepEqual(changedSourcePreview.artifact.payload, originalPreview.artifact.payload);
    assert.notEqual(changedSourcePreview.projection_hash, originalPreview.projection_hash);
    assert.equal(provider.getSafeToDiscloseEvidence({
      canonicalMemory: changedSource,
      projectionArtifact: changedSourcePreview.artifact,
    }).safe_to_disclose, false);

    const changedPayload = {
      ...originalPreview.artifact,
      payload: {
        ...originalPreview.artifact.payload,
        title: "Changed bounded title",
      },
    };
    const changedPayloadResult = provider.getSafeToDiscloseEvidence({
      canonicalMemory: original,
      projectionArtifact: changedPayload,
    });
    assert.equal(changedPayloadResult.safe_to_disclose, false);
    assert.ok(["attestation_missing", "projection_hash_mismatch"].includes(changedPayloadResult.reason));
  } finally {
    db.close();
  }
});

test("Owner projection preserves deterministic withheld semantics for raw-log-like source", () => {
  const rawLog = canonicalMemory({
    memoryId: "owner-attestation-raw-log-001",
    path: "memory/logs/tool-output.log",
    category: "raw_log",
    text: "RAW_LOG_FULL_SOURCE_SENTINEL_20260823 ERROR stack trace must remain withheld.",
  });
  const preview = buildOwnerDisclosurePreview(rawLog);

  assert.ok(preview.artifact.payload.risk_flags.includes("raw_log_like"));
  assert.equal(preview.artifact.payload.title, "Withheld operational memory");
  assert.match(preview.artifact.payload.summary, /withheld/u);
  assert.equal(JSON.stringify(preview).includes("RAW_LOG_FULL_SOURCE_SENTINEL_20260823"), false);
  assert.doesNotThrow(() => projectCanonicalMemoryToOwnerDisclosureCardArtifact(rawLog));

  const db = new Database(":memory:");
  try {
    ensureDisclosureAttestationsTable(db);
    assertDisclosureAttestation(db, preview.binding, { now: 100 });
    const provider = createDisclosureAttestationAuthorityProvider({
      withEngineDbReadonly: fn => fn(db),
    });
    const evidence = provider.getSafeToDiscloseEvidence({
      canonicalMemory: rawLog,
      projectionArtifact: preview.artifact,
    });
    assert.equal(evidence.safe_to_disclose, true);
    assert.equal(Object.hasOwn(evidence, "capability"), false);
    assert.equal(Object.hasOwn(evidence, "selector"), false);
  } finally {
    db.close();
  }
});

test("authority provider is fail-closed, read-only, exact, and never returns capability decisions", () => {
  const canonical = canonicalMemory();
  const preview = buildOwnerDisclosurePreview(canonical);
  const db = new Database(":memory:");
  try {
    let writableCalls = 0;
    const provider = createDisclosureAttestationAuthorityProvider({
      withEngineDbReadonly: fn => fn(db),
    });
    const unavailable = provider.getSafeToDiscloseEvidence({
      canonicalMemory: canonical,
      projectionArtifact: preview.artifact,
    });
    assert.equal(unavailable.safe_to_disclose, false);
    assert.equal(unavailable.reason, "attestation_store_unavailable");
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'disclosure_attestations'").get(), undefined);
    assert.equal(writableCalls, 0);

    ensureDisclosureAttestationsTable(db);
    const missing = provider.getSafeToDiscloseEvidence({
      canonicalMemory: canonical,
      projectionArtifact: preview.artifact,
    });
    assert.deepEqual(missing, { safe_to_disclose: false, reason: "attestation_missing" });

    assertDisclosureAttestation(db, preview.binding, { now: 100 });
    const positive = provider.getSafeToDiscloseEvidence({
      canonicalMemory: canonical,
      projectionArtifact: preview.artifact,
    });
    assert.equal(positive.safe_to_disclose, true);
    assert.equal(positive.authority.audience_scope, "OWNER_SELF");
    assert.equal(Object.hasOwn(positive, "capability"), false);
    assert.equal(Object.hasOwn(positive, "selector"), false);
    assert.equal(Object.hasOwn(positive.authority, "source"), false);

    db.prepare("UPDATE disclosure_attestations SET policy_version = 'tampered' WHERE attestation_id = ?").run(preview.binding.attestation_id);
    const malformed = provider.getSafeToDiscloseEvidence({
      canonicalMemory: canonical,
      projectionArtifact: preview.artifact,
    });
    assert.equal(malformed.safe_to_disclose, false);
    assert.equal(malformed.reason, "policy_version_mismatch");
  } finally {
    db.close();
  }
});

test("Owner management command rejects unauthorized or bulk input before any read/write", async () => {
  const fixture = createCommandFixture();
  try {
    const before = { ...fixture.calls };
    const unauthorized = readReply(await fixture.handler({
      args: `preview ${MEMORY_ID}`,
      isAuthorizedSender: false,
      senderIsOwner: true,
    }));
    assert.deepEqual(unauthorized, { ok: false, reason: "owner_authorization_required" });
    assert.deepEqual(fixture.calls, before);

    const nonOwner = readReply(await fixture.handler({
      args: `preview ${MEMORY_ID}`,
      isAuthorizedSender: true,
      senderIsOwner: false,
    }));
    assert.deepEqual(nonOwner, { ok: false, reason: "owner_authorization_required" });
    assert.deepEqual(fixture.calls, before);

    const missingOwner = readReply(await fixture.handler({
      args: `preview ${MEMORY_ID}`,
      isAuthorizedSender: true,
    }));
    assert.deepEqual(missingOwner, { ok: false, reason: "owner_authorization_required" });
    assert.deepEqual(fixture.calls, before);

    const rejected = [
      `status all`,
      `preview *`,
      `assert ${MEMORY_ID} ${"f".repeat(64)} extra`,
      `status ${MEMORY_ID} extra`,
      `revoke all`,
    ];
    for (const args of rejected) {
      const result = readReply(await fixture.handler(authContext(args)));
      assert.equal(result.ok, false, args);
    }
    assert.deepEqual(fixture.calls, before);
  } finally {
    fixture.db.close();
  }
});

test("Owner management command previews, asserts exact hashes, reports status, revokes, and reasserts", async () => {
  const fixture = createCommandFixture();
  try {
    const preview = readReply(await fixture.handler(authContext(`preview ${MEMORY_ID}`)));
    assert.equal(preview.ok, true);
    assert.equal(preview.preview.surface, "DISCLOSURE_CARD");
    assert.equal(preview.preview.projection_kind, "legacy_memory_card_v1");
    assert.equal(preview.preview.projection_adapter_version, OWNER_DISCLOSURE_PROJECTION_ADAPTER_VERSION);
    assert.ok(
      [preview.preview.payload.title, preview.preview.payload.summary]
        .some(value => value.includes(SAFE_SOURCE_PREFIX)),
    );
    assert.notEqual(preview.preview.payload.summary, "Memory item available for review.");
    assert.equal(JSON.stringify(preview).includes(FULL_SOURCE_SENTINEL), false);
    assert.equal(JSON.stringify(preview).includes(LONG_SOURCE_TEXT), false);
    assert.equal(Object.hasOwn(preview.preview, "capability"), false);
    assert.equal(Object.hasOwn(preview.preview, "selector"), false);

    const writesBeforeWrongHash = fixture.calls.writable;
    const wrongHash = readReply(await fixture.handler(authContext(`assert ${MEMORY_ID} ${"f".repeat(64)}`)));
    assert.deepEqual(wrongHash, { ok: false, reason: "projection_hash_mismatch" });
    assert.equal(fixture.calls.writable, writesBeforeWrongHash);

    const asserted = readReply(await fixture.handler(authContext(
      `assert ${MEMORY_ID} ${preview.preview.projection_hash}`,
    )));
    assert.equal(asserted.ok, true);
    assert.equal(asserted.attestation.state, "active");
    assert.equal(asserted.attestation.projection_kind, "legacy_memory_card_v1");
    assert.equal(asserted.attestation.projection_adapter_version, OWNER_DISCLOSURE_PROJECTION_ADAPTER_VERSION);

    const status = readReply(await fixture.handler(authContext(`status ${MEMORY_ID}`)));
    assert.equal(status.ok, true);
    assert.equal(status.attestations.length, 1);
    assert.equal(status.attestations[0].attestation_id, preview.preview.attestation_id);

    const revoked = readReply(await fixture.handler(authContext(`revoke ${preview.preview.attestation_id}`)));
    assert.equal(revoked.ok, true);
    assert.equal(revoked.attestation.state, "revoked");

    fixture.setClock(200);
    const reasserted = readReply(await fixture.handler(authContext(
      `assert ${MEMORY_ID} ${preview.preview.projection_hash}`,
    )));
    assert.equal(reasserted.ok, true);
    assert.equal(reasserted.attestation.state, "active");
    assert.equal(reasserted.attestation.asserted_at, 200);

    const provider = createDisclosureAttestationAuthorityProvider({
      withEngineDbReadonly: fn => fn(fixture.db),
    });
    const evidence = provider.getSafeToDiscloseEvidence({
      canonicalMemory: fixture.canonical,
      projectionArtifact: buildOwnerDisclosurePreview(fixture.canonical).artifact,
    });
    assert.equal(evidence.safe_to_disclose, true);
  } finally {
    fixture.db.close();
  }
});

test("stale Owner preview hash produces no write", async () => {
  const fixture = createCommandFixture();
  try {
    const preview = readReply(await fixture.handler(authContext(`preview ${MEMORY_ID}`)));
    fixture.setCanonical(canonicalMemory({ text: `${LONG_SOURCE_TEXT} NEW_CANONICAL_VERSION` }));
    const writesBefore = fixture.calls.writable;
    const stale = readReply(await fixture.handler(authContext(
      `assert ${MEMORY_ID} ${preview.preview.projection_hash}`,
    )));
    assert.deepEqual(stale, { ok: false, reason: "projection_hash_mismatch" });
    assert.equal(fixture.calls.writable, writesBefore);
    assert.equal(fixture.calls.readonly, 1);
  } finally {
    fixture.db.close();
  }
});

import { batchReinforce } from "../lib/memory-confidence.js";
import { computeDisclosureAttestationId, revokeDisclosureAttestation } from "../lib/recall/disclosure/owner-attestation.js";
import { evaluateDirectCardCapability } from "../lib/recall/disclosure/disclosure-capability.js";

test("Owner binding survives reinforcement while live risk and revocation still block", () => {
  const db = new Database(":memory:");
  try {
    ensureMemoryEngineTables(db);
    db.prepare("INSERT INTO memory_confidence(chunk_id,confidence,category) VALUES(?,0.8,'project')").run(MEMORY_ID);
    const base = canonicalMemory();
    const { binding, artifact } = buildOwnerDisclosurePreview(base);
    const provider = createDisclosureAttestationAuthorityProvider({ withEngineDbReadonly: fn => fn(db) });
    assertDisclosureAttestation(db, binding);
    function check(patch, expected) {
      const canonicalMemory = { ...base, lifecycle: { ...base.lifecycle, ...patch } };
      const next = buildOwnerDisclosurePreview(canonicalMemory);
      assert.deepEqual(next.artifact.payload, artifact.payload);
      assert.deepEqual(next.binding, binding);
      const input = { canonicalMemory, projectionArtifact: next.artifact };
      const attestationEvidence = provider.getSafeToDiscloseEvidence(input);
      assert.equal(evaluateDirectCardCapability({
        ...input, attestationEvidence, event: { senderIsOwner: true }, runtimeAgentScope: "main",
      }).reason, expected);
    }
    check({}, "all_direct_card_authorities_pass");
    for (let i = 0; i < 10; i++) {
      batchReinforce(db, [MEMORY_ID], 1755907200 + i);
      const row = db.prepare("SELECT confidence,hit_count FROM memory_confidence").get();
      assert.ok(row.confidence > 0.8);
      check(row, "all_direct_card_authorities_pass");
    }
    check({ confidence: 0.19 }, "unsafe_risk");
    check({ conflict: true }, "unsafe_risk");
    check({ archived: true }, "blocked_lifecycle");
    revokeDisclosureAttestation(db, binding.attestation_id);
    check({}, "attestation_not_active");
  } finally { db.close(); }
});

test("V1 bindings remain manageable but cannot authorize V2 or be reasserted", () => {
  const db = new Database(":memory:");
  try {
    ensureDisclosureAttestationsTable(db);
    const b = buildOwnerDisclosurePreview(canonicalMemory()).binding;
    const old = { ...b, projection_adapter_version: "owner_attestable_canonical_card_v1",
      policy_version: "direct_card_owner_attestation_v1" };
    old.attestation_id = computeDisclosureAttestationId(old);
    assert.notEqual(b.attestation_id, old.attestation_id);
    assert.throws(() => assertDisclosureAttestation(db, old));
    const row = { ...old, state: "active", asserted_at: 100, revoked_at: null, created_at: 100, updated_at: 100 };
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO disclosure_attestations (${keys}) VALUES (${keys.map(() => "?")})`).run(...Object.values(row));
    assert.equal(validateDisclosureAttestationRecord(row).valid, true);
    assert.equal(validateDisclosureAttestationRecord(row, b, { activeOnly: true }).valid, false);
    assert.equal(revokeDisclosureAttestation(db, old.attestation_id).changed, true);
  } finally { db.close(); }
});

test("Owner preview reports exact status and live blocks without granting authority", async () => {
  const f = createCommandFixture();
  const preview = async () => readReply(await f.handler(authContext(`preview ${MEMORY_ID}`)));
  try {
    const first = await preview();
    assert.equal(first.eligibility.attestation_status, "missing");
    assert.equal(f.calls.writable, 0);
    const result = readReply(await f.handler(authContext(`assert ${MEMORY_ID} ${first.preview.projection_hash}`)));
    assert.equal((await preview()).eligibility.attestation_status, "active_exact");
    f.setCanonical({ ...f.canonical, lifecycle: { ...f.canonical.lifecycle, conflict: true } });
    assert.deepEqual((await preview()).eligibility.blocking_reasons, ["unsafe_risk"]);
    await f.handler(authContext(`revoke ${result.attestation.attestation_id}`));
    assert.equal((await preview()).eligibility.attestation_status, "revoked");
    f.setCanonical(canonicalMemory({ text: "Updated project decision." }));
    assert.equal((await preview()).eligibility.attestation_status, "binding_changed");
    assert.equal(f.calls.writable, 2);
  } finally { f.db.close(); }
});

test("V3 requires a unique checkpoint locator, exact preview and independent grant", async () => {
  const f = createCommandFixture();
  try {
    const line = i => "- [checkpoint-derived:v1 archive=" + "a".repeat(64) + " item=" + i + "] 主题：正文";
    f.setCanonical(canonicalMemory({path: "memory/episodes/2026-11-30.md",
      category: "episodic", text: line(8) + "\n" + line(9)}));
    const run = async args => readReply(await f.handler(authContext(args)));
    const base = await run("preview " + MEMORY_ID);
    const a = await run("preview " + MEMORY_ID + " 8");
    const b = await run("preview " + MEMORY_ID + " 9");
    assert.equal(base.checkpoint_items.length, 2);
    assert.equal(a.preview.payload.title, "主题");
    assert.equal(a.preview.payload.summary, "正文");
    assert.notEqual(a.preview.projection_hash, b.preview.projection_hash);
    const grant = "assert " + MEMORY_ID + " " + a.preview.projection_hash;
    assert.equal((await run(grant)).ok, false);
    assert.equal((await run(grant + " 9")).ok, false);
    assert.equal((await run(grant + " 8")).changed, true);
    assert.equal((await run("preview " + MEMORY_ID + " 8")).eligibility.attestation_status, "active_exact");
    assert.equal((await run("status " + MEMORY_ID)).attestations[0].policy_version, "direct_card_owner_attestation_v3");
    assert.equal((await run("revoke " + a.preview.attestation_id)).ok, true);
    assert.equal((await run("preview " + MEMORY_ID + " 8")).eligibility.attestation_status, "revoked");
  } finally { f.db.close(); }
});
