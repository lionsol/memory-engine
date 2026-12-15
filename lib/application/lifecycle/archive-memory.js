import { getDefaultMemoryEngineConfig } from "../../config/defaults.js";
import { getMemoryEngineConfig } from "../../config/runtime.js";
import { insertMemoryEvent } from "../../db/events.js";
import { shouldArchiveMemory } from "../../domain/lifecycle/archive.js";
import { archiveLowConfidence } from "../../lifecycle/operations.js";

export function archiveMemory({ withEngineDb, apiConfig, calcTau }, nowSec) {
  const memoryEngineConfig = getMemoryEngineConfig(apiConfig);
  const configuredThreshold = Number(memoryEngineConfig?.archive?.threshold);
  const threshold = Number.isFinite(configuredThreshold)
    ? configuredThreshold
    : Number(getDefaultMemoryEngineConfig()?.archive?.threshold);
  return withEngineDb(db => archiveLowConfidence(db, {
    threshold,
    shouldArchive(row, activeThreshold) {
      return shouldArchiveMemory(row, { nowSec, threshold: activeThreshold, calcTau });
    },
    onArchived(id) {
      insertMemoryEvent(db, {
        event_type: "memory_archived",
        memory_id: id,
        source: "memory_engine.archive",
        metadata_json: { threshold },
      });
    },
  }));
}
