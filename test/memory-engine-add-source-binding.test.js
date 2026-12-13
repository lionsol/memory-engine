import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";

import { appendSmartAdd } from "../smart-add.js";
import { ensureMemoryEngineTables } from "../lib/db/schema.js";
import { insertMemoryEvent } from "../lib/db/events.js";
import { createMemoryEngineExecute } from "../lib/tools/memory-engine-actions.js";
import { parseCanonicalSmartAddBlocks } from "../lib/checkpoint/smart-add-entry-identity.js";
import { buildSmartAddFingerprint } from "../lib/smart-add-entry-contract.cjs";
import { catParams } from "../lib/memory-confidence.js";

function createFixture(t, { simultaneous = false, crossing = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "memory-add-binding-"));
  const path = "memory/smart-add/2026-12-13.md";
  const file = join(root, path);
  const core = new Database(join(root, "core.sqlite"));
  const engine = new Database(join(root, "engine.sqlite"));
  const vectors = new Map();
  const events = [];
  const forceRequests = [];
  let rejectVector = false;
  let rejectSync = false;
  let rejectEvent = false;
  let indexedBodyLines = null;
  let vectorAttempts = 0;
  core.exec(`CREATE TABLE chunks (
    id TEXT PRIMARY KEY, path TEXT, text TEXT, start_line INTEGER, end_line INTEGER
  )`);
  ensureMemoryEngineTables(engine);
  t.after(() => {
    engine.close();
    core.close();
    rmSync(root, { recursive: true, force: true });
  });

  function rebuildIndex() {
    const source = readFileSync(file, "utf8");
    const lines = source.split("\n");
    const entries = parseCanonicalSmartAddBlocks(source);
    core.prepare("DELETE FROM chunks").run();
    const insert = core.prepare("INSERT INTO chunks VALUES (?, ?, ?, ?, ?)");
    for (const entry of entries) {
      if (indexedBodyLines === null) {
        insert.run(entry.category, path, entry.raw, entry.startLine, entry.endLine);
        continue;
      }
      insert.run(`${entry.category}-title`, path, lines[entry.startLine - 1], entry.startLine, entry.startLine);
      const first = lines.indexOf("First fact");
      for (let i = 0; i < indexedBodyLines; i += 1) {
        const line = first + i;
        insert.run(`${entry.category}-body-${i}`, path, lines[line], line + 1, line + 1);
      }
    }
    if (crossing && entries.length === 2) {
      const start = entries[0].endLine - 1;
      const end = entries[1].startLine + 2;
      insert.run("mixed", path, lines.slice(start - 1, end).join("\n"), start, end);
    }
  }

  let arrivals = 0;
  const ready = Promise.withResolvers();
  const lance = {
    async schema() { return { fields: [{ name: "embedding_fingerprint" }] }; },
    query() {
      let ids = [];
      return {
        where(expression) {
          ids = [...expression.matchAll(/'([^']+)'/g)].map(match => match[1]);
          return this;
        },
        select() { return this; },
        limit() { return this; },
        async toArray() { return ids.filter(id => vectors.has(id)).map(id => vectors.get(id)); },
      };
    },
    async add(rows) {
      vectorAttempts += 1;
      if (rejectVector) throw new Error("vector offline");
      for (const row of rows) {
        assert.equal(vectors.has(row.id), false);
        vectors.set(row.id, row);
      }
    },
  };

  const createExecute = () => createMemoryEngineExecute({
    api: { config: {} },
    autoRouteCategory: (_text, { category }) => category,
    dateStrInTimeZone: () => "2026-12-13",
    SMART_ADD_TIME_ZONE: "Asia/Shanghai",
    resolve,
    WORKSPACE: root,
    SMART_ADD_DIR: "memory/smart-add",
    buildSmartAddFingerprint,
    appendSmartAdd,
    async syncIndexIfNeeded(_reason, { force = false, backfillPaths = [] } = {}) {
      forceRequests.push({ force, backfillPaths });
      if (rejectSync) return { synced: false, ok: false, reason: "manager_unavailable" };
      arrivals += 1;
      if (!simultaneous || arrivals === 2) {
        rebuildIndex();
        ready.resolve();
      }
      await ready.promise;
      return { synced: true };
    },
    catParams,
    withCoreDb: fn => fn(core),
    withEngineDb: fn => fn(engine),
    getLancedbTable: () => lance,
    embeddingDimension: 2,
    getCanonicalMemoryById: id => ({ ok: true, memory: { memory_id: id } }),
    projectCanonicalMemoryToVectorProjection: memory => ({ memory_id: memory.memory_id, embedding_input: memory.memory_id }),
    materializeCanonicalLanceRow: projection => ({ id: projection.memory_id }),
    generateEmbedding: async () => [0.4, 0.8],
    recordMemoryEvent(event, options) {
      if (rejectEvent) return false;
      if (insertMemoryEvent(engine, event, options).changes > 0) events.push(event);
      return true;
    },
  });

  return {
    createExecute, file, engine, events, vectors, forceRequests,
    setRejectVector: value => { rejectVector = value; },
    setSyncFailure: value => { rejectSync = value; },
    setEventFailure: value => { rejectEvent = value; },
    setIndexedBodyLines: value => { indexedBodyLines = value; },
    vectorAttempts: () => vectorAttempts,
  };
}

test("concurrent Add binds each Core chunk to its own Smart Add entry", async t => {
  const fixture = createFixture(t, { simultaneous: true, crossing: true });
  const execute = fixture.createExecute();
  const results = await Promise.all([
    execute("protected", { action: "add", text: "Protected note", category: "raw_log", protected: true }),
    execute("ordinary", { action: "add", text: "Ordinary preference", category: "preference" }),
  ]);

  for (const result of results) {
    assert.equal(result.chunks_added, 1);
    assert.equal(result.reconcile_reason, "entry_identity_ambiguous");
  }
  assert.deepEqual(fixture.engine.prepare(
    "SELECT chunk_id, category, is_protected FROM memory_confidence ORDER BY chunk_id",
  ).all(), [
    { chunk_id: "preference", category: "preference", is_protected: 0 },
    { chunk_id: "raw_log", category: "raw_log", is_protected: 1 },
  ]);
  assert.deepEqual([...fixture.vectors.keys()].sort(), ["preference", "raw_log"]);
  assert.deepEqual(fixture.events.map(event => event.memory_id).sort(), ["preference", "raw_log"]);
});

test("identical concurrent Add calls share one canonical entry and vector", async t => {
  const fixture = createFixture(t);
  const execute = fixture.createExecute();
  const args = { action: "add", text: "Same request", category: "raw_log" };
  const results = await Promise.all([execute("a", args), execute("b", args)]);
  assert.equal(results[0].lance_written, 1);
  assert.equal(results[1].deduped, true);
  assert.equal(results[1].lance_existing, 1);
  assert.equal(fixture.vectorAttempts(), 1);
  assert.equal(fixture.events.length, 1);
});

test("metadata and partial body chunks stay pending until the complete body is indexed", async t => {
  const fixture = createFixture(t);
  const args = { action: "add", text: "First fact\nSecond fact", category: "raw_log" };

  fixture.setIndexedBodyLines(0);
  const headerOnly = await fixture.createExecute()("header-only", args);
  assert.equal(headerOnly.derived_state, "pending");
  assert.equal(headerOnly.reconcile_reason, "entry_body_incomplete");
  assert.equal(headerOnly.needs_reconcile, true);

  fixture.setIndexedBodyLines(1);
  const partialBody = await fixture.createExecute()("partial", args);
  assert.equal(partialBody.reconcile_reason, "entry_body_incomplete");
  assert.equal(fixture.vectorAttempts(), 0);
  assert.equal(fixture.events.length, 0);

  fixture.setIndexedBodyLines(2);
  const complete = await fixture.createExecute()("complete", args);
  assert.equal(complete.deduped, true);
  assert.equal(complete.derived_state, "committed");
  assert.equal(complete.needs_reconcile, false);
  assert.deepEqual([...fixture.vectors.keys()].sort(), ["raw_log-body-0", "raw_log-body-1"]);
  assert.deepEqual(fixture.forceRequests, [
    { force: false, backfillPaths: [] },
    { force: true, backfillPaths: ["memory/smart-add/2026-12-13.md"] },
    { force: true, backfillPaths: ["memory/smart-add/2026-12-13.md"] },
  ]);
});

test("duplicate Add backfills the creation event after a first sync failure", async t => {
  const fixture = createFixture(t);
  const args = { action: "add", text: "Keep this source after a sync failure", category: "raw_log" };
  fixture.setSyncFailure(true);
  const first = await fixture.createExecute()("sync-failure", args);
  assert.equal(first.reconcile_reason, "sync_failed");
  assert.equal(fixture.events.length, 0);

  fixture.setSyncFailure(false);
  const repaired = await fixture.createExecute()("repair", args);
  assert.equal(repaired.deduped, true);
  assert.equal(repaired.derived_state, "committed");
  assert.equal(repaired.lance_written, 1);
  assert.equal(fixture.events.length, 1);

  const repeated = await fixture.createExecute()("repeat", args);
  assert.equal(repeated.lance_existing, 1);
  assert.equal(fixture.events.length, 1);
  assert.equal(fixture.engine.prepare("SELECT count(*) AS count FROM memory_events").get().count, 1);
});

test("failed creation event remains retryable after vector propagation", async t => {
  const fixture = createFixture(t);
  const args = { action: "add", text: "Keep this source after an event failure", category: "raw_log" };
  fixture.setEventFailure(true);
  const first = await fixture.createExecute()("event-failure", args);
  assert.equal(first.lance_written, 1);
  assert.equal(first.reconcile_reason, "creation_event_pending");
  assert.equal(first.derived_state, "partial");
  assert.equal(first.needs_reconcile, true);

  fixture.setEventFailure(false);
  const repaired = await fixture.createExecute()("event-repair", args);
  assert.equal(repaired.lance_existing, 1);
  assert.equal(repaired.derived_state, "committed");
  assert.equal(fixture.events.length, 1);
});

test("creation event replay recognizes a legacy Core ID after stable ID adoption", t => {
  const fixture = createFixture(t);
  const event = { event_type: "memory_created", memory_id: "legacy-core" };
  assert.equal(insertMemoryEvent(fixture.engine, event).changes, 1);
  assert.equal(insertMemoryEvent(fixture.engine, { ...event, memory_id: "stable" }, {
    legacyMemoryId: "legacy-core",
  }).changes, 0);
  assert.equal(fixture.engine.prepare("SELECT count(*) AS count FROM memory_events").get().count, 1);
});

test("duplicate Add repairs a failed vector write without appending or creating a second event", async t => {
  const fixture = createFixture(t);
  const args = { action: "add", text: "Keep the canonical source", category: "raw_log", protected: true };
  fixture.setRejectVector(true);
  const first = await fixture.createExecute()("first", args);
  assert.equal(first.needs_reconcile, true);
  assert.equal(first.lance_pending, 1);
  const source = readFileSync(fixture.file, "utf8");

  fixture.setRejectVector(false);
  const retry = await fixture.createExecute()("retry", args);
  assert.equal(retry.deduped, true);
  assert.equal(retry.chunks_added, 0);
  assert.equal(retry.engine_existing, 1);
  assert.equal(retry.lance_written, 1);
  assert.equal(retry.needs_reconcile, false);

  const replay = await fixture.createExecute()("replay", args);
  assert.equal(replay.lance_existing, 1);
  assert.equal(replay.lance_written, 0);
  assert.equal(fixture.vectorAttempts(), 2);
  assert.equal(fixture.events.length, 1);
  assert.equal(readFileSync(fixture.file, "utf8"), source);
});
