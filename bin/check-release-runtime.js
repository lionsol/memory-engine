#!/usr/bin/env node
// Run only in an unpacked candidate. Keep native aborts out of the parent.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { readFileSync, mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { cliArgs } = require("../lib/checkpoint/codex-summary.cjs");

function checkSchemas() {
  for (const name of [
    "derived_summary", "claim_ledger", "claim_ledger_fragments",
    "scoped_summary", "scoped_summary_repair", "claim_audit_review",
  ]) {
    const args = cliArgs({ model: "probe", effort: "low" }, name);
    const i = args.indexOf("--output-schema");
    assert.ok(i >= 0, name);
    const schema = JSON.parse(readFileSync(args[i + 1], "utf8"));
    assert.equal(schema.type, "object", name);
    assert.equal(schema.additionalProperties, false, name);
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort(), name);
    for (const key of ["target_date", "version", "binding"]) assert.ok(schema.properties[key], name);
  }
}

async function checkRelease() {
  checkSchemas();
  for (const flags of [[], ["--max-old-space-size=64"]]) {
    const result = spawnSync(process.execPath, [...flags, __filename, "--sqlite-child"], {
      stdio: "inherit", timeout: 60000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, "SQLite stress failed: " + (result.signal || result.status));
  }
  const lance = require("@lancedb/lancedb");
  const dir = mkdtempSync(join(tmpdir(), "me-release-"));
  try {
    const db = await lance.connect(dir);
    try {
      const table = await db.createTable("probe", [{ id: "ok", vector: [1, 0] }]);
      try {
        const rows = await table.vectorSearch([1, 0]).limit(1).toArray();
        assert.equal(rows[0].id, "ok");
      } finally { table.close(); }
    } finally { db.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const binding = require.resolve("better-sqlite3/build/Release/better_sqlite3.node");
  const sha256 = createHash("sha256").update(readFileSync(binding)).digest("hex");
  console.log(JSON.stringify({ node: process.version, abi: process.versions.modules,
    sqliteBindingSha256: sha256, schemas: 6, sqliteQueries: 200002, lance: "ok" }));
}

if (process.argv[2] === "--sqlite-child") {
  const { stressSqlite } = require("../lib/runtime-authority/native-smoke-helper.cjs");
  stressSqlite(require("better-sqlite3"));
} else {
  checkRelease().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
