#!/usr/bin/env node
"use strict";
// Preview by default. Uses Gateway APIs; never edits scheduler storage directly.
const { execFileSync } = require("node:child_process");
const { homedir } = require("node:os");
const { join } = require("node:path");
const assert = require("node:assert/strict");
const base = join(homedir(), ".openclaw");
const node = join(homedir(), ".local/node24/bin/node");
const cli = join(homedir(), ".local/lib/node_modules/openclaw/openclaw.mjs");
const installed = join(base, "extensions/memory-engine");
const argv = [node, join(installed, "bin/repair-lance.cjs"), "--apply", "--max-writes", "200", "--max-duration-ms", "60000", "--allow-provider", "--max-provider-calls", "10"];
const name = "Memory Engine Lance Repair";
function cron(...args) {
  return JSON.parse(execFileSync(node, [cli, "cron", ...args], {
    encoding: "utf8", timeout: 60000, maxBuffer: 4 * 1024 * 1024,
  }));
}
function main(args = process.argv.slice(2)) {
  if (args.length > 1 || args.some(arg => arg !== "--apply")) throw new Error("Usage: use-lance-repair-cron.cjs [--apply]");
  const jobs = cron("list", "--all", "--json").jobs;
  const matches = jobs.filter(job => job.name === name);
  assert.ok(matches.length <= 1, "Multiple Lance repair jobs");
  if (matches.length) {
    const job = matches[0];
    assert.equal(job.enabled, true);
    assert.equal(job.payload.kind, "command");
    assert.deepEqual(job.payload.argv, argv);
    assert.equal(job.payload.cwd, installed);
    assert.equal(job.schedule.expr, "45 * * * *");
    assert.equal(job.schedule.tz, "Asia/Shanghai");
    assert.equal(job.delivery?.mode, "none");
    console.log(JSON.stringify({ verified: true, changed: false, id: job.id, schedule: job.schedule, payload: job.payload }, null, 2));
    return;
  }
  const plan = { name, schedule: "45 * * * *", timeZone: "Asia/Shanghai", argv, cwd: installed };
  console.log(JSON.stringify({ mode: args.length ? "apply" : "preview", create: plan }, null, 2));
  if (args.length) {
    const job = cron("add", "--name", name, "--description", "Bounded current-identity Lance repair; reports membership, persisted fingerprints and deferred work.",
      "--declaration-key", "memory-engine-lance-repair-v1", "--cron", plan.schedule, "--tz", plan.timeZone, "--exact",
      "--command-argv", JSON.stringify(argv), "--command-cwd", installed, "--session", "isolated", "--no-deliver",
      "--timeout-seconds", "120", "--no-output-timeout-seconds", "90", "--output-max-bytes", "32768", "--json");
    console.log(JSON.stringify({ created: job.id || job.job?.id }));
    main([]);
  }
}
module.exports = { main };
if (require.main === module) main();
