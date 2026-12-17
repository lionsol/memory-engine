import { createHash } from "node:crypto";

const RAW_ROW_FIELDS = [
  "id",
  "text",
  "path",
  "updated_at",
  "confidence",
  "last_confidence_update",
  "base_tau",
  "hit_count",
  "hits",
  "is_protected",
  "conflict_flag",
  "category",
  "is_archived",
];

const NORMALIZED_CANDIDATE_FIELDS = [
  "id",
  "text",
  "path",
  "updated_at",
  "confidence",
  "confidence_realtime",
  "confidence_mode",
  "last_confidence_update",
  "base_tau",
  "hit_count",
  "hits",
  "is_protected",
  "conflict_flag",
  "category",
  "is_archived",
  "similarity",
  "semantic_score",
  "created_at",
  "token_coverage",
  "exact_bonus",
  "structured_match_bonus",
  "source_type",
];

function sha256Hex(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function stableSerialize(value) {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Buffer.isBuffer(value)) return JSON.stringify({ type: "Buffer", hex: value.toString("hex") });
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableSerialize(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function fingerprintRecentShadowValue(value) {
  return sha256Hex(stableSerialize(value));
}

export function canonicalizeRecentShadowRawRow(row = {}) {
  const canonical = {};
  for (const field of RAW_ROW_FIELDS) {
    canonical[field] = Object.hasOwn(row, field) ? row[field] : null;
  }
  return canonical;
}

export function canonicalizeRecentShadowCandidate(candidate = {}) {
  const canonical = {};
  for (const field of NORMALIZED_CANDIDATE_FIELDS) {
    canonical[field] = Object.hasOwn(candidate, field) ? candidate[field] : null;
  }
  return canonical;
}
