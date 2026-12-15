export const ACTION_ERROR_CODE = Object.freeze({
  STATUS_READ_FAILED: "STATUS_READ_FAILED",
  STATUS_LANCE_UNAVAILABLE: "STATUS_LANCE_UNAVAILABLE",
  STATUS_CANCELLED: "STATUS_CANCELLED",
});

export class MemoryEngineError extends Error {
  constructor(code, { stage, retryable = false, cause } = {}) {
    super(code, { cause });
    this.name = "MemoryEngineError";
    this.code = code;
    this.stage = stage;
    this.retryable = retryable;
  }
}
