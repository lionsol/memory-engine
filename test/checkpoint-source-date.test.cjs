const test = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const { selectCoreRowsInTimeRange } = require("../lib/checkpoint/raw-log-db-collector.js");
const { businessDateToUtcRange } = require("../lib/business-time.cjs");

const { collectEligibleSessionFlushCoreRows } = require("../lib/checkpoint/session-flush-reconciliation.js");

test("canonical file title can prefix the first entry without hiding crossed boundaries", () => {
  const db = fixture();
  try {
    db.exec("ALTER TABLE chunks ADD COLUMN start_line INTEGER; ALTER TABLE chunks ADD COLUMN end_line INTEGER");
    const insert = db.prepare("INSERT INTO chunks VALUES (?, ?, ?, ?, ?)");
    const path = "memory/smart-add/2026-11-06.md";
    insert.run("first-entry", path, range.endMs + 1, 1, 8);
    insert.run("title-only", path, range.endMs + 1, 1, 2);
    insert.run("crossed", path, range.endMs + 1, 1, 15);
    const source = ["# Smart Added Memory", "", "## entry", "", "Category: raw_log",
      "Provenance: session_flush", "", "**User:** hello", "", "## manual", "",
      "Category: raw_log", "Provenance: manual", "", "body"].join("\n");
    const options = { targetDate: date, getRuntimeImpl: () => ({
      workspaceDir: "/fixture", timeZone: "Asia/Shanghai" }),
      withCoreDb: fn => fn(db), readFile: () => source };
    const result = collectEligibleSessionFlushCoreRows(options);
    assert.deepEqual(result.eligibleCoreRows.map(row => row.id), ["first-entry"]);
    assert.equal(result.target_date_ambiguous_chunk_count, 1);
    assert.equal(result.excluded_non_session_flush, 1);
    const unknown = collectEligibleSessionFlushCoreRows({
      ...options, readFile: () => source.replace("# Smart Added Memory", "unclassified content") });
    assert.equal(unknown.eligible_session_flush, 0);
    assert.equal(unknown.target_date_ambiguous_chunk_count, 3);
  } finally { db.close(); }
});

const date = "2026-11-06";
const range = businessDateToUtcRange(date, "Asia/Shanghai");
function fixture(extra = "") {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE chunks (id TEXT PRIMARY KEY, path TEXT, updated_at INTEGER" + extra + ")");
  return db;
}

test("legacy dated smart-add rows keep source dates across reindexing", () => {
  const db = fixture();
  try {
    const insert = db.prepare("INSERT INTO chunks VALUES (?, ?, ?)");
    insert.run("old-reindexed", "memory/smart-add/2026-11-05.md", range.startMs + 1000);
    insert.run("target-indexed-next-day", "memory/smart-add/2026-11-06.md", range.endMs + 1000);
    insert.run("undated-target", "memory/other.md", range.startSec + 1000);
    insert.run("undated-old", "memory/other.md", range.startSec - 1000);
    const result = selectCoreRowsInTimeRange(db, range, date);
    assert.deepEqual(result.coreRows.map(row => row.id), ["target-indexed-next-day", "undated-target"]);
    assert.equal(result.coreRows[0].raw_log_time, range.startMs);
    assert.equal(result.timeSelector.smartAddBasis, "source_path_business_date");
    assert.match(result.timeSelector.note, /day precision/);
  } finally { db.close(); }
});

test("event_at still takes precedence over dated paths and indexing times", () => {
  const db = fixture(", event_at INTEGER");
  try {
    const insert = db.prepare("INSERT INTO chunks VALUES (?, ?, ?, ?)");
    insert.run("event-target", "memory/smart-add/2026-11-05.md", range.endMs + 1000, range.startMs + 1000);
    insert.run("event-old", "memory/smart-add/2026-11-06.md", range.startMs + 1000, range.startMs - 1000);
    insert.run("event-null", "memory/smart-add/2026-11-06.md", range.startMs + 1000, null);
    const result = selectCoreRowsInTimeRange(db, range, date);
    assert.deepEqual(result.coreRows.map(row => row.id), ["event-target"]);
    assert.equal(result.timeSelector.basis, "event_at");
  } finally { db.close(); }
});

test("created_at legacy event time remains authoritative", () => {
  const db = fixture(", created_at INTEGER");
  try {
    db.prepare("INSERT INTO chunks VALUES (?, ?, ?, ?)").run(
      "created-target", "memory/smart-add/2026-11-05.md", range.endMs + 1000, range.startSec + 1);
    assert.deepEqual(selectCoreRowsInTimeRange(db, range, date).coreRows.map(row => row.id), ["created-target"]);
  } finally { db.close(); }
});

test("legacy schemas without path retain timestamp selection", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE chunks (id TEXT PRIMARY KEY, updated_at INTEGER)");
    db.prepare("INSERT INTO chunks VALUES (?, ?)").run("target", range.startSec + 1);
    assert.deepEqual(selectCoreRowsInTimeRange(db, range, date).coreRows.map(row => row.id), ["target"]);
  } finally { db.close(); }
});
