const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const Database = require("better-sqlite3");
const lance = require("@lancedb/lancedb");
const { runLanceRepair } = require("../lib/lance-repair.cjs");
const { ensureStableMemoryIdentityTables, assignStableMemoryIdentity, embeddingFingerprint, DEFAULT_EMBEDDING_MODEL } = require("../lib/db/stable-memory-identity.cjs");

async function fixture({ long = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "memory-lance-repair-"));
  const paths = { coreDbPath: join(root, "core.sqlite"), engineDbPath: join(root, "engine.sqlite"), lancedbDir: join(root, "lance") };
  const core = new Database(paths.coreDbPath), engine = new Database(paths.engineDbPath);
  core.exec("CREATE TABLE chunks (id TEXT PRIMARY KEY, path TEXT, source TEXT, start_line INTEGER, end_line INTEGER, hash TEXT, model TEXT, text TEXT, embedding TEXT, updated_at INTEGER)");
  engine.exec("CREATE TABLE memory_confidence (chunk_id TEXT PRIMARY KEY, initial_confidence REAL DEFAULT 0.5, confidence REAL DEFAULT 0.5, last_confidence_update INTEGER, base_tau REAL DEFAULT 7, hit_count INTEGER DEFAULT 0, is_archived INTEGER DEFAULT 0, is_protected INTEGER DEFAULT 0, conflict_flag INTEGER DEFAULT 0, category TEXT DEFAULT 'raw_log')");
  ensureStableMemoryIdentityTables(engine, { addConfidenceColumns: true });
  for (const id of ["a", "b", "legacy"]) {
    const text = long && id === "b" ? "x".repeat(2501) : "memory body " + id;
    core.prepare("INSERT INTO chunks VALUES (?, ?, 'memory', 1, 2, 'fixture', ?, ?, ?, ?)").run(id, "memory/smart-add/" + id + ".md", DEFAULT_EMBEDDING_MODEL, text, JSON.stringify([0.1, 0.2, 0.3]), Date.now());
    assignStableMemoryIdentity(engine, { chunkId: id, path: "memory/smart-add/" + id + ".md", text, entityId: "entity-" + id, state: id === "legacy" ? "unknown_legacy" : "active" });
  }
  const db = await lance.connect(paths.lancedbDir);
  const table = await db.createTable("chunks", [
    { id: "a", text: "stale", vector: [1, -1, 1], timestamp: 1 },
    { id: "legacy", text: "untouched", vector: [8, 8, 8], timestamp: 2 },
  ]);
  const close = () => { core.close(); engine.close(); rmSync(root, { recursive: true, force: true }); };
  return { root, paths, core, engine, table, close };
}

async function repairedFixture() {
  const f = await fixture();
  const seeded = await runLanceRepair({ paths: f.paths, apply: true });
  assert.equal(seeded.complete, true, JSON.stringify(seeded.errors));
  f.table = await freshTable(f);
  return f;
}

async function freshTable(f) {
  return (await lance.connect(f.paths.lancedbDir)).openTable("chunks");
}

function setCoreEmbedding(f, id, vector) {
  f.core.prepare("UPDATE chunks SET embedding = ? WHERE id = ?")
    .run(vector == null ? null : JSON.stringify(vector), id);
}

function trustedFingerprint(f, id) {
  return f.engine.prepare("SELECT embedding_fingerprint FROM memory_identity WHERE entity_id = ?")
    .get("entity-" + id).embedding_fingerprint;
}

function assertTrustedConflict(result) {
  assert.equal(result.status, "failed");
  assert.equal(result.complete, false);
  assert.ok(result.errors.some(item => /trusted identity fingerprint conflicts with canonical embedding/.test(item.error)));
}

test("Core cache reuse requires exact input and model", async () => {
  const f = await fixture({ long: true });
  try {
    const { readCoreEmbeddingForProjection } = require("../lib/canonical/core-embedding.cjs");
    assert.deepEqual(readCoreEmbeddingForProjection(f.core, "a", "memory body a"), [0.1, 0.2, 0.3]);
    assert.equal(readCoreEmbeddingForProjection(f.core, "a", "different text"), null);
    assert.equal(readCoreEmbeddingForProjection(f.core, "a", "memory body a", "wrong-model"), null);
    assert.equal(readCoreEmbeddingForProjection(f.core, "b", "x".repeat(2000)), null);
    const { parseArgs } = require("../bin/repair-lance.cjs");
    assert.throws(() => parseArgs(["--max-writes", "--apply"]), /numeric/);
    assert.throws(() => parseArgs(["--unexpected"]), /Unknown/);
  } finally { f.close(); }
});

test("fingerprints use persisted Float32 precision", () => {
  assert.equal(embeddingFingerprint([0.1, -0.2, 0.3]), embeddingFingerprint(Float32Array.from([0.1, -0.2, 0.3])));
});

test("old schema preview is readonly; bounded repair resumes and is idempotent", async () => {
  const f = await fixture();
  try {
    const coreBefore = f.core.prepare("SELECT * FROM chunks ORDER BY id").all();
    const version = await f.table.version();
    const preview = await runLanceRepair({ paths: f.paths });
    assert.equal(preview.pending_before, 2);
    assert.equal(preview.actions.insert, 1);
    assert.equal(preview.actions.replace_vector, 1);
    assert.equal(await f.table.version(), version);
    assert.equal(f.engine.prepare("SELECT COUNT(*) AS n FROM memory_identity WHERE embedding_fingerprint IS NOT NULL").get().n, 0);
    const first = await runLanceRepair({ paths: f.paths, apply: true, maxWrites: 1 });
    assert.equal(first.repaired, 1);
    assert.equal(first.pending_after, 1);
    assert.equal(first.budget_deferred, 1);
    const second = await runLanceRepair({ paths: f.paths, apply: true });
    assert.equal(second.complete, true);
    assert.equal(second.storage.lance_verified, 2);
    assert.equal(second.storage.lance_rows, 3);
    const lastVersion = await f.table.version();
    const third = await runLanceRepair({ paths: f.paths, apply: true });
    assert.equal(third.repaired, 0);
    assert.equal(await f.table.version(), lastVersion);
    const fresh = await (await lance.connect(f.paths.lancedbDir)).openTable("chunks");
    const legacy = await fresh.query().where("id = 'legacy'").toArray();
    assert.deepEqual(Array.from(legacy[0].vector), [8, 8, 8]);
    assert.equal(legacy[0].embedding_fingerprint, null);
    assert.equal(f.engine.prepare("SELECT embedding_fingerprint FROM memory_identity WHERE state = 'unknown_legacy'").get().embedding_fingerprint, null);
    assert.deepEqual(f.core.prepare("SELECT * FROM chunks ORDER BY id").all(), coreBefore);
  } finally { f.close(); }
});

test("trusted Lance members verify before Core drift and remain untouched in preview and apply", async () => {
  const f = await repairedFixture();
  const driftedCoreVector = [0.9, 0.8, 0.7];
  let providerCalls = 0;
  try {
    const trusted = trustedFingerprint(f, "a");
    assert.equal(trusted, embeddingFingerprint([0.1, 0.2, 0.3]));
    const coreDriftFingerprint = embeddingFingerprint(driftedCoreVector);
    assert.notEqual(coreDriftFingerprint, trusted);
    setCoreEmbedding(f, "a", driftedCoreVector);

    const version = await f.table.version();
    const preview = await runLanceRepair({ paths: f.paths });
    assert.equal(preview.complete, true);
    assert.equal(preview.verified_before, 2);
    assert.equal(preview.pending_before, 0);
    assert.equal(preview.core_vector_drift, 1);
    assert.deepEqual(preview.actions, { insert: 0, replace_vector: 0, metadata: 0 });
    assert.equal(preview.provider_needed, 0);
    assert.equal(preview.errors.length, 0);
    assert.equal(await f.table.version(), version);

    const applied = await runLanceRepair({
      paths: f.paths,
      apply: true,
      allowProvider: true,
      maxProviderCalls: 1,
      embedText: async () => { providerCalls++; return driftedCoreVector; },
    });
    assert.equal(applied.complete, true);
    assert.equal(applied.verified_before, 2);
    assert.equal(applied.core_vector_drift, 1);
    assert.equal(applied.repaired, 0);
    assert.equal(applied.rows_written, 0);
    assert.equal(applied.provider_calls, 0);
    assert.equal(providerCalls, 0);
    assert.equal(await f.table.version(), version);
    assert.equal(trustedFingerprint(f, "a"), trusted);
    assert.deepEqual(JSON.parse(f.core.prepare("SELECT embedding FROM chunks WHERE id = 'a'").get().embedding), driftedCoreVector);
    const [member] = await f.table.query().where("id = 'a'").toArray();
    assert.equal(member.embedding_fingerprint, trusted);
    assert.equal(embeddingFingerprint(Array.from(member.vector)), trusted);
  } finally { f.close(); }
});

test("matching Engine, Lance and Core fingerprints report zero Core drift", async () => {
  const f = await repairedFixture();
  try {
    const preview = await runLanceRepair({ paths: f.paths });
    assert.equal(preview.complete, true);
    assert.equal(preview.verified_before, 2);
    assert.equal(preview.core_vector_drift, 0);
    assert.equal(preview.pending_before, 0);
  } finally { f.close(); }
});

test("a missing or unusable Core cache vector is not counted as drift when Lance is trusted", async () => {
  const f = await repairedFixture();
  try {
    for (const embedding of [null, "not-json", JSON.stringify([0.1])]) {
      f.core.prepare("UPDATE chunks SET embedding = ? WHERE id = 'a'").run(embedding);
      const preview = await runLanceRepair({ paths: f.paths });
      assert.equal(preview.complete, true);
      assert.equal(preview.verified_before, 2);
      assert.equal(preview.core_vector_drift, 0);
      assert.equal(preview.provider_needed, 0);
    }
  } finally { f.close(); }
});

test("a missing Lance member is repaired when the Core cache matches its trusted fingerprint", async () => {
  const f = await repairedFixture();
  try {
    await f.table.delete("id = 'a'");
    const preview = await runLanceRepair({ paths: f.paths });
    assert.equal(preview.verified_before, 1);
    assert.equal(preview.pending_before, 1);
    assert.equal(preview.actions.insert, 1);
    assert.equal(preview.provider_needed, 0);
    assert.equal(preview.core_vector_drift, 0);
    assert.equal(preview.errors.length, 0);

    const applied = await runLanceRepair({ paths: f.paths, apply: true });
    assert.equal(applied.complete, true);
    assert.equal(applied.repaired, 1);
    assert.equal(applied.rows_written, 1);
    assert.equal(applied.provider_calls, 0);
    assert.equal(applied.core_vector_drift, 0);
    assert.equal((await (await freshTable(f)).query().where("id = 'entity-a'").toArray()).length, 1);
  } finally { f.close(); }
});

test("a missing Lance member with a conflicting Core cache remains a failure", async () => {
  const f = await repairedFixture();
  const driftedCoreVector = [0.9, 0.8, 0.7];
  try {
    await f.table.delete("id = 'a'");
    setCoreEmbedding(f, "a", driftedCoreVector);
    const trusted = trustedFingerprint(f, "a");
    const version = await f.table.version();

    const preview = await runLanceRepair({ paths: f.paths });
    assertTrustedConflict(preview);
    assert.equal(preview.core_vector_drift, 0);
    assert.equal(preview.verified_before, 1);

    const applied = await runLanceRepair({ paths: f.paths, apply: true });
    assertTrustedConflict(applied);
    assert.equal(applied.repaired, 0);
    assert.equal(await f.table.version(), version);
    assert.equal(trustedFingerprint(f, "a"), trusted);
  } finally { f.close(); }
});

test("a damaged Lance member with a conflicting Core cache remains a failure", async () => {
  const f = await repairedFixture();
  try {
    await f.table.update({ where: "id = 'a'", values: { vector: [9, 9, 9] } });
    setCoreEmbedding(f, "a", [0.9, 0.8, 0.7]);
    const version = await f.table.version();

    const preview = await runLanceRepair({ paths: f.paths });
    assertTrustedConflict(preview);
    assert.equal(preview.core_vector_drift, 0);
    assert.equal(preview.storage.lance_conflicts, 1);

    const applied = await runLanceRepair({ paths: f.paths, apply: true });
    assertTrustedConflict(applied);
    assert.equal(applied.repaired, 0);
    assert.equal(applied.rows_written, 0);
    assert.equal(await f.table.version(), version);
  } finally { f.close(); }
});

test("a Lance content hash mismatch is repaired rather than counted as verified", async () => {
  const f = await repairedFixture();
  try {
    await f.table.update({ where: "id = 'a'", values: { source_content_hash: "stale-content-hash" } });
    const preview = await runLanceRepair({ paths: f.paths });
    assert.equal(preview.verified_before, 1);
    assert.equal(preview.core_vector_drift, 0);
    assert.equal(preview.pending_before, 1);
    assert.equal(preview.actions.metadata, 1);

    const applied = await runLanceRepair({ paths: f.paths, apply: true });
    assert.equal(applied.complete, true);
    assert.equal(applied.repaired, 1);
    const [repairedMember] = await (await freshTable(f)).query().where("id = 'a'").toArray();
    assert.notEqual(repairedMember.source_content_hash, "stale-content-hash");
  } finally { f.close(); }
});

test("a Lance content hash mismatch with a conflicting Core cache remains a failure", async () => {
  const f = await repairedFixture();
  try {
    await f.table.update({ where: "id = 'a'", values: { source_content_hash: "stale-content-hash" } });
    setCoreEmbedding(f, "a", [0.9, 0.8, 0.7]);
    const version = await f.table.version();

    const preview = await runLanceRepair({ paths: f.paths });
    assertTrustedConflict(preview);
    assert.equal(preview.verified_before, 1);
    assert.equal(preview.core_vector_drift, 0);

    const applied = await runLanceRepair({ paths: f.paths, apply: true });
    assertTrustedConflict(applied);
    assert.equal(applied.repaired, 0);
    assert.equal(applied.rows_written, 0);
    assert.equal(await f.table.version(), version);
  } finally { f.close(); }
});

test("an identity embedding model mismatch remains a failure", async () => {
  const f = await repairedFixture();
  try {
    f.engine.prepare("UPDATE memory_identity SET embedding_model = 'other-model' WHERE entity_id = 'entity-a'").run();
    const version = await f.table.version();
    const preview = await runLanceRepair({ paths: f.paths });
    assert.equal(preview.status, "failed");
    assert.ok(preview.errors.some(item => /identity embedding model mismatch/.test(item.error)));
    assert.equal(preview.core_vector_drift, 0);

    const applied = await runLanceRepair({ paths: f.paths, apply: true });
    assert.equal(applied.status, "failed");
    assert.equal(applied.repaired, 0);
    assert.equal(await f.table.version(), version);
  } finally { f.close(); }
});

test("one invalid member prevents verification of multiple Lance members", async () => {
  const f = await repairedFixture();
  try {
    const [member] = await f.table.query().where("id = 'a'").toArray();
    await f.table.add([{
      id: "entity-a",
      text: member.text,
      vector: Array.from(member.vector),
      timestamp: member.timestamp,
      doc_uuid: member.doc_uuid ?? null,
      embedding_fingerprint: member.embedding_fingerprint,
      source_content_hash: "invalid-content-hash",
    }]);
    setCoreEmbedding(f, "a", [0.9, 0.8, 0.7]);
    const version = await f.table.version();

    const preview = await runLanceRepair({ paths: f.paths });
    assertTrustedConflict(preview);
    assert.equal(preview.verified_before, 1);
    assert.equal(preview.core_vector_drift, 0);

    const applied = await runLanceRepair({ paths: f.paths, apply: true });
    assertTrustedConflict(applied);
    assert.equal(applied.repaired, 0);
    assert.equal(await f.table.version(), version);
  } finally { f.close(); }
});

test("status awaits cold Lance initialization and distinguishes a timeout", async () => {
  const f = await fixture();
  try {
    await runLanceRepair({ paths: f.paths, apply: true });
    const table = await (await lance.connect(f.paths.lancedbDir)).openTable("chunks");
    const { createMemoryEngineExecute } = require("../lib/tools/memory-engine-actions.js");
    const runtime = { withCoreDb: fn => fn(f.core), withEngineDb: fn => fn(f.engine), getLancedbTable: () => null };
    let waits = 0;
    const execute = createMemoryEngineExecute({ ...runtime, getLancedbRuntime: async ({ timeoutMs }) => {
      waits++;
      assert.equal(timeoutMs, 3000);
      return { table, readyState: "ready", initError: null, timedOut: false };
    } });
    const status = await execute("cold-status", { action: "status" });
    assert.equal(waits, 1);
    assert.equal(status.lance_available, true);
    assert.equal(status.lance_verified, 2);
    const timedOut = await createMemoryEngineExecute({ ...runtime, getLancedbRuntime: async () =>
      ({ table: null, readyState: "pending", timedOut: true }) })("pending-status", { action: "status" });
    assert.equal(timedOut.lance_available, false);
    assert.equal(timedOut.lance_error, "initialization_timeout");
    assert.equal(timedOut.lance_verified, undefined);
  } finally { f.close(); }
});

test("actual vector corruption cannot pass via matching metadata", async () => {
  const f = await fixture();
  try {
    await runLanceRepair({ paths: f.paths, apply: true });
    await f.table.update({ where: "id = 'a'", values: { vector: [9, 9, 9] } });
    const preview = await runLanceRepair({ paths: f.paths });
    assert.equal(preview.storage.lance_conflicts, 1);
    assert.equal(preview.actions.replace_vector, 1);
    const repaired = await runLanceRepair({ paths: f.paths, apply: true });
    assert.equal(repaired.complete, true);
    assert.equal(repaired.repaired, 1);
    f.engine.prepare("UPDATE memory_identity SET embedding_fingerprint = 'sha256:wrong' WHERE entity_id = 'entity-a'").run();
    const conflict = await runLanceRepair({ paths: f.paths, apply: true });
    assert.equal(conflict.status, "failed");
    assert.equal(conflict.repaired, 0);
    assert.match(conflict.errors[0].error, /trusted identity fingerprint/);
  } finally { f.close(); }
});

test("a metadata commit failure resumes from the written Lance row without duplicates", async () => {
  const f = await fixture();
  try {
    f.engine.exec("CREATE TRIGGER fail_metadata BEFORE UPDATE ON memory_identity BEGIN SELECT RAISE(FAIL, 'fixture metadata failure'); END");
    await assert.rejects(runLanceRepair({ paths: f.paths, apply: true }), /fixture metadata failure/);
    f.engine.exec("DROP TRIGGER fail_metadata");
    const resumed = await runLanceRepair({ paths: f.paths, apply: true });
    assert.equal(resumed.complete, true);
    assert.equal(resumed.storage.lance_rows, 3);
    assert.equal(resumed.actions.insert, 0);
    assert.equal(resumed.provider_calls, 0);
  } finally { f.close(); }
});

test("provider use is explicit, bounded and skipped on rerun", async () => {
  const f = await fixture({ long: true });
  let calls = 0;
  const embedText = async text => { calls++; assert.equal(text.length, 2000); return [0.3, 0.2, 0.1]; };
  try {
    const preview = await runLanceRepair({ paths: f.paths, embedText });
    assert.equal(preview.provider_needed, 1);
    assert.equal(calls, 0);
    const deferred = await runLanceRepair({ paths: f.paths, apply: true, embedText });
    assert.equal(deferred.provider_deferred, 1);
    assert.equal(deferred.complete, false);
    assert.equal(calls, 0);
    const complete = await runLanceRepair({ paths: f.paths, apply: true, allowProvider: true, maxProviderCalls: 1, embedText });
    assert.equal(complete.complete, true);
    assert.equal(calls, 1);
    const again = await runLanceRepair({ paths: f.paths, apply: true, allowProvider: true, embedText });
    assert.equal(again.complete, true);
    assert.equal(again.repaired, 0);
    assert.equal(calls, 1);
  } finally { f.close(); }
});
