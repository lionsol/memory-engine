#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { resolveMemoryEnginePaths } = require("../lib/runtime/paths.cjs");
const { openCoreDbReadonly, openEngineDbIsolated } = require("../lib/db/isolated-dbs.js");
const { ensureCoreStoreCompatibility } = require("../lib/db/core-store.cjs");
const { resolveMultiEntrySessionFlush } = require("../lib/checkpoint/smart-add-entry-identity.js");
const { businessDateToUtcRange } = require("../lib/business-time.cjs");
const {
  assignStableMemoryIdentity, assertStableMemoryIdentitySchema, contentHash,
  DEFAULT_EMBEDDING_MODEL, DEFAULT_EMBEDDING_DIMENSION, embeddingFingerprint, validateEmbeddingVector,
} = require("../lib/db/stable-memory-identity.cjs");

const hash = value => createHash("sha256").update(value).digest("hex");

function run(plan, { apply = false, paths = resolveMemoryEnginePaths() } = {}) {
  const date = /^memory\/smart-add\/(\d{4}-\d{2}-\d{2})\.md$/.exec(plan.path)?.[1];
  assert.ok(date, "canonical smart-add path required");
  assert.match(plan.source_sha256, /^[a-f0-9]{64}$/);
  assert.ok(Array.isArray(plan.chunks) && plan.chunks.length > 0 && plan.chunks.length <= 2,
    "one or two reviewed chunks required");
  assert.equal(new Set(plan.chunks.map(row => row.id)).size, plan.chunks.length);
  const core = openCoreDbReadonly(paths);
  let engine;
  try {
    engine = openEngineDbIsolated({ ...paths, readonly: !apply });
    const { physicalChunksFrom } = ensureCoreStoreCompatibility(core);
    const processBatch = () => {
      assertStableMemoryIdentitySchema(engine);
      const source = readFileSync(join(paths.workspaceDir, plan.path), "utf8");
      assert.equal(hash(source), plan.source_sha256, "source changed");
      // Preserve the source-day age instead of refreshing old logs at repair time.
      const fileTime = businessDateToUtcRange(date, "Asia/Shanghai").endSec - 1;
      const approved = plan.chunks.map(expected => {
        assert.match(expected.id, /^[a-f0-9]{64}$/);
        assert.match(expected.text_sha256, /^[a-f0-9]{64}$/);
        const chunk = core.prepare("SELECT * FROM " + physicalChunksFrom + " WHERE id=?").get(expected.id);
        assert.ok(chunk, "Core chunk missing");
        assert.equal(chunk.path, plan.path);
        assert.equal(chunk.start_line, expected.start_line);
        assert.equal(chunk.end_line, expected.end_line);
        assert.equal(hash(chunk.text), expected.text_sha256, "Core text changed");
        const entries = resolveMultiEntrySessionFlush(chunk, source);
        assert.ok(entries, "chunk has mixed or unverified source entries");
        assert.deepEqual(entries, expected.source_entry_ids);
        const entryTimes = entries.map(id => {
          const entryDate = /^(\d{4}-\d{2}-\d{2})T/.exec(id)?.[1];
          assert.ok(entryDate, "source entry day is unavailable");
          return businessDateToUtcRange(entryDate, "Asia/Shanghai").endSec - 1;
        });
        const sourceTime = Math.max(fileTime, ...entryTimes);
        assert.ok(sourceTime < Math.floor(Date.now() / 1000), "source day is not complete");
        assert.ok(chunk.text.length <= 2000, "canonical embedding must cover the whole chunk");
        assert.equal(chunk.model, DEFAULT_EMBEDDING_MODEL);
        const vector = JSON.parse(chunk.embedding);
        assert.equal(validateEmbeddingVector(vector, { expectedDimension: DEFAULT_EMBEDDING_DIMENSION }).ok, true);
        const fingerprint = embeddingFingerprint(vector);
        const existing = engine.prepare("SELECT * FROM memory_confidence WHERE chunk_id=?").get(chunk.id);
        const identities = engine.prepare("SELECT * FROM memory_identity WHERE core_chunk_id_snapshot=? AND state IN ('active','recovered')").all(chunk.id);
        if (existing) {
          assert.equal(identities.length, 1);
          assert.equal(existing.entity_id, identities[0].entity_id);
          assert.equal(existing.content_hash, contentHash(chunk.text));
          assert.equal(existing.embedding_fingerprint, fingerprint);
          assert.equal(existing.category, "raw_log");
        } else {
          assert.equal(identities.length, 0, "existing identity requires separate recovery");
        }
        return { chunk, entries, fingerprint, existing, sourceTime };
      });
      if (!apply) return { mode: "preview", eligible: approved.filter(row => !row.existing).length };
      const record = engine.prepare("INSERT INTO memory_events (event_type,memory_id,source,metadata_json) VALUES (?,?,?,?)");
      const changes = [];
      for (const { chunk, entries, fingerprint, existing, sourceTime } of approved) {
        if (existing) continue;
        const result = assignStableMemoryIdentity(engine, {
          skipSchema: true, chunkId: chunk.id, path: plan.path, text: chunk.text, source: "core",
          initialConfidence: 0.5, confidence: 0.5, baseTau: 7, category: "raw_log",
          lastConfidenceUpdate: sourceTime, embeddingModel: DEFAULT_EMBEDDING_MODEL,
          embeddingFingerprint: fingerprint,
        });
        assert.equal(result.confidence.created, true);
        const event = record.run("memory_confidence_repaired", chunk.id, "repair-session-flush-confidence",
          JSON.stringify({ before: null, path: plan.path, source_sha256: plan.source_sha256,
            source_entry_ids: entries, source_time_basis: "latest_source_or_entry_day_upper_bound",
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
      "Usage: node bin/repair-session-flush-confidence.cjs [--apply] < reviewed-plan.json");
    console.log(JSON.stringify(run(JSON.parse(readFileSync(0, "utf8")), { apply: args.length === 1 }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
