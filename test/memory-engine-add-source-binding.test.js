import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";

import { appendSmartAdd } from "../smart-add.js";
import { ensureMemoryEngineTables } from "../lib/db/schema.js";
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
  let rejectVector = false;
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
      insert.run(entry.category, path, entry.raw, entry.startLine, entry.endLine);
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
    async syncIndexIfNeeded() {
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
    recordMemoryEvent: event => events.push(event),
  });

  return { createExecute, file, engine, events, vectors, setRejectVector: value => { rejectVector = value; }, vectorAttempts: () => vectorAttempts };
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
