# Lance coverage, fingerprint verification and statistics

## Counting sets

- `confidence_tracked` is the intersection of current Core IDs and Engine confidence IDs.
- `engine_confidence_total` includes historical rows; `engine_confidence_orphaned` is Engine minus current Core.
- Vector eligibility is current, non-archived managed Core plus an active/recovered stable identity bound to that Core snapshot.
- Lance membership accepts the exact current Core ID or the stable entity ID. Neither a missing fingerprint nor an unrelated old row counts as verified.
- Lance verification compares Engine metadata, Lance metadata and the actual persisted vector.
- `health.core_*embedding` measures Core storage only. `storage.lance_*` describes Lance separately.
- Daily file counts include distinct top-level `memory/YYYY-MM-DD.md` files. Yesterday-updated uses the previous business-day range; it is not a creation count.
- Source path families cannot establish the initiating actor. Smart-add therefore has an explicit unknown-trigger category.

## Repair

Preview is read-only (no lock/schema/provider/metadata write):

```bash
node bin/repair-lance.cjs
```

Repair a bounded batch, reusing current Core embeddings:

```bash
node bin/repair-lance.cjs --apply --max-writes 200 --max-duration-ms 60000
```

If the projected input is truncated or a valid matching Core embedding is unavailable, provider use must be enabled explicitly:

```bash
node bin/repair-lance.cjs --apply --allow-provider --max-provider-calls 10
```

The duration budget is checked between batches; an in-flight batch or provider request may extend it.
Provider requests time out after 30 seconds. Provider deferrals, write budget deferrals and real errors are reported separately.
A deferred batch exits successfully but cannot claim `complete`; real errors exit nonzero.

The worker upgrades old Lance tables with nullable doc UUID, embedding fingerprint and source content hash columns.
It resolves current canonical content, upserts vectors, reads them back, then commits Engine fingerprint metadata.
A crash between stores is recoverable on rerun. Upsert preserves existing Core-ID aliases and does not delete unrelated rows.
Unknown-legacy identities are excluded. Unmanaged Core chunks are not automatically enrolled.

Fingerprint hashing uses Float32 precision, matching Lance storage. The previous JSON-number hash could differ after a Float32 round trip.
The initial live inventory had no active/recovered Engine fingerprints, so no existing trusted values needed reinterpretation.
Existing conflicting trusted fingerprints are reported and are never silently overwritten.
Historical identity content hashes are preserved; Lance source-content hashes track the current canonical projection.

The normal add/checkpoint paths reuse Core embeddings only for the exact same input and model, maintain Engine fingerprints, and upsert stable identities.
The checkpoint retains its ordinary 10-write limit; the independent worker handles backlog.

## Scheduler

```bash
node bin/use-lance-repair-cron.cjs
node bin/use-lance-repair-cron.cjs --apply
```

Creates one idempotent Gateway command job: every hour at :45, Asia/Shanghai, 200 identities / 60-second batch budget, at most 10 provider calls.
It runs after the 03:30 checkpoint and before 04:00 statistics. No chat delivery is enabled. Other cron jobs are unchanged.

## Verification

Real temporary Lance tests cover old-schema readonly preview, bounded resume, actual vector corruption, conflicting trusted metadata,
an Engine commit failure after Lance writes, unknown-legacy preservation, provider budgets and zero-write reruns.
Before/after live verification separately checks Core content, legacy Engine rows and the original unmapped Lance vectors.
