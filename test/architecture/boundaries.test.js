import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inventory, reachable, specifiers, violations } from "../../tools/architecture/dependencies.mjs";
import * as actions from "../../lib/tools/memory-engine-actions.js";
import * as hybrid from "../../lib/recall/hybrid-search.js";
import { MEMORY_ENGINE_TOOL_NAMES } from "../../lib/tools/register-memory-engine-tools.js";

test("literal imports include side effects, re-exports, CommonJS and dynamic import", () => {
  assert.deepEqual(specifiers([
    "import './setup.js';", "export { a } from './a.js';", "const m = require('./b');",
    "await import('./c.mjs');", "import {\n d,\n} from './d.js';", "// require('ignored')",
  ].join("\n")), ["./setup.js", "./a.js", "./b", "./c.mjs", "./d.js"]);
});

test("guard catches transitive offline imports, reversed dependencies and cycles", () => {
  const graph = new Map([
    ["index.js", ["lib/recall/a.js"]],
    ["lib/recall/a.js", ["lib/benchmark/b.js", "lib/tools/c.js"]],
    ["lib/tools/c.js", ["lib/recall/a.js", "better-sqlite3"]],
    ["lib/domain/d.js", ["node:fs"]],
    ["lib/benchmark/b.js", []],
  ]);
  assert.equal(reachable(graph, "index.js").size, 4);
  const issues = violations(graph, ["index.js"]);
  for (const kind of ["offline", "reverse", "cycle", "storage", "domain"]) {
    assert.ok(issues.some(edge => edge.startsWith(kind + " ")), kind);
  }
});

test("guard classifies relocated Recent audits and their compatibility files as offline", () => {
  const audits = [
    "lib/ops/recent-rollout-readiness-audit.js",
    "lib/quality/recent-shadow-audit.js",
    "lib/recall/hybrid/recent-performance-probe.js",
  ];
  const graph = new Map([
    ["index.js", ["lib/recall/collection.js"]],
    ["lib/recall/collection.js", audits],
    ...audits.map(file => [file, []]),
  ]);
  assert.deepEqual(violations(graph, ["index.js"]),
    audits.map(file => "offline lib/recall/collection.js -> " + file).sort());
});

test("architecture exceptions are an exact inventory; remove resolved edges and review additions", () => {
  const baseline = JSON.parse(readFileSync(new URL("./exceptions.json", import.meta.url)));
  assert.deepEqual(violations(inventory()), baseline);
});

test("tool and production Hybrid entrypoint exports remain compatible", () => {
  assert.deepEqual([...MEMORY_ENGINE_TOOL_NAMES].sort(), ["memory_engine", "memory_engine_get", "memory_engine_search"]);
  assert.deepEqual(Object.keys(actions).sort(), [
    "createMemoryEngineExecute", "createMemoryEngineGetExecute", "createMemoryEngineSearchExecute",
  ]);
  assert.deepEqual(Object.keys(hybrid).sort(), [
    "hybridSearch", "inferCategoryFromPath", "resolveSearchNowSec", "validateSearchNowSec",
  ]);
  for (const entry of [...Object.values(actions), ...Object.values(hybrid)]) assert.equal(typeof entry, "function");
});

test("Search result projection does not load archive or episode readers", () => {
  const dependencies = reachable(inventory(), "lib/tools/search-result.js");
  assert.equal(dependencies.has("lib/checkpoint/derived-summary-markers.cjs"), true);
  for (const path of [
    "lib/checkpoint/derived-summary-read.cjs",
    "lib/checkpoint/derived-summary.js",
    "lib/checkpoint/episode-projection.cjs",
    "lib/checkpoint/summary-memory-archive.cjs",
  ]) {
    assert.equal(dependencies.has(path), false, path);
  }
});

test("invalid inputs and unauthorized cite fail before any storage or retrieval", async () => {
  const calls = [];
  const unexpected = () => { calls.push("unexpected"); throw Error("unexpected I/O"); };
  const runtime = { withDb: unexpected, withCoreDb: unexpected, withEngineDb: unexpected,
    appendSmartAdd: unexpected, hybridSearch: unexpected, recordMemoryEvent: unexpected };
  const run = actions.createMemoryEngineExecute(runtime);
  const get = actions.createMemoryEngineGetExecute(runtime);
  assert.deepEqual(await run("a", { action: "add" }), { error: "text required for add" });
  assert.deepEqual(await run("b", { action: "search", text: "x", top_k: 51 }),
    { error: "INVALID_TOP_K", code: "INVALID_TOP_K" });
  assert.deepEqual(await run("c", { action: "cite", chunk_ids: ["id"], authorized: true }),
    { error: "MEMORY_CITE_NOT_AUTHORIZED", code: "MEMORY_CITE_NOT_AUTHORIZED" });
  assert.deepEqual(await run("d", { action: "update" }), { error: "chunk_id required" });
  assert.deepEqual(await get("e", { id: " " }), { error: "id required" });
  assert.deepEqual((await run("f", { action: "unknown" })).available,
    ["add", "search", "cite", "update", "status", "archive", "kg-bridge", "detect-conflicts"]);
  assert.deepEqual(calls, []);
});
