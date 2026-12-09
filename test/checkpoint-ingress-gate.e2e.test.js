import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const checkpoint = require("../bin/session-checkpoint.js");
const { runSyncMemoryIndex, withDb } = require("../bin/sync-memory-index.js");
const contract = require("../lib/smart-add-entry-contract.cjs");
const indexSync = await import("../lib/sync/index-sync.js");

const TARGET_DATE = "2026-12-02";
const TARGET_REL = `memory/smart-add/${TARGET_DATE}.md`;

function createFixture() {
  const root = mkdtempSync(resolve(tmpdir(), "checkpoint-ingress-e2e-"));
  const workspaceDir = resolve(root, "workspace");
  const memoryDir = resolve(workspaceDir, "memory");
  const sessionsDir = resolve(root, "sessions");
  const coreDbPath = resolve(root, "core.sqlite");
  const engineDbPath = resolve(root, "memory-engine.sqlite");
  mkdirSync(resolve(memoryDir, "smart-add"), { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  const rendered = contract.renderSmartAddEntry({
    entryId: "flush-entry-1",
    category: "raw_log",
    provenance: "session_flush",
    text: "session flush conversation for ingress gate",
  });
  writeFileSync(resolve(workspaceDir, TARGET_REL), rendered, "utf8");
  const fingerprint = rendered.match(/smart-add-fingerprint:\s*([a-f0-9]{8,64})/i)[1];

  const core = new Database(coreDbPath);
  try {
    core.exec(`
      CREATE TABLE chunks (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        text TEXT,
        updated_at INTEGER,
        start_line INTEGER,
        end_line INTEGER
      )
    `);
    core.prepare("INSERT INTO chunks (id, path, text, updated_at, start_line, end_line) VALUES (?, ?, ?, ?, ?, ?)")
      .run("flush-chunk-1", TARGET_REL, rendered, Date.parse("2026-12-02T12:00:00+08:00") / 1000, 1, 6);
  } finally {
    core.close();
  }

  const engine = new Database(engineDbPath);
  try {
    engine.exec("CREATE TABLE memory_confidence (chunk_id TEXT PRIMARY KEY, is_archived INTEGER NOT NULL DEFAULT 0)");
  } finally {
    engine.close();
  }

  return {
    root, workspaceDir, memoryDir, sessionsDir, coreDbPath, engineDbPath, fingerprint,
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function realDeps(fixture) {
  return {
    collectIndexedFiles: indexSync.collectIndexedFiles,
    readIndexedPathState: indexSync.readIndexedPathState,
    CORE_DB_PATH: fixture.coreDbPath,
    INDEX_SYNC_WATCH_DIRS: ["memory/smart-add"],
    WORKSPACE: fixture.workspaceDir,
    getSharedMemoryManager: async () => ({ manager: null, error: "memory manager unavailable in test" }),
  };
}

function baselineFailingSync(fixture, { attempts }) {
  const state = { reads: 0 };
  return (options) => runSyncMemoryIndex({
    ...options,
    runtimeDepsImpl: async () => realDeps(fixture),
    openClawCliSyncImpl: async () => ({ ok: true, delegated_to: "openclaw memory index --test" }),
    withDbImpl: (run, dbPath) => {
      state.reads += 1;
      if (state.reads === 1) {
        const error = new Error("database is locked");
        error.code = "SQLITE_BUSY";
        throw error;
      }
      return withDb(run, dbPath);
    },
  }).finally(() => { attempts.push(state.reads); });
}

test("baseline Core read failure no longer skips Engine reconciliation or the LLM summary", async () => {
  const fixture = createFixture();
  const attempts = [];
  let reconcileCalls = 0;
  let llmCalls = 0;

  try {
    const result = await checkpoint.withRuntime({
      coreDbPath: fixture.coreDbPath,
      engineDbPath: fixture.engineDbPath,
      workspaceDir: fixture.workspaceDir,
      memoryDir: fixture.memoryDir,
      sessionsDir: fixture.sessionsDir,
      timeZone: "Asia/Shanghai",
      now: () => Date.parse("2026-12-03T03:30:00+08:00"),
      checkpointSummaryMode: "legacy",
      flushCheckpointRawLog: () => ({ ok: true }),
      syncCoreMemoryIndex: baselineFailingSync(fixture, { attempts }),
      reconcileSessionFlushManagedState: async () => {
        reconcileCalls += 1;
        return { ok: true, engine_converged: true, target_date_input_complete: true, eligibleCoreRows: [] };
      },
      readCheckpointRawLogs: () => [{
        chunk_id: "conv-1",
        category: "raw_log",
        text: "**User:** baseline read failure must not skip this summary, keep the checkpoint moving.",
        source: "conversation",
      }],
      llmNightlyExtract: async (factInput) => {
        llmCalls += 1;
        const unit = factInput.sources[0].units[0];
        return {
          protocol: factInput.protocol,
          target_date: factInput.target_date,
          facts: [{
            unit: 0,
            quote: "baseline read failure must not skip this summary",
            event_id: "e1",
            facet: "outcome",
          }],
        };
      },
      repairOrphanVectors: async () => 0,
      resolveConfigConflicts: () => 0,
    }, () => checkpoint.main(["--target-date", TARGET_DATE]));

    const episodePath = resolve(fixture.memoryDir, "episodes", `${TARGET_DATE}.md`);
    const episode = readFileSync(episodePath, "utf8");

    assert.equal(result.ok, true);
    assert.equal(reconcileCalls, 1, "Engine reconciliation must run");
    assert.equal(llmCalls, 1, "LLM summary must run");
    assert.equal(result.businessStatus.core_ingestion, "complete");
    assert.equal(result.businessStatus.input_complete, true);
    assert.equal(result.businessStatus.status, "valid_summary");
    assert.equal(result.businessStatus.summary_status, "valid_summary");
    assert.equal(result.businessStatus.core_target_date_coverage, "complete");
    assert.equal(result.businessStatus.core_index_warnings.length, 1);
    assert.match(result.businessStatus.core_index_warnings[0], /baseline Core index read failed/i);
    assert.match(result.businessStatus.core_index_warnings[0], /code=SQLITE_BUSY/);
    assert.match(episode, /baseline read failure must not skip this summary/);
    assert.doesNotMatch(episode, /数据不完整/);
    assert.equal(attempts.length, 1);
    assert.ok(attempts[0] >= 3, "sync keeps reading after the transient baseline failure");
  } finally {
    fixture.cleanup();
  }
});

test("post-sync Core read failure still blocks reconciliation, LLM and episode publication", async () => {
  const fixture = createFixture();
  let reconcileCalls = 0;
  let llmCalls = 0;

  try {
    let reads = 0;
    let failure = null;
    const result = await checkpoint.withRuntime({
      coreDbPath: fixture.coreDbPath,
      engineDbPath: fixture.engineDbPath,
      workspaceDir: fixture.workspaceDir,
      memoryDir: fixture.memoryDir,
      sessionsDir: fixture.sessionsDir,
      timeZone: "Asia/Shanghai",
      now: () => Date.parse("2026-12-03T03:30:00+08:00"),
      checkpointSummaryMode: "legacy",
      flushCheckpointRawLog: () => ({ ok: true }),
      syncCoreMemoryIndex: (options) => runSyncMemoryIndex({
        ...options,
        runtimeDepsImpl: async () => realDeps(fixture),
        openClawCliSyncImpl: async () => ({ ok: true, delegated_to: "openclaw memory index --test" }),
        withDbImpl: (run, dbPath) => {
          reads += 1;
          if (reads === 2) {
            const error = new Error("unable to open database file");
            error.code = "SQLITE_CANTOPEN";
            throw error;
          }
          return withDb(run, dbPath);
        },
      }),
      reconcileSessionFlushManagedState: async () => {
        reconcileCalls += 1;
        return { ok: true, engine_converged: true, target_date_input_complete: true, eligibleCoreRows: [] };
      },
      readCheckpointRawLogs: () => [{
        chunk_id: "conv-1",
        category: "raw_log",
        text: "**User:** this must not be summarized",
        source: "conversation",
      }],
      llmNightlyExtract: async () => {
        llmCalls += 1;
        throw new Error("LLM must not be called when the post-sync read failed");
      },
      repairOrphanVectors: async () => 0,
      resolveConfigConflicts: () => 0,
    }, () => checkpoint.main(["--target-date", TARGET_DATE]).catch((error) => {
      failure = error;
      return { ok: false, businessStatus: error.businessStatus };
    }));

    const episodePath = resolve(fixture.memoryDir, "episodes", `${TARGET_DATE}.md`);
    const episode = existsSync(episodePath) ? readFileSync(episodePath, "utf8") : "";

    assert.equal(result.ok, false);
    assert.equal(reconcileCalls, 0);
    assert.equal(llmCalls, 0);
    assert.equal(result.businessStatus.status, "input_incomplete");
    assert.equal(result.businessStatus.core_ingestion, "failed");
    assert.match(String(result.businessStatus.reason), /post-sync Core index read failed/i);
    assert.match(String(result.businessStatus.reason), /code=SQLITE_CANTOPEN/);
    assert.ok(failure, "input-incomplete failures still propagate to the caller");
    assert.equal(failure.code, "CHECKPOINT_INPUT_INCOMPLETE");
    assert.match(episode, /数据不完整/);
  } finally {
    fixture.cleanup();
  }
});
