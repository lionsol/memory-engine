import { ensureMemoryEventsTable } from "./schema.js";

export function insertMemoryEvent(db, event, options = {}) {
  const defaultSource = Object.prototype.hasOwnProperty.call(options, "defaultSource")
    ? options.defaultSource
    : null;
  ensureMemoryEventsTable(db);
  const once = event.event_type === "memory_created" && event.memory_id != null;
  const parameters = "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?";
  const statement = once
    ? `SELECT ${parameters} WHERE NOT EXISTS (
        SELECT 1 FROM memory_events WHERE event_type = 'memory_created' AND memory_id IN (?, ?)
      )`
    : `VALUES (${parameters})`;
  return db.prepare([
    "INSERT INTO memory_events",
    "(event_type, session_id, trace_id, memory_id, latency_ms, candidate_count, injected_count, cited_count, vector_score, fts_score, final_score, source, metadata_json)",
    statement,
  ].join(" ")).run(
    event.event_type,
    event.session_id ?? null,
    event.trace_id ?? null,
    event.memory_id ?? null,
    event.latency_ms ?? null,
    event.candidate_count ?? null,
    event.injected_count ?? null,
    event.cited_count ?? null,
    event.vector_score ?? null,
    event.fts_score ?? null,
    event.final_score ?? null,
    event.source ?? defaultSource,
    event.metadata_json ? JSON.stringify(event.metadata_json) : null,
    ...(once ? [event.memory_id, options.legacyMemoryId ?? event.memory_id] : []),
  );
}
