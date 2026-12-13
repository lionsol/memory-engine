import test from "node:test";
import assert from "node:assert/strict";

import { resolve } from "node:path";

import { createIndexSyncRuntime } from "../lib/index-sync-runtime.js";
import { createMemoryEngineExecute } from "../lib/tools/memory-engine-actions.js";

function createRuntime({ files, manager, backfill = () => ({ scanned: 0, inserted: 0 }) }) {
  return createIndexSyncRuntime({
    memoryRoot: "/workspace",
    watchDirs: ["memory/smart-add"],
    withCoreDb: fn => fn(null),
    withEngineDb: fn => fn(null),
    getSharedMemoryManager: async () => ({ manager }),
    collectIndexedFiles: files,
    readIndexedPathState: (_db, paths) => ({ paths, updatedAt: {} }),
    backfillConfidenceForIndexedChunks: backfill,
  });
}

test("failed sync after an earlier success retries the same file generation", async () => {
  let mtimeMs = 1;
  let calls = 0;
  const runtime = createRuntime({
    files: () => [{ relPath: "a.md", mtimeMs }],
    manager: {
      async sync() {
        if (++calls === 2) {
          throw Object.assign(new Error("temporary sync failure"), { code: "SQLITE_BUSY" });
        }
      },
    },
  });
  assert.equal((await runtime()).synced, true);
  mtimeMs += 1;
  const failure = await runtime();
  assert.equal(failure.synced, false);
  assert.equal((await runtime()).synced, true);
  assert.equal(failure.failure_stage, "manager_sync");
  assert.equal(failure.failure_code, "SQLITE_BUSY");
  assert.equal(failure.retry_pending, true);
  assert.equal((await runtime()).reason, "fresh");
  assert.equal(calls, 3);
});

test("normal Add reports pending index sync without inspecting a stale Core delta", async () => {
  const sync = createRuntime({
    files: () => [{ relPath: "a.md", mtimeMs: 1 }],
    manager: { async sync() { throw new Error("index unavailable"); } },
  });
  let coreReads = 0;
  const execute = createMemoryEngineExecute({
    api: { config: {} },
    autoRouteCategory: () => "raw_log",
    dateStrInTimeZone: () => "2026-06-08",
    SMART_ADD_TIME_ZONE: "Asia/Shanghai",
    resolve,
    WORKSPACE: "/workspace",
    SMART_ADD_DIR: "memory/smart-add",
    buildSmartAddFingerprint: () => "test-fingerprint",
    appendSmartAdd: async options => ({ appended: true, sync: await options.syncRunner() }),
    syncIndexIfNeeded: sync,
    catParams: () => ({ conf: 0.5, tau: 7 }),
    withCoreDb: fn => {
      coreReads += 1;
      return fn({ prepare: () => ({ all: () => [] }) });
    },
  });
  const result = await execute("add-with-failed-sync", { action: "add", text: "Source saved" });
  assert.equal(result.canonical_written, true);
  assert.equal(result.needs_reconcile, true);
  assert.equal(result.sync.failure_stage, "manager_sync");
  assert.equal(coreReads, 1);
});

test("an explicit index repair can sync the same file signature again", async () => {
  const requests = [];
  const runtime = createRuntime({
    files: () => [{ relPath: "a.md", mtimeMs: 1 }],
    manager: { async sync(options) { requests.push(options); } },
  });
  await runtime("initial");
  assert.equal((await runtime("ordinary")).reason, "fresh");
  const repair = await runtime("repair", { force: true });
  assert.equal(repair.synced, true);
  assert.equal(repair.force_sync, true);
  assert.deepEqual(requests, [{ reason: "initial", force: true }, { reason: "repair", force: true }]);
});

test("concurrent forced repairs with different targets backfill both paths", async () => {
  const firstPath = "memory/smart-add/first.md";
  const secondPath = "memory/smart-add/second.md";
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const scopes = [];
  let managerCalls = 0;
  const runtime = createRuntime({
    files: () => [firstPath, secondPath].map(relPath => ({ relPath, mtimeMs: 1 })),
    manager: {
      async sync() {
        if (++managerCalls === 2) {
          started.resolve();
          await release.promise;
        }
      },
    },
    backfill(_now, { paths }) {
      scopes.push(paths);
      return { scanned: 0, inserted: 0 };
    },
  });

  await runtime("initial");
  const first = runtime("repair first", { force: true, backfillPaths: [firstPath] });
  await started.promise;
  const second = runtime("repair second", { force: true, backfillPaths: [secondPath] });
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(scopes, [null, [firstPath], [secondPath]]);
});

test("index sync finds non-max mtime changes, restored files and deletions", async () => {
  let files = [{ relPath: "a.md", mtimeMs: 100 }, { relPath: "b.md", mtimeMs: 1, ctimeMs: 1 }];
  const runtime = createRuntime({
    files: () => files,
    manager: { async sync() {} },
  });
  await runtime();
  files = [files[0], { ...files[1], mtimeMs: 2 }];
  assert.deepEqual((await runtime()).changed_paths, ["b.md"]);
  files = [files[0], { ...files[1], ctimeMs: 2 }];
  assert.deepEqual((await runtime()).changed_paths, ["b.md"]);
  files = [files[0]];
  assert.deepEqual((await runtime()).changed_paths, ["b.md"]);
  assert.equal((await runtime()).reason, "fresh");
});

test("concurrent sync callers share a generation and retry a newer generation", async () => {
  let mtimeMs = 1;
  let calls = 0;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const runtime = createRuntime({
    files: () => [{ relPath: "a.md", mtimeMs }],
    manager: {
      async sync() {
        if (++calls === 1) {
          started.resolve();
          await release.promise;
        }
      },
    },
  });
  const first = runtime("first");
  await started.promise;
  const same = runtime("same");
  mtimeMs += 1;
  const newer = runtime("newer");
  release.resolve();
  assert.equal((await first).synced, true);
  assert.equal((await same).synced, true);
  assert.equal((await newer).synced, true);
  assert.equal((await runtime()).reason, "fresh");
  assert.equal(calls, 2);
});

test("confidence backfill scans changed paths in capped batches and skips an idle request", async () => {
  let change = 1;
  const scopes = [];
  const runtime = createRuntime({
    files: () => [
      { relPath: "memory/smart-add/a.md", mtimeMs: change },
      { relPath: "memory/smart-add/b.md", mtimeMs: 1 },
    ],
    manager: { async sync() {} },
    backfill(_now, { paths }) {
      scopes.push(paths);
      return { scanned: scopes.length === 2 ? 500 : 1, inserted: 1 };
    },
  });
  await runtime();
  await runtime();
  change += 1;
  await runtime();
  await runtime();
  await runtime();
  assert.deepEqual(scopes, [null, ["memory/smart-add/a.md"], ["memory/smart-add/a.md"]]);
});

test("backfill failure is distinct and retries without redoing the successful index sync", async () => {
  let syncCalls = 0;
  let backfillCalls = 0;
  const runtime = createRuntime({
    files: () => [{ relPath: "a.md", mtimeMs: 1 }],
    manager: { async sync() { syncCalls += 1; } },
    backfill() {
      if (++backfillCalls === 1) throw new Error("backfill unavailable");
      return { scanned: 1, inserted: 1 };
    },
  });
  await assert.rejects(runtime(), error => (
    error.message === "backfill unavailable" && error.index_sync_stage === "engine_backfill"
  ));
  const retry = await runtime();
  assert.equal(retry.reason, "fresh");
  assert.deepEqual(retry.backfill, { scanned: 1, inserted: 1 });
  assert.equal(syncCalls, 1);
  assert.equal(backfillCalls, 2);
});
