import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfidenceRows, readCoreIdRows, openConfidenceSnapshot, readCoreInvariantRows } from "../lib/recall/hybrid/read-snapshots.js";
import { archivedIdsFromConfidenceMap } from "../lib/recall/hybrid/channels/fts-query.js";
import { collectHybridCandidates } from "../lib/recall/hybrid/collect-candidates.js";

import { evaluateKgTextIdInvariant } from "../lib/recall/hybrid/kg-id-invariant.js";
import { evaluateRecentTextIdInvariant, loadArchivedIds } from "../lib/recall/hybrid/recent-access.js";

test("compact SQLite snapshots preserve every field, ID type and isolation decision", t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE chunks(id);
    CREATE TABLE memory_confidence(
      chunk_id, confidence, last_confidence_update, base_tau, hit_count,
      is_protected, conflict_flag, category, is_archived
    );
  `);
  assert.deepEqual(readCoreIdRows(db), []);
  assert.deepEqual(readConfidenceRows(db), []);
  for (const id of ["0001", 7, 2.5, null, Buffer.from("0001")]) {
    db.prepare("INSERT INTO chunks VALUES (?)").run(id);
    db.prepare("INSERT INTO memory_confidence VALUES (?, .7, 123456, 99, 3, 1, 0, 'fact', NULL)").run(id);
  }
  const original = {
    coreRows: db.prepare("SELECT * FROM chunks").all(),
    engineRows: db.prepare("SELECT * FROM memory_confidence").all(),
  };
  const compact = { coreRows: readCoreIdRows(db), engineRows: readConfidenceRows(db) };
  assert.deepEqual(compact, original);
  for (const check of [evaluateKgTextIdInvariant, evaluateRecentTextIdInvariant]) {
    assert.equal(check(compact).passed, false);
    assert.deepEqual(check(compact), check(original));
  }
  db.exec("UPDATE memory_confidence SET is_archived = 1, category = NULL");
  assert.deepEqual(readConfidenceRows(db), db.prepare("SELECT * FROM memory_confidence").all());
  assert.equal(compact.engineRows[0].is_archived, null);
});

test("object-only readers preserve rows and propagate SQLite errors without retry", () => {
  for (const read of [readCoreIdRows, readConfidenceRows]) {
    const rows = [{ id: "a", chunk_id: "b" }];
    assert.equal(read({ prepare: () => ({ all: () => rows }) }), rows);
    let calls = 0;
    assert.throws(() => read({ prepare: () => ({
      all() { calls++; throw Error("read failed"); },
    }) }), /read failed/);
    assert.equal(calls, 1);
  }
});

function fixture(t, wal = true) {
  const root = mkdtempSync(join(tmpdir(), "hybrid-reader-"));
  const file = join(root, "test.sqlite");
  const writer = new Database(file);
  if (wal) writer.pragma("journal_mode = WAL");
  writer.exec(`
    CREATE TABLE chunks(id);
    CREATE INDEX chunk_ids ON chunks(id);
    CREATE TABLE memory_confidence(
      chunk_id TEXT PRIMARY KEY, confidence, last_confidence_update, base_tau,
      hit_count, is_protected, conflict_flag, category, is_archived INTEGER
    );
    CREATE INDEX idx_mc_archived ON memory_confidence(is_archived);
  `);
  const reader = new Database(file, { readonly: true });
  t.after(() => {
    reader.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { reader, writer };
}

test("WAL reads stay consistent across batches and see concurrent updates on the next request", t => {
  const { reader, writer } = fixture(t);
  const insert = writer.prepare("INSERT INTO memory_confidence VALUES (?, .8, 42, 7, 9, 1, 0, 'fact', ?)");
  writer.transaction(() => {
    for (let i = 0; i < 514; i++) insert.run(String(i), 0);
    for (const flag of [-1, 2, "yes", null, 0.25]) insert.run("flag-" + flag, flag);
  })();
  const expected = new Map(readConfidenceRows(reader).map(row => [row.chunk_id, row]));
  const original = loadArchivedIds(fn => fn(reader));
  const snapshot = openConfidenceSnapshot(reader, true);
  assert.equal(reader.inTransaction, true);
  const source = snapshot.confidenceMap;
  writer.exec("UPDATE memory_confidence SET confidence = .2, is_archived = 1 WHERE chunk_id = '0'");
  assert.deepEqual(new Set(archivedIdsFromConfidenceMap(source)), new Set(archivedIdsFromConfidenceMap(expected)));
  assert.deepEqual(source.forIds([...expected.keys(), "0", "missing", 5, null]), expected);
  const recent = loadArchivedIds(() => assert.fail("unexpected scan"), source.archivedRows);
  assert.equal(recent.ok, true);
  assert.deepEqual(recent.archived_ids.sort(), original.archived_ids.sort());
  assert.deepEqual(source.forIds([]), new Map());
  assert.equal(source.forIds(["0"]).get("0").confidence, .8);
  snapshot.close();
  assert.equal(reader.inTransaction, false);
  const next = openConfidenceSnapshot(reader, true);
  assert.equal(next.confidenceMap.forIds(["0"]).get("0").confidence, .2);
  assert.ok(archivedIdsFromConfidenceMap(next.confidenceMap).includes("0"));
  next.close();
});

test("Core range checks detect mixed IDs and preserve KG and Recent decisions", t => {
  const { reader, writer } = fixture(t);
  writer.exec("INSERT INTO chunks VALUES (''), ('abc'), ('中文')");
  assert.deepEqual(readCoreInvariantRows(reader), []);
  for (const id of [null, Buffer.alloc(0), Buffer.from("abc"), 0, 1.5]) {
    writer.prepare("INSERT INTO chunks VALUES (?)").run(id);
    for (const check of [evaluateKgTextIdInvariant, evaluateRecentTextIdInvariant]) {
      const first = check({ engineRows: [], coreRows: readCoreInvariantRows(reader) });
      const full = check({ engineRows: [], coreRows: readCoreIdRows(reader) });
      assert.equal(first.reason, full.reason);
      assert.equal(first.passed, false);
    }
    writer.exec("DELETE FROM chunks WHERE typeof(id) != 'text'");
  }
});

test("shared readers, caller transactions, non-WAL and non-text Engine IDs use eager snapshots", t => {
  const { reader, writer } = fixture(t);
  const other = fixture(t, false);
  assert.ok(openConfidenceSnapshot(other.reader, true).confidenceMap instanceof Map);
  assert.ok(openConfidenceSnapshot(reader, false).confidenceMap instanceof Map);
  reader.exec("BEGIN");
  assert.ok(openConfidenceSnapshot(reader, true).confidenceMap instanceof Map);
  assert.equal(reader.inTransaction, true);
  reader.exec("ROLLBACK");
  writer.exec("INSERT INTO memory_confidence(chunk_id) VALUES (x'00')");
  const snapshot = openConfidenceSnapshot(reader, true);
  assert.ok(snapshot.confidenceMap instanceof Map);
  assert.equal(reader.inTransaction, false);
  assert.equal(evaluateKgTextIdInvariant({ engineRows: snapshot.invariantRows, coreRows: [] }).passed, false);
});

test("failed setup or interrupted collection releases only its own WAL snapshot", async t => {
  const { reader, writer } = fixture(t);
  await assert.rejects(collectHybridCandidates("test", {
    runtime: { getMemorySearchManager: async () => null },
    warnings: {}, hybridRetrieval: {}, recallConfig: {},
    capabilities: { dedicatedEngineReader: true },
    withEngineDb: fn => fn(reader),
    withCoreDb() {
      assert.equal(reader.inTransaction, true);
      throw Error("interrupted");
    },
  }), /interrupted/);
  assert.equal(reader.inTransaction, false);
  writer.exec("ALTER TABLE memory_confidence DROP COLUMN category");
  assert.throws(() => openConfidenceSnapshot(reader, true), /category/);
  assert.equal(reader.inTransaction, false);
});
