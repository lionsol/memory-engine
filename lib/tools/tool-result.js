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
