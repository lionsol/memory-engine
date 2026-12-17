/**
 * @typedef {{code: string, stage: string, retryable: boolean}} Issue
 */

/**
 * @template T
 * @typedef {
 *   {status: "success", data: T} |
 *   {status: "partial" | "pending", data: T, issues: Issue[]} |
 *   {status: "failed", error: import("./errors.js").MemoryEngineError} |
 *   {status: "cancelled", stage: string}
 * } ActionResult
 */

/** @template T @param {T} data @returns {ActionResult<T>} */
export function successResult(data) {
  return { status: "success", data };
}

/** @template T @param {T} data @param {Issue[]} issues @returns {ActionResult<T>} */
export function partialResult(data, issues) {
  return { status: "partial", data, issues };
}

/** @param {import("./errors.js").MemoryEngineError} error @returns {ActionResult<never>} */
export function failedResult(error) {
  return { status: "failed", error };
}

/** @param {string} stage @returns {ActionResult<never>} */
export function cancelledResult(stage) {
  return { status: "cancelled", stage };
}
