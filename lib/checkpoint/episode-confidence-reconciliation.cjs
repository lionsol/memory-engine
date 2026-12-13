"use strict";

const { createHash } = require("node:crypto");
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { resolveMemoryEnginePaths } = require("../runtime/paths.cjs");
const { openCoreDbReadonly, openEngineDbIsolated } = require("../db/isolated-dbs.js");
const { ensureCoreStoreCompatibility } = require("../db/core-store.cjs");
const { inventory, ROOT } = require("./episode-projection.cjs");
const { run } = require("./episode-confidence-repair.cjs");
const {
  isStableMemoryIdentityReady, DEFAULT_EMBEDDING_MODEL, DEFAULT_EMBEDDING_DIMENSION, validateEmbeddingVector,
} = require("../db/stable-memory-identity.cjs");

const hash = value => createHash("sha256").update(value).digest("hex");

function reconcileEpisodeConfidence({ apply = false, maxChunks = 20, paths: options } = {}) {
  if (!Number.isSafeInteger(maxChunks) || maxChunks < 1 || maxChunks > 100) {
    throw new Error("maxChunks must be an integer between 1 and 100");
  }
  const paths = resolveMemoryEnginePaths(options);
  const memoryDir = paths.memoryDir;
  const result = { status: "complete", dry_run: !apply, eligible: 0, initialized: 0, remaining: 0 };
  if (!existsSync(join(memoryDir, ROOT))) return { ...result, status: "no_projections" };
  if (!existsSync(paths.coreDbPath) || !existsSync(paths.engineDbPath)) {
    return { ...result, status: "storage_unavailable" };
  }
  const core = openCoreDbReadonly(paths);
  let engine;
  const plans = [];
  try {
    engine = openEngineDbIsolated({ ...paths, readonly: true });
    if (!isStableMemoryIdentityReady(engine)) return { ...result, status: "identity_schema_unavailable" };
    const existing = new Set(engine.prepare("SELECT chunk_id FROM memory_confidence").all().map(row => row.chunk_id));
    const pending = core.prepare("SELECT * FROM chunks WHERE path LIKE 'memory/episodes/%' ORDER BY path, start_line, id")
      .all().filter(row => !existing.has(row.id));
    const dates = new Set(pending.map(row => /^memory\/episodes\/(\d{4}-\d{2}-\d{2})\.md$/.exec(row.path)?.[1]).filter(Boolean));
    const projections = [...dates].flatMap(date => inventory(memoryDir, date))
      .filter(file => file.doc.payload.publication_status === "published");
    const sources = new Map(), groups = new Map();
    const { physicalChunksFrom } = ensureCoreStoreCompatibility(core);
    const embedding = core.prepare("SELECT model, embedding FROM " + physicalChunksFrom + " WHERE id=?");
    let selected = 0;
    for (const row of pending) {
      if (typeof row.text !== "string" || row.text.length > 2000 || !row.text.includes("checkpoint-derived:v1 archive=")) continue;
      const candidates = projections.filter(file => file.doc.payload.path === row.path);
      if (!candidates.length) continue;
      if (!sources.has(row.path)) {
        const text = readFileSync(join(paths.episodesDir, row.path.slice("memory/episodes/".length)), "utf8");
        sources.set(row.path, { text, lines: text.split(/\r?\n/), sha256: hash(text) });
      }
      const source = sources.get(row.path);
      const published = candidates.find(file => file.doc.payload.text === source.text);
      if (!published || row.text.trim() !== source.lines.slice(row.start_line - 1, row.end_line).join("\n").trim()
        || !published.itemLines.some(item => item.line >= row.start_line && item.line <= row.end_line)) continue;
      const cached = embedding.get(row.id);
      let vector;
      try { vector = JSON.parse(cached?.embedding); } catch { continue; }
      if (cached?.model !== DEFAULT_EMBEDDING_MODEL
        || !validateEmbeddingVector(vector, { expectedDimension: DEFAULT_EMBEDDING_DIMENSION }).ok) continue;
      result.eligible++;
      if (selected >= maxChunks) continue;
      if (!groups.has(row.path)) groups.set(row.path, {
        path: row.path, source_sha256: source.sha256, projection_id: published.doc.projection_id, chunks: [],
      });
      groups.get(row.path).chunks.push({
        id: row.id, start_line: row.start_line, end_line: row.end_line, text_sha256: hash(row.text),
      });
      selected++;
    }
    for (const group of groups.values()) {
      for (let index = 0; index < group.chunks.length; index += 2) {
        plans.push({ ...group, chunks: group.chunks.slice(index, index + 2) });
      }
    }
  } finally {
    engine?.close();
    core.close();
  }
  for (const plan of plans) {
    const repaired = run(plan, { apply, paths });
    result.initialized += repaired.initialized || 0;
  }
  result.remaining = result.eligible - result.initialized;
  result.status = apply ? (result.remaining ? "backlog" : "complete") : "preview";
  return result;
}

module.exports = { reconcileEpisodeConfidence };
