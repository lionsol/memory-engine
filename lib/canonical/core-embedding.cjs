"use strict";
const { ensureCoreStoreCompatibility } = require("../db/core-store.cjs");
const { validateEmbeddingVector, DEFAULT_EMBEDDING_MODEL } = require("../db/stable-memory-identity.cjs");
function readCoreEmbeddingForProjection(db, memoryId, input, model = DEFAULT_EMBEDDING_MODEL) {
  const descriptor = ensureCoreStoreCompatibility(db);
  const row = db.prepare("SELECT text, model, embedding FROM " + descriptor.physicalChunksFrom + " WHERE id = ?").get(memoryId);
  if (row?.text !== input || row.model !== model || !row.embedding) return null;
  try {
    const vector = JSON.parse(row.embedding);
    return validateEmbeddingVector(vector).ok ? vector : null;
  } catch { return null; }
}
module.exports = { readCoreEmbeddingForProjection };
