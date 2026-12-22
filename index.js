import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { getMemorySearchManager } from "openclaw/plugin-sdk/memory-core-engine-runtime";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { buildSmartAddFingerprint } from "./smart-add-fingerprint.js";
import { dateStrInTimeZone } from "./date-utils.js";
import { appendSmartAdd } from "./smart-add.js";
import { getSharedMemoryManager } from "./memory-manager-runtime.js";
import runtimePaths from "./lib/runtime/paths.cjs";
import { createMemoryEngineRuntimeAssembly } from "./lib/runtime/assembly.js";
import { emitRuntimeConfigValidationWarning } from "./lib/runtime/config-validation.js";
import { insertMemoryEvent } from "./lib/db/events.js";
import { ensureMemoryEngineTables, migrateLegacyMemoryEventsFromCore } from "./lib/db/schema.js";
import { getCanonicalMemoryById } from "./lib/canonical/read-adapter.js";
import {
  createBackfillConfidenceForIndexedChunks,
  createIndexSyncRuntime,
} from "./lib/index-sync-runtime.js";
import {
  autoRouteCategory,
  batchReinforce,
  calcRealtimeConf,
  calcTau,
  CATEGORY_MAP,
  catParams,
  inferCategoryFromChunk,
} from "./lib/memory-confidence.js";
import { createAutoRecallHookLifecycle } from "./lib/recall/auto-recall-hook-lifecycle.js";
import { collectIndexedFiles, readIndexedPathState } from "./lib/sync/index-sync.js";
import { createHybridRuntimeContext } from "./lib/recall/hybrid/runtime-context.js";
import { createExplicitSearchRerankControlPolicy } from "./lib/recall/hybrid/explicit-search-rerank-control-policy.js";
import { createExplicitSearchRerankProviderPolicy } from "./lib/recall/hybrid/explicit-search-rerank-provider-policy.js";
import { createRecallHintRuntimeProviderPolicyV1 } from "./lib/recall/hint/recall-hint-runtime-provider-policy-v1.js";
import { createMemoryEngineExecute } from "./lib/tools/memory-engine-actions.js";
import {
  createMemoryEngineGetExecute,
  createMemoryEngineSearchExecute,
} from "./lib/tools/memory-engine-actions.js";
import { registerMemoryEngineTools } from "./lib/tools/register-memory-engine-tools.js";
import { createOwnerDisclosureCommandHandler } from "./lib/recall/disclosure/owner-disclosure-command.js";
import { generateEmbedding, resolveSFKey } from "./lib/siliconflow-runtime.js";

const { INDEX_SYNC_WATCH_DIRS } = runtimePaths;

export default definePluginEntry({
  id: "memory-engine",
  name: "Memory Engine",
  description: "Smart memory with confidence scoring, time-decay, and lifecycle management.",
  contracts: {
    tools: true,
  },
  register(api) {
    const assembly = createMemoryEngineRuntimeAssembly({
      apiConfig: api?.config ?? null,
      pluginConfig: api?.pluginConfig ?? null,
    });
    emitRuntimeConfigValidationWarning(assembly.config.validation, {
      logger: api?.logger,
    });
    const { paths, config, database, lancedb } = assembly;
    const consumerRuntimeConfig = config.embeddingRuntimeConfig;
    const {
      withCoreDb,
      withEngineDbReadonly,
      withEngineDbWritable,
      withHybridDbAccessScope,
    } = database;
    const {
      ensureLanceDBReady,
      getLanceDBRuntime,
      getLancedbTable,
      readyTimeoutMs: vectorReadyTimeoutMs,
    } = lancedb;

    let memoryStorageReady = false;
    const recordMemoryEvent = (event, { legacyMemoryId } = {}) => {
      if (!memoryStorageReady) return false;
      try {
        withEngineDbWritable(db => {
          insertMemoryEvent(db, event, { defaultSource: null, legacyMemoryId });
        });
        return true;
      } catch (error) {
        console.warn("[memory-engine] memory event write failed:", error.message);
        return false;
      }
    };

    const backfillConfidenceForIndexedChunks = createBackfillConfidenceForIndexedChunks({
      catParams,
      inferCategoryFromChunk,
      memoryRoot: paths.workspaceDir,
      withCoreDb,
      withEngineDb: withEngineDbWritable,
    });
    const syncIndexIfNeeded = createIndexSyncRuntime({
      memoryRoot: paths.workspaceDir,
      watchDirs: INDEX_SYNC_WATCH_DIRS,
      withCoreDb,
      withEngineDb: withEngineDbWritable,
      getSharedMemoryManager,
      collectIndexedFiles,
      readIndexedPathState,
      backfillConfidenceForIndexedChunks,
    });

    try {
      withEngineDbWritable(db => ensureMemoryEngineTables(db));
      const migration = withCoreDb(coreDb => withEngineDbWritable(engineDb => (
        migrateLegacyMemoryEventsFromCore(engineDb, coreDb)
      )));
      if ((migration?.migrated || 0) > 0) {
        console.log(`[memory-engine] migrated ${migration.migrated} legacy memory_events rows from core DB`);
      }
      memoryStorageReady = database.ensureWritable();
    } catch (error) {
      console.error("[memory-engine] failed to init confidence table:", error.message);
      memoryStorageReady = false;
    }

    void ensureLanceDBReady();

    const effectiveRuntimeConfig = config.effectiveRuntimeConfig;
    const smartAddTimeZone = config.smartAddTimeZone;
    const generateEmbeddingRuntime = (text, options = {}) => generateEmbedding(text, {
      cfg: config.embeddingRuntimeConfig,
      apiConfig: consumerRuntimeConfig,
      ...options,
    });
    const autoRecallConfig = effectiveRuntimeConfig.autoRecall;
    const kgFailClosedMode = effectiveRuntimeConfig.kgFailClosedMode;
    const kgFailClosedCanary = effectiveRuntimeConfig.kgFailClosedCanary;
    const recentFailClosedMode = effectiveRuntimeConfig.recentFailClosedMode;
    const recentFailClosedCanary = effectiveRuntimeConfig.recentFailClosedCanary;
    const siliconFlowApiKey = resolveSFKey({
      cfg: config.embeddingRuntimeConfig,
      apiConfig: config.memoryEngineConfig,
    });
    const explicitSearchRerankProviderPolicy = createExplicitSearchRerankProviderPolicy(
      effectiveRuntimeConfig,
      {
        apiKey: siliconFlowApiKey,
        onCredentialMissing: code => {
          console.warn(`[memory-engine] explicit-search rerank provider disabled: ${code}`);
        },
      },
    );
    const explicitSearchRerankPolicy = explicitSearchRerankProviderPolicy
      || createExplicitSearchRerankControlPolicy(effectiveRuntimeConfig);
    const recallHintRuntimeProviderPolicy = createRecallHintRuntimeProviderPolicyV1(
      effectiveRuntimeConfig,
      {
        apiKey: siliconFlowApiKey,
        onCredentialMissing: code => {
          console.warn(`[memory-engine] recall-hint provider disabled: ${code}`);
        },
      },
    );

    const autoRecallLifecycle = createAutoRecallHookLifecycle({
      api,
      autoRecallConfig,
      apiConfig: config.memoryEngineConfig,
      recordMemoryEvent,
      withDb: withEngineDbWritable,
      batchReinforce,
    });
    const hybridRuntimeContext = createHybridRuntimeContext({
      dataAccess: {
        withHybridDbAccessScope,
        getLancedbTable,
        getLancedbRuntime: getLanceDBRuntime,
        getMemorySearchManager,
      },
      retrievalPolicy: {
        apiConfig: consumerRuntimeConfig,
        calcRealtimeConf,
        syncIndexIfNeeded,
        categoryMap: CATEGORY_MAP,
        generateEmbedding: generateEmbeddingRuntime,
        vectorReadyTimeoutMs,
        kgFailClosedMode,
        kgFailClosedCanary,
        recentFailClosedMode,
        recentFailClosedCanary,
        hybridRetrieval: effectiveRuntimeConfig.hybridRetrieval,
        explicitSearchStrategy: effectiveRuntimeConfig.valid ? effectiveRuntimeConfig.explicitSearchStrategy : undefined,
        explicitSearchRerankPolicy,
        recallHintRuntimeCanary: effectiveRuntimeConfig.recallHintRuntimeCanary,
        recallHintProvider: recallHintRuntimeProviderPolicy?.provider ?? null,
        resolveExplicitSearchRuntimeContext: autoRecallLifecycle.resolveExplicitSearchRuntimeContext,
      },
      telemetry: {
        recordMemoryEvent,
        resolveTrafficOriginContext: autoRecallLifecycle.resolveTrafficOriginContext,
        onMemoryEngineSearchSuccess: autoRecallLifecycle.onMemoryEngineSearchSuccess,
      },
    });
    autoRecallLifecycle.register(hybridRuntimeContext);

    const executeMemoryEngineAction = createMemoryEngineExecute({
      action: {
        autoRouteCategory,
        dateStrInTimeZone,
        smartAddTimeZone,
        resolve,
        workspaceDir: paths.workspaceDir,
        smartAddDir: paths.smartAddDir,
        buildSmartAddFingerprint,
        appendSmartAdd,
        catParams,
        withCoreDb,
        withEngineDb: withEngineDbWritable,
        withEngineDbReadonly,
        existsSync,
        readFileSync,
        kgPath: paths.kgPath,
        batchReinforce,
        authorizeMemoryEngineCite: autoRecallLifecycle.authorizeMemoryEngineCite,
        calcTau,
      },
      hybrid: hybridRuntimeContext,
    });
    const executeMemoryEngineSearch = createMemoryEngineSearchExecute({
      hybrid: hybridRuntimeContext,
    });
    const executeMemoryEngineGet = createMemoryEngineGetExecute({
      hybrid: hybridRuntimeContext,
      get: {
        memoryDir: paths.memoryDir,
        withCoreDb,
        withEngineDb: withEngineDbReadonly,
        onMemoryEngineGetSuccess: autoRecallLifecycle.onMemoryEngineGetSuccess,
      },
    });

    registerMemoryEngineTools(api, {
      memoryEngine: executeMemoryEngineAction,
      memoryEngineSearch: executeMemoryEngineSearch,
      memoryEngineGet: executeMemoryEngineGet,
    });

    api.registerCommand({
      name: "memory-disclosure",
      description: "Owner disclosure cards: preview, assert, status, revoke, block, unblock, block-status.",
      acceptsArgs: true,
      requireAuth: true,
      requiredScopes: ["operator.write"],
      exposeSenderIsOwner: true,
      handler: createOwnerDisclosureCommandHandler({
        getCanonicalMemoryById,
        withCoreDb,
        withEngineDbReadonly,
        withEngineDbWritable,
      }),
    });
  },
});
