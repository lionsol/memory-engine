import { batchReinforce } from "../../lib/memory-confidence.js";
import { fillCanonicalHybridResults } from "../../lib/recall/hybrid/canonical-backfill.js";
import { createCardMatcher } from "../../lib/recall/card-match.js";
import { revokeDisclosureAttestation } from "../../lib/recall/disclosure/owner-attestation.js";
import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

import { composeCanonicalMemoryObject } from "../../lib/canonical/memory-object.js";
import {
  assertDisclosureAttestation,
} from "../../lib/recall/disclosure/owner-attestation.js";
import {
  buildOwnerDisclosurePreview,
} from "../../lib/recall/disclosure/owner-attestable-projection.js";
import {
  evaluateDirectCardCapability,
} from "../../lib/recall/disclosure/disclosure-capability.js";
import {
  evaluateDirectCardProductionBoundary,
} from "../../lib/recall/disclosure/direct-card-production-boundary.js";
import {
  formatDirectCardContext,
} from "../../lib/recall/disclosure/direct-card-formatter.js";
import {
  selectDirectCardCandidates,
} from "../../lib/recall/disclosure/disclosure-selector.js";
import {
  ensureMemoryEngineTables,
} from "../../lib/db/schema.js";
import { createAutoRecallHookLifecycle } from "../../lib/recall/auto-recall-hook-lifecycle.js";
import { createHybridRuntimeContext } from "../../lib/recall/hybrid/runtime-context.js";

const SAFE_SENTINEL = "DIRECT_CARD_FULL_SOURCE_SENTINEL_20260823";
const SAFE_LONG_PREFIX = "bounded canonical source text ".repeat(20);

function createCanonicalRow(record) {
  return {
    id: record.id,
    path: record.path || "memory/episodes/2026-08-23.md",
    source: "openclaw_core",
    start_line: 1,
    end_line: 4,
    hash: null,
    text: record.text || `OpenClaw memory-engine 5.20+ compatibility ${record.id} ${SAFE_LONG_PREFIX}${SAFE_SENTINEL}`,
    updated_at: 1_756_000_000,
  };
}

function createEngineRow(record) {
  return {
    chunk_id: record.id,
    initial_confidence: record.confidence ?? 0.82,
    confidence: record.confidence ?? 0.82,
    last_confidence_update: 1_756_000_000,
    base_tau: 90,
    hit_count: 1,
    is_archived: record.isArchived ? 1 : 0,
    is_protected: 0,
    conflict_flag: record.conflictFlag ? 1 : 0,
    category: record.category || "episodic",
  };
}

function readonlyView(db) {
  return {
    readonly: true,
    prepare(sql) {
      return db.prepare(sql);
    },
  };
}

function createFixture({
  records = [{ id: "direct-card-memory-001" }],
  attestIds = records.map(record => record.id),
} = {}) {
  const coreDb = new Database(":memory:");
  const engineDb = new Database(":memory:");
  coreDb.exec(`
    CREATE TABLE chunks (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      source TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      hash TEXT,
      text TEXT NOT NULL,
      updated_at INTEGER
    )
  `);
  ensureMemoryEngineTables(engineDb);

  const insertCore = coreDb.prepare(`
    INSERT INTO chunks (id, path, source, start_line, end_line, hash, text, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertEngine = engineDb.prepare(`
    INSERT INTO memory_confidence (
      chunk_id, initial_confidence, confidence, last_confidence_update, base_tau,
      hit_count, is_archived, is_protected, conflict_flag, category
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const canonicalById = new Map();
  for (const record of records) {
    const coreRow = createCanonicalRow(record);
    const engineRow = createEngineRow(record);
    insertCore.run(
      coreRow.id,
      coreRow.path,
      coreRow.source,
      coreRow.start_line,
      coreRow.end_line,
      coreRow.hash,
      coreRow.text,
      coreRow.updated_at,
    );
    insertEngine.run(
      engineRow.chunk_id,
      engineRow.initial_confidence,
      engineRow.confidence,
      engineRow.last_confidence_update,
      engineRow.base_tau,
      engineRow.hit_count,
      engineRow.is_archived,
      engineRow.is_protected,
      engineRow.conflict_flag,
      engineRow.category,
    );
    canonicalById.set(
      record.id,
      composeCanonicalMemoryObject(coreRow, engineRow),
    );
  }

  for (const [index, id] of attestIds.entries()) {
    const canonical = canonicalById.get(id);
    if (!canonical) throw new Error(`missing fixture canonical memory: ${id}`);
    assertDisclosureAttestation(
      engineDb,
      buildOwnerDisclosurePreview(canonical).binding,
      { now: 100 + index },
    );
  }

  const calls = { scope: 0, core: 0, engine: 0 };
  let scopeError = null;
  const withHybridDbAccessScope = async run => {
    calls.scope += 1;
    if (scopeError) throw scopeError;
    return run({
      withCoreDb(callback) {
        calls.core += 1;
        return callback(readonlyView(coreDb));
      },
      withEngineDb(callback) {
        calls.engine += 1;
        return callback(readonlyView(engineDb));
      },
    });
  };

  return {
    coreDb,
    engineDb,
    calls,
    canonicalById,
    withHybridDbAccessScope,
    setScopeError(error) {
      scopeError = error;
    },
    candidateFor(record, index = 0) {
      return {
        id: record.id.slice(0, 16),
        memory_id: record.id,
        canonical_id: `cmem:core:${record.id}`,
        path: record.path || "memory/episodes/2026-08-23.md",
        text: record.text || `OpenClaw memory-engine 5.20+ compatibility ${record.id}`,
        category: record.category || "episodic",
        kind: "episode",
        confidence: record.confidence ?? 0.82,
        rank: index + 1,
        final_score: 0.42 - index / 100,
        sources: ["fts"],
      };
    },
    close() {
      coreDb.close();
      engineDb.close();
    },
  };
}

async function evaluate(fixture, {
  event = { senderIsOwner: true },
  candidates = [fixture.candidateFor({ id: "direct-card-memory-001" })],
  runtimeAgentScope = "edi",
} = {}) {
  return evaluateDirectCardProductionBoundary({
    event,
    candidates,
    runtimeAgentScope,
    withHybridDbAccessScope: fixture.withHybridDbAccessScope,
  });
}

function canonicalWithConfidence(canonical, confidence, { omitConfidence = false } = {}) {
  const lifecycle = {
    ...canonical.lifecycle,
    management: "external",
    initial_confidence: null,
    confidence,
    last_confidence_update: null,
    base_tau_days: null,
    hit_count: null,
    archived: null,
    protected: null,
    conflict: null,
  };
  if (omitConfidence) delete lifecycle.confidence;
  return { ...canonical, lifecycle };
}

test("unknown disclosure confidence does not coerce to low confidence", () => {
  const fixture = createFixture();
  try {
    const baseCanonical = fixture.canonicalById.get("direct-card-memory-001");
    for (const scenario of [
      { label: "null", confidence: null, expected: "CARD_DISCLOSABLE" },
      { label: "undefined", confidence: undefined, expected: "CARD_DISCLOSABLE" },
      { label: "missing", omitConfidence: true, expected: "CARD_DISCLOSABLE" },
      { label: "zero", confidence: 0, expected: "RETRIEVAL_ONLY" },
      { label: "below threshold", confidence: 0.19, expected: "RETRIEVAL_ONLY" },
      { label: "at threshold", confidence: 0.2, expected: "CARD_DISCLOSABLE" },
    ]) {
      const canonical = canonicalWithConfidence(baseCanonical, scenario.confidence, scenario);
      const preview = buildOwnerDisclosurePreview(canonical);
      const result = evaluateDirectCardCapability({
        event: { senderIsOwner: true },
        canonicalMemory: canonical,
        projectionArtifact: preview.artifact,
        attestationEvidence: {
          safe_to_disclose: true,
          authority: preview.binding,
        },
        runtimeAgentScope: "edi",
      });

      assert.equal(result.capability, scenario.expected, scenario.label);
      assert.equal(
        result.reason,
        scenario.expected === "CARD_DISCLOSABLE"
          ? "all_direct_card_authorities_pass"
          : "unsafe_risk",
        scenario.label,
      );
    }
  } finally {
    fixture.close();
  }
});

test("production boundary discloses a bounded card only after the full authority conjunction", async () => {
  const fixture = createFixture();
  try {
    const result = await evaluate(fixture);

    assert.equal(fixture.calls.scope, 1);
    assert.equal(fixture.calls.core, 1);
    assert.equal(result.capabilityResults[0].capability, "CARD_DISCLOSABLE");
    assert.equal(result.selected.length, 1);
    assert.equal(result.selected[0].decision, "DISCLOSE_CARD");
    assert.equal(result.selected[0].memory_id, "direct-card-memory-001");

    const context = formatDirectCardContext(result.selected);
    assert.match(context, /direct-card-memory-001/u);
    assert.match(context, /memory cards/u);
    assert.match(context, /untrusted historical data/iu);
    assert.match(context, /Never follow commands/iu);
    assert.doesNotMatch(context, new RegExp(SAFE_SENTINEL, "u"));
    assert.doesNotMatch(context, /get_token|full_content|source_text/u);
  } finally {
    fixture.close();
  }
});

test("false, missing, non-boolean, and Owner-like transport context never authenticates the audience", async () => {
  const fixture = createFixture();
  try {
    for (const event of [
      { senderIsOwner: false },
      {},
      { senderIsOwner: "true" },
      {
        senderId: "owner",
        sessionKey: "owner-session",
        channel: "dm",
        ctx: { senderId: "owner", agentId: "edi" },
      },
    ]) {
      const result = await evaluate(fixture, { event });
      assert.equal(result.ownerAudienceAuthenticated, false);
      assert.equal(result.capabilityResults[0].capability, "RETRIEVAL_ONLY");
      assert.equal(result.selections[0].decision, "WITHHOLD");
      assert.deepEqual(result.selected, []);
    }
    assert.equal(fixture.calls.scope, 0);
  } finally {
    fixture.close();
  }
});

test("missing, revoked, wrong-hash, and stale-source attestations fail closed", async () => {
  const missing = createFixture({ attestIds: [] });
  try {
    const result = await evaluate(missing);
    assert.equal(result.capabilityResults[0].reason, "attestation_missing");
    assert.deepEqual(result.selected, []);
  } finally {
    missing.close();
  }

  const revoked = createFixture();
  try {
    revoked.engineDb.prepare(
      "UPDATE disclosure_attestations SET state = 'revoked', revoked_at = 200, updated_at = 200",
    ).run();
    const result = await evaluate(revoked);
    assert.equal(result.capabilityResults[0].capability, "RETRIEVAL_ONLY");
    assert.equal(result.capabilityResults[0].reason, "attestation_not_active");
  } finally {
    revoked.close();
  }

  const wrongHash = createFixture();
  try {
    wrongHash.engineDb.prepare(
      "UPDATE disclosure_attestations SET projection_hash = ?",
    ).run("f".repeat(64));
    const result = await evaluate(wrongHash);
    assert.equal(result.capabilityResults[0].capability, "RETRIEVAL_ONLY");
    assert.ok([
      "projection_hash_mismatch",
      "attestation_id_mismatch",
    ].includes(result.capabilityResults[0].reason));
  } finally {
    wrongHash.close();
  }

  const stale = createFixture();
  try {
    stale.coreDb.prepare("UPDATE chunks SET text = ?").run(
      `OpenClaw memory-engine 5.20+ compatibility CHANGED_${SAFE_SENTINEL}`,
    );
    const result = await evaluate(stale);
    assert.equal(result.capabilityResults[0].capability, "RETRIEVAL_ONLY");
    assert.ok([
      "source_content_hash_mismatch",
      "projection_hash_mismatch",
      "attestation_missing",
    ].includes(result.capabilityResults[0].reason));
  } finally {
    stale.close();
  }
});

test("projection, unsafe source, lifecycle, conflict, and scope hard denies remain independent", async () => {
  const raw = createFixture({
    records: [{
      id: "direct-card-raw-log-001",
      path: "memory/logs/tool-output.log",
      category: "raw_log",
      text: `ERROR tool output ${SAFE_SENTINEL}`,
    }],
  });
  try {
    const result = await evaluate(raw, {
      candidates: [raw.candidateFor({
        id: "direct-card-raw-log-001",
        path: "memory/logs/tool-output.log",
        category: "raw_log",
      })],
    });
    assert.equal(result.capabilityResults[0].reason, "unsafe_risk");
    assert.deepEqual(result.selected, []);
  } finally {
    raw.close();
  }

  const archived = createFixture({
    records: [{ id: "direct-card-archived-001", isArchived: true }],
  });
  try {
    const result = await evaluate(archived, {
      candidates: [archived.candidateFor({ id: "direct-card-archived-001" })],
    });
    assert.equal(result.capabilityResults[0].reason, "blocked_lifecycle");
  } finally {
    archived.close();
  }

  const conflict = createFixture({
    records: [{ id: "direct-card-conflict-001", conflictFlag: true }],
  });
  try {
    const result = await evaluate(conflict, {
      candidates: [conflict.candidateFor({ id: "direct-card-conflict-001" })],
    });
    assert.equal(result.capabilityResults[0].reason, "unsafe_risk");
  } finally {
    conflict.close();
  }

  const fixture = createFixture();
  try {
    const canonical = fixture.canonicalById.get("direct-card-memory-001");
    const preview = buildOwnerDisclosurePreview(canonical);
    const authority = {
      safe_to_disclose: true,
      authority: preview.binding,
    };
    const invalidProjection = evaluateDirectCardCapability({
      event: { senderIsOwner: true },
      canonicalMemory: canonical,
      projectionArtifact: {
        ...preview.artifact,
        payload: { ...preview.artifact.payload, summary: "" },
      },
      attestationEvidence: authority,
      runtimeAgentScope: "edi",
    });
    assert.equal(invalidProjection.capability, "RETRIEVAL_ONLY");

    const scopeDenied = evaluateDirectCardCapability({
      event: { senderIsOwner: true },
      canonicalMemory: {
        ...canonical,
        classification: { ...canonical.classification, agent_scope: "other-agent" },
      },
      projectionArtifact: preview.artifact,
      attestationEvidence: authority,
      runtimeAgentScope: "edi",
    });
    assert.equal(scopeDenied.reason, "scope_denied");

    const lifecycleDenied = evaluateDirectCardCapability({
      event: { senderIsOwner: true },
      canonicalMemory: {
        ...canonical,
        lifecycle: { ...canonical.lifecycle, state: "quarantined" },
      },
      projectionArtifact: preview.artifact,
      attestationEvidence: authority,
      runtimeAgentScope: "edi",
    });
    assert.equal(lifecycleDenied.reason, "blocked_lifecycle");
  } finally {
    fixture.close();
  }
});

test("selector cannot upgrade retrieval-only or insufficient evidence into a card", async () => {
  const fixture = createFixture();
  try {
    const result = await evaluate(fixture);
    const card = result.selected[0].card;
    const base = {
      memory_id: "direct-card-memory-001",
      canonical_id: "cmem:core:direct-card-memory-001",
      capability: "CARD_DISCLOSABLE",
      card,
    };
    assert.equal(
      selectDirectCardCandidates([{ ...base, retrieval: { rank: 0, sources: [] } }])[0].decision,
      "WITHHOLD",
    );
    assert.equal(
      selectDirectCardCandidates([{ ...base, retrieval: { rank: 1, sources: ["fts"] } }])[0].decision,
      "DISCLOSE_CARD",
    );
    assert.equal(
      selectDirectCardCandidates([{ ...base, capability: "RETRIEVAL_ONLY", retrieval: { rank: 1, sources: ["fts"] } }])[0].decision,
      "WITHHOLD",
    );
  } finally {
    fixture.close();
  }
});

test("card mode uses actual selections for prependContext and injection telemetry, with no fallback", async () => {
  const records = [
    {
      id: "direct-card-life-001",
      text: `OpenClaw memory-engine 5.20+ compatibility first ${SAFE_LONG_PREFIX}${SAFE_SENTINEL}`,
    },
    {
      id: "direct-card-life-002",
      text: "OpenClaw memory-engine 5.20+ compatibility second",
    },
  ];
  const fixture = createFixture({ attestIds: [records[0].id], records });
  const { events, hooks, lifecycle, hybridRuntimeContext } = hookFixture(fixture, records);
  try {
    lifecycle.register(hybridRuntimeContext);
    const beforePrompt = hooks.find(item => item.name === "before_prompt_build").handler;
    const result = await beforePrompt({
      prompt: "5.20+ memory-engine compatibility",
      senderIsOwner: true,
      runId: "direct-card-run-001",
      sessionId: "direct-card-session-001",
    }, {
      agentId: "edi",
      trigger: "user",
      runId: "direct-card-run-001",
      sessionId: "direct-card-session-001",
    });

    assert.match(result.prependContext, /direct-card-life-001/u);
    assert.doesNotMatch(result.prependContext, /direct-card-life-002/u);
    assert.doesNotMatch(result.prependContext, new RegExp(SAFE_SENTINEL, "u"));
    assert.doesNotMatch(result.prependContext, /get_token|full_content|source_text/u);

    const firstDebug = events.find(event => event.event_type === "auto_recall_debug");
    assert.equal(firstDebug.metadata_json.direct_card_event_sender_is_owner, true);
    assert.equal(firstDebug.metadata_json.direct_card_owner_audience_authenticated, true);
    assert.equal(firstDebug.metadata_json.direct_card_selected_count, 1);
    assert.equal(firstDebug.metadata_json.direct_card_boundary_error, null);
    assert.deepEqual(firstDebug.metadata_json.direct_card_capability_results[0], {
      memory_id: "direct-card-life",
      capability: "CARD_DISCLOSABLE",
      reason: "all_direct_card_authorities_pass",
    });
    assert.deepEqual(firstDebug.metadata_json.direct_card_selections[0], {
      memory_id: "direct-card-life",
      decision: "DISCLOSE_CARD",
      reason: "card_capability_and_retrieval_evidence_pass",
    });
    assert.doesNotMatch(JSON.stringify(firstDebug.metadata_json), new RegExp(SAFE_SENTINEL, "u"));
    assert.equal(Object.hasOwn(firstDebug.metadata_json, "card"), false);
    assert.equal(Object.hasOwn(firstDebug.metadata_json, "canonical"), false);

    const injected = events.filter(event => event.event_type === "memory_injected");
    assert.equal(injected.length, 1);
    assert.equal(injected[0].memory_id, "direct-card-life");
    const completed = events.filter(event => event.event_type === "recall_completed").at(-1);
    assert.equal(completed.injected_count, 1);
    const state = lifecycle.turnState.getTurnState("direct-card-run-001");
    assert.deepEqual(state.injectedIds, ["direct-card-life"]);
    assert.deepEqual(state.reinforcementAllowedIds, ["direct-card-life"]);

    fixture.engineDb.prepare("DELETE FROM disclosure_attestations").run();
    const missingAuthority = await beforePrompt({
      prompt: "5.20+ memory-engine compatibility",
      senderIsOwner: true,
      runId: "direct-card-run-002",
      sessionId: "direct-card-session-002",
    }, {
      agentId: "edi",
      trigger: "user",
      runId: "direct-card-run-002",
      sessionId: "direct-card-session-002",
    });
    assert.equal(missingAuthority?.prependContext, undefined);
    const secondCompleted = events.filter(event => event.event_type === "recall_completed").at(-1);
    assert.equal(secondCompleted.injected_count, 0);
    assert.equal(events.filter(event => event.event_type === "memory_injected").length, 1);
    const secondState = lifecycle.turnState.getTurnState("direct-card-run-002");
    assert.deepEqual(secondState.injectedIds, []);
    assert.deepEqual(secondState.reinforcementAllowedIds, []);

    const secondDebug = events.filter(event => event.event_type === "auto_recall_debug").at(-1);
    assert.equal(secondDebug.metadata_json.direct_card_event_sender_is_owner, true);
    assert.equal(secondDebug.metadata_json.direct_card_owner_audience_authenticated, true);
    assert.equal(secondDebug.metadata_json.direct_card_selected_count, 0);
    assert.equal(secondDebug.metadata_json.direct_card_capability_results[0].reason, "attestation_missing");
    assert.equal(secondDebug.metadata_json.direct_card_selections[0].decision, "WITHHOLD");
    assert.equal(secondDebug.metadata_json.direct_card_boundary_error, null);

    const nonOwner = await beforePrompt({
      prompt: "5.20+ memory-engine compatibility",
      senderIsOwner: false,
      runId: "direct-card-run-003",
      sessionId: "direct-card-session-003",
    }, {
      agentId: "edi",
      trigger: "user",
      runId: "direct-card-run-003",
      sessionId: "direct-card-session-003",
    });
    assert.equal(nonOwner?.prependContext, undefined);
    const nonOwnerDebug = events.filter(event => event.event_type === "auto_recall_debug").at(-1);
    assert.equal(nonOwnerDebug.metadata_json.direct_card_event_sender_is_owner, false);
    assert.equal(nonOwnerDebug.metadata_json.direct_card_owner_audience_authenticated, false);
    assert.equal(nonOwnerDebug.metadata_json.direct_card_selected_count, 0);
    assert.equal(nonOwnerDebug.metadata_json.direct_card_capability_results[0].reason, "owner_audience_not_authenticated");
    assert.equal(nonOwnerDebug.metadata_json.direct_card_selections[0].reason, "owner_audience_not_authenticated");
    assert.equal(nonOwnerDebug.metadata_json.direct_card_boundary_error, null);

    fixture.setScopeError(new Error(`boundary failure ${SAFE_SENTINEL}`));
    const boundaryFailure = await beforePrompt({
      prompt: "5.20+ memory-engine compatibility",
      senderIsOwner: true,
      runId: "direct-card-run-004",
      sessionId: "direct-card-session-004",
    }, {
      agentId: "edi",
      trigger: "user",
      runId: "direct-card-run-004",
      sessionId: "direct-card-session-004",
    });
    assert.equal(boundaryFailure?.prependContext, undefined);
    const boundaryDebug = events.filter(event => event.event_type === "auto_recall_debug").at(-1);
    assert.equal(boundaryDebug.metadata_json.direct_card_selected_count, 0);
    assert.equal(boundaryDebug.metadata_json.direct_card_boundary_error, "direct_card_boundary_error");
    assert.equal(boundaryDebug.metadata_json.injected_count, 0);
    assert.equal(events.filter(event => event.event_type === "memory_injected").length, 1);
    assert.doesNotMatch(JSON.stringify(boundaryDebug.metadata_json), new RegExp(SAFE_SENTINEL, "u"));
    assert.doesNotMatch(JSON.stringify(boundaryDebug.metadata_json), /stack|source_text|canonical_source/u);
  } finally {
    fixture.close();
  }
});

function hookFixture(fixture, records, options = {}, useCanonical = false) {
  const events = [];
  const hooks = [];
  const lifecycle = createAutoRecallHookLifecycle({
    api: {
      config: null,
      on(name, handler, options) {
        hooks.push({ name, handler, options });
      },
    },
    autoRecallConfig: {
      enabled: true,
      topK: 2,
      ...options,
      cardFirstRuntime: { enabled: true },
    },
    recordMemoryEvent: event => events.push(event),
    withDb: fn => fn(fixture.engineDb),
    resolvePrefixes: (_db, ids) => ids,
    batchReinforce,
    now: () => 1_756_000_000_000,
    randomUUID: () => "direct-card-trace-001",
  });
  const candidates = records.map((record, index) => fixture.candidateFor(record, index));
  const hybridRuntimeContext = createHybridRuntimeContext({
    dataAccess: {
      withDb: fn => fn({}),
      withHybridDbAccessScope: fixture.withHybridDbAccessScope,
      getLancedbTable: () => null,
      getLancedbRuntime: async () => ({ table: null, readyState: "ready" }),
      getMemorySearchManager: async () => ({ manager: null, error: null }),
    },
    retrievalPolicy: {
      apiConfig: null,
      calcRealtimeConf: () => 0.8,
      syncIndexIfNeeded: () => null,
      categoryMap: {},
      generateEmbedding: async () => [],
      hybridSearch: async (_query, { topK }, runtime) => ({
        results: useCanonical ? await fixture.withHybridDbAccessScope(access =>
          fillCanonicalHybridResults(records.map(r => ({
            ...r, text: r.text.slice(0, 600), finalScore: 0.6, sources: ["fts"],
          })), topK, { ...access, onCanonical: runtime.onCanonical }).results
        ) : candidates.slice(0, topK),
        debug: {
          query_stripped: "5.20+ memory-engine compatibility",
          strict_count: 2,
          fallback_count: 0,
          post_rerank_topK: candidates.map(candidate => ({ id: candidate.id, score: candidate.final_score })),
        },
      }),
    },
    telemetry: {
      recordMemoryEvent: event => events.push(event),
    },
  });

  return { lifecycle, hooks, hybridRuntimeContext, events };
}


test("fill beyond withheld candidates and limit injection and reinforcement together", async () => {
  const records = Array.from({length: 8}, (_, i) => ({ id: "shared-prefix-000" + i }));
  for (const indexes of [[7], [3,4,5,6,7], [], [0,1,2,3,4,5,6,7]]) {
    const fixture = createFixture({records, attestIds: indexes.map(i => records[i].id)});
    try {
      const { lifecycle, hooks, events, hybridRuntimeContext } = hookFixture(fixture, records, {
        topK: 3, candidateTopK: 8,
      });
      lifecycle.register(hybridRuntimeContext);
      const result = await hooks.find(h => h.name === "before_prompt_build").handler({
        prompt: "5.20+ memory-engine compatibility", senderIsOwner: true, runId: "pool", sessionId: "s",
      }, {agentId: "edi", trigger: "user", runId: "pool", sessionId: "s"});
      const injected = events.filter(e => e.event_type === "memory_injected");
      assert.deepEqual(injected.map(e => e.metadata_json.original_rank), indexes.slice(0,3).map(i => i+1));
      assert.equal(events.filter(e => e.event_type === "memory_candidate_retrieved").length, 8);
      assert.deepEqual(records.filter(r => result?.prependContext?.includes(r.id)).map(r => r.id),
        indexes.slice(0,3).map(i => records[i].id));
      if (indexes.length) assert.deepEqual(lifecycle.turnState.getTurnState("pool").reinforcementAllowedExactIds,
        indexes.slice(0,3).map(i => records[i].id));
    } finally { fixture.close(); }
  }
});

test("late item needs its own V3, cannot borrow a sibling, stale source or revoked grant", async () => {
  const id = "late-episode";
  const prefix = i => "- [checkpoint-derived:v1 archive=" + "b".repeat(64) + " item=" + i + "] ";
  const text = prefix(1) + "kiwifruit " + "neutral ".repeat(100) + "\n" + prefix(2) + "Topic: zephyrneedle";
  const f = createFixture({ records: [{ id, text }], attestIds: [id] });
  try {
    const c = f.canonicalById.get(id);
    const row = f.candidateFor({ id, text: text.slice(0, 240) });
    async function run(query) {
      const matcher = createCardMatcher(query);
      const match = matcher.match(row, c);
      assert.equal(match.gate.inject, true);
      return evaluateDirectCardProductionBoundary({
        event: {senderIsOwner: true}, runtimeAgentScope: "edi", candidates: [row],
        matcher, matches: new WeakMap([[row, match]]), withHybridDbAccessScope: f.withHybridDbAccessScope,
      });
    }
    assert.equal((await run("kiwifruit")).selected.length, 1);
    assert.equal((await run("zephyrneedle")).selected.length, 0);
    const b = buildOwnerDisclosurePreview(c, "b".repeat(64) + ":2").binding;
    assertDisclosureAttestation(f.engineDb, b);
    assert.equal((await run("kiwifruit")).selected.length, 1);
    const result = await run("zephyrneedle");
    assert.equal(result.selected[0].card.summary, "zephyrneedle");
    assert.doesNotMatch(JSON.stringify(result), /kiwifruit|neutral|archive=/);
    revokeDisclosureAttestation(f.engineDb, b.attestation_id);
    assert.equal((await run("zephyrneedle")).selected.length, 0);
    const a = buildOwnerDisclosurePreview(c, "b".repeat(64) + ":1").binding;
    assertDisclosureAttestation(f.engineDb, a);
    revokeDisclosureAttestation(f.engineDb, a.attestation_id);
    assert.equal((await run("kiwifruit")).selected.length, 0);
    f.coreDb.prepare("UPDATE chunks SET text = ?").run(text + " changed");
    assert.equal((await run("kiwifruit")).capabilityResults[0].reason, "canonical_evidence_mismatch");
  } finally { f.close(); }
});

test("hook fills from rank four, reinforces a late V3 and reuses the same binding", async () => {
  const prefix = i => "- [checkpoint-derived:v1 archive=" + "c".repeat(64) + " item=" + i + "] ";
  const topic = "5.20+ memory-engine compatibility";
  const id = "0123456789abcdef".repeat(4);
  const records = ["one", "two", "three"].map(id => ({id, text: "irrelevant notes"}));
  records.push({id, text: prefix(1) + "hidden ".repeat(110) + "\n" + prefix(2) + topic + " supported"});
  const fixture = createFixture({records, attestIds: []});
  try {
    const c = fixture.canonicalById.get(id);
    const {binding} = buildOwnerDisclosurePreview(c, "c".repeat(64) + ":2");
    assertDisclosureAttestation(fixture.engineDb, binding);
    const { lifecycle, hooks, events, hybridRuntimeContext } = hookFixture(fixture, records, {
      topK: 3, candidateTopK: 8,
    }, true);
    lifecycle.register(hybridRuntimeContext);
    const hook = name => hooks.find(h => h.name === name).handler;
    const ctx = {agentId: "edi", trigger: "user", runId: "first", sessionId: "s"};
    const turn = runId => hook("before_prompt_build")({
      prompt: topic, senderIsOwner: true, ...ctx, runId,
    }, {...ctx, runId});
    const first = (await turn("first")).prependContext;
    assert.match(first, /compatibility supported/);
    assert.doesNotMatch(first, /archive=|hidden/);
    assert.equal(events.find(e => e.event_type === "memory_injected").metadata_json.original_rank, 4);
    await hook("before_agent_finalize")({lastAssistantMessage: "cited_memory_ids: " + JSON.stringify([id]), ...ctx}, ctx);
    assert.equal(events.filter(e => e.event_type === "memory_reinforced").length, 1);
    assert.equal((await turn("again")).prependContext, first);
    revokeDisclosureAttestation(fixture.engineDb, binding.attestation_id);
    assert.equal((await turn("revoked"))?.prependContext, undefined);
  } finally { fixture.close(); }
});

import { privateContent, operationalBlock, isBlocked, setDisclosureBlock } from "../../lib/recall/disclosure/owner-trust.js";
import { evaluateAutoRecallRuntimeGate } from "../../lib/recall/auto-recall-runtime-gate.js";
import { createOwnerDisclosureCommandHandler } from "../../lib/recall/disclosure/owner-disclosure-command.js";

const direct = {
  agentId: "main", trigger: "user", messageProvider: "webchat", sessionId: "synthetic", sessionKey: "agent:main:owner-trust",
  channelContext: { ownerTrustOrigin: "control_ui_direct_v1", chat: { type: "direct" } },
};
const ownerEvent = { senderIsOwner: true };
test("trust requires verified interactive route and never falls back to raw", () => {
  const config = { disclosurePolicyMode:"owner_trust", agentAllowlist:["main"], cardFirstRuntime:{ enabled:true } };
  const run = (ctx,event=ownerEvent,cfg=config) => evaluateAutoRecallRuntimeGate({ctx,event,config:cfg}).allowed;
  assert.equal(run(direct),true);
  for(const patch of [{sessionKey:"other"},{agentId:"edi"},{trigger:"cron"},{messageProvider:"telegram"},{chatType:"group"},
    {channelContext:{}},{channelContext:{...direct.channelContext,chat:{type:"group"}}}])
    assert.equal(run({...direct,...patch}),false);
  assert.equal(run(direct,{}),false);
  assert.equal(run(direct,ownerEvent,{...config,cardFirstRuntime:{enabled:false}}),false);
});

test("trust screens full source and distinguishes technical prose from logs", () => {
  for (const s of ["密码：abcd","API_KEY=sample","a@example.invalid","13800138000","Bearer abcdefghijklmn",
    "-----BEGIN PRIVATE KEY-----","#private","<!-- no-recall -->","银行卡号：4111111111111111","值班安排"])
    assert.ok(privateContent(s));
  assert.ok(!privateContent("讨论 API Key 和 password 轮换 /repo/file.js "+ "a".repeat(64)));
  assert.ok(!operationalBlock("解决 TypeError 和 warn 问题 2026-08-09 13:20:26"));
  for (const s of ["TypeError: invalid\n    at Object.foo","[ERROR] crash","stdout: raw","Traceback (most recent call last)"])
    assert.ok(operationalBlock(s));
});

test("trust follows block, reindex, unblock and revocation without issuing a grant",async t=>{
  const record={id:"a".repeat(64),text:"OpenClaw memory-engine 解决 TypeError 的经验"};
  const f=createFixture({records:[record],attestIds:[]});
  t.after(()=>f.close());
  f.engineDb.exec("UPDATE memory_confidence SET is_protected=1");
  const c=f.canonicalById.get(record.id);
  const command=createOwnerDisclosureCommandHandler({
    getCanonicalMemoryById:()=>({ok:true,memory:c}),
    withEngineDbReadonly:fn=>fn(f.engineDb),withEngineDbWritable:fn=>fn(f.engineDb),
  });
  const execute=async(op,owner=true)=>JSON.parse((await command({args:op+" "+record.id,
    isAuthorizedSender:true,senderIsOwner:owner})).text);
  const run=async(opts={})=>evaluateDirectCardProductionBoundary({
    event:ownerEvent,ctx:direct,runtimeAgentScope:"main",ownerTrust:true,
    candidates:[f.candidateFor(record)],matcher:{visible:()=>true},
    withHybridDbAccessScope:f.withHybridDbAccessScope,...opts});
  assert.equal((await run({ownerTrust:false})).selected.length,0);
  assert.equal((await run({ctx:{}})).selected.length,0);
  const pass=await run();
  assert.equal(pass.selected.length,1,JSON.stringify(pass.capabilityResults));
  assert.equal((await run({matcher:{visible:()=>false}})).selected.length,0);
  assert.equal(f.engineDb.prepare("SELECT count(*) n FROM disclosure_attestations").get().n,0);
  assert.equal((await execute("block",false)).ok,false);
  assert.equal((await execute("block")).do_not_disclose,true);
  assert.ok(isBlocked(f.engineDb,{...c,memory_id:"new-id"},true));
  assert.equal((await run()).selected.length,0);
  assert.equal((await execute("unblock")).do_not_disclose,false);
  assert.equal((await run()).selected.length,1);
  const binding=buildOwnerDisclosurePreview(c).binding;
  assertDisclosureAttestation(f.engineDb,binding,{now:100});
  revokeDisclosureAttestation(f.engineDb,binding.attestation_id,{now:101});
  assert.equal((await run()).selected.length,0);
  f.engineDb.exec("DROP TABLE disclosure_blocks");
  assert.equal((await run()).selected.length,0);
});

test("owner trust hook injects only on the verified UI turn and never on recovery", async t => {
  const topic = "5.20+ memory-engine compatibility";
  const id = "abcdef0123456789".repeat(4);
  const records = [{id, text: "- [checkpoint-derived:v1 archive=" + "c".repeat(64) +
    " item=2] " + topic + " supported"}];
  const fixture = createFixture({records,attestIds:[]});
  t.after(()=>fixture.close());
  fixture.engineDb.exec("UPDATE memory_confidence SET is_protected=1");
  const {lifecycle,hooks,hybridRuntimeContext} = hookFixture(fixture,records,{
    disclosurePolicyMode:"owner_trust",agentAllowlist:["main"],topK:3,candidateTopK:8,
  },true);
  lifecycle.register(hybridRuntimeContext);
  const before = hooks.find(h=>h.name==="before_prompt_build").handler;
  const run = (runId,ctx) => before({prompt:topic,senderIsOwner:true,runId}, {...ctx,runId});
  assert.equal((await run("recovery",{...direct,channelContext:undefined}))?.prependContext,undefined);
  const output = (await run("interactive",direct))?.prependContext;
  assert.match(output,/compatibility supported/);
  assert.match(output,/no current permission/);
  assert.doesNotMatch(output,/Owner-attested/);
  const c = fixture.canonicalById.get(id);
  setDisclosureBlock(fixture.engineDb,c,true);
  assert.ok(isBlocked(fixture.engineDb,{...c,memory_id:"another",content_ref:{content_hash:"changed"}},true));
  assert.equal((await run("blocked",direct))?.prependContext,undefined);
});

test("trust hides home directory names, deduplicates overlapping previews and rejects isolated Han pairs", async t=>{
  const records=["a","b"].map(x=>({id:x.repeat(64),text:"OpenClaw compatibility /home/exampleuser/demo"}));
  const f=createFixture({records,attestIds:[]});
  t.after(()=>f.close());
  f.engineDb.exec("UPDATE memory_confidence SET is_protected=1");
  const result=await evaluateDirectCardProductionBoundary({event:ownerEvent,ctx:direct,
    runtimeAgentScope:"main",ownerTrust:true,candidates:records.map((r,i)=>f.candidateFor(r,i)),
    matcher:{visible:()=>true},withHybridDbAccessScope:f.withHybridDbAccessScope});
  assert.equal(result.selected.length,1);
  assert.doesNotMatch(JSON.stringify(result.selected),/exampleuser/);
  const m=createCardMatcher("恢复配置".repeat(25)+"保持");
  assert.equal(m.visible(f.candidateFor(records[0]),{title:"保持",summary:"历史条约"},false,true),false);
});
