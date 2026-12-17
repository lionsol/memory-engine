import { ACTION_ERROR_CODE, MemoryEngineError } from "../contracts/errors.js";
import { cancelledResult, failedResult, partialResult, successResult } from "../contracts/results.js";
import { summarizeManagedRows, readManagedRows, collectLanceStatus } from "../storage-status.cjs";

export async function readMemoryStatus({ withCoreDb, withEngineDb, getLancedbTable, getLancedbRuntime }, signal) {
  if (signal?.aborted) return cancelledResult("storage");
  let rows;
  let data;
  try {
    rows = withCoreDb(core => withEngineDb(engine => readManagedRows(core, engine)));
    data = summarizeManagedRows(rows.coreRows, rows.confidenceRows, rows.identities);
  } catch (cause) {
    return failedResult(new MemoryEngineError(ACTION_ERROR_CODE.STATUS_READ_FAILED, {
      stage: "storage",
      cause,
    }));
  }

  if (signal?.aborted) return cancelledResult("lance");
  let lanceIssue;
  try {
    let table = typeof getLancedbTable === "function" ? getLancedbTable() : null;
    if (signal?.aborted) return cancelledResult("lance");
    if (!table && typeof getLancedbRuntime === "function") {
      const ready = await getLancedbRuntime(signal
        ? { timeoutMs: 3000, signal }
        : { timeoutMs: 3000 });
      if (signal?.aborted) return cancelledResult("lance");
      table = ready?.table;
      data.lance_ready_state = ready?.readyState || "unknown";
      if (ready?.initError || ready?.timedOut) {
        data.lance_error = ready.initError || "initialization_timeout";
        lanceIssue = {
          code: ACTION_ERROR_CODE.STATUS_LANCE_UNAVAILABLE,
          stage: "lance",
          retryable: Boolean(ready.timedOut),
        };
      }
    }
    if (table) {
      const lanceStatus = await collectLanceStatus(table, rows, signal);
      if (signal?.aborted) return cancelledResult("lance");
      Object.assign(data, lanceStatus, { lance_available: true });
    } else {
      data.lance_available = false;
    }
  } catch (error) {
    if (signal?.aborted) return cancelledResult("lance");
    data.lance_available = false;
    data.lance_error = String(error.message);
    lanceIssue = { code: ACTION_ERROR_CODE.STATUS_LANCE_UNAVAILABLE, stage: "lance", retryable: false };
  }
  return lanceIssue ? partialResult(data, [lanceIssue]) : successResult(data);
}
