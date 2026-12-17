import { ACTION_ERROR_CODE } from "../contracts/errors.js";

const LEGACY_ACTION_ERROR_CODES = new Set([
  "AMBIGUOUS_MEMORY_ID",
  "INVALID_MEMORY_ID",
  "INVALID_CONFIDENCE_STATE",
]);

export function toLegacyActionError(error) {
  const code = error?.code || error?.message;
  return LEGACY_ACTION_ERROR_CODES.has(code)
    ? { error: code, code }
    : { error: error.message };
}

export function toLegacyUpdateResult({ outcome, id, matches }) {
  switch (outcome) {
    case "invalid_id":
      return { error: "chunk_id required" };
    case "not_found":
      return { error: "no match" };
    case "ambiguous":
      return { error: "multiple matches", matches: matches.map(match => match.slice(0, 16)) };
    case "matched":
      return { success: true, chunk_id: id.slice(0, 16) };
  }
}

/** @param {import("../contracts/results.js").ActionResult<object>} result */
export function toLegacyStatusResult(result) {
  switch (result.status) {
    case "success":
    case "partial":
    case "pending":
      return result.data;
    case "failed":
      return toLegacyActionError(result.error.cause);
    case "cancelled": {
      const code = ACTION_ERROR_CODE.STATUS_CANCELLED;
      return { error: code, code };
    }
  }
}
