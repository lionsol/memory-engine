import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runSyncMemoryIndex } = require("../bin/sync-memory-index.js");
const contract = require("../lib/smart-add-entry-contract.cjs");

const TARGET_DATE = "2026-12-02";
const TARGET_REL = `memory/smart-add/${TARGET_DATE}.md`;
const ENTRY_TEXT = "session flush entry for baseline gate test";

function buildWorkspace() {
  const root = mkdtempSync(resolve(tmpdir(), "sync-index-gate-"));
  const workspaceDir = resolve(root, "workspace");
  mkdirSync(resolve(workspaceDir, "memory", "smart-add"), { recursive: true });
  const rendered = contract.renderSmartAddEntry({
    entryId: "flush-entry-1",
    category: "raw_log",
    provenance: "session_flush",
    text: ENTRY_TEXT,
  });
  writeFileSync(resolve(workspaceDir, TARGET_REL), rendered, "utf8");
  const fingerprint = rendered.match(/smart-add-fingerprint:\s*([a-f0-9]{8,64})/i)[1];
  return { root, workspaceDir, fingerprint };
}

function sqliteFailure(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function buildHarness({
  workspaceDir,
  fingerprint,
  failBefore = false,
  failAfter = false,
  invocationOk = true,
  invocationError = "openclaw memory index failed",
  coverageComplete = true,
  beforeUpdatedAt = {},
  afterUpdatedAt = {},
  failBeforeWith = null,
  failAfterWith = null,
} = {}) {
  let coreReads = 0;
  const withDbImpl = (run) => {
    coreReads += 1;
    if (coreReads === 1) {
      if (failBefore) throw failBeforeWith || sqliteFailure("database is locked", "SQLITE_BUSY");
      return run({ phase: "before" });
    }
    if (coreReads === 2) {
      if (failAfter) throw failAfterWith || sqliteFailure("unable to open database file", "SQLITE_CANTOPEN");
      return run({ phase: "after" });
    }
    // Third read is the target-date indexed-content evidence; injected below.
    return run({ phase: "target" });
  };

  return {
    get coreReads() { return coreReads; },
    options: {
      targetDate: TARGET_DATE,
      force: false,
      withDbImpl,
      runtimeDepsImpl: async () => ({
        collectIndexedFiles: () => [{ relPath: TARGET_REL, mtimeMs: 1, absPath: resolve(workspaceDir, TARGET_REL) }],
        readIndexedPathState: (db, pathList) => ({
          status: "ok",
          paths: pathList.slice(),
          updatedAt: db.phase === "before" ? beforeUpdatedAt : afterUpdatedAt,
        }),
        CORE_DB_PATH: "/tmp/unused-core.sqlite",
        INDEX_SYNC_WATCH_DIRS: ["memory/smart-add"],
        WORKSPACE: workspaceDir,
        getSharedMemoryManager: async () => ({ manager: null, error: "memory manager unavailable in test" }),
      }),
      openClawCliSyncImpl: async () => (invocationOk
        ? { ok: true, delegated_to: "openclaw memory index --test" }
        : { ok: false, error: invocationError }),
      readTargetIndexedContentEvidenceImpl: () => (coverageComplete
        ? { status: "ok", path_present: true, chunk_count: 1, fingerprints: [fingerprint] }
        : { status: "ok", path_present: false, chunk_count: 0, fingerprints: [] }),
    },
  };
}

async function runCase(overrides = {}) {
  const workspace = buildWorkspace();
  const harness = buildHarness({ ...workspace, ...overrides });
  try {
    const result = await runSyncMemoryIndex(harness.options);
    return { result, coreReads: harness.coreReads };
  } finally {
    rmSync(workspace.root, { recursive: true, force: true });
  }
}

test("baseline read failure does not veto a checkpoint when post-sync read and coverage pass", async () => {
  const { result } = await runCase({ failBefore: true });

  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.equal(result.failed_stage, null);
  assert.equal(result.file_scan.updated, null, "updated_files stays null without a baseline");
  assert.equal(result.file_scan.indexed, 1);
  assert.equal(result.target_date_coverage.status, "complete");
  assert.equal(result.db_status_before, "query_error");
  assert.equal(result.db_error_before, "database is locked");
  assert.equal(result.db_code_before, "SQLITE_BUSY");
  assert.ok(Number.isInteger(result.db_duration_ms_before));
  assert.equal(result.db_status_after, "ok");
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /baseline Core index read failed/i);
  assert.match(result.warnings[0], /code=SQLITE_BUSY/);
});

test("both baseline reads failing keeps ok=false and preserves both errors", async () => {
  const { result } = await runCase({ failBefore: true, failAfter: true });

  assert.equal(result.ok, false);
  assert.equal(result.failed_stage, "post_sync_baseline_read");
  assert.match(result.error, /post-sync Core index read failed/i);
  assert.match(result.error, /code=SQLITE_CANTOPEN/);
  assert.equal(result.db_error_before, "database is locked");
  assert.equal(result.db_error_after, "unable to open database file");
  assert.equal(result.db_code_before, "SQLITE_BUSY");
  assert.equal(result.db_code_after, "SQLITE_CANTOPEN");
  assert.equal(result.file_scan.updated, null);
});

test("post-sync read failure alone blocks the checkpoint", async () => {
  const { result } = await runCase({ failAfter: true });

  assert.equal(result.ok, false);
  assert.equal(result.failed_stage, "post_sync_baseline_read");
  assert.match(result.error, /post-sync Core index read failed/i);
  assert.equal(result.file_scan.indexed, null);
  assert.equal(result.warnings.length, 0);
});

test("incomplete target-date coverage still blocks the checkpoint", async () => {
  const { result } = await runCase({ coverageComplete: false });

  assert.equal(result.ok, false);
  assert.equal(result.failed_stage, "target_date_coverage");
  assert.match(String(result.error), /coverage|no indexed Core chunks/i);
  assert.equal(result.target_date_coverage.status, "missing");
  assert.equal(result.target_date_coverage.missing_fingerprints, 1);
});

test("index invocation failure still blocks the checkpoint", async () => {
  const { result } = await runCase({ invocationOk: false, invocationError: "memory search disabled" });

  assert.equal(result.ok, false);
  assert.equal(result.failed_stage, "index_invocation");
  assert.match(String(result.error), /memory search disabled/);
  assert.equal(result.index_invocation.status, "failed");
});

test("healthy run keeps existing statistics and adds no warnings", async () => {
  const path = TARGET_REL;
  const { result } = await runCase({
    beforeUpdatedAt: { [path]: 100 },
    afterUpdatedAt: { [path]: 200 },
  });

  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.equal(result.failed_stage, null);
  assert.equal(result.warnings.length, 0);
  assert.equal(result.file_scan.updated, 1);
  assert.equal(result.file_scan.skipped, 0);
  assert.equal(result.file_scan.baseline_status, "ok");
  assert.equal(result.target_date_coverage.status, "complete");
});
