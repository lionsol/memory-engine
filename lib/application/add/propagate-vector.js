import { readCoreEmbeddingForProjection } from "../../canonical/core-embedding.cjs";
import { getCanonicalMemoryById } from "../../canonical/read-adapter.js";
import {
  materializeCanonicalLanceRow,
  projectCanonicalMemoryToVectorProjection,
} from "../../canonical/vector-projection.js";
import lanceMembership from "../../checkpoint/lance-membership.cjs";
import { embeddingFingerprint, validateEmbeddingVector } from "../../db/stable-memory-identity.cjs";

const { readScopedLanceIds } = lanceMembership;
const MAX_VECTOR_ERRORS = 20;

async function readVectorDimension(table) {
  if (typeof table?.schema !== "function") return null;
  const schema = await table.schema();
  const field = (schema?.fields || []).find(item => String(item?.name || "") === "vector");
  const candidate = field?.type?.listSize ?? field?.type?.list_size ?? null;
  return Number.isInteger(Number(candidate)) && Number(candidate) > 0 ? Number(candidate) : null;
}

async function readLanceFingerprintSchema(table) {
  if (!table) {
    return {
      status: "unverified",
      reason: "lancedb_unavailable",
      hasColumn: false,
    };
  }
  if (typeof table.schema !== "function") {
    return {
      status: "unverified",
      reason: "schema_unavailable",
      hasColumn: false,
    };
  }
  try {
    const schema = await table.schema();
    const hasColumn = (schema?.fields || []).some(field => (
      String(field?.name || "") === "embedding_fingerprint"
    ));
    return {
      status: hasColumn ? "verified" : "unverified",
      reason: hasColumn ? null : "fingerprint_column_missing",
      hasColumn,
    };
  } catch (error) {
    return {
      status: "unverified",
      reason: "schema_query_failed",
      hasColumn: false,
      error,
    };
  }
}

async function readLanceEmbeddingFingerprint(table, id) {
  try {
    if (typeof table?.query !== "function") {
      return { status: "unverified", reason: "fingerprint_query_unavailable" };
    }
    let query = table.query();
    if (typeof query?.where !== "function") {
      return { status: "unverified", reason: "fingerprint_query_unavailable" };
    }
    query = query.where(`id = '${String(id).replace(/'/g, "''")}'`) || query;
    if (typeof query.select === "function") {
      query = query.select(["id", "embedding_fingerprint"]) || query;
    }
    if (typeof query.limit === "function") query = query.limit(1) || query;
    const rows = typeof query.toArray === "function"
      ? await query.toArray()
      : typeof query.execute === "function"
        ? await query.execute()
        : [];
    const fingerprint = rows?.[0]?.embedding_fingerprint;
    if (!fingerprint) {
      return { status: "unverified", reason: "fingerprint_value_missing" };
    }
    return { status: "verified", reason: null, fingerprint: String(fingerprint) };
  } catch (error) {
    return { status: "unverified", reason: "fingerprint_query_failed", error };
  }
}

function boundedVectorError(error, fallback = "vector_propagation_failed") {
  const message = String(error?.message || error || "").trim().replace(/\s+/g, " ");
  if (message === "lancedb_unavailable" || message === "vector offline") return message;
  if (message === "embedding_fingerprint_conflict") return message;
  if (/^canonical_lookup_[a-z0-9_-]+$/.test(message)) return message.slice(0, 120);
  if (/^[A-Z][A-Z0-9_:-]{1,79}$/.test(message)) return message;
  return fallback;
}

export async function propagateAddVectors({
  runCoreDb,
  runEngineDb,
  runEngineDbReadonly,
  getEmbeddingModel,
  addLancedbTable,
  embeddingDimension,
  generateEmbedding,
  resolveCanonicalMemory = getCanonicalMemoryById,
  projectVector = projectCanonicalMemoryToVectorProjection,
  materializeLanceRow = materializeCanonicalLanceRow,
  nowProvider,
}, newCoreRows, stableIdentityByCoreId, nowSec) {
  const vectorState = new Map();
  const vectorErrors = [];
  const addVectorError = (row, lanceState, error, fallback) => {
    const reason = boundedVectorError(error, fallback);
    const id = String(row.id);
    vectorState.set(id, {
      lance_state: lanceState,
      lance_written: 0,
      vector_error: reason,
    });
    if (vectorErrors.length < MAX_VECTOR_ERRORS) {
      vectorErrors.push({ id: id.slice(0, 16), reason });
    }
  };

  let expectedEmbeddingDimension = Number(embeddingDimension);
  if (!Number.isInteger(expectedEmbeddingDimension) || expectedEmbeddingDimension <= 0) {
    expectedEmbeddingDimension = null;
    try {
      expectedEmbeddingDimension = await readVectorDimension(addLancedbTable);
    } catch {
      expectedEmbeddingDimension = null;
    }
  }
  const fingerprintSchema = await readLanceFingerprintSchema(addLancedbTable);
  let fingerprintVerification = fingerprintSchema.status;
  let fingerprintVerificationReason = fingerprintSchema.reason;
  let existingLanceIds = new Set();
  let lanceMembershipReady = false;
  if (!addLancedbTable) {
    for (const row of newCoreRows) {
      addVectorError(row, "pending", "lancedb_unavailable", "lancedb_unavailable");
    }
  } else if (fingerprintSchema.status !== "verified") {
    for (const row of newCoreRows) {
      addVectorError(
        row,
        "pending",
        fingerprintSchema.reason,
        "embedding_metadata_unverified",
      );
    }
  } else {
    try {
      const lanceIdsByCoreId = newCoreRows.map(row => (
        stableIdentityByCoreId.get(String(row.id))?.entity_id || String(row.id)
      ));
      existingLanceIds = await readScopedLanceIds(
        addLancedbTable,
        lanceIdsByCoreId,
      );
      lanceMembershipReady = true;
    } catch (error) {
      for (const row of newCoreRows) {
        addVectorError(row, "pending", error, "lance_membership_unavailable");
      }
    }

    for (const row of lanceMembershipReady ? newCoreRows : []) {
      const stableIdentity = stableIdentityByCoreId.get(String(row.id)) || null;
      const coreId = String(row.id);
      const exactId = stableIdentity?.entity_id || coreId;
      if (existingLanceIds.has(exactId)) {
        let metadataReady = true;
        let metadataState = "existing";
        let metadataError = null;
        if (stableIdentity && typeof runEngineDb === "function") {
          const expectedModel = getEmbeddingModel();
          if (stableIdentity.embedding_model
            && String(stableIdentity.embedding_model) !== String(expectedModel)) {
            metadataReady = false;
            metadataError = "embedding_model_mismatch";
          } else try {
            const fingerprintResult = await readLanceEmbeddingFingerprint(addLancedbTable, exactId);
            if (fingerprintResult.status === "verified") {
              const existingFingerprint = fingerprintResult.fingerprint;
              if (stableIdentity.embedding_fingerprint
                && String(stableIdentity.embedding_fingerprint) !== String(existingFingerprint)) {
                fingerprintVerification = "conflict";
                fingerprintVerificationReason = "embedding_fingerprint_conflict";
                throw new Error("embedding_fingerprint_conflict");
              }
              runEngineDb(db => {
                db.prepare(`
                  UPDATE memory_identity
                  SET embedding_model = COALESCE(?, embedding_model),
                      embedding_fingerprint = ?, updated_at = ?
                  WHERE entity_id = ?
                `).run(
                  expectedModel,
                  existingFingerprint,
                  nowSec,
                  stableIdentity.entity_id,
                );
                db.prepare(`
                  UPDATE memory_confidence
                  SET embedding_model = COALESCE(?, embedding_model), embedding_fingerprint = ?
                  WHERE entity_id = ?
                `).run(
                  expectedModel,
                  existingFingerprint,
                  stableIdentity.entity_id,
                );
              });
            } else {
              metadataReady = false;
              fingerprintVerification = "unverified";
              fingerprintVerificationReason = fingerprintResult.reason;
              metadataState = "existing_unverified";
              metadataError = fingerprintResult.reason;
            }
          } catch (error) {
            metadataReady = false;
            metadataError = boundedVectorError(error, "embedding_metadata_unverified");
          }
        }
        vectorState.set(coreId, {
          lance_state: metadataReady ? metadataState : "pending",
          lance_written: 0,
          vector_error: metadataReady
            ? (metadataState === "existing_unverified" ? "embedding_metadata_unverified" : null)
            : (metadataError || "engine_identity_metadata_pending"),
        });
        continue;
      }

      try {
        const canonicalResult = await resolveCanonicalMemory(coreId, {
          withCoreDb: runCoreDb,
          withEngineDb: runEngineDbReadonly,
        });
        if (!canonicalResult?.ok || !canonicalResult.memory) {
          throw new Error(`canonical_lookup_${canonicalResult?.reason || "invalid_result"}`);
        }
        if (canonicalResult.memory.memory_id !== coreId) {
          throw new Error("canonical_lookup_memory_id_mismatch");
        }

        const projection = projectVector(canonicalResult.memory);
        let cachedVector = null;
        try {
          cachedVector = runCoreDb(db => readCoreEmbeddingForProjection(db, coreId, projection.embedding_input,
            getEmbeddingModel()));
        } catch { /* Older Core schemas may not expose a cached embedding. */ }
        const vec = cachedVector || await generateEmbedding(projection.embedding_input);
        const embeddingValidation = validateEmbeddingVector(vec, {
          expectedDimension: expectedEmbeddingDimension,
        });
        if (!embeddingValidation.ok) {
          throw new Error(`invalid embedding for LanceDB write: ${embeddingValidation.reason}`);
        }
        const vectorFingerprint = embeddingFingerprint(vec);
        if (stableIdentity?.embedding_fingerprint
          && String(stableIdentity.embedding_fingerprint) !== String(vectorFingerprint)) {
          throw new Error("embedding_fingerprint_conflict");
        }
        const lanceRow = materializeLanceRow(projection, {
          vector: vec,
          timestamp: nowProvider(),
          ...(stableIdentity ? {
            entityId: stableIdentity.entity_id,
            docUuid: stableIdentity.doc_uuid,
            embeddingFingerprint: vectorFingerprint,
          } : {}),
        });
        if (String(lanceRow?.id) !== exactId) {
          throw new Error("lance_row_id_mismatch");
        }
        if (stableIdentity && typeof addLancedbTable.mergeInsert === "function") {
          await addLancedbTable.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute([lanceRow]);
        } else {
          await addLancedbTable.add([lanceRow]);
        }
        if (stableIdentity && typeof runEngineDb === "function") {
          runEngineDb(db => {
            db.prepare(`
              UPDATE memory_identity
              SET embedding_model = COALESCE(?, embedding_model),
                  embedding_fingerprint = ?, updated_at = ?
              WHERE entity_id = ?
            `).run(
              getEmbeddingModel(),
              vectorFingerprint,
              nowSec,
              stableIdentity.entity_id,
            );
            db.prepare(`
              UPDATE memory_confidence
              SET embedding_model = COALESCE(?, embedding_model), embedding_fingerprint = ?
              WHERE entity_id = ?
            `).run(
              getEmbeddingModel(),
              vectorFingerprint,
              stableIdentity.entity_id,
            );
          });
        }
        vectorState.set(coreId, {
          lance_state: "written",
          lance_written: 1,
          vector_error: null,
        });
      } catch (error) {
        if (String(error?.message || error) === "embedding_fingerprint_conflict") {
          fingerprintVerification = "conflict";
          fingerprintVerificationReason = "embedding_fingerprint_conflict";
        }
        addVectorError(row, "failed", error);
        console.warn(
          `[memory-engine] canonical add persisted but LanceDB write failed for ${exactId.slice(0, 16)}: ${boundedVectorError(error)}`,
        );
      }
    }
  }
  return {
    vectorState, vectorErrors, fingerprintVerification, fingerprintVerificationReason,
    lanceAvailable: Boolean(addLancedbTable),
  };
}
