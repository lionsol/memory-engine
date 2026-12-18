"use strict";
// Evidence-reference format tolerance for the derived checkpoint summary path.
//
// Observed provider failure mode (repeated, deterministic):
//   s20.t2.0  -> s20.t2.p0   (paragraph marker "p" dropped)
//   s43.t0p3  -> s43.t0.p3   (dot separator dropped)
//
// Scope is deliberately narrow:
//   * only the `evidence` / `corrects` reference lists are touched;
//   * summary text is never rewritten;
//   * ids that are already canonical are left untouched;
//   * a rewrite only happens when it is deterministic: the malformed id maps to
//     exactly one id that actually exists in the current batch units;
//   * anything else is left as-is, so the strict `comparison_reference` check in
//     summary-comparison-lab still rejects the reply.
//
// Format tolerance remains the default. The derived checkpoint caller can opt
// into pruning unknown canonical evidence IDs with surviving support from the
// same turn. This is structural recovery, not semantic verification.
const { createHash } = require("node:crypto");

const POLICY = "evidence_id_format_only";
const VERSION = 1;
const REFERENCE_FIELDS = ["evidence", "corrects"];
// Canonical shape produced by ordinary-summary-facts.sourceUnits. Split units
// append `.c<part>` after the canonical id.
const CANONICAL = /^s\d+\.t\d+\.p\d+(?:\.c\d+)?$/;
const SHAPES = [
  // s43.t0p3 -> s43.t0.p3
  { match: /^s(\d+)\.t(\d+)p(\d+)$/, build: (m) => `s${m[1]}.t${m[2]}.p${m[3]}` },
  // s20.t2.0 -> s20.t2.p0
  { match: /^s(\d+)\.t(\d+)\.(\d+)$/, build: (m) => `s${m[1]}.t${m[2]}.p${m[3]}` },
];

const sha = (value) => {
  const text = JSON.stringify(value);
  return createHash("sha256").update(text === undefined ? "undefined" : text).digest("hex");
};

function unitIdsFromInput(input) {
  const ids = new Set();
  for (const source of input?.sources || []) {
    for (const unit of source?.units || []) {
      if (typeof unit?.id === "string") ids.add(unit.id);
    }
  }
  return ids;
}

// Returns the only deterministic target id for a malformed spelling, or null.
// Uniqueness is guaranteed by construction: each shape has exactly one rewrite.
function canonicalId(id) {
  return typeof id === "string" && CANONICAL.test(id);
}

function candidateId(id) {
  if (canonicalId(id)) return null;
  for (const shape of SHAPES) {
    const match = shape.match.exec(id);
    if (match) return shape.build(match);
  }
  return null;
}

function normalizeReferenceId(id, ids) {
  if (canonicalId(id)) return { id, changed: false };
  const target = candidateId(id);
  if (!target || !ids.has(target)) return { id, changed: false, unmapped: true };
  return { id: target, changed: true, from: id };
}

// Normalizes a direct-stage reply's reference lists in place-copy form.
// Malformed summary structure is passed through untouched so the existing
// schema validator reports its normal error.
function normalizeSummaryReferences(input, summary, { pruneUnknownEvidence = false } = {}) {
  const ids = unitIdsFromInput(input);
  const rawHash = sha(summary);
  const audit = { policy: pruneUnknownEvidence ? "evidence_id_format_and_same_turn_pruning" : POLICY,
    version: pruneUnknownEvidence ? 2 : VERSION, applied: false,
    replacements: [], unmapped: [], unknown_references: [], removed_evidence: [],
    raw_summary_sha256: rawHash, normalized_summary_sha256: rawHash };
  if (!summary || typeof summary !== "object" || Array.isArray(summary)
    || !Array.isArray(summary.items)) return { summary, audit };
  let changed = 0;
  const items = summary.items.map((row, itemIndex) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    let next = row;
    for (const field of REFERENCE_FIELDS) {
      const list = row[field];
      if (!Array.isArray(list)) continue;
      let touched = false;
      const rewritten = list.map((id) => {
        const result = normalizeReferenceId(id, ids);
        if (canonicalId(id) && !ids.has(id)) {
          audit.unknown_references.push({ item: itemIndex, field, id });
        }
        if (result.unmapped) {
          audit.unmapped.push({ item: itemIndex, field,
            id: typeof id === "string" ? id : null, reason: "no_deterministic_target" });
        }
        if (!result.changed) return id;
        touched = true;
        changed += 1;
        audit.replacements.push({ item: itemIndex, field, from: result.from, to: result.id });
        return result.id;
      });
      if (touched) {
        if (next === row) next = { ...row };
        next[field] = rewritten;
      }
    }
    if (pruneUnknownEvidence && Array.isArray(next.evidence) && Array.isArray(next.corrects)) {
      const missing = next.evidence.filter(id => canonicalId(id) && !ids.has(id));
      const supports = next.evidence.filter(id => ids.has(id) && !next.corrects.includes(id));
      // Never drop a whole evidence-bearing turn, or use superseded evidence as
      // surviving support. Do not guess a replacement or change corrects.
      const turn = id => id.split(".").slice(0, 2).join(".");
      if (missing.length && missing.every(id => supports.some(ref => turn(ref) === turn(id)))) {
        next = { ...next, evidence: next.evidence.filter(id => !missing.includes(id)) };
        for (const id of missing) audit.removed_evidence.push({ item: itemIndex, id,
          reason: "unknown_canonical_id_with_same_turn_support" });
        changed += missing.length;
      }
    }
    return next;
  });
  const normalized = changed ? { ...summary, items } : summary;
  audit.applied = changed > 0;
  audit.normalized_summary_sha256 = sha(normalized);
  return { summary: normalized, audit };
}

module.exports = { POLICY, VERSION, CANONICAL, canonicalId, candidateId, normalizeReferenceId,
  normalizeSummaryReferences };
