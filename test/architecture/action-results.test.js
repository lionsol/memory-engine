import test from "node:test";
import assert from "node:assert/strict";

import { ACTION_ERROR_CODE } from "../../lib/contracts/errors.js";
import { createMemoryEngineExecute } from "../../lib/tools/memory-engine-actions.js";

const cancelStatus = { error: ACTION_ERROR_CODE.STATUS_CANCELLED, code: ACTION_ERROR_CODE.STATUS_CANCELLED };
const status = { action: "status" };

function withEmptyDb(read) {
  return read({ prepare: () => ({ all: () => [] }) });
}

test("action error compatibility preserves stable codes and ordinary messages", async () => {
  for (const [error, expected] of [
    [Object.assign(new Error("duplicate prefix"), { code: "AMBIGUOUS_MEMORY_ID" }),
      { error: "AMBIGUOUS_MEMORY_ID", code: "AMBIGUOUS_MEMORY_ID" }],
    [new Error("INVALID_MEMORY_ID"), { error: "INVALID_MEMORY_ID", code: "INVALID_MEMORY_ID" }],
    [new Error("INVALID_CONFIDENCE_STATE"),
      { error: "INVALID_CONFIDENCE_STATE", code: "INVALID_CONFIDENCE_STATE" }],
    [Object.assign(new Error("database is busy"), { code: "SQLITE_BUSY" }), { error: "database is busy" }],
    [Object.assign(new Error("INVALID_MEMORY_ID"), { code: "SQLITE_ERROR" }), { error: "INVALID_MEMORY_ID" }],
  ]) {
    const fail = () => { throw error; };
    const execute = createMemoryEngineExecute({ withDb: fail, existsSync: fail });
    assert.deepEqual(await execute("status", status), expected);
    assert.deepEqual(await execute("kg", { action: "kg-bridge" }), expected);
  }
});

test("status preserves its payload when Lance is unavailable or degraded", async () => {
  const execute = createMemoryEngineExecute({ withDb: withEmptyDb });
  const base = await execute("status", status);
  assert.deepEqual(base, {
    chunks_total: 0,
    confidence_tracked: 0,
    engine_confidence_total: 0,
    engine_confidence_orphaned: 0,
    chunks_missing_confidence: 0,
    chunks_missing_confidence_lifecycle: 0,
    chunks_missing_confidence_unclassified: 0,
    chunks_missing_confidence_outside_lifecycle: 0,
    identity_unknown_legacy: 0,
    archived: 0,
    protected: 0,
    conflicted: 0,
    avg_confidence: 0,
    avg_tau: 0,
    avg_hits: 0,
    by_category: [],
    lance_available: false,
  });
  const timedOut = createMemoryEngineExecute({
    withDb: withEmptyDb,
    getLancedbRuntime: async options => {
      assert.deepEqual(options, { timeoutMs: 3000 });
      return { readyState: "initializing", timedOut: true };
    },
  });
  assert.deepEqual(await timedOut("status", status), {
    ...base, lance_ready_state: "initializing", lance_error: "initialization_timeout",
  });
  const queryFailed = createMemoryEngineExecute({
    withDb: withEmptyDb,
    getLancedbTable: () => ({
      async schema() { throw new Error("schema unavailable"); },
    }),
  });
  assert.deepEqual(await queryFailed("status", status), { ...base, lance_error: "schema unavailable" });
});

test("pre-aborted trusted Status starts no reads and model parameters cannot cancel it", async () => {
  const controller = new AbortController();
  controller.abort(new Error("private abort reason"));
  let reads = 0;
  const execute = createMemoryEngineExecute({
    withDb: callback => {
      reads += 1;
      return withEmptyDb(callback);
    },
  });

  assert.deepEqual(await execute("status", status, controller.signal), cancelStatus);
  assert.equal(reads, 0);
  assert.equal((await execute("status", { ...status, signal: { aborted: true } })).chunks_total, 0);
  assert.equal(reads, 2);
});

test("guarded Status forwards the host signal and does not query after readiness resolves late", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const readiness = Promise.withResolvers();
  let policySignal;
  let schemaCalls = 0;
  const execute = createMemoryEngineExecute({
    withDb: withEmptyDb,
    derivedEvidencePolicy: (_invocation, trustedContext) => {
      policySignal = trustedContext.signal;
      return null;
    },
    getLancedbRuntime: options => {
      started.resolve(options);
      return readiness.promise;
    },
  });

  const result = execute("status", status, controller.signal);
  const outcome = await Promise.race([started.promise, result]);
  assert.deepEqual(outcome, { timeoutMs: 3000, signal: controller.signal });
  assert.equal(policySignal, controller.signal);
  controller.abort();
  readiness.resolve({ table: { schema() { schemaCalls += 1; } } });
  assert.deepEqual(await result, cancelStatus);
  assert.equal(schemaCalls, 0);
});

test("aborting an in-flight Lance schema read prevents count and row queries", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const schema = Promise.withResolvers();
  const calls = [];
  const execute = createMemoryEngineExecute({
    withDb: withEmptyDb,
    getLancedbTable: () => ({
      schema() {
        calls.push("schema");
        started.resolve("schema");
        return schema.promise;
      },
      async countRows() { calls.push("count"); return 0; },
      query() { calls.push("query"); },
    }),
  });

  const result = execute("status", status, controller.signal);
  assert.equal(await Promise.race([started.promise, result]), "schema");
  controller.abort();
  schema.resolve({ fields: [] });
  assert.deepEqual(await result, cancelStatus);
  assert.deepEqual(calls, ["schema"]);
});
