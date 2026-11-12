#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { resolveMemoryEnginePaths } = require("../lib/runtime/paths.cjs");
const { openCoreDbReadonly, openEngineDbIsolated } = require("../lib/db/isolated-dbs.js");
const { ensureCoreStoreCompatibility } = require("../lib/db/core-store.cjs");
const { readProjection } = require("../lib/checkpoint/episode-projection.cjs");
const {
  assignStableMemoryIdentity, assertStableMemoryIdentitySchema, contentHash,
  DEFAULT_EMBEDDING_MODEL, DEFAULT_EMBEDDING_DIMENSION, embeddingFingerprint, validateEmbeddingVector,
} = require("../lib/db/stable-memory-identity.cjs");

const hash = value => createHash("sha256").update(value).digest("hex");

function run(plan, { apply = false, paths = resolveMemoryEnginePaths() } = {}) {
  const date = /^memory\/episodes\/(\d{4}-\d{2}-\d{2})\.md$/.exec(plan.path)?.[1];
  assert.ok(date, "canonical episode path required");
  assert.match(plan.source_sha256, /^[a-f0-9]{64}$/);
  assert.match(plan.projection_id, /^[a-f0-9]{64}$/);
  assert.ok(Array.isArray(plan.chunks) && plan.chunks.length > 0 && plan.chunks.length <= 2,
    "one or two reviewed chunks required");
  assert.equal(new Set(plan.chunks.map(row => row.id)).size, plan.chunks.length, "duplicate chunk");
  const core = openCoreDbReadonly(paths);
  let engine;
  try {
    engine = openEngineDbIsolated({ ...paths, readonly: !apply });
    const { physicalChunksFrom } = ensureCoreStoreCompatibility(core);
    const inspect = () => {
      assertStableMemoryIdentitySchema(engine);
      const source = readFileSync(join(paths.workspaceDir, plan.path), "utf8");
      assert.equal(hash(source), plan.source_sha256, "source changed");
      const projection = readProjection(join(paths.workspaceDir, "memory"), date, plan.projection_id);
      assert.equal(projection.doc.payload.publication_status, "published");
      assert.equal(projection.doc.payload.text, source, "source differs from published projection");
      assert.match(source, /^category: episodic$/m);
      const generated = Date.parse(/^generatedAt: (.+)$/m.exec(source)?.[1]);
      assert.ok(Number.isFinite(generated) && generated > 0, "generation time required");
      const lines = source.split(/\r?\n/);
      return plan.chunks.map(expected => {
        assert.match(expected.id, /^[a-f0-9]{64}$/);
        assert.match(expected.text_sha256, /^[a-f0-9]{64}$/);
        const chunk = core.prepare("SELECT * FROM " + physicalChunksFrom + " WHERE id = ?").get(expected.id);
        assert.ok(chunk, "Core chunk missing");
        assert.equal(chunk.path, plan.path);
        assert.equal(chunk.start_line, expected.start_line);
        assert.equal(chunk.end_line, expected.end_line);
        assert.equal(hash(chunk.text), expected.text_sha256, "Core text changed");
        assert.equal(chunk.text.trim(), lines.slice(chunk.start_line - 1, chunk.end_line).join("\n").trim(),
          "Core text differs from source");
        assert.ok(chunk.text.length <= 2000, "canonical embedding must cover the whole chunk");
        const items = projection.itemLines.filter(item => item.line >= chunk.start_line && item.line <= chunk.end_line);
        assert.ok(items.length > 0, "a complete archived summary item is required");
        assert.equal(chunk.model, DEFAULT_EMBEDDING_MODEL);
        const vector = JSON.parse(chunk.embedding);
        assert.equal(validateEmbeddingVector(vector, { expectedDimension: DEFAULT_EMBEDDING_DIMENSION }).ok, true);
        const fingerprint = embeddingFingerprint(vector);
        const existing = engine.prepare("SELECT * FROM memory_confidence WHERE chunk_id=?").get(chunk.id);
        const identities = engine.prepare("SELECT * FROM memory_identity WHERE core_chunk_id_snapshot=? AND state IN ('active','recovered')").all(chunk.id);
        if (existing) {
          assert.equal(identities.length, 1, "existing stable identity missing");
          assert.equal(existing.entity_id, identities[0].entity_id);
          assert.equal(existing.content_hash, contentHash(chunk.text));
          assert.equal(existing.embedding_fingerprint, fingerprint);
          assert.equal(existing.category, "episodic");
        } else {
          assert.equal(identities.length, 0, "an existing identity requires separate recovery");
        }
        return { chunk, existing, fingerprint, generated: Math.floor(generated / 1000),
          archive_id: projection.stored.archive_id, item_indexes: items.map(item => item.item_index) };
      });
    };

    const processBatch = () => {
      const reviewed = inspect();
      if (!apply) return { mode: "preview", eligible: reviewed.filter(row => !row.existing).length };
      const record = engine.prepare("INSERT INTO memory_events (event_type,memory_id,source,metadata_json) VALUES (?,?,?,?)");
      const changes = [];
      for (const { chunk, existing, fingerprint, generated, archive_id, item_indexes } of reviewed) {
        if (existing) continue;
        const result = assignStableMemoryIdentity(engine, {
          skipSchema: true, chunkId: chunk.id, path: plan.path, text: chunk.text, source: "core",
          initialConfidence: 0.7, confidence: 0.7, baseTau: 30, category: "episodic",
          lastConfidenceUpdate: generated, embeddingModel: DEFAULT_EMBEDDING_MODEL,
          embeddingFingerprint: fingerprint,
        });
        assert.equal(result.confidence.created, true);
        const event = record.run("memory_confidence_repaired", chunk.id, "repair-episode-confidence",
          JSON.stringify({ before: null, source_sha256: plan.source_sha256, path: plan.path,
            projection_id: plan.projection_id, archive_id, item_indexes,
            after: engine.prepare("SELECT * FROM memory_confidence WHERE chunk_id=?").get(chunk.id) }));
        changes.push({ id: chunk.id, entity_id: result.entity.entity_id, event_id: Number(event.lastInsertRowid) });
      }
      return { mode: "applied", initialized: changes.length, changes };
    };
    return core.transaction(() => apply ? engine.transaction(processBatch).immediate() : processBatch())();
  } finally {
    engine?.close();
    core.close();
  }
}

module.exports = { run };
if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    assert.ok(args.length === 0 || (args.length === 1 && args[0] === "--apply"),
      "Usage: node bin/repair-episode-confidence.cjs [--apply] < reviewed-plan.json");
    console.log(JSON.stringify(run(JSON.parse(readFileSync(0, "utf8")), { apply: args.length === 1 }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
