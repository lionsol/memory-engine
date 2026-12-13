import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { buildSmartAddFingerprint, renderSmartAddEntry } from "../lib/smart-add-entry-contract.cjs";
import { appendSmartAdd } from "../smart-add.js";
import { createMemoryEngineExecute } from "../lib/tools/memory-engine-actions.js";
import { collectIndexedFiles } from "../lib/sync/index-sync.js";
import { calcRealtimeConf, catParams, inferCategoryFromChunk } from "../lib/memory-confidence.js";
import { archiveLowConfidence } from "../lib/lifecycle/operations.js";
import {
  withCoreDbReadonly,
  withEngineDbIsolated,
} from "../lib/db/isolated-dbs.js";
import {
  createBackfillConfidenceForIndexedChunks,
  createIndexSyncRuntime,
} from "../lib/index-sync-runtime.js";

const require = createRequire(import.meta.url);
const stableIdentity = require("../lib/db/stable-memory-identity.cjs");

const BATCH_SIZE = 500;

function createDbFixture({ coreRows = [], confidenceRows = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "memory-engine-index-sync-"));
  const coreDbPath = join(root, "core.sqlite");
  const engineDbPath = join(root, "engine.sqlite");
  const core = new Database(coreDbPath);
  core.exec(`
    CREATE TABLE chunks (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      text TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  const insertCore = core.prepare(
    "INSERT INTO chunks (id, path, text, updated_at) VALUES (?, ?, ?, ?)",
  );
  for (const row of coreRows) {
    const text = row.path.startsWith("memory/smart-add/") && !row.verbatim && !row.text.startsWith("## ")
      ? renderSmartAddEntry({
        entryId: `fixture-${row.id}`,
        category: row.text === "unknown" ? "raw_log" : "episodic",
        text: row.text,
      })
      : row.text;
    insertCore.run(row.id, row.path, text, row.updated_at);
  }
  core.close();

  const engine = new Database(engineDbPath);
  engine.exec(`
    CREATE TABLE memory_confidence (
      chunk_id TEXT PRIMARY KEY,
      initial_confidence REAL NOT NULL DEFAULT 0.5,
      confidence REAL NOT NULL DEFAULT 0.5,
      last_confidence_update INTEGER,
      base_tau REAL NOT NULL DEFAULT 7,
      hit_count INTEGER NOT NULL DEFAULT 0,
      is_archived INTEGER NOT NULL DEFAULT 0,
      is_protected INTEGER NOT NULL DEFAULT 0,
      conflict_flag INTEGER NOT NULL DEFAULT 0,
      category TEXT NOT NULL DEFAULT 'raw_log',
      kg_data TEXT
    )
  `);
  const insertConfidence = engine.prepare(`
    INSERT INTO memory_confidence
      (chunk_id, initial_confidence, confidence, last_confidence_update,
       base_tau, hit_count, is_archived, is_protected, conflict_flag, category)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of confidenceRows) {
    insertConfidence.run(
      row.chunk_id,
      row.initial_confidence ?? 0.8,
      row.confidence ?? 0.8,
      row.last_confidence_update ?? 1,
      row.base_tau ?? 7,
      row.hit_count ?? 0,
      row.is_archived ?? 0,
      row.is_protected ?? 0,
      row.conflict_flag ?? 0,
      row.category ?? "raw_log",
    );
  }
  engine.close();

  const withCoreDb = fn => withCoreDbReadonly(fn, { coreDbPath, engineDbPath });
  const withEngineDb = fn => withEngineDbIsolated(fn, {
    coreDbPath,
    engineDbPath,
    readonly: false,
  });
  return { root, coreDbPath, engineDbPath, withCoreDb, withEngineDb };
}

function closeFixture(fixture) {
  rmSync(fixture.root, { recursive: true, force: true });
}

function createBackfill(fixture, overrides = {}) {
  return createBackfillConfidenceForIndexedChunks({
    catParams: () => ({ conf: 0.5, tau: 7 }),
    inferCategoryFromChunk: (_path, text) => (text === "unknown" || text === "Category: raw_log") ? "raw_log" : "episodic",
    withCoreDb: fixture.withCoreDb,
    withEngineDb: fixture.withEngineDb,
    ...overrides,
  });
}

function createRuntime({ fixture, backfill, collectIndexedFiles, readIndexedPathState, manager }) {
  return createIndexSyncRuntime({
    memoryRoot: "/workspace",
    watchDirs: ["memory/smart-add", "memory/episodes"],
    withCoreDb: fixture.withCoreDb,
    withEngineDb: fixture.withEngineDb,
    getSharedMemoryManager: async () => ({ manager }),
    collectIndexedFiles,
    readIndexedPathState,
    backfillConfidenceForIndexedChunks: backfill,
  });
}

test("backfill inserts one missing managed chunk with the legacy field contract", () => {
  const fixture = createDbFixture({
    coreRows: [{ id: "chunk-1", path: "memory/smart-add/2026-06-08.md", text: "body", updated_at: 10 }],
  });
  try {
    const result = createBackfill(fixture)(123);
    assert.deepEqual(result, { scanned: 1, inserted: 1, stable_identity_state: "unmigrated", unknown_reindexed: 0 });
    fixture.withCoreDb(db => {
      assert.deepEqual(db.prepare("PRAGMA database_list").all().map(row => row.name), ["main"]);
      assert.throws(
        () => db.prepare("INSERT INTO chunks (id, path, text, updated_at) VALUES ('blocked', 'memory/smart-add/a.md', 'x', 1)").run(),
        error => error?.code === "SQLITE_READONLY",
      );
    });
    fixture.withEngineDb(db => {
      assert.deepEqual(db.prepare("PRAGMA database_list").all().map(row => row.name), ["main"]);
      db.prepare("INSERT INTO memory_confidence (chunk_id) VALUES ('engine-write')").run();
      const row = db.prepare("SELECT * FROM memory_confidence WHERE chunk_id = ?").get("chunk-1");
      assert.deepEqual({
        chunk_id: row.chunk_id,
        initial_confidence: row.initial_confidence,
        confidence: row.confidence,
        last_confidence_update: row.last_confidence_update,
        base_tau: row.base_tau,
        hit_count: row.hit_count,
        is_archived: row.is_archived,
        is_protected: row.is_protected,
        conflict_flag: row.conflict_flag,
        category: row.category,
      }, {
        chunk_id: "chunk-1",
        initial_confidence: 0.5,
        confidence: 0.5,
        last_confidence_update: 123,
        base_tau: 7,
        hit_count: 0,
        is_archived: 0,
        is_protected: 0,
        conflict_flag: 0,
        category: "episodic",
      });
    });
  } finally {
    closeFixture(fixture);
  }
});

test("backfill excludes protected Smart Add chunks from decay and archive", () => {
  const path = "memory/smart-add/2026-06-08.md";
  const makeText = (id, isProtected, text) => renderSmartAddEntry({
    entryId: id,
    category: "raw_log",
    isProtected,
    text,
  });
  const fixture = createDbFixture({
    coreRows: [
      { id: "protected", path, text: makeText("p", true, "Keep this"), updated_at: 10 },
      { id: "ordinary", path, text: makeText("o", false, "Quoted text:\nCategory: raw_log | Protected"), updated_at: 11 },
    ],
  });
  try {
    const backfill = createBackfill(fixture, {
      inferCategoryFromChunk,
      catParams,
    });
    assert.equal(backfill(123).inserted, 2);
    assert.equal(backfill(124).inserted, 0);
    fixture.withEngineDb(db => {
      const rows = db.prepare("SELECT * FROM memory_confidence ORDER BY chunk_id").all();
      const [ordinary, protectedRow] = rows;
      const initial = catParams("raw_log", true);
      assert.equal(ordinary.is_protected, 0);
      assert.equal(protectedRow.is_protected, 1);
      assert.equal(protectedRow.initial_confidence, initial.conf);
      assert.equal(protectedRow.base_tau, initial.tau);
      const farFuture = 123 + 86400 * 365;
      assert.equal(calcRealtimeConf(protectedRow, farFuture), protectedRow.confidence);
      const result = archiveLowConfidence(db, {
        threshold: 0.15,
        shouldArchive: row => calcRealtimeConf(row, farFuture) < 0.15,
      });
      assert.deepEqual(result.ids, ["ordinary"]);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("unverified Smart Add protection is deferred and reconsidered after reindex", () => {
  const path = "memory/smart-add/unknown.md";
  const fixture = createDbFixture({
    coreRows: [
      { id: "headerless", path, text: "Category: raw_log | Protected\n\nbody", verbatim: true, updated_at: 2 },
      { id: "body-fragment", path, text: "Body fragment without metadata", verbatim: true, updated_at: 1 },
      { id: "truncated-category", path, text: "## cut-off\n\nCategory: raw_log", verbatim: true, updated_at: 3 },
    ],
  });
  try {
    const backfill = createBackfill(fixture, { inferCategoryFromChunk, catParams });
    const deferred = backfill(123);
    assert.equal(deferred.scanned, 3);
    assert.equal(deferred.inserted, 0);
    assert.equal(deferred.protection_pending, 3);
    fixture.withEngineDb(db => {
      assert.equal(db.prepare("SELECT count(*) AS count FROM memory_confidence").get().count, 0);
    });
    const core = new Database(fixture.coreDbPath);
    try {
      core.prepare("UPDATE chunks SET text = ? WHERE id = 'headerless'").run(
        renderSmartAddEntry({ entryId: "reindexed", category: "raw_log", text: "body", isProtected: true }),
      );
    } finally {
      core.close();
    }
    const recovered = backfill(124);
    assert.equal(recovered.inserted, 1);
    assert.equal(recovered.protection_pending, 2);
    fixture.withEngineDb(db => {
      assert.deepEqual(db.prepare("SELECT chunk_id, is_protected FROM memory_confidence").all(), [
        { chunk_id: "headerless", is_protected: 1 },
      ]);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("targetless forced reindex retries a deferred protected path without rescanning unrelated files", async () => {
  const path = "memory/smart-add/repair.md";
  const unrelated = "memory/smart-add/unrelated.md";
  const fixture = createDbFixture({
    coreRows: [{ id: "repair", path, text: "Category: raw_log | Protected", verbatim: true, updated_at: 1 }],
  });

  try {
    mkdirSync(join(fixture.root, "memory", "smart-add"), { recursive: true });
    const source = renderSmartAddEntry({
      entryId: "repair", category: "raw_log", isProtected: true, text: "Protected memory",
    });
    writeFileSync(join(fixture.root, path), source);
    writeFileSync(join(fixture.root, unrelated), "Unrelated file");
    const scopes = [];
    const backfill = createBackfill(fixture, { inferCategoryFromChunk, catParams });
    let managerCalls = 0;
    const sync = createRuntime({
      fixture,
      collectIndexedFiles: () => collectIndexedFiles(fixture.root, ["memory/smart-add"]),
      readIndexedPathState: (_db, paths) => ({ paths, updatedAt: {} }),
      backfill(now, access) {
        scopes.push(access.paths);
        return backfill(now, access);
      },
      manager: {
        async sync() {
          if (++managerCalls !== 2) return;
          const core = new Database(fixture.coreDbPath);
          try {
            core.prepare("UPDATE chunks SET text = ? WHERE id = 'repair'").run(source);
            core.prepare("INSERT INTO chunks VALUES (?, ?, ?, ?)").run(
              "unrelated", unrelated, renderSmartAddEntry({
                entryId: "unrelated", category: "raw_log", text: "Irrelevant to this repair",
              }), 2,
            );
          } finally {
            core.close();
          }
        },
      },
    });

    const first = await sync("initial");
    assert.equal(first.backfill.scanned, 1);
    assert.equal(first.backfill.protection_pending, 1);
    const repair = await sync("repair", { force: true });
    assert.equal(repair.synced, true);
    assert.deepEqual(repair.changed_paths, []);
    assert.equal(repair.backfill.scanned, 1);
    assert.equal(repair.backfill.inserted, 1);
    assert.equal(repair.backfill.protection_pending ?? 0, 0);

    assert.equal((await sync("fresh")).backfill.scanned, 0);
    await sync("later repair", { force: true });
    assert.deepEqual(scopes, [null, [path]]);
    fixture.withEngineDb(db => {
      assert.deepEqual(db.prepare("SELECT chunk_id, is_protected FROM memory_confidence").all(), [
        { chunk_id: "repair", is_protected: 1 },
      ]);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("consecutive forced repairs of the same path reach the next backfill page", async () => {
  const path = "memory/smart-add/repair-many.md";
  const targetId = `fragment-${BATCH_SIZE}`;
  const fixture = createDbFixture({
    coreRows: Array.from({ length: BATCH_SIZE + 1 }, (_, index) => ({
      id: `fragment-${index}`,
      path,
      text: "Body fragment without metadata",
      verbatim: true,
      updated_at: BATCH_SIZE + 1 - index,
    })),
  });
  try {
    let managerCalls = 0;
    const sync = createRuntime({
      fixture,
      collectIndexedFiles: () => [{ relPath: path, mtimeMs: 1 }],
      readIndexedPathState: (_db, paths) => ({ paths, updatedAt: {} }),
      backfill: createBackfill(fixture, { inferCategoryFromChunk, catParams }),
      manager: {
        async sync() {
          if (++managerCalls !== 2) return;
          const core = new Database(fixture.coreDbPath);
          try {
            core.prepare("UPDATE chunks SET text = ? WHERE id = ?").run(
              renderSmartAddEntry({
                entryId: targetId, category: "raw_log", isProtected: true, text: "Recovered protected note",
              }),
              targetId,
            );
          } finally {
            core.close();
          }
        },
      },
    });

    assert.equal((await sync("initial")).backfill.protection_pending, BATCH_SIZE);
    assert.equal((await sync("initial next page")).backfill.protection_pending, BATCH_SIZE + 1);

    const options = { force: true, backfillPaths: [path] };
    const first = await sync("first repair", options);
    assert.deepEqual(first.changed_paths, []);
    assert.equal(first.backfill.scanned, BATCH_SIZE);
    assert.equal(first.backfill.inserted, 0);
    assert.equal(first.backfill.protection_pending, BATCH_SIZE + 1);

    const second = await sync("second repair", options);
    assert.deepEqual(second.changed_paths, []);
    assert.equal(second.backfill.scanned, 1);
    assert.equal(second.backfill.inserted, 1);
    assert.equal(second.backfill.protection_pending, BATCH_SIZE);
    assert.equal(managerCalls, 3);
    fixture.withEngineDb(db => {
      assert.deepEqual(db.prepare("SELECT chunk_id, is_protected FROM memory_confidence").all(), [
        { chunk_id: targetId, is_protected: 1 },
      ]);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("one page of unverified protection does not starve later backfill candidates", () => {
  const path = "memory/smart-add/mixed.md";
  const coreRows = Array.from({ length: BATCH_SIZE }, (_, index) => ({
    id: `fragment-${index}`, path, text: "Headerless text", verbatim: true, updated_at: index + 2,
  }));
  coreRows.push({ id: "verified", path, text: "Canonical text", updated_at: 1 });
  const fixture = createDbFixture({ coreRows });
  try {
    const backfill = createBackfill(fixture);
    assert.equal(backfill(123).protection_pending, BATCH_SIZE);
    const later = backfill(124);
    assert.equal(later.inserted, 1);
    assert.equal(later.protection_pending, BATCH_SIZE);
    assert.deepEqual(later.protection_pending_paths, [path]);
    fixture.withEngineDb(db => {
      assert.deepEqual(db.prepare("SELECT chunk_id FROM memory_confidence").all(), [{ chunk_id: "verified" }]);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("migrated backfill binds headerless and overlapping chunks to protected source lines", () => {
  const path = "memory/smart-add/2026-06-08.md";
  const source = [
    renderSmartAddEntry({ entryId: "p", category: "raw_log", isProtected: true, text: "Protected body" }),
    renderSmartAddEntry({ entryId: "o", category: "preference", text: "Ordinary body" }),
  ].join("\n");
  const lines = source.split("\n");
  const protectedLine = lines.indexOf("Protected body") + 1;
  const ordinaryLine = lines.indexOf("Ordinary body") + 1;
  const crossingEnd = lines.indexOf("## o") + 1;
  const fixture = createDbFixture({
    coreRows: [
      { id: "protected-body", path, text: "Protected body", verbatim: true, updated_at: 1 },
      { id: "ordinary-body", path, text: "Ordinary body", verbatim: true, updated_at: 2 },
      { id: "crossing", path, text: lines.slice(protectedLine - 1, crossingEnd).join("\n"), verbatim: true, updated_at: 3 },
    ],
  });

  try {
    const sourceFile = join(fixture.root, path);
    mkdirSync(join(fixture.root, "memory", "smart-add"), { recursive: true });
    writeFileSync(sourceFile, source);
    const core = new Database(fixture.coreDbPath);
    try {
      core.exec("ALTER TABLE chunks ADD COLUMN start_line INTEGER; ALTER TABLE chunks ADD COLUMN end_line INTEGER");
      const update = core.prepare("UPDATE chunks SET start_line = ?, end_line = ? WHERE id = ?");
      update.run(protectedLine, protectedLine, "protected-body");
      update.run(ordinaryLine, ordinaryLine, "ordinary-body");
      update.run(protectedLine, crossingEnd, "crossing");
    } finally {
      core.close();
    }
    fixture.withEngineDb(db => stableIdentity.ensureStableMemoryIdentityTables(db));
    const backfill = createBackfill(fixture, { memoryRoot: fixture.root, inferCategoryFromChunk, catParams });
    assert.equal(backfill(123).inserted, 3);
    fixture.withEngineDb(db => {
      assert.deepEqual(db.prepare(
        "SELECT chunk_id, category, is_protected FROM memory_confidence ORDER BY chunk_id",
      ).all(), [
        { chunk_id: "crossing", category: "raw_log", is_protected: 1 },
        { chunk_id: "ordinary-body", category: "preference", is_protected: 0 },
        { chunk_id: "protected-body", category: "raw_log", is_protected: 1 },
      ]);
      db.prepare("UPDATE memory_confidence SET is_protected = 0 WHERE chunk_id = 'protected-body'").run();
    });
    assert.equal(backfill(124).inserted, 0);
    fixture.withEngineDb(db => {
      assert.equal(db.prepare("SELECT is_protected FROM memory_confidence WHERE chunk_id = 'protected-body'").get().is_protected, 0);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("normal Add keeps a protected entry when index backfill runs first", async () => {
  const fixture = createDbFixture();
  const relPath = "memory/smart-add/2026-06-08.md";
  const sourceFile = join(fixture.root, relPath);
  const core = new Database(fixture.coreDbPath);
  try {
    core.exec("ALTER TABLE chunks ADD COLUMN embedding TEXT");
    fixture.withEngineDb(db => stableIdentity.ensureStableMemoryIdentityTables(db));
    const backfill = createBackfill(fixture, { memoryRoot: fixture.root, inferCategoryFromChunk, catParams });
    const sync = createRuntime({
      fixture,
      manager: {
        async sync() {
          core.prepare("INSERT INTO chunks (id, path, text, updated_at) VALUES (?, ?, ?, ?)").run(
            "protected-add", relPath, readFileSync(sourceFile, "utf8"), 123,
          );
        },
      },
      collectIndexedFiles: () => [{ relPath, mtimeMs: 123 }],
      readIndexedPathState: (_db, paths) => ({ paths, updatedAt: {} }),
      backfill,
    });
    const execute = createMemoryEngineExecute({
      api: { config: {} },
      autoRouteCategory: () => "raw_log",
      dateStrInTimeZone: () => "2026-06-08",
      SMART_ADD_TIME_ZONE: "Asia/Shanghai",
      resolve,
      WORKSPACE: fixture.root,
      SMART_ADD_DIR: "memory/smart-add",
      buildSmartAddFingerprint,
      appendSmartAdd: async options => {
        const result = await appendSmartAdd({ ...options, syncCli: false });
        return { ...result, sync: await options.syncRunner() };
      },
      syncIndexIfNeeded: sync,
      catParams,
      withCoreDb: fixture.withCoreDb,
      withEngineDb: fixture.withEngineDb,
      getLancedbTable: () => null,
      recordMemoryEvent: () => {},
    });
    const result = await execute("protected-add", { action: "add", text: "Keep this", protected: true });
    assert.equal(result.success, true);
    assert.equal(result.engine_existing, 1);
    assert.match(readFileSync(sourceFile, "utf8"), /Category: raw_log \| Protected/);
    fixture.withEngineDb(db => {
      assert.deepEqual(db.prepare("SELECT is_protected, category FROM memory_confidence").get(), {
        is_protected: 1,
        category: "raw_log",
      });
      assert.deepEqual(archiveLowConfidence(db, { threshold: 1, shouldArchive: () => true }).ids, []);
    });
  } finally {
    core.close();
    closeFixture(fixture);
  }
});

test("Core reindex caller keeps uncertain old chunks out of active convergence", () => {
  const fixture = createDbFixture({
    coreRows: [{
      id: "core-new-after-reindex",
      path: "memory/smart-add/reindexed.md",
      text: "new chunk after reindex",
      updated_at: 20,
    }],
  });
  try {
    fixture.withEngineDb(db => {
      stableIdentity.ensureStableMemoryIdentityTables(db, { addConfidenceColumns: true });
      stableIdentity.migrateStableMemoryIdentity(db, {
        manifest: [{
          lance_id: "legacy-lance-old-before-reindex",
          engine_memory_id: "engine-old-before-reindex",
          core_chunk_id: "core-old-before-reindex",
          path: "memory/smart-add/reindexed.md",
        }],
        nowSec: 10,
      });
      assert.equal(db.prepare("SELECT state FROM memory_identity WHERE core_chunk_id_snapshot = 'core-old-before-reindex'").get().state, "recovered");
    });
    const result = createBackfill(fixture)(123);
    assert.equal(result.stable_identity_state, "migrated");
    assert.equal(result.unknown_reindexed, 1);
    fixture.withEngineDb(db => {
      const recovered = db.prepare("SELECT entity_id, state FROM memory_identity WHERE core_chunk_id_snapshot = 'core-old-before-reindex'").get();
      assert.equal(recovered.state, "unknown_legacy");
      assert.equal(db.prepare("SELECT is_archived FROM memory_confidence WHERE entity_id = ?").get(recovered.entity_id).is_archived, 1);
      assert.equal(db.prepare("SELECT state FROM memory_identity WHERE core_chunk_id_snapshot = 'core-new-after-reindex'").get().state, "active");
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM memory_identity WHERE state IN ('active', 'recovered') AND core_chunk_id_snapshot = 'core-old-before-reindex'").get().c, 0);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("index-sync reuses a migrated engine/core alias and remains idempotent", () => {
  const fixture = createDbFixture({
    coreRows: [{
      id: "core-current-alias",
      path: "memory/smart-add/alias.md",
      text: "current core snapshot",
      updated_at: 20,
    }],
  });
  try {
    fixture.withEngineDb(db => {
      stableIdentity.ensureStableMemoryIdentityTables(db, { addConfidenceColumns: true });
      stableIdentity.migrateStableMemoryIdentity(db, {
        manifest: [{
          lance_id: "legacy-lance-alias",
          engine_memory_id: "engine-memory-alias",
          core_chunk_id: "core-current-alias",
          path: "memory/smart-add/alias.md",
        }],
        nowSec: 10,
      });
    });
    const backfill = createBackfill(fixture);
    const first = backfill(123);
    const second = backfill(456);
    assert.equal(first.inserted, 0);
    assert.equal(second.inserted, 0);
    fixture.withEngineDb(db => {
      const confidence = db.prepare("SELECT chunk_id, entity_id FROM memory_confidence").all();
      assert.equal(confidence.length, 1);
      assert.deepEqual(confidence[0], {
        chunk_id: "engine-memory-alias",
        entity_id: db.prepare("SELECT entity_id FROM memory_identity WHERE core_chunk_id_snapshot = 'core-current-alias'").get().entity_id,
      });
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_identity WHERE state IN ('active', 'recovered') AND core_chunk_id_snapshot = 'core-current-alias'").get().count, 1);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("existing confidence rows are excluded regardless of archive, conflict, or category state", () => {
  const fixture = createDbFixture({
    coreRows: [{ id: "chunk-1", path: "memory/smart-add/a.md", text: "body", updated_at: 10 }],
    confidenceRows: [{
      chunk_id: "chunk-1",
      confidence: 0.91,
      is_archived: 1,
      conflict_flag: 1,
      category: "preference",
    }],
  });
  try {
    assert.deepEqual(createBackfill(fixture)(123), { scanned: 0, inserted: 0, stable_identity_state: "unmigrated", unknown_reindexed: 0 });
    fixture.withEngineDb(db => {
      assert.deepEqual(db.prepare("SELECT confidence, is_archived, conflict_flag, category FROM memory_confidence").get(), {
        confidence: 0.91,
        is_archived: 1,
        conflict_flag: 1,
        category: "preference",
      });
    });
  } finally {
    closeFixture(fixture);
  }
});

test("only smart-add and episode paths participate, with unknown category fallback", () => {
  const fixture = createDbFixture({
    coreRows: [
      { id: "smart", path: "memory/smart-add/a.md", text: "unknown", updated_at: 3 },
      { id: "episode", path: "memory/episodes/a.md", text: "known", updated_at: 2 },
      { id: "memory", path: "memory.md", text: "unknown", updated_at: 5 },
      { id: "dream", path: "memory/dreaming/a.md", text: "unknown", updated_at: 4 },
      { id: "other", path: "docs/a.md", text: "unknown", updated_at: 1 },
    ],
  });
  try {
    assert.deepEqual(createBackfill(fixture)(123), { scanned: 2, inserted: 2, stable_identity_state: "unmigrated", unknown_reindexed: 0 });
    fixture.withEngineDb(db => {
      assert.deepEqual(db.prepare("SELECT chunk_id, category FROM memory_confidence ORDER BY chunk_id").all(), [
        { chunk_id: "episode", category: "episodic" },
        { chunk_id: "smart", category: "raw_log" },
      ]);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("applies LIMIT 500 after global Engine existence filtering", () => {
  const coreRows = [];
  const confidenceRows = [];
  for (let i = 0; i < 500; i += 1) {
    coreRows.push({ id: `existing-${i}`, path: "memory/smart-add/a.md", text: "known", updated_at: 2000 - i });
    confidenceRows.push({ chunk_id: `existing-${i}` });
  }
  for (let i = 0; i < 501; i += 1) {
    coreRows.push({ id: `missing-${i}`, path: "memory/smart-add/a.md", text: "known", updated_at: 1500 - i });
  }
  const fixture = createDbFixture({ coreRows, confidenceRows });
  try {
    assert.deepEqual(createBackfill(fixture)(123), { scanned: 500, inserted: 500, stable_identity_state: "unmigrated", unknown_reindexed: 0 });
    fixture.withEngineDb(db => {
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_confidence WHERE chunk_id LIKE 'missing-%'").get().count, 500);
      assert.equal(db.prepare("SELECT 1 FROM memory_confidence WHERE chunk_id = 'missing-500'").get(), undefined);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("batches Engine existence reads globally and preserves Core order", () => {
  const coreRows = Array.from({ length: 700 }, (_, i) => ({
    id: `chunk-${String(i).padStart(3, "0")}`,
    path: "memory/episodes/a.md",
    text: "known",
    updated_at: 2000 - i,
  }));
  const fixture = createDbFixture({
    coreRows,
    confidenceRows: [0, 500, 699].map(i => ({ chunk_id: coreRows[i].id })),
  });
  try {
    const result = createBackfill(fixture)(123);
    assert.deepEqual(result, { scanned: 500, inserted: 500, stable_identity_state: "unmigrated", unknown_reindexed: 0 });
    fixture.withEngineDb(db => {
      const inserted = db.prepare("SELECT chunk_id FROM memory_confidence WHERE last_confidence_update = 123").all();
      assert.deepEqual(inserted.map(row => row.chunk_id), coreRows
        .filter((_, i) => ![0, 500, 699].includes(i))
        .slice(0, 500)
        .map(row => row.id));
    });
  } finally {
    closeFixture(fixture);
  }
});

test("text IDs with numeric-looking values are matched without string normalization", () => {
  const fixture = createDbFixture({
    coreRows: [
      { id: "1", path: "memory/smart-add/a.md", text: "known", updated_at: 3 },
      { id: "001", path: "memory/smart-add/a.md", text: "known", updated_at: 2 },
      { id: "0001", path: "memory/smart-add/a.md", text: "known", updated_at: 1 },
    ],
    confidenceRows: [{ chunk_id: "1" }],
  });
  try {
    assert.deepEqual(createBackfill(fixture)(123), { scanned: 2, inserted: 2, stable_identity_state: "unmigrated", unknown_reindexed: 0 });
    fixture.withEngineDb(db => {
      assert.deepEqual(db.prepare("SELECT chunk_id FROM memory_confidence ORDER BY chunk_id").all(), [
        { chunk_id: "0001" },
        { chunk_id: "001" },
        { chunk_id: "1" },
      ]);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("same Core and Engine paths are rejected before backfill", () => {
  const fixture = createDbFixture({
    coreRows: [{ id: "chunk-1", path: "memory/smart-add/a.md", text: "known", updated_at: 1 }],
  });
  try {
    const sameFile = createBackfillConfidenceForIndexedChunks({
      catParams: () => ({ conf: 0.5, tau: 7 }),
      inferCategoryFromChunk: () => "raw_log",
      withCoreDb: fn => withCoreDbReadonly(fn, {
        coreDbPath: fixture.engineDbPath,
        engineDbPath: fixture.engineDbPath,
      }),
      withEngineDb: fixture.withEngineDb,
    });
    assert.throws(() => sameFile(123), /different physical files/);
  } finally {
    closeFixture(fixture);
  }
});

test("scoped backfill reads only missing text for the selected paths", () => {
  const path = "memory/smart-add/new.md";
  const fixture = createDbFixture({
    coreRows: [
      { id: "existing", path, text: "existing text", updated_at: 3 },
      { id: "outside", path: "memory/smart-add/other.md", text: "outside scope", updated_at: 2 },
      { id: "missing", path, text: "missing text", updated_at: 1 },
    ],
    confidenceRows: [{ chunk_id: "existing" }],
  });
  const textReads = [];
  const backfill = createBackfill(fixture, {
    withCoreDb: run => fixture.withCoreDb(db => run({
      prepare(sql) {
        const statement = db.prepare(sql);
        if (!sql.includes("c.text")) return statement;
        return { all(...ids) { textReads.push(...ids); return statement.all(...ids); } };
      },
    })),
  });
  try {
    assert.equal(backfill(123, { paths: [path] }).inserted, 1);
    assert.equal(backfill(124, { paths: [path] }).inserted, 0);
    assert.deepEqual(textReads, ["missing"]);
    fixture.withEngineDb(db => {
      assert.deepEqual(db.prepare("SELECT chunk_id FROM memory_confidence ORDER BY chunk_id").all(), [
        { chunk_id: "existing" }, { chunk_id: "missing" },
      ]);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("backfill is idempotent after the first insert", () => {
  const fixture = createDbFixture({
    coreRows: [{ id: "chunk-1", path: "memory/smart-add/a.md", text: "known", updated_at: 1 }],
  });
  try {
    const backfill = createBackfill(fixture);
    assert.deepEqual(backfill(123), { scanned: 1, inserted: 1, stable_identity_state: "unmigrated", unknown_reindexed: 0 });
    assert.deepEqual(backfill(456), { scanned: 0, inserted: 0, stable_identity_state: "unmigrated", unknown_reindexed: 0 });
  } finally {
    closeFixture(fixture);
  }
});

test("concurrent backfills remain safe through INSERT OR IGNORE", async () => {
  const fixture = createDbFixture({
    coreRows: [{ id: "chunk-1", path: "memory/smart-add/a.md", text: "known", updated_at: 1 }],
  });
  try {
    const [first, second] = await Promise.all([
      Promise.resolve().then(() => createBackfill(fixture)(123)),
      Promise.resolve().then(() => createBackfill(fixture)(123)),
    ]);
    assert.equal(first.inserted + second.inserted, 1);
    fixture.withEngineDb(db => {
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memory_confidence WHERE chunk_id = 'chunk-1'").get().count, 1);
    });
  } finally {
    closeFixture(fixture);
  }
});

test("Core is closed before the writable Engine phase", () => {
  const fixture = createDbFixture({
    coreRows: [{ id: "chunk-1", path: "memory/smart-add/a.md", text: "known", updated_at: 1 }],
  });
  const events = [];
  try {
    const backfill = createBackfill(fixture, {
      withCoreDb: fn => fixture.withCoreDb(db => {
        events.push("core-open");
        const result = fn(db);
        events.push("core-closed");
        return result;
      }),
      withEngineDb: fn => fixture.withEngineDb(db => {
        events.push("engine-open");
        const result = fn(db);
        events.push("engine-closed");
        return result;
      }),
    });
    backfill(123);
    assert.deepEqual(events, [
      "core-open", "core-closed", "engine-open", "engine-closed",
      "core-open", "core-closed", "engine-open", "engine-closed",
    ]);
  } finally {
    closeFixture(fixture);
  }
});

test("Core missing fails before the writable Engine file is created", async () => {
  const root = mkdtempSync(join(tmpdir(), "memory-engine-index-sync-missing-core-"));
  const fixture = {
    root,
    coreDbPath: join(root, "missing-core.sqlite"),
    engineDbPath: join(root, "engine.sqlite"),
  };
  try {
    const runtime = createRuntime({
      fixture: {
        ...fixture,
        withCoreDb: fn => withCoreDbReadonly(fn, fixture),
        withEngineDb: fn => withEngineDbIsolated(fn, { ...fixture, readonly: false }),
      },
      backfill: () => ({ scanned: 0, inserted: 0 }),
      collectIndexedFiles: () => [],
      readIndexedPathState: () => ({ paths: [], updatedAt: {} }),
      manager: null,
    });
    await assert.rejects(runtime("test"), /unable to open|not found|no such file/i);
    assert.equal(existsSync(fixture.engineDbPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Engine schema is not initialized by index sync", async () => {
  const fixture = createDbFixture({
    coreRows: [{ id: "chunk-1", path: "memory/smart-add/a.md", text: "known", updated_at: 1 }],
  });
  const emptyEngine = new Database(fixture.engineDbPath);
  emptyEngine.exec("DROP TABLE memory_confidence");
  emptyEngine.close();
  try {
    const runtime = createRuntime({
      fixture,
      backfill: createBackfill(fixture),
      collectIndexedFiles: () => [],
      readIndexedPathState: () => ({ paths: [], updatedAt: {} }),
      manager: null,
    });
    await assert.rejects(runtime("test"), /no such table/i);
    const check = new Database(fixture.engineDbPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_confidence'").get(), undefined);
    } finally {
      check.close();
    }
  } finally {
    closeFixture(fixture);
  }
});

test("missing writable Engine file may be created but schema is not initialized", () => {
  const fixture = createDbFixture({
    coreRows: [{ id: "chunk-1", path: "memory/smart-add/a.md", text: "known", updated_at: 1 }],
  });
  rmSync(fixture.engineDbPath, { force: true });
  try {
    assert.throws(createBackfill(fixture).bind(null, 123), /no such table/);
    assert.equal(existsSync(fixture.engineDbPath), true);
    const check = new Database(fixture.engineDbPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(check.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_confidence'").get(), undefined);
    } finally {
      check.close();
    }
  } finally {
    closeFixture(fixture);
  }
});

test("initial manager failure keeps the existing retry state behavior", async () => {
  let managerCalls = 0;
  const fixture = createDbFixture();
  try {
    const runtime = createRuntime({
      fixture,
      manager: {
        status() {
          return { dirty: false };
        },
        async sync() {
          managerCalls += 1;
          if (managerCalls === 1) throw new Error("manager unavailable");
        },
      },
      collectIndexedFiles: () => [{ relPath: "memory/smart-add/a.md", mtimeMs: 100 }],
      readIndexedPathState: (_db, paths) => ({ paths: [...paths], updatedAt: {} }),
      backfill: () => ({ scanned: 0, inserted: 0 }),
    });
    const first = await runtime("first");
    const second = await runtime("second");
    assert.equal(first.synced, false);
    assert.equal(first.reason, "manager_unavailable");
    assert.equal(second.synced, true);
    assert.equal(second.reason, "second");
    assert.equal(managerCalls, 2);
  } finally {
    closeFixture(fixture);
  }
});

test("createIndexSyncRuntime preserves manager success and fresh scheduling", async () => {
  let syncCalls = 0;
  const fixture = createDbFixture();
  try {
    const runtime = createRuntime({
      fixture,
      manager: {
        status() {
          return { dirty: false };
        },
        async sync() {
          syncCalls += 1;
        },
      },
      collectIndexedFiles: () => [{ relPath: "memory/smart-add/a.md", mtimeMs: 100 }],
      readIndexedPathState: (_db, paths) => ({
        paths: [...paths],
        updatedAt: Object.fromEntries(paths.map(path => [path, 1])),
      }),
      backfill: () => ({ scanned: 0, inserted: 0 }),
    });
    const originalGetManager = runtime;
    assert.equal(typeof originalGetManager, "function");
    const first = await runtime("test");
    const second = await runtime("test");
    assert.equal(first.reason, "test");
    assert.equal(first.synced, true);
    assert.equal(second.reason, "fresh");
    assert.equal(second.synced, false);
    assert.equal(syncCalls, 1);
  } finally {
    closeFixture(fixture);
  }
});

test("index sync production source has no legacy attached database dependency", async () => {
  const source = await import("node:fs").then(({ readFileSync }) => readFileSync(
    new URL("../lib/index-sync-runtime.js", import.meta.url),
    "utf8",
  ));
  assert.doesNotMatch(source, /\bwithDb\b|ATTACH DATABASE|DETACH DATABASE|patchWriteGuards|\bcore\./);
  assert.match(source, /withCoreDb/);
  assert.match(source, /withEngineDb/);
});
