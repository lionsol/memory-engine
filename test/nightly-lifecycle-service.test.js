import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import stableIdentity from "../lib/db/stable-memory-identity.cjs";

const NIGHTLY = new URL("../bin/nightly-maintenance-command.cjs", import.meta.url);

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "memory-engine-nightly-"));
  const coreDbPath = join(root, "core.sqlite");
  const engineDbPath = join(root, "engine.sqlite");
  const kgPath = join(root, "knowledge-graph.json");

  const core = new Database(coreDbPath);
  core.exec("CREATE TABLE chunks (id TEXT PRIMARY KEY, text TEXT, path TEXT)");
  const insertChunk = core.prepare("INSERT INTO chunks (id, text, path) VALUES (?, ?, ?)");
  insertChunk.run("old-pref", "prefers compact terminal output and vim keybindings", "preferences/editor-a.md");
  insertChunk.run("new-pref", "prefers compact terminal output and vim keybindings with tabs", "preferences/editor-b.md");
  insertChunk.run("old-episode", "project deployment failed after gateway restart", "projects/deployment-a.md");
  insertChunk.run("new-episode", "project deployment failed after gateway restart and rollback", "projects/deployment-b.md");
  insertChunk.run("low-temp", "temporary low confidence item", "temporary/item.md");
  insertChunk.run("kg-row", "knowledge graph memory", "knowledge/kg.md");
  core.close();

  const engine = new Database(engineDbPath);
  engine.exec(`
    CREATE TABLE memory_confidence (
      chunk_id TEXT PRIMARY KEY,
      confidence REAL,
      last_confidence_update INTEGER,
      hit_count INTEGER DEFAULT 0,
      base_tau REAL DEFAULT 7,
      is_protected INTEGER DEFAULT 0,
      is_archived INTEGER DEFAULT 0,
      conflict_flag INTEGER DEFAULT 0,
      category TEXT,
      kg_data TEXT
    );
    CREATE TABLE memory_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT,
      memory_id TEXT,
      source TEXT,
      metadata_json TEXT
    );
  `);
  const insertConfidence = engine.prepare(`
    INSERT INTO memory_confidence
    (chunk_id, confidence, last_confidence_update, hit_count, base_tau, is_protected, is_archived, conflict_flag, category)
    VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?)
  `);
  const now = Math.floor(Date.now() / 1000);
  insertConfidence.run("old-pref", 0.2, now - 86400, 0, 30, "preference");
  insertConfidence.run("new-pref", 0.9, now, 8, 30, "preference");
  insertConfidence.run("old-episode", 0.4, now, 0, 30, "episodic");
  insertConfidence.run("new-episode", 0.9, now, 8, 30, "episodic");
  insertConfidence.run("low-temp", 0.01, now - 30 * 86400, 0, 2, "temporary");
  insertConfidence.run("kg-row", 0.8, now, 1, 90, "kg_node");
  stableIdentity.ensureStableMemoryIdentityTables(engine, { addConfidenceColumns: true });
  engine.exec(`
    UPDATE memory_confidence SET entity_id = 'entity:' || chunk_id;
    INSERT INTO memory_identity (entity_id, core_chunk_id_snapshot, state, created_at, updated_at)
      SELECT entity_id, chunk_id, 'active', 1, 1 FROM memory_confidence;
  `);
  engine.close();

  writeFileSync(kgPath, JSON.stringify({
    nodes: [{ id: "n1", name: "Node 1" }],
    edges: [{ source: "n1", target: "n2", type: "RELATED_TO" }],
  }));

  return { root, coreDbPath, engineDbPath, kgPath };
}

function executeNightly(fixture, args = []) {
  const preload = process.env.MEMORY_ENGINE_TEST_DEPENDENCIES
    ? ["--require", new URL("./checkpoint-dependency-loader.cjs", import.meta.url).pathname] : [];
  return spawnSync(process.execPath, [...preload, NIGHTLY.pathname, ...args], {
    env: {
      ...process.env,
      MEMORY_ENGINE_WORKSPACE_DIR: fixture.root,
      MEMORY_ENGINE_MEMORY_DIR: join(fixture.root, "memory"),
      MEMORY_ENGINE_CHECKPOINT_ARCHIVE_BACKUP_DIR: "",
      MEMORY_ENGINE_DB_PATH: fixture.engineDbPath,
      MEMORY_ENGINE_CORE_DB: fixture.coreDbPath,
      MEMORY_ENGINE_KG_PATH: fixture.kgPath,
      MEMORY_ENGINE_ARCHIVE_THRESHOLD: "0.15",
      MEMORY_ENGINE_ARCHIVE_MAX_BATCH: "2",
      MEMORY_ENGINE_LANCEDB_DIR: join(fixture.root, "lance"),
    },
    encoding: "utf8",
  });
}

function runNightly(fixture, args) {
  const result = executeNightly(fixture, args);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test("nightly maintenance delegates lifecycle mutations and preserves dry-run", () => {
  const fixture = createFixture();
  try {
    const reportPath = join(fixture.root, "archive-candidates.json");
    const originalEngine = readFileSync(fixture.engineDbPath);
    const dry = runNightly(fixture, ["--dry-run", "--archive-report", reportPath]);
    assert.equal(dry.dry_run, true);
    assert.equal(dry.result.checkpoint_archives.status, "verified");
    assert.equal(dry.result.checkpoint_archives.archive_count, 0);
    assert.equal(dry.result.checkpoint_archives.backup.status, "not_configured");
    assert.equal(dry.result.detect_conflicts.flagged_as_conflict, 1);
    assert.deepEqual(dry.archive_summary, {
      candidate_count: 1, archived_this_run: 0, archived_in_store: 0,
    });
    assert.equal(dry.result.archive.report_path, reportPath);
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.candidates.length, 1);
    assert.equal(report.candidates[0].id, "low-temp");
    assert.equal(report.candidates[0].path, "temporary/item.md");
    assert.equal(report.candidates[0].blocked, null);
    assert.equal(statSync(reportPath).mode & 0o777, 0o600);
    assert.deepEqual(readFileSync(fixture.engineDbPath), originalEngine);
    assert.equal(dry.result.kg_bridge.chunks_updated, 1);

    let engine = new Database(fixture.engineDbPath, { readonly: true });
    assert.equal(engine.prepare("SELECT conflict_flag FROM memory_confidence WHERE chunk_id = 'old-pref'").get().conflict_flag, 0);
    assert.equal(engine.prepare("SELECT conflict_flag FROM memory_confidence WHERE chunk_id = 'old-episode'").get().conflict_flag, 0);
    assert.equal(engine.prepare("SELECT is_archived FROM memory_confidence WHERE chunk_id = 'low-temp'").get().is_archived, 0);
    assert.equal(engine.prepare("SELECT kg_data FROM memory_confidence WHERE chunk_id = 'kg-row'").get().kg_data, null);
    assert.equal(engine.prepare("SELECT COUNT(*) AS count FROM memory_events").get().count, 0);
    engine.close();

    const applied = runNightly(fixture);
    assert.equal(applied.dry_run, false);
    assert.equal(applied.result.detect_conflicts.flagged_as_conflict, 1);
    assert.deepEqual(applied.archive_summary, {
      candidate_count: 1, archived_this_run: 1, archived_in_store: 1,
    });
    assert.equal(applied.result.kg_bridge.chunks_updated, 1);

    engine = new Database(fixture.engineDbPath, { readonly: true });
    assert.equal(engine.prepare("SELECT conflict_flag FROM memory_confidence WHERE chunk_id = 'old-pref'").get().conflict_flag, 0);
    assert.equal(engine.prepare("SELECT conflict_flag FROM memory_confidence WHERE chunk_id = 'new-pref'").get().conflict_flag, 0);
    assert.equal(engine.prepare("SELECT conflict_flag FROM memory_confidence WHERE chunk_id = 'old-episode'").get().conflict_flag, 1);
    assert.equal(engine.prepare("SELECT conflict_flag FROM memory_confidence WHERE chunk_id = 'new-episode'").get().conflict_flag, 0);
    assert.equal(engine.prepare("SELECT is_archived FROM memory_confidence WHERE chunk_id = 'low-temp'").get().is_archived, 1);
    assert.equal(engine.prepare("SELECT kg_data FROM memory_confidence WHERE chunk_id = 'kg-row'").get().kg_data !== null, true);
    assert.equal(engine.prepare("SELECT COUNT(*) AS count FROM memory_events").get().count, 4);
    assert.equal(engine.prepare("SELECT state FROM memory_identity WHERE entity_id = 'entity:low-temp'").pluck().get(), "archived");
    const archived = engine.prepare("SELECT metadata_json FROM memory_events WHERE event_type = 'memory_archived'").pluck().get();
    assert.equal(JSON.parse(archived).before.identity.state, "active");
    engine.close();

    const retry = runNightly(fixture);
    assert.deepEqual(retry.archive_summary, {
      candidate_count: 0, archived_this_run: 0, archived_in_store: 1,
    });
    engine = new Database(fixture.engineDbPath, { readonly: true });
    assert.equal(engine.prepare("SELECT COUNT(*) FROM memory_events WHERE event_type = 'memory_archived'").pluck().get(), 1);
    engine.close();

    const core = new Database(fixture.coreDbPath, { readonly: true });
    assert.equal(core.prepare("SELECT COUNT(*) AS count FROM chunks").get().count, 6);
    core.close();
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("nightly reports all over-limit candidates and rejects the entire live batch", t => {
  const fixture = createFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const engine = new Database(fixture.engineDbPath);
  t.after(() => engine.close());
  engine.exec("UPDATE memory_confidence SET confidence = 0.01 WHERE chunk_id IN ('old-pref', 'kg-row')");
  const reportPath = join(fixture.root, "archive-candidates.json");
  const dry = runNightly(fixture, ["--dry-run", "--archive-report", reportPath]);
  assert.equal(dry.result.archive.over_limit, true);
  assert.equal(dry.archive_summary.candidate_count, 3);
  assert.equal(JSON.parse(readFileSync(reportPath, "utf8")).candidates.length, 3);
  const applied = executeNightly(fixture);
  assert.equal(applied.status, 1);
  assert.match(applied.stderr, /3 candidates exceed batch limit 2/);
  assert.equal(engine.prepare("SELECT SUM(is_archived + conflict_flag) FROM memory_confidence").pluck().get(), 0);
  assert.equal(engine.prepare("SELECT COUNT(*) FROM memory_events").pluck().get(), 0);
});

test("nightly refuses to archive a candidate whose stable identity changed", t => {
  const fixture = createFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const engine = new Database(fixture.engineDbPath);
  t.after(() => engine.close());
  engine.exec("UPDATE memory_identity SET state = 'unknown_legacy' WHERE entity_id = 'entity:low-temp'");
  const dry = runNightly(fixture, ["--dry-run"]);
  assert.equal(dry.result.archive.blocked_candidate_count, 1);
  const applied = executeNightly(fixture);
  assert.equal(applied.status, 1);
  assert.match(applied.stderr, /low-temp \(stable_identity_binding_mismatch\)/);
  assert.equal(engine.prepare("SELECT is_archived FROM memory_confidence WHERE chunk_id = 'low-temp'").pluck().get(), 0);
  assert.equal(engine.prepare("SELECT COUNT(*) FROM memory_events").pluck().get(), 0);
});

test("nightly rolls back the first archive when recording the second fails", t => {
  const fixture = createFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const engine = new Database(fixture.engineDbPath);
  t.after(() => engine.close());
  engine.exec(`
    UPDATE memory_confidence SET confidence = 0.01 WHERE chunk_id = 'old-pref';
    CREATE TRIGGER fail_second_archive BEFORE INSERT ON memory_events
    WHEN NEW.event_type = 'memory_archived'
      AND (SELECT COUNT(*) FROM memory_events WHERE event_type = 'memory_archived') = 1
    BEGIN SELECT RAISE(ABORT, 'second archive audit failed'); END;
  `);
  const applied = executeNightly(fixture);
  assert.equal(applied.status, 1);
  assert.match(applied.stderr, /second archive audit failed/);
  assert.equal(engine.prepare("SELECT SUM(is_archived + conflict_flag) FROM memory_confidence").pluck().get(), 0);
  assert.equal(engine.prepare("SELECT COUNT(*) FROM memory_identity WHERE state = 'archived'").pluck().get(), 0);
  assert.equal(engine.prepare("SELECT COUNT(*) FROM memory_events").pluck().get(), 0);
});

test("Nightly blocks 3141 candidates without changing lifecycle state", t => {
  const fixture = createFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const core = new Database(fixture.coreDbPath);
  const engine = new Database(fixture.engineDbPath);
  t.after(() => engine.close());
  core.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3140)
    INSERT INTO chunks SELECT 'bulk-'||i, 'synthetic', 'memory/smart-add/bulk.md' FROM n;
  `);
  core.close();
  engine.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3140)
    INSERT INTO memory_confidence (chunk_id,confidence,last_confidence_update,category,entity_id)
      SELECT 'bulk-'||i,0.01,1,'preference','entity:bulk-'||i FROM n;
    INSERT INTO memory_identity (entity_id,core_chunk_id_snapshot,state,created_at,updated_at)
      SELECT entity_id,chunk_id,'active',1,1 FROM memory_confidence WHERE chunk_id LIKE 'bulk-%';
  `);
  const snapshot = () => [
    engine.prepare("SELECT SUM(is_archived),SUM(conflict_flag),COUNT(kg_data) FROM memory_confidence").get(),
    engine.prepare("SELECT COUNT(*) FROM memory_identity WHERE state='active'").pluck().get(),
    engine.prepare("SELECT COUNT(*) FROM memory_events").pluck().get(),
  ];
  const before = snapshot();
  const dry = runNightly(fixture, ["--dry-run"]);
  assert.equal(dry.result.archive.candidate_count, 3141);
  assert.equal(dry.result.archive.blocked_candidate_count, 0);
  assert.equal(dry.result.archive.over_limit, true);
  assert.equal(dry.result.archive.archived, 0);
  assert.deepEqual(snapshot(), before);
  const attempt = executeNightly(fixture);
  assert.equal(attempt.status, 1);
  assert.match(attempt.stderr, /3141 candidates exceed batch limit 2/);
  assert.deepEqual(snapshot(), before);
});
