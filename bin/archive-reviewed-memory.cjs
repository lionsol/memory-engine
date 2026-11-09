#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { resolveMemoryEnginePaths } = require("../lib/runtime/paths.cjs");
const { openCoreDbReadonly, openEngineDbIsolated } = require("../lib/db/isolated-dbs.js");
const {
  archiveMemoryIdentity,
  assertStableMemoryIdentitySchema,
} = require("../lib/db/stable-memory-identity.cjs");

const hash = value => createHash("sha256").update(value).digest("hex");
const isHash = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function run(plan, { apply }) {
  assert.match(plan.path, /^memory\/smart-add\/\d{4}-\d{2}-\d{2}\.md$/);
  assert.ok(isHash(plan.source_sha256), "source SHA-256 required");
  assert.ok(Array.isArray(plan.chunks) && plan.chunks.length > 0 && plan.chunks.length <= 2,
    "one reviewed file with at most two chunks is required");
  const ids = new Set(plan.chunks.map(row => row.id));
  assert.equal(ids.size, plan.chunks.length, "duplicate chunk ID");
  const paths = resolveMemoryEnginePaths();
  assert.ok(existsSync(paths.engineDbPath), "Engine DB must exist");
  const core = openCoreDbReadonly(paths);
  let engine;
  try {
    core.exec("BEGIN");
    engine = openEngineDbIsolated({ ...paths, readonly: !apply });
    const loadSource = () => {
      const bytes = readFileSync(join(paths.workspaceDir, plan.path));
      assert.equal(hash(bytes), plan.source_sha256, "source file changed");
      return bytes.toString("utf8").split(/\r?\n/);
    };
    const verify = () => {
      assertStableMemoryIdentitySchema(engine);
      const lines = loadSource();
      const coreRows = core.prepare("SELECT id,start_line,end_line,text FROM chunks WHERE path=?").all(plan.path);
      assert.equal(coreRows.length, ids.size, "review must cover the whole source file");
      const coreById = new Map(coreRows.map(row => [row.id, row]));
      return plan.chunks.map(expected => {
        assert.ok(isHash(expected.id) && isHash(expected.text_sha256), "full chunk ID and SHA-256 required");
        const chunk = coreById.get(expected.id);
        assert.ok(chunk, "Core chunk missing");
        assert.equal(chunk.start_line, expected.start_line);
        assert.equal(chunk.end_line, expected.end_line);
        assert.equal(hash(chunk.text), expected.text_sha256, "indexed content changed");
        assert.equal(chunk.text.trim(), lines.slice(chunk.start_line - 1, chunk.end_line).join("\n").trim(),
          "indexed text no longer matches original source");
        const row = engine.prepare("SELECT * FROM memory_confidence WHERE chunk_id=?").get(chunk.id);
        assert.ok(row, "Engine row missing");
        assert.equal(row.entity_id, expected.entity_id);
        assert.equal(row.category, "raw_log");
        assert.equal(row.last_confidence_update, expected.last_confidence_update);
        assert.equal(row.is_protected, 0);
        assert.equal(row.is_archived, 0);
        assert.equal(row.hit_count, 0);
        assert.equal(row.conflict_flag, 0);
        const bound = engine.prepare("SELECT chunk_id FROM memory_confidence WHERE entity_id=?").all(row.entity_id);
        assert.deepEqual(bound.map(x => x.chunk_id), [chunk.id], "identity must bind only the reviewed chunk");
        const identity = engine.prepare("SELECT * FROM memory_identity WHERE entity_id=?").get(row.entity_id);
        assert.ok(identity && ["active", "recovered"].includes(identity.state), "identity cannot be archived");
        assert.equal(identity.state, expected.identity_state);
        assert.equal(identity.updated_at, expected.identity_updated_at);
        assert.equal(identity.core_chunk_id_snapshot, chunk.id);
        return { chunk, row, identity };
      });
    };
    if (!apply) return { mode: "preview", source: plan.path, eligible: verify().map(x => x.chunk.id) };

    const changes = engine.transaction(() => {
      const approved = verify();
      const record = engine.prepare(
        "INSERT INTO memory_events (event_type,memory_id,source,metadata_json) VALUES (?,?,?,?)",
      );
      const nowSec = Math.floor(Date.now() / 1000);
      return approved.map(({ chunk, row, identity }) => {
        const afterIdentity = archiveMemoryIdentity(engine, row.entity_id, { nowSec });
        const after = engine.prepare("SELECT * FROM memory_confidence WHERE chunk_id=?").get(chunk.id);
        assert.deepEqual(after, { ...row, is_archived: 1 });
        assert.deepEqual(afterIdentity, { ...identity, state: "archived", updated_at: nowSec });
        const event = record.run("memory_archived", chunk.id, "archive-reviewed-memory", JSON.stringify({
          source: plan.path, source_sha256: plan.source_sha256, indexed_text_sha256: hash(chunk.text),
          before: { confidence: row, identity }, after: { is_archived: 1, state: "archived", updated_at: nowSec },
        }));
        return { id: chunk.id, entity_id: row.entity_id, state: afterIdentity.state, event_id: Number(event.lastInsertRowid) };
      });
    }).immediate();
    return { mode: "applied", source: plan.path, archived: changes, source_sha256: plan.source_sha256 };
  } finally {
    engine?.close();
    core.close();
  }
}

try {
  const args = process.argv.slice(2);
  assert.ok(args.length === 0 || (args.length === 1 && args[0] === "--apply"),
    "Usage: node bin/archive-reviewed-memory.cjs [--apply] < review-plan.json");
  const plan = JSON.parse(readFileSync(0, "utf8"));
  console.log(JSON.stringify(run(plan, { apply: args.length === 1 }), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
