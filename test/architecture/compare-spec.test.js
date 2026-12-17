import test from "node:test";
import assert from "node:assert/strict";
import { compare, collect } from "../../tools/architecture/compare-spec.mjs";

function sample() {
  return [
    "head=" + "a".repeat(40), "node --test --test-shard=1/1 --test-reporter=spec",
    "﹣ optional (0.1ms) # missing fixture",
    "ℹ tests 3", "ℹ pass 1", "ℹ fail 1", "ℹ cancelled 0", "ℹ skipped 1", "ℹ todo 0",
    "test at test/one.test.js:10:1", "✖ example (1.4ms)", "  Error: message", "    code: 'ENOENT',",
  ].join("\n");
}

test("spec comparison detects a changed error or skip despite equal counts", () => {
  const base = collect([sample()]);
  const changed = collect([sample().replace("ENOENT", "EACCES").replace("optional", "other")]);
  const diff = compare(changed, base);
  assert.deepEqual(diff.newFailures, ["test/one.test.js | example | Error | EACCES"]);
  assert.deepEqual(diff.newSkips, ["other"]);
  assert.equal(diff.removedFailures.length, 1);
  assert.deepEqual(compare(base, base).newFailures, []);
});

test("reject truncated, cancelled, duplicate and mixed-revision shards", () => {
  const first = sample().replace("1/1", "1/2");
  const second = first.replace("1/2", "2/2");
  assert.throws(() => collect([sample().split("test at")[0]]));
  assert.throws(() => collect([sample().replace("cancelled 0", "cancelled 1")]));
  assert.throws(() => collect([first, first]));
  assert.throws(() => collect([first, second.replace("a".repeat(40), "b".repeat(40))]));
  const both = collect([first, second]);
  assert.equal(compare(both, collect([sample()])).newFailures.length, 1);
});
