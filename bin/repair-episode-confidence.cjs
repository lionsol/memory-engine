#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { run } = require("../lib/checkpoint/episode-confidence-repair.cjs");

module.exports = { run };
if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    assert.ok(args.length === 0 || (args.length === 1 && args[0] === "--apply"),
      "Usage: node bin/repair-episode-confidence.cjs [--apply] < reviewed-plan.json");
    console.log(JSON.stringify(run(JSON.parse(readFileSync(0, "utf8")), { apply: args.length === 1 }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
