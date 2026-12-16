import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { readConfidenceRows, readCoreIdRows } from "../lib/recall/hybrid/read-snapshots.js";
import { evaluateKgTextIdInvariant } from "../lib/recall/hybrid/kg-id-invariant.js";
import { evaluateRecentTextIdInvariant } from "../lib/recall/hybrid/recent-access.js";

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
