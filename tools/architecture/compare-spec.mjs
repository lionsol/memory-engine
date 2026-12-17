import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Node 24 spec logs, one complete suite per shard, prefixed with head=<commit>.
export function collect(logs) {
  const failures = [], skips = [], shards = new Set(), heads = new Set();
  let tests = 0;
  for (const raw of logs) {
    const text = raw.replaceAll("\r\n", "\n");
    const head = /^head=([0-9a-f]{40})$/m.exec(text)?.[1];
    const shard = /--test-shard=(\d+)\/(\d+)/.exec(text);
    if (!head || !shard || +shard[2] !== logs.length || +shard[1] < 1 ||
        +shard[1] > logs.length || shards.has(+shard[1])) throw Error("Invalid head or shard");
    heads.add(head);
    shards.add(+shard[1]);
    function count(name) {
      const matches = [...text.matchAll(new RegExp("^ℹ " + name + " (\\d+)$", "gm"))];
      if (matches.length !== 1) throw Error("Missing or duplicated " + name);
      return Number(matches[0][1]);
    }
    const failed = [...text.matchAll(/^test at (test\/.+?):\d+:\d+\n✖ (.+?) \([\d.]+ms\)\n\s*([^\n]+)/gm)];
    const skipped = [...text.matchAll(/^\s*﹣ (.+?) \([\d.]+ms\)/gm)];
    if (count("cancelled") || count("todo") || count("fail") !== failed.length ||
        count("skipped") !== skipped.length || count("tests") !== count("pass") + failed.length + skipped.length)
      throw Error("Incomplete or unsupported spec output");
    tests += count("tests");
    for (const item of failed) {
      const start = item.index + item[0].length;
      const next = text.indexOf("\ntest at ", start);
      const details = text.slice(start, next === -1 ? undefined : next);
      const code = /^\s*code: '([\w-]+)'/m.exec(details)?.[1] ?? "-";
      const type = item[3].split(":")[0];
      if (!/^[\w.]+(?: \[\w+\])?$/.test(type)) throw Error("Unknown failure type");
      failures.push([item[1], item[2], type, code].join(" | "));
    }
    for (const match of skipped) skips.push(match[1]);
  }
  if (heads.size !== 1) throw Error("Expected one source revision");
  return { revision: [...heads][0], tests, failures: failures.sort(), skips: skips.sort() };
}

function difference(current, previous) {
  const rest = [...previous];
  return current.filter(item => {
    const index = rest.indexOf(item);
    if (index < 0) return true;
    rest.splice(index, 1);
    return false;
  });
}

export function compare(current, base) {
  return {
    revision: current.revision, tests: current.tests,
    fewerTests: current.tests < base.tests,
    newFailures: difference(current.failures, base.failures),
    removedFailures: difference(base.failures, current.failures),
    newSkips: difference(current.skips, base.skips),
    removedSkips: difference(base.skips, current.skips),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = JSON.parse(readFileSync(new URL("./phase3-baseline.json", import.meta.url)));
  const actual = collect(process.argv.slice(2).map(file => readFileSync(file, "utf8")));
  const diff = compare(actual, base);
  console.log(JSON.stringify(diff, null, 2));
  if (diff.fewerTests || diff.newFailures.length || diff.newSkips.length) process.exitCode = 1;
}
