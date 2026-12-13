#!/usr/bin/env node
"use strict";
const { runLanceRepair } = require("../lib/lance-repair.cjs");
function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") options.apply = true;
    else if (arg === "--allow-provider") options.allowProvider = true;
    else if (["--max-writes", "--max-duration-ms", "--max-provider-calls"].includes(arg)) {
      const names = { "--max-writes": "maxWrites", "--max-duration-ms": "maxDurationMs", "--max-provider-calls": "maxProviderCalls" };
      if (!/^[0-9]+$/.test(argv[i + 1] || "")) throw new Error("numeric value required for " + arg);
      options[names[arg]] = Number(argv[++i]);
    } else throw new Error("Unknown option: " + arg);
  }
  return options;
}
async function main(argv = process.argv.slice(2)) {
  if (argv.includes("--help")) {
    console.log("repair-lance.cjs [--apply] [--max-writes 200] [--max-duration-ms 60000] [--allow-provider] [--max-provider-calls 10]\nPreview is read-only. Apply repairs only current active/recovered identities; deferred budgets are reported separately from errors.");
    return;
  }
  const result = await runLanceRepair({ ...parseArgs(argv), onProgress: value => console.log("[lance-repair] progress " + JSON.stringify(value)) });
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "failed") process.exitCode = 1;
  return result;
}
module.exports = { main, parseArgs };
if (require.main === module) main().catch(error => { console.error("[lance-repair] " + error.stack); process.exitCode = 1; });
