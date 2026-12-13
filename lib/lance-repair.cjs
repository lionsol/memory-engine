"use strict";
const { existsSync, openSync, closeSync, unlinkSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { resolveMemoryEnginePaths } = require("./runtime/paths.cjs");
const { ensureCoreStoreCompatibility } = require("./db/core-store.cjs");
const { openCoreDbReadonly, openEngineDbIsolated } = require("./db/isolated-dbs.js");
const { getCanonicalMemoriesByIds } = require("./canonical/read-adapter.js");
const { projectCanonicalMemoryToVectorProjection, materializeCanonicalLanceRow } = require("./canonical/vector-projection.js");
const { embeddingFingerprint, validateEmbeddingVector, DEFAULT_EMBEDDING_MODEL } = require("./db/stable-memory-identity.cjs");
const { readManagedRows, currentIdentities, collectLanceStatus } = require("./storage-status.cjs");
const { ensureLanceIdentityColumns } = require("./lance-schema.cjs");

function acquireLock(path) {
  try {
    const fd = openSync(path, "wx", 0o600);
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
    return () => unlinkSync(path);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const pid = Number(readFileSync(path, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0) throw new Error("invalid Lance repair lock: " + path);
    try { process.kill(pid, 0); } catch (probe) {
      if (probe.code !== "ESRCH") throw probe;
      unlinkSync(path);
      return acquireLock(path);
    }
    throw new Error("Lance repair already running (pid " + pid + ")");
  }
}

async function requestEmbedding(text) {
  const { getSFKey, getSFBaseUrl } = require("./checkpoint/config.js");
  const key = getSFKey();
  if (!key) throw new Error("embedding provider key unavailable");
  const response = await fetch(new URL("/v1/embeddings", getSFBaseUrl()), {
    method: "POST", signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({ model: DEFAULT_EMBEDDING_MODEL, input: text }),
  });
  if (!response.ok) throw new Error("embedding provider HTTP " + response.status);
  const data = await response.json();
  return data.data?.[0]?.embedding;
}

function checkedVector(value, dimension) {
  const vector = Array.from(Float32Array.from(value || []));
  const validation = validateEmbeddingVector(vector, { expectedDimension: dimension });
  if (!validation.ok) throw new Error(validation.reason);
  return vector;
}

async function runLanceRepair(options = {}) {
  const apply = options.apply === true;
  const maxWrites = options.maxWrites ?? 200;
  const maxDurationMs = options.maxDurationMs ?? 60000;
  const maxProviderCalls = options.maxProviderCalls ?? 10;
  for (const [name, value, max] of [["maxWrites", maxWrites, 5000], ["maxDurationMs", maxDurationMs, 300000], ["maxProviderCalls", maxProviderCalls, 50]]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error("invalid " + name);
  }
  const paths = resolveMemoryEnginePaths(options.paths);
  // Preview never creates a DB, a table, a lock or a provider request.
  if (!existsSync(paths.engineDbPath) || !existsSync(paths.coreDbPath) || !existsSync(paths.lancedbDir)) {
    throw new Error("Core, Engine and Lance must already exist");
  }
  const release = apply ? acquireLock(join(dirname(paths.engineDbPath), "lance-repair.lock")) : () => {};
  let core, engine, writable;
  const started = Date.now();
  try {
    core = openCoreDbReadonly(paths);
    engine = openEngineDbIsolated({ ...paths, readonly: true });
    const rows = readManagedRows(core, engine);
    const identities = currentIdentities(rows).sort((a, b) => String(a.entity_id).localeCompare(String(b.entity_id)));
    const descriptor = ensureCoreStoreCompatibility(core);
    const cache = new Map(core.prepare("SELECT id, model, embedding FROM " + descriptor.physicalChunksFrom).all().map(row => [String(row.id), row]));
    const db = await require("@lancedb/lancedb").connect(paths.lancedbDir);
    const table = await db.openTable("chunks");
    const schema = await table.schema();
    const vectorField = schema.fields.find(field => field.name === "vector");
    const dimension = vectorField?.type?.listSize;
    if (!Number.isInteger(dimension) || dimension <= 0) throw new Error("unverifiable Lance vector dimension");
    const beforeVersion = await table.version();
    const missingColumns = await ensureLanceIdentityColumns(table, { apply: false });
    const count = await table.countRows();
    const lanceRows = count ? await table.query().limit(count).toArray() : [];
    const byId = new Map();
    for (const row of lanceRows) {
      const id = String(row.id);
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(row);
    }
    const tasks = [], errors = [];
    const actions = { insert: 0, replace_vector: 0, metadata: 0 };
    let verifiedBefore = 0, coreVectorDrift = 0, providerNeeded = 0;
    for (let offset = 0; offset < identities.length; offset += 200) {
      const batch = identities.slice(offset, offset + 200);
      const canonical = await getCanonicalMemoriesByIds(batch.map(row => String(row.core_chunk_id_snapshot)), {
        withCoreDb: fn => fn(core), withEngineDb: fn => fn(engine),
      });
      if (!canonical.ok) throw new Error("canonical batch resolution failed: " + canonical.reason);
      const resolved = new Map(canonical.results.map(result => [String(result.memory_id), result]));
      for (const identity of batch) {
        const id = String(identity.core_chunk_id_snapshot);
        try {
          const resolution = resolved.get(id);
          if (!resolution?.ok || resolution.memory?.memory_id !== id) throw new Error("canonical memory unavailable");
          const projection = projectCanonicalMemoryToVectorProjection(resolution.memory);
          const members = [...new Set([String(identity.entity_id), id])].flatMap(key => byId.get(key) || []);
          const trusted = identity.embedding_fingerprint;
          const cached = cache.get(id);
          if (identity.embedding_model && identity.embedding_model !== DEFAULT_EMBEDDING_MODEL) {
            throw new Error("identity embedding model mismatch");
          }
          if (trusted && members.length && members.every(row => row.embedding_fingerprint === trusted
            && row.source_content_hash === projection.source_content_hash
            && embeddingFingerprint(Array.from(row.vector)) === trusted)) {
            verifiedBefore++;
            if (cached?.embedding && cached.model === DEFAULT_EMBEDDING_MODEL && !projection.text_truncated) {
              try {
                const coreVector = checkedVector(JSON.parse(cached.embedding), dimension);
                if (embeddingFingerprint(coreVector) !== trusted) coreVectorDrift++;
              } catch {}
            }
            continue;
          }
          let vector = null;
          if (cached?.embedding && cached.model === DEFAULT_EMBEDDING_MODEL && !projection.text_truncated) {
            try { vector = checkedVector(JSON.parse(cached.embedding), dimension); } catch {}
          }
          const fingerprint = vector ? embeddingFingerprint(vector) : null;
          if (trusted && fingerprint && trusted !== fingerprint) throw new Error("trusted identity fingerprint conflicts with canonical embedding");
          const needsProvider = !vector;
          if (needsProvider) providerNeeded++;
          const action = !members.length ? "insert"
            : vector && members.every(row => embeddingFingerprint(Array.from(row.vector)) === fingerprint) ? "metadata" : "replace_vector";
          actions[action]++;
          tasks.push({ identity, projection, vector, members, action, needsProvider });
        } catch (error) {
          errors.push({ entity_id: identity.entity_id, error: String(error.message) });
        }
      }
    }
    const result = {
      mode: apply ? "apply" : "preview", eligible: identities.length, verified_before: verifiedBefore,
      core_vector_drift: coreVectorDrift, pending_before: tasks.length, schema_columns_missing: missingColumns, actions,
      provider_needed: providerNeeded, provider_calls: 0, repaired: 0, rows_written: 0,
      errors, budget_deferred: 0, provider_deferred: 0,
    };
    if (apply) {
      if (await table.version() !== beforeVersion) throw new Error("Lance changed during planning; retry from a fresh snapshot");
      await ensureLanceIdentityColumns(table, { apply: true });
      writable = openEngineDbIsolated(paths);
      const embed = options.embedText || requestEmbedding;
      let cursor = 0;
      while (cursor < tasks.length) {
        if (result.repaired >= maxWrites || Date.now() - started >= maxDurationMs) break;
        const selected = tasks.slice(cursor, cursor + Math.min(50, maxWrites - result.repaired));
        cursor += selected.length;
        const prepared = [];
        for (const task of selected) {
          try {
            if (task.needsProvider) {
              if (!options.allowProvider || result.provider_calls >= maxProviderCalls) {
                result.provider_deferred++;
                continue;
              }
              result.provider_calls++;
              task.vector = checkedVector(await embed(task.projection.embedding_input), dimension);
            }
            const fingerprint = embeddingFingerprint(task.vector);
            if (task.identity.embedding_fingerprint && task.identity.embedding_fingerprint !== fingerprint) {
              throw new Error("trusted identity fingerprint conflict");
            }
            const current = writable.prepare("SELECT state, core_chunk_id_snapshot, embedding_fingerprint FROM memory_identity WHERE entity_id = ?").get(task.identity.entity_id);
            if (!current || !["active", "recovered"].includes(current.state) || current.core_chunk_id_snapshot !== task.identity.core_chunk_id_snapshot
              || (current.embedding_fingerprint && current.embedding_fingerprint !== fingerprint)) throw new Error("identity changed during repair");
            const row = materializeCanonicalLanceRow(task.projection, {
              vector: task.vector, timestamp: Date.now(), entityId: task.identity.entity_id,
              docUuid: task.identity.doc_uuid, embeddingFingerprint: fingerprint,
            });
            row.doc_uuid = task.identity.doc_uuid || null;
            row.source_content_hash = task.projection.source_content_hash;
            const ids = task.members.length ? [...new Set(task.members.map(member => String(member.id)))] : [String(task.identity.entity_id)];
            prepared.push({ task, fingerprint, rows: ids.map(id => ({ ...row, id })) });
          } catch (error) {
            result.errors.push({ entity_id: task.identity.entity_id, error: String(error.message) });
          }
        }
        if (!prepared.length) continue;
        const writes = prepared.flatMap(item => item.rows);
        // Upsert preserves old Core-ID aliases and never deletes unrelated rows.
        await table.mergeInsert("id").whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(writes);
        const check = await table.query().where("id IN (" + writes.map(row => "'" + row.id.replace(/'/g, "''") + "'").join(",") + ")").toArray();
        const checkById = new Map(check.map(row => [String(row.id), row]));
        for (const item of prepared) {
          if (!item.rows.every(row => checkById.get(row.id)?.embedding_fingerprint === item.fingerprint
            && embeddingFingerprint(Array.from(checkById.get(row.id)?.vector || [])) === item.fingerprint)) {
            throw new Error("Lance readback failed; Engine metadata was not advanced");
          }
        }
        writable.transaction(() => {
          for (const item of prepared) {
            const updated = writable.prepare("UPDATE memory_identity SET embedding_model = ?, embedding_fingerprint = ?, updated_at = ? WHERE entity_id = ? AND state IN ('active','recovered') AND core_chunk_id_snapshot = ? AND (embedding_fingerprint IS NULL OR embedding_fingerprint = ?)")
              .run(DEFAULT_EMBEDDING_MODEL, item.fingerprint, Math.floor(Date.now() / 1000), item.task.identity.entity_id, item.task.identity.core_chunk_id_snapshot, item.fingerprint);
            if (updated.changes !== 1) throw new Error("identity changed before metadata commit");
            writable.prepare("UPDATE memory_confidence SET embedding_model = ?, embedding_fingerprint = ? WHERE entity_id = ?")
              .run(DEFAULT_EMBEDDING_MODEL, item.fingerprint, item.task.identity.entity_id);
          }
        })();
        result.repaired += prepared.length;
        result.rows_written += writes.length;
        options.onProgress?.({ repaired: result.repaired, pending_before: result.pending_before });
      }
      result.budget_deferred = tasks.length - cursor;
    }
    result.pending_after = tasks.length - result.repaired;
    result.complete = result.pending_after === 0 && result.errors.length === 0;
    result.duration_ms = Date.now() - started;
    result.status = result.errors.length ? "failed" : result.complete ? "complete" : apply ? "deferred" : "preview";
    const freshRows = readManagedRows(core, writable || engine);
    result.storage = await collectLanceStatus(table, freshRows);
    if (apply && result.complete && !result.storage.lance_validation_complete) {
      result.complete = false;
      result.status = "failed";
      result.errors.push({ error: "final vector validation incomplete" });
    }
    return result;
  } finally {
    writable?.close(); engine?.close(); core?.close(); release();
  }
}
module.exports = { runLanceRepair, checkedVector };
