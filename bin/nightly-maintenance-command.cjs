#!/usr/bin/env node
/**
 * Command-safe Memory Engine nightly maintenance.
 *
 * Core is always opened through an isolated read-only handle. Engine is
 * isolated as well: read-only for --dry-run and writable only for mutating
 * execution. No Core database is attached to the Engine connection.
 */

const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { isAbsolute } = require('node:path');
const { resolveMemoryEnginePaths } = require('../lib/runtime/paths.cjs');
const { runCheckpointArchiveMaintenance } = require('../lib/checkpoint/archive-maintenance.cjs');
const { archiveMemoryIdentity, isStableMemoryIdentityReady } = require('../lib/db/stable-memory-identity.cjs');

const PATHS = resolveMemoryEnginePaths();
const ENGINE_DB_PATH = PATHS.engineDbPath;
const CORE_DB_PATH = PATHS.coreDbPath;
const KG_PATH = PATHS.kgPath;
const ARCHIVE_THRESHOLD = Number(process.env.MEMORY_ENGINE_ARCHIVE_THRESHOLD || '0.15');
const ARCHIVE_MAX_BATCH = Number(process.env.MEMORY_ENGINE_ARCHIVE_MAX_BATCH || '2');
const DRY_RUN = process.argv.includes('--dry-run');

function die(message) {
  console.error(`[nightly-maintenance] ERROR: ${message}`);
  process.exitCode = 1;
}

function closeDb(db) {
  if (db?.open) db.close();
}

function withIsolatedDbs({ openCoreDbReadonly, openEngineDbIsolated }, fn) {
  if (!existsSync(ENGINE_DB_PATH)) throw new Error(`engine DB not found: ${ENGINE_DB_PATH}`);
  if (!existsSync(CORE_DB_PATH)) throw new Error(`core DB not found: ${CORE_DB_PATH}`);
  const dbOptions = {
    coreDbPath: CORE_DB_PATH,
    engineDbPath: ENGINE_DB_PATH,
  };
  const coreDb = openCoreDbReadonly(dbOptions);
  const engineDb = openEngineDbIsolated({
    ...dbOptions,
    readonly: DRY_RUN,
  });
  try {
    return fn({ coreDb, engineDb });
  } finally {
    closeDb(engineDb);
    closeDb(coreDb);
  }
}

function calcNightlyRealtimeConfidence(row, nowSec) {
  if (Number(row.is_protected || 0) === 1) return Number(row.confidence || 0);
  if (!row.last_confidence_update) return Number(row.confidence || 0);
  const tau = Math.max(0.1, Number(row.base_tau || 7));
  const deltaDays = Math.max(0, (nowSec - Number(row.last_confidence_update)) / 86400);
  return Number(row.confidence || 0) * Math.exp(-deltaDays / tau);
}

function recordMemoryEvent(engineDb, eventType, memoryId, source, metadata = {}) {
  engineDb.prepare([
    'INSERT INTO memory_events',
    '(event_type, memory_id, source, metadata_json)',
    'VALUES (?, ?, ?, ?)',
  ].join(' ')).run(eventType, memoryId || null, source, JSON.stringify(metadata));
}

function archiveReportPath(args) {
  const flags = args.filter(arg => arg !== '--dry-run');
  if (flags.length === 0) return null;
  if (!DRY_RUN || flags.length !== 2 || flags[0] !== '--archive-report' || !isAbsolute(flags[1])) {
    throw new Error('Usage: nightly-maintenance-command.cjs [--dry-run [--archive-report /absolute/path.json]]');
  }
  return flags[1];
}

function runArchive(coreDb, engineDb, archiveLowConfidence, nowSec, reportPath) {
  const { scanned, ids, threshold } = archiveLowConfidence(engineDb, {
    threshold: ARCHIVE_THRESHOLD,
    dryRun: true,
    shouldArchive: row => calcNightlyRealtimeConfidence(row, nowSec) < ARCHIVE_THRESHOLD,
  });
  const overLimit = ids.length > ARCHIVE_MAX_BATCH;
  if (!DRY_RUN && overLimit) {
    throw new Error(`Nightly archive blocked: ${ids.length} candidates exceed batch limit ${ARCHIVE_MAX_BATCH}`);
  }

  const schemaReady = isStableMemoryIdentityReady(engineDb);
  const coreChunk = coreDb.prepare('SELECT path FROM chunks WHERE id = ?');
  const confidence = engineDb.prepare('SELECT * FROM memory_confidence WHERE chunk_id = ?');
  const identityById = schemaReady && engineDb.prepare('SELECT * FROM memory_identity WHERE entity_id = ?');
  const bindings = schemaReady && engineDb.prepare('SELECT COUNT(*) AS count FROM memory_confidence WHERE entity_id = ?');
  const candidates = ids.map(id => {
    const path = coreChunk.get(id)?.path ?? null;
    const row = confidence.get(id);
    const identity = identityById && identityById.get(row.entity_id);
    let blocked = null;
    if (!path) blocked = 'missing_core_chunk';
    else if (!schemaReady) blocked = 'stable_identity_schema_required';
    else if (!identity || !['active', 'recovered'].includes(identity.state)
      || identity.core_chunk_id_snapshot !== id || bindings.get(row.entity_id).count !== 1) {
      blocked = 'stable_identity_binding_mismatch';
    }
    return { id, path, row, identity, blocked };
  });

  const summary = {
    scanned,
    candidate_count: candidates.length,
    blocked_candidate_count: candidates.filter(candidate => candidate.blocked).length,
    archived: 0,
    threshold,
    max_batch: ARCHIVE_MAX_BATCH,
    over_limit: overLimit,
    dry_run: DRY_RUN,
  };
  if (reportPath) {
    const entries = candidates.map(({ id, path, row, identity, blocked }) => ({
      id, path, category: row.category, entity_id: row.entity_id ?? null,
      state: identity?.state ?? null, effective_confidence: calcNightlyRealtimeConfidence(row, nowSec), blocked,
    }));
    writeFileSync(reportPath, JSON.stringify({ evaluated_at: nowSec, ...summary, candidates: entries }, null, 2) + '\n', {
      flag: 'wx', mode: 0o600,
    });
    summary.report_path = reportPath;
  }
  if (DRY_RUN) return summary;

  const blocked = candidates.find(candidate => candidate.blocked);
  if (blocked) throw new Error(`Nightly archive blocked: ${blocked.id} (${blocked.blocked})`);
  for (const { id, path, row, identity } of candidates) {
    const after = archiveMemoryIdentity(engineDb, row.entity_id, { nowSec });
    if (after.state !== 'archived' || confidence.get(id).is_archived !== 1) {
      throw new Error(`Nightly archive did not transition ${id}`);
    }
    recordMemoryEvent(engineDb, 'memory_archived', id, 'nightly-maintenance.archive', {
      threshold, path,
      before: { confidence: row, identity },
      after: { is_archived: 1, state: 'archived', updated_at: after.updated_at },
    });
    summary.archived++;
  }
  return summary;
}

function readKnowledgeGraph() {
  if (!existsSync(KG_PATH)) return null;
  const raw = JSON.parse(readFileSync(KG_PATH, 'utf-8'));
  return {
    nodes: raw.nodes || raw.concepts || [],
    edges: raw.edges || raw.relationships || [],
  };
}

async function main() {
  try {
    const reportPath = archiveReportPath(process.argv.slice(2));
    if (!Number.isSafeInteger(ARCHIVE_MAX_BATCH) || ARCHIVE_MAX_BATCH < 1) {
      throw new Error('MEMORY_ENGINE_ARCHIVE_MAX_BATCH must be a positive integer');
    }
    // Verify collected evidence (and any explicitly configured backup) before
    // opening writable lifecycle storage. A failure must not be a success event.
    const checkpointPaths = require('../lib/checkpoint/runtime').getRuntime();
    const checkpointArchives = runCheckpointArchiveMaintenance({
      memoryDir: checkpointPaths.memoryDir,
      episodesDir: checkpointPaths.episodesDir,
      backupDir: process.env.MEMORY_ENGINE_CHECKPOINT_ARCHIVE_BACKUP_DIR,
      dryRun: DRY_RUN,
    });
    const {
      openCoreDbReadonly,
      openEngineDbIsolated,
    } = await import('../lib/db/isolated-dbs.js');
    const {
      applyKgBridge,
      archiveLowConfidence,
      detectRelatedConflictsIsolated,
    } = await import('../lib/lifecycle/operations.js');
    const startedAt = new Date().toISOString();
    const nowSec = Math.floor(Date.now() / 1000);
    const knowledgeGraph = readKnowledgeGraph();

    const storage = require('../lib/storage-status.cjs');
    const { result, rows } = withIsolatedDbs({ openCoreDbReadonly, openEngineDbIsolated }, ({ coreDb, engineDb }) => {
      const maintain = () => {
        const withCoreDb = run => run(coreDb);
        const withEngineDb = run => run(engineDb);
        const detectConflicts = detectRelatedConflictsIsolated({
          withCoreDb,
          withEngineDb,
          dryRun: DRY_RUN,
          onFlagged(id, pairsChecked) {
            recordMemoryEvent(engineDb, 'memory_conflict_flagged', id, 'nightly-maintenance.detect-conflicts', {
              pairs_checked: pairsChecked,
            });
          },
        });
        const archive = runArchive(coreDb, engineDb, archiveLowConfidence, nowSec, reportPath);
        const kgBridge = knowledgeGraph
          ? applyKgBridge(engineDb, {
            ...knowledgeGraph,
            limit: 10,
            dryRun: DRY_RUN,
            onCompleted(metadata) {
              recordMemoryEvent(engineDb, 'kg_bridge_synced', null, 'nightly-maintenance.kg-bridge', metadata);
            },
          })
          : { skipped: true, reason: `knowledge graph not found: ${KG_PATH}`, dry_run: DRY_RUN };
        const rows = storage.readManagedRows(coreDb, engineDb);
        const steps = {
          checkpoint_archives: checkpointArchives,
          detect_conflicts: detectConflicts,
          archive,
          kg_bridge: kgBridge,
          status: {
            ...storage.summarizeManagedRows(rows.coreRows, rows.confidenceRows, rows.identities),
            ...require('../lib/confidence-gap-status.cjs').collectConfidenceGaps(coreDb, rows, checkpointPaths),
          },
        };
        if (!DRY_RUN) {
          recordMemoryEvent(engineDb, 'nightly_maintenance_completed', null, 'nightly-maintenance.command', steps);
        }
        return { result: steps, rows };
      };
      const transaction = engineDb.transaction(maintain);
      return coreDb.transaction(() => DRY_RUN ? transaction() : transaction.immediate())();
    });

    try {
      if (!existsSync(PATHS.lancedbDir)) throw new Error('Lance directory unavailable');
      const db = await require('@lancedb/lancedb').connect(PATHS.lancedbDir);
      const table = await db.openTable('chunks');
      Object.assign(result.status, await storage.collectLanceStatus(table, rows), { lance_available: true });
    } catch (error) {
      result.status.lance_available = false;
      result.status.lance_error = String(error.message);
    }

    console.log(JSON.stringify({
      ok: true,
      dry_run: DRY_RUN,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      engine_db: ENGINE_DB_PATH,
      core_db: CORE_DB_PATH,
      archive_summary: {
        candidate_count: result.archive.candidate_count,
        archived_this_run: result.archive.archived,
        archived_in_store: result.status.archived,
      },
      result,
    }, null, 2));
  } catch (error) {
    die(error.stack || error.message);
  }
}

main();
