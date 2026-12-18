import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { cliArgs } from "../lib/checkpoint/codex-summary.cjs";

test("every Checkpoint CLI contract resolves a shipped strict output schema", () => {
  const names = ["derived_summary", "claim_ledger", "claim_ledger_fragments",
    "scoped_summary", "scoped_summary_repair", "claim_audit_review"];
  for (const name of names) {
    const args = cliArgs({ model: "probe", effort: "low" }, name);
    const i = args.indexOf("--output-schema");
    assert.ok(i >= 0, name);
    const file = args[i + 1];
    assert.equal(basename(file), name.replaceAll("_", "-") + "-schema.json");
    const schema = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
  }
  assert.throws(() => cliArgs({}, "not_a_contract"), /derived_cli_output_contract/);
});
