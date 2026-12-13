import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { insertMemoryEvent } from "../lib/db/events.js";
import { ensureMemoryEngineTables } from "../lib/db/schema.js";

import { createMemoryEngineExecute } from "../lib/tools/memory-engine-actions.js";

function createBaseRuntime(overrides = {}) {
  return {
    api: { config: {} },
    autoRouteCategory: () => "raw_log",
    dateStrInTimeZone: () => "2026-07-26",
    SMART_ADD_TIME_ZONE: "Asia/Shanghai",
    resolve: path.posix.resolve,
    WORKSPACE: "/tmp/ws/",
    SMART_ADD_DIR: "memory/smart-add",
    buildSmartAddFingerprint: () => "fingerprint",
    appendSmartAdd: async () => ({ appended: true }),
    syncIndexIfNeeded: async () => ({ synced: true }),
    catParams: () => ({ conf: 0.5, tau: 7 }),
    withDb: () => {
      throw new Error("unexpected DB access");
    },
    getLancedbTable: () => null,
    generateEmbedding: async () => [],
    recordMemoryEvent: () => {},
    getMemorySearchManager: async () => ({ manager: null }),
    calcRealtimeConf: () => 0,
    existsSync: () => false,
    readFileSync: () => "",
    KG_PATH: "/tmp/ws/knowledge-graph.json",
    resolvePrefixes: () => [],
    batchReinforce: () => 0,
    CATEGORY_MAP: {},
    calcTau: () => 0,
    ...overrides,
  };
}

test("memory_engine.archive commits exactly one event with a separate telemetry connection available", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "memory-engine-archive-"));
  const dbPath = path.join(root, "engine.sqlite");
  const engine = new Database(dbPath, { timeout: 10 });
  const telemetry = new Database(dbPath, { timeout: 10 });
  try {
    ensureMemoryEngineTables(engine);
    engine.prepare(`
      INSERT INTO memory_confidence (chunk_id, confidence, last_confidence_update, category)
      VALUES ('ordinary', 0, 1, 'raw_log')
    `).run();
    const telemetryFailures = [];
    const execute = createMemoryEngineExecute(createBaseRuntime({
      withEngineDb: fn => fn(engine),
      calcTau: () => 7,
      recordMemoryEvent(event) {
        try {
          insertMemoryEvent(telemetry, event);
        } catch (error) {
          telemetryFailures.push(error.code);
        }
      },
    }));
    const archive = () => execute("archive", { action: "archive" });
    assert.deepEqual((await archive()).ids, ["ordinary"]);
    assert.deepEqual(telemetryFailures, []);
    assert.deepEqual((await archive()).ids, []);
    assert.deepEqual(engine.prepare("SELECT memory_id, event_type FROM memory_events").all(), [
      { memory_id: "ordinary", event_type: "memory_archived" },
    ]);

    engine.prepare("UPDATE memory_confidence SET is_archived = 0").run();
    engine.exec(`
      CREATE TRIGGER reject_archive_event BEFORE INSERT ON memory_events
      BEGIN SELECT RAISE(ABORT, 'archive event rejected'); END;
    `);
    const result = await archive();
    assert.match(result.error, /archive event rejected/);
    assert.equal(engine.prepare("SELECT is_archived FROM memory_confidence").get().is_archived, 0);
    assert.equal(engine.prepare("SELECT COUNT(*) AS count FROM memory_events").get().count, 1);
  } finally {
    telemetry.close();
    engine.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("memory_engine.add reports failed when source persistence throws", async () => {
  let engineCalls = 0;
  const execute = createMemoryEngineExecute(createBaseRuntime({
    appendSmartAdd: async () => {
      throw new Error("source unavailable");
    },
    withCoreDb: fn => fn({
      prepare(sql) {
        assert.match(String(sql), /SELECT id FROM chunks WHERE path = \? ORDER BY id ASC/);
        return { all: () => [] };
      },
    }),
    withEngineDb: () => {
      engineCalls += 1;
      throw new Error("Engine must not be queried after source failure");
    },
  }));

  const result = await execute("add-source-failure", {
    action: "add",
    text: "source persistence fails",
  });

  assert.equal(result.success, false);
  assert.equal(result.error, "source_persistence_failed");
  assert.equal(result.canonical_written, false);
  assert.equal(result.derived_state, "failed");
  assert.equal(result.needs_reconcile, false);
  assert.equal(result.derived_error, "source unavailable");
  assert.equal(engineCalls, 0);
});

test("memory_engine.add reports canonical success when sync fails", async () => {
  let dbCalls = 0;
  const execute = createMemoryEngineExecute(createBaseRuntime({
    appendSmartAdd: async () => ({
      appended: true,
      sync: { ok: false, error: "sync unavailable" },
    }),
    withDb: () => {
      dbCalls += 1;
      throw new Error("DB should not be queried after sync failure");
    },
    withCoreDb: fn => fn({
      prepare(sql) {
        assert.match(String(sql), /SELECT id FROM chunks WHERE path = \? ORDER BY id ASC/);
        return { all: () => [] };
      },
    }),
  }));

  const result = await execute("add-sync-failure", {
    action: "add",
    text: "canonical content survives sync failure",
  });

  assert.equal(dbCalls, 0);
  assert.equal(result.success, true);
  assert.equal(result.canonical_written, true);
  assert.equal(result.derived_state, "pending");
  assert.equal(result.needs_reconcile, true);
  assert.equal(result.reconcile_reason, "sync_failed");
  assert.equal(result.sync.error, "sync unavailable");
});

test("memory_engine.add keeps Engine metadata and reports partial success when LanceDB fails", async () => {
  const sqlSeen = [];
  const events = [];
  let confidenceInserts = 0;
  let coreRows = [];
  const db = {
    prepare(sql) {
      const normalized = String(sql);
      sqlSeen.push(normalized);
      if (normalized.includes("SELECT id FROM chunks WHERE path = ?")) {
        return { all: () => [{ id: "chunk-1" }] };
      }
      if (normalized.includes("SELECT 1 FROM memory_confidence WHERE chunk_id = ?")) {
        return { get: () => undefined };
      }
      if (normalized.includes("INSERT INTO memory_confidence")) {
        return {
          run() {
            confidenceInserts += 1;
            return { changes: 1 };
          },
        };
      }
      throw new Error(`unexpected SQL: ${normalized}`);
    },
    transaction(fn) {
      return () => fn();
    },
  };

  const execute = createMemoryEngineExecute(createBaseRuntime({
    appendSmartAdd: async options => ({
      appended: true,
      sync: await options.syncRunner(),
    }),
    syncIndexIfNeeded: async () => {
      coreRows = [{ id: "chunk-1" }];
      return { synced: true };
    },
    withCoreDb: fn => fn({
      prepare(sql) {
        const normalized = String(sql);
        sqlSeen.push(normalized);
        if (normalized.includes("SELECT id FROM chunks WHERE path = ?")) {
          return { all: () => coreRows };
        }
        throw new Error(`unexpected Core SQL: ${normalized}`);
      },
    }),
    withEngineDb: fn => fn(db),
    getLancedbTable: () => ({
      async schema() { return { fields: [{ name: "embedding_fingerprint" }] }; },
      query() {
        const query = {
          where() { return query; },
          select() { return query; },
          limit() { return query; },
          async toArray() { return []; },
        };
        return query;
      },
      add: async () => {
        throw new Error("vector offline");
      },
    }),
    getCanonicalMemoryById: () => ({
      ok: true,
      memory: {
        memory_id: "chunk-1",
        canonical_id: "cmem:core:chunk-1",
        source: { text: "canonical content survives vector failure" },
        content_ref: { content_hash: "sha256:canonical-content" },
      },
    }),
    generateEmbedding: async () => [0.1, 0.2],
    recordMemoryEvent: event => events.push(event),
  }));

  const result = await execute("add-vector-failure", {
    action: "add",
    text: "canonical content survives vector failure",
  });

  assert.equal(result.success, true);
  assert.equal(result.canonical_written, true);
  assert.equal(result.chunks_added, 1);
  assert.equal(result.derived_state, "partial");
  assert.equal(result.needs_reconcile, true);
  assert.equal(result.reconcile_reason, "vector_pending");
  assert.equal(result.vector_error, "vector offline");
  assert.equal(confidenceInserts, 1);
  assert.equal(sqlSeen.some(sql => sql.includes("DELETE FROM memory_confidence")), false);
  assert.equal(events.length, 1);
  assert.equal(events[0].metadata_json.derived_state, "partial");
});
