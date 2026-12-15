import { addEngineFailureResult, completedAddResult, failedAddResult, summarizeAddPropagation } from "./add-result.js";
import { bindAddSource, persistAddSource, prepareAddSource } from "./bind-source.js";
import { propagateAddMetadata } from "./propagate-metadata.js";
import { propagateAddVectors } from "./propagate-vector.js";
import { recordAddCreation } from "./record-creation.js";

export function createAddMemory(actionRuntime, {
  runCoreDb,
  runEngineDb,
  runEngineDbReadonly,
  getLancedbTable,
  recordMemoryEvent,
  nowProvider,
  retrievalPolicy,
}) {
  const {
    autoRouteCategory,
    dateStrInTimeZone,
    SMART_ADD_TIME_ZONE = actionRuntime.smartAddTimeZone,
    resolve,
    WORKSPACE = actionRuntime.workspaceDir,
    SMART_ADD_DIR = actionRuntime.smartAddDir,
    buildSmartAddFingerprint,
    appendSmartAdd,
    syncIndexIfNeeded = retrievalPolicy.syncIndexIfNeeded,
    catParams,
    generateEmbedding = retrievalPolicy.generateEmbedding,
    getCanonicalMemoryById: resolveCanonicalMemory,
    projectCanonicalMemoryToVectorProjection: projectVector,
    materializeCanonicalLanceRow: materializeLanceRow,
  } = actionRuntime;
  const getEmbeddingModel = () => actionRuntime.embeddingModel || "Qwen/Qwen3-Embedding-4B";
  const addCompletionByEntry = new Map();

  return async function addMemory({ text, category, isProtected }, nowSec) {
    if (!text) return { error: "text required for add" };
    const source = prepareAddSource({
      autoRouteCategory, dateStrInTimeZone, SMART_ADD_TIME_ZONE, resolve, WORKSPACE, SMART_ADD_DIR,
      buildSmartAddFingerprint, runCoreDb,
    }, { text, category, isProtected });
    if (source.result) return source.result;

    // The Core snapshot belongs to the request before it joins the per-entry queue.
    const key = JSON.stringify([source.fileRel, source.fingerprint]);
    const previous = addCompletionByEntry.get(key);
    const completion = Promise.withResolvers();
    addCompletionByEntry.set(key, completion.promise);
    try {
      if (previous) await previous;

      let appendResult;
      try {
        appendResult = await persistAddSource({ appendSmartAdd, syncIndexIfNeeded, runCoreDb }, source);
      } catch (error) {
        return failedAddResult(source.cat, "source_persistence_failed", error);
      }

      const binding = bindAddSource({ runCoreDb, catParams }, source, appendResult);
      if (binding.result) return binding.result;

      const metadata = propagateAddMetadata({ runEngineDb, getEmbeddingModel }, binding, nowSec);
      if (!metadata.succeeded) return addEngineFailureResult(binding, metadata);

      const vector = await propagateAddVectors({
        runCoreDb,
        runEngineDb,
        runEngineDbReadonly,
        getEmbeddingModel,
        addLancedbTable: getLancedbTable(),
        embeddingDimension: actionRuntime.embeddingDimension,
        generateEmbedding,
        resolveCanonicalMemory,
        projectVector,
        materializeLanceRow,
        nowProvider,
      }, binding.newCoreRows, metadata.stableIdentityByCoreId, nowSec);

      const propagation = summarizeAddPropagation(binding, metadata, vector);
      const creationEventPending = recordAddCreation(
        recordMemoryEvent, binding, metadata.stableIdentityByCoreId, vector.vectorState, propagation,
      );
      return completedAddResult(binding, metadata, vector, propagation, creationEventPending);
    } finally {
      if (addCompletionByEntry.get(key) === completion.promise) addCompletionByEntry.delete(key);
      completion.resolve();
    }
  };
}
