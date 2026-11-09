# Live validation — 2026-11-08

## Result

The installed runtime was updated and safely restarted. Gateway RPC is healthy.
A real HTTP tool invocation of `memory_engine(action=status)` returned:
Lance ready/available, 2173 eligible and covered identities, 2173 verified, zero missing/unverified/conflicts/duplicates.

| Measurement | Before | After |
| --- | ---: | ---: |
| All current managed vector identities | 2173 | 2173 |
| Lance membership coverage | 278 | 2173 |
| Missing current managed vectors | 1895 | 0 |
| Fingerprints verified against actual vectors | 0 | 2173 |
| Checkpoint-scoped missing vectors | 1844 | 0 |
| Lance rows | 892 | 2787 |
| Unmapped historical Lance rows, preserved | 614 | 614 |
| Unknown-legacy Engine identities, preserved | 650 | 650 |

Repair used current Core embeddings for 2172 identities and one bounded provider request for a truncated projection.
Initial actions: 1895 inserts, 263 old vector replacements, 15 metadata repairs.
A subsequent apply run repaired zero identities and wrote zero rows.

The actual checkpoint reconciliation entry point independently returned:
`lance_eligible=2117`, `lance_existing=2117`, `lance_added=0`,
`lance_completion_state=complete`, `fingerprint_verification=verified`.

## Preservation checks

The following hashes were identical immediately before and after the vector repair:

| Scope | Count | SHA-256 |
| --- | ---: | --- |
| Core physical chunk contents | 3290 | f772852a60222763c02470ee5c277a3137795f71b65ee87ba6e572c618810749 |
| Unknown-legacy confidence and identity rows | 650 | 77985a5dcb0d114cf5740c21b897d663ab224908ad7ddb8cde4fcd8c5b5e63dc |
| Original unmapped Lance IDs/text/vectors/timestamps | 614 | a4efe48bb0a7eccb4a3667d260dd0a8d59751f503617ce013ef448eec81c00fd |

Daily statistics were then rerun. OpenClaw normally indexed the appended statistics report,
increasing `memory/stats-history.md` from 88 to 89 chunks. Consequently the final online
Core count is 3291, managed coverage 2173, and unmanaged count 1118.
This happened after the repair preservation checks; memory-engine never opened Core writable.

## Statistics and scheduler

Daily Stats now reports separate Core embedding and Lance verification metrics.
Distinct top-level daily files: 40. Smart-add's source family is separate from other/unknown.
Nightly maintenance was exercised with `--dry-run`, which remained read-only.

Gateway cron job:
- Name: Memory Engine Lance Repair
- ID: 85b9898c-fc78-42e7-956c-df8e14a9c313
- Schedule: `45 * * * *`, Asia/Shanghai, enabled, no chat delivery
- Budget: 200 identities / 60-second batch budget, at most 10 provider calls
- Actual Gateway-triggered run: `ok`, `complete=true`, zero writes and zero provider calls

The first natural end-to-end checkpoint after repair passed on 2026-11-09, as recorded below.

## Tests and cold-start fix

84 related regression tests passed before live deployment; one additional cold-start status test passed
in the focused follow-up run (85 distinct tests overall). Static check: 889 files.
Coverage includes real temporary Lance old-schema upgrade, readonly preview, bounded resume, duplicate prevention,
actual vector corruption, trusted metadata conflict, cross-store Engine-commit failure recovery,
Core cache input/model matching, provider budgets, daily file counting and business-day boundaries.

Live tool verification exposed an initialization race: status could report Lance unavailable before async initialization settled.
Status now waits up to three seconds through the existing readiness API, distinguishes timeout/failure,
and was reverified through the real Gateway after safe restart.

## Natural hourly runs observed on 2026-11-08

The eight scheduled executions at 13:45, 14:45, 15:45, 16:45, 17:45, 18:45, 19:45 and 20:45
(Asia/Shanghai) all completed successfully. These are natural scheduled runs, separate from the initial manual trigger.

| Field | Every natural run |
| --- | --- |
| Scheduler status / repair status | ok / complete |
| Eligible / covered / verified | 2173 / 2173 / 2173 |
| Missing / unverified / conflicts / duplicate members | 0 / 0 / 0 / 0 |
| Repaired / provider calls | 0 / 0 |
| Lance rows / preserved unmapped rows | 2787 / 614 |

Observed scheduler durations ranged from 10.290 to 17.883 seconds.
A fresh online `memory_engine(action=status)` invocation independently returned ready/available,
membership complete and validation complete, with the same vector counts.

This observation covers scheduler execution, stable verification and zero-write idempotency.
No new eligible identities appeared during this interval, so it does not yet demonstrate natural
post-checkpoint incremental repair.

## Natural end-to-end validation on 2026-11-09

Times are Asia/Shanghai.

| Job | Result |
| --- | --- |
| 03:30 session-checkpoint | `business_complete=true`, episode published for 2026-11-08. Engine inserted 2 rows and checkpoint Lance reconciliation covered all 2119 eligible rows (2117 existing, 2 added). Backlog 0, fingerprint verified, zero vector failures or conflicts. |
| 03:45 Lance Repair | `complete=true`, 2175/2175 verified across all current managed identities, zero writes and provider calls. |
| 04:00 Memory Daily Stats | 3293 Core chunks, 2175 current confidence matches, 2825 total Engine confidence rows, 650 historical rows outside current Core, 1118 Core chunks without confidence. Lance verification agreed at 2175/2175. |
| 07:45 Lance Repair | Same coverage and verification, zero writes and provider calls. |

The 03:30 checkpoint completed the incremental writes and verification. The hourly job confirmed convergence.
The checkpoint still reported 230 historical ambiguous chunks.

### Nightly maintenance remains in preview

The 02:00 run used `--dry-run`. Its final status showed 3291 current Core chunks, 2173 current
confidence matches, 2823 total Engine confidence rows and 1118 Core chunks without confidence.
A subsequent read-only preview scanned 2825 rows and found 2760 archive candidates at threshold
0.15. The status showed zero persisted archives. KG bridge reported 10 projected updates and
conflict detection checked zero pairs.

The 2026-07-02 entry in `docs/devlog.md` records why this job was frozen in dry-run after an apply
archived 6319 rows. Enabling scheduled apply is a separate lifecycle policy decision.
