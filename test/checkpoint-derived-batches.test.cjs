"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const derived = require("../lib/checkpoint/derived-summary");
const batching = require("../lib/checkpoint/derived-summary-batches.cjs");
const archive = require("../lib/checkpoint/summary-memory-archive.cjs");
const { withRuntime } = require("../lib/checkpoint/runtime");
const DATE = "2026-10-20";
function logsFor(texts, sessions = texts.map((_, index) => "session-" + index)) {
  const logs = texts.map((text, index) => ({ source: "conversation", category: "raw_log",
    entry_id: "entry-" + index, text: "**User:** " + text }));
  logs.segmentedInput = { targetDate: DATE, entries: logs.map((log, index) => ({
    ...log, entryId: log.entry_id, sessionId: sessions[index], role: "user", provenance: "session_flush",
  })), unchanged: () => true };
  return logs;
}
function reply(request, { many = false, text = "本批摘要。" } = {}) {
  const packet = JSON.parse(request.prompt);
  const units = packet.SOURCE.sources.flatMap(source => source.units);
  return { summary: { version: packet.version, target_date: packet.target_date, binding: packet.binding,
    items: (many ? units.slice(0, 256) : units.slice(0, 1)).map((unit, index) => ({
      topic: "事项" + index, text, evidence: [unit[0]], corrects: [],
    })) }, generator: { model: "offline-fixture", transport: "test" } };
}
async function fixture(action) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "derived-batches-"));
  const episodesDir = path.join(root, "episodes"), episode = path.join(episodesDir, DATE + ".md");
  fs.mkdirSync(episodesDir); fs.writeFileSync(episode, "OLD");
  const directory = derived.archiveDirectory(root);
  const run = (logs, generator, extra = {}) => derived.generateDerivedCheckpoint(logs, {
    targetDate: DATE, generatedAt: new Date().toISOString(), inputReady: true, generator, ...extra });
  try {
    await withRuntime({ memoryDir: root, workspaceDir: root, episodesDir,
      configJsonPath: path.join(root, "absent.json") },
    () => action({ root, directory, episode, run }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
test("checkpoint publishes all three items when the model echoes only input budget fields", async () => {
  await fixture(async ({ directory, run }) => {
    const logs = logsFor(Array.from({ length: 19 }, (_, index) => `来源 ${index} ` + "内容".repeat(640)));
    const result = await run(logs, async request => {
      const response = reply(request, { many: true });
      response.summary.items = response.summary.items.slice(0, 3);
      const packet = JSON.parse(request.prompt);
      response.summary.summary_target_chars = packet.summary_target_chars;
      response.summary.summary_max_chars = packet.summary_max_chars;
      return response;
    });
    assert.equal(result.status, "valid_summary");
    const stored = archive.loadArchive(directory, result.archive_id).payload;
    assert.equal(stored.input.sources.length, 19);
    assert.equal(stored.summary.items.length, 3);
    assert.deepEqual(Object.keys(stored.summary).sort(), ["binding", "items", "target_date", "version"]);
    assert.deepEqual(stored.batches.entries[0].ignored_summary_budget_fields,
      ["summary_target_chars", "summary_max_chars"]);
  });
});

test("checkpoint reuses a legacy schema-rejected reply with only budget echoes and replaces the fallback", async () => {
  await fixture(async ({ directory, episode, run }) => {
    const logs = logsFor(["保留首次模型回复"]);
    let savedReply;
    const failed = await run(logs, async request => {
      savedReply = reply(request);
      savedReply.summary.summary_target_chars = 8000;
      savedReply.summary.summary_max_chars = 20000;
      throw Object.assign(new Error("comparison_schema"), { code: "comparison_schema" });
    });
    assert.equal(failed.reason, "comparison_schema");
    const jobPath = path.join(path.dirname(directory), "checkpoint-summary-jobs", failed.batches.job_id + ".json");
    const legacy = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    legacy.entries[0].reply = savedReply;
    legacy.entries[0].attempt_history[0].reply = savedReply;
    fs.writeFileSync(jobPath, JSON.stringify(legacy));
    const fallback = "fallback marker from the failed checkpoint";
    fs.writeFileSync(episode, fallback);

    let calls = 0;
    const result = await run(logs, async () => { calls++; throw new Error("provider call would be redundant"); });
    assert.equal(result.status, "valid_summary");
    assert.equal(result.batches.job_id, failed.batches.job_id);
    assert.equal(result.batches.calls, 0);
    assert.equal(result.batches.reused, 1);
    assert.equal(calls, 0);
    assert.equal(fs.readFileSync(result.publication.backup, "utf8"), fallback);
    assert.match(fs.readFileSync(episode, "utf8"), /derivedSummary: /);
    const recovered = JSON.parse(fs.readFileSync(jobPath, "utf8")).entries[0];
    assert.deepEqual(recovered.attempt_history, legacy.entries[0].attempt_history);
    assert.deepEqual(recovered.raw_reply, savedReply);
  });
});

test("budget echoes preserve the checkpoint schema and server-side output limit", async () => {
  await fixture(async ({ episode, run }) => {
    const unknown = await run(logsFor(["任意字段不能被剥离"]), async request => {
      const response = reply(request);
      response.summary.summary_max_chars = 50000;
      response.summary.unexpected = true;
      return response;
    });
    assert.equal(unknown.reason, "comparison_schema");
    const overflow = await run(logsFor(["模型预算不得提高限制"]), async request => {
      const response = reply(request, { text: "长".repeat(500) });
      response.summary.summary_max_chars = 50000;
      return response;
    }, { summaryMaxChars: 200, summaryTargetChars: 100 });
    assert.equal(overflow.reason, "comparison_summary_budget");
    assert.equal(fs.readFileSync(episode, "utf8"), "OLD");
  });
});

test("checkpoint repairs redundant unknown evidence and budget echoes without dropping any item", async () => {
  await fixture(async ({ directory, run }) => {
    const logs = logsFor(["第一段\n\n第二段", ...Array.from({ length: 7 }, (_, index) => "事项" + index)]);
    let original;
    const result = await run(logs, async request => {
      const response = reply(request, { many: true });
      response.summary.items = response.summary.items.slice(0, 8);
      response.summary.items[2].evidence = ["s0.t0.0", "s0.t0.p1", "s0.t0.p2", "s0.t0.p8"];
      response.summary.summary_max_chars = 50000;
      original = structuredClone(response);
      return response;
    });
    assert.equal(result.status, "valid_summary");
    const stored = archive.loadArchive(directory, result.archive_id).payload;
    assert.equal(stored.summary.items.length, 8);
    assert.deepEqual(stored.summary.items[2].evidence, ["s0.t0.p0", "s0.t0.p1"]);
    assert.deepEqual(stored.summary.items.map(row => row.text), original.summary.items.map(row => row.text));
    const entry = stored.batches.entries[0];
    assert.deepEqual(entry.raw_reply, original);
    assert.deepEqual(entry.reference_normalization.unknown_references.map(row => row.id), ["s0.t0.p2", "s0.t0.p8"]);
    assert.deepEqual(entry.reference_normalization.removed_evidence.map(row => row.id), ["s0.t0.p2", "s0.t0.p8"]);
    assert.deepEqual(entry.ignored_summary_budget_fields, ["summary_max_chars"]);
  });
});

test("checkpoint reuses a reference-rejected reply and preserves its original attempt", async () => {
  await fixture(async ({ directory, episode, run }) => {
    const logs = logsFor(["第一段\n\n第二段"]);
    let savedReply;
    const failed = await run(logs, async request => {
      savedReply = reply(request);
      savedReply.summary.items[0].evidence = ["s0.t0.0", "s0.t0.p1", "s0.t0.p2"];
      throw Object.assign(new Error("comparison_reference"), { code: "comparison_reference" });
    });
    assert.equal(failed.reason, "comparison_reference");
    const jobPath = path.join(path.dirname(directory), "checkpoint-summary-jobs", failed.batches.job_id + ".json");
    const legacy = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    const normalized = structuredClone(savedReply);
    normalized.summary.items[0].evidence[0] = "s0.t0.p0";
    Object.assign(legacy.entries[0], { raw_reply: savedReply, reply: normalized });
    legacy.entries[0].attempt_history[0].reply = normalized;
    fs.writeFileSync(jobPath, JSON.stringify(legacy));
    fs.writeFileSync(episode, "fallback marker");

    let calls = 0;
    const result = await run(logs, async () => { calls++; throw new Error("unexpected provider call"); });
    assert.equal(result.status, "valid_summary");
    assert.equal(result.batches.job_id, failed.batches.job_id);
    assert.equal(result.batches.calls, 0);
    assert.equal(result.batches.reused, 1);
    assert.equal(calls, 0);
    assert.equal(fs.readFileSync(result.publication.backup, "utf8"), "fallback marker");
    const recovered = JSON.parse(fs.readFileSync(jobPath, "utf8")).entries[0];
    assert.equal(recovered.recovered_from, "comparison_reference");
    assert.deepEqual(recovered.raw_reply, savedReply);
    assert.deepEqual(recovered.attempt_history, legacy.entries[0].attempt_history);
    assert.deepEqual(recovered.reply.summary.items[0].evidence, ["s0.t0.p0", "s0.t0.p1"]);
  });
});

test("reference recovery does not accept unsupported turns, invalid corrections or other gate failures", async () => {
  const cases = [
    ["all missing", ["s0.t0.p9"], [], null, "comparison_reference"],
    ["different turn/source", ["s1.t0.p0", "s0.t0.p9"], [], null, "comparison_reference"],
    ["only superseded support", ["s0.t0.p0", "s0.t0.p9"], ["s0.t0.p0"], null, "comparison_reference"],
    ["unknown corrects", ["s0.t0.p0", "s0.t0.p9"], ["s0.t0.p9"], null, "comparison_reference"],
    ["unmapped format", ["s0.t0.p0", "s0.t0p9"], [], null, "comparison_reference"],
    ["wrong binding", ["s0.t0.p0", "s0.t0.p9"], [], { binding: "wrong" }, "comparison_binding"],
    ["wrong date", ["s0.t0.p0", "s0.t0.p9"], [], { target_date: "2026-01-01" }, "comparison_binding"],
    ["unknown field", ["s0.t0.p0", "s0.t0.p9"], [], { unexpected: true }, "comparison_schema"],
  ];
  for (const [label, evidence, corrects, extra, expected] of cases) {
    await fixture(async ({ directory, episode, run }) => {
      const result = await run(logsFor(["第一段", "另一来源"]), async request => {
        const response = reply(request);
        Object.assign(response.summary.items[0], { evidence, corrects });
        Object.assign(response.summary, extra);
        return response;
      });
      assert.equal(result.reason, expected, label);
      assert.equal(fs.readFileSync(episode, "utf8"), "OLD", label);
      const jobPath = path.join(path.dirname(directory), "checkpoint-summary-jobs", result.batches.job_id + ".json");
      const failed = JSON.parse(fs.readFileSync(jobPath, "utf8")).entries[0];
      assert.ok(failed.reference_normalization, label);
      if (label === "all missing") assert.deepEqual(failed.reference_normalization.unknown_references,
        [{ item: 0, field: "evidence", id: "s0.t0.p9" }]);
    });
  }
});

test("a nonrecoverable reference-rejected legacy reply still uses normal provider retry", async () => {
  await fixture(async ({ run }) => {
    const logs = logsFor(["有效证据"]);
    let calls = 0;
    const failed = await run(logs, async request => {
      calls++;
      const response = reply(request);
      response.summary.items[0].evidence = ["s0.t0.p9"];
      return response;
    });
    assert.equal(failed.reason, "comparison_reference");
    const result = await run(logs, async request => { calls++; return reply(request); });
    assert.equal(result.status, "valid_summary");
    assert.equal(result.batches.calls, 1);
    assert.equal(result.batches.reused, 0);
    assert.equal(calls, 2);
  });
});

test("raw snapshot is readable before the first request and survives all batch failures", async () => {
  await fixture(async ({ root, directory, episode, run }) => {
    const logs = logsFor(["甲".repeat(5000), "乙".repeat(5000), "丙".repeat(5000)]);
    let calls = 0, id;
    const result = await run(logs, async () => {
      calls++;
      id = fs.readdirSync(path.join(root, "checkpoint-sources"))[0].slice(0, -5);
      const read = derived.readDerivedSummary(id, { directory, purpose: "execution" });
      assert.deepEqual(read.original_records.map(row => row.record.text), logs.map(log => log.text));
      throw Error("provider_down");
    }, { maxInputChars: 9500 });
    assert.equal(result.publication.published, false); assert.equal(calls, 3);
    assert.equal(result.source_snapshot_id, id);
    assert.equal(result.batches.completed, 0); assert.equal(result.batches.total, 3);
    assert.equal(fs.readFileSync(episode, "utf8"), "OLD");
    assert.equal(derived.readDerivedSummary(id, { directory, sourceId: "s2" }).record.text, logs[2].text);
  });
});
test("planner packs complete sessions together even when their records are interleaved", () => {
  const logs = logsFor(["甲".repeat(4000), "乙".repeat(4000), "丙".repeat(4000), "丁".repeat(4000)],
    ["A", "B", "A", "B"]);
  const plan = batching.planBatches(logs, DATE, { maxInputChars: 13000 });
  assert.equal(plan.batches.length, 2);
  assert.deepEqual(plan.batches.map(batch => batch.source_ids), [["s0", "s2"], ["s1", "s3"]]);
  for (const batch of plan.batches) assert.ok(batch.request.inputChars <= 13000);
});
test("a malformed JSON batch is retried once and records both attempts", async () => {
  await fixture(async ({ directory, run }) => {
    const logs = logsFor(["甲", "乙", "丙"]);
    let calls = 0;
    const result = await run(logs, async request => {
      calls++;
      if (calls === 1) throw Object.assign(new Error("summary_response_json"), {
        code: "summary_response_json", parseErrorType: "SyntaxError", parseErrorPosition: 7,
      });
      return reply(request, { many: true });
    });
    assert.equal(result.status, "valid_summary", result.reason);
    assert.equal(calls, 2);
    assert.equal(result.batches.calls, 2);
    const job = JSON.parse(fs.readFileSync(path.join(path.dirname(directory), "checkpoint-summary-jobs",
      result.batches.job_id + ".json")));
    assert.deepEqual(job.entries[0].attempt_history.map(attempt => attempt.status), ["failed", "complete"]);
    assert.equal(job.entries[0].attempt_history[0].diagnostics.code, "summary_response_json");
    assert.equal(job.entries[0].attempt_history[0].diagnostics.parse_error_type, "SyntaxError");
    assert.equal(job.entries[0].attempt_history[0].diagnostics.parse_error_position, 7);
  });
});
test("two malformed JSON responses split once and complete valid child batches", async () => {
  await fixture(async ({ directory, run }) => {
    const logs = logsFor(["甲\n\n乙\n\n丙\n\n丁"]);
    let calls = 0;
    const result = await run(logs, async request => {
      calls++;
      const units = JSON.parse(request.prompt).SOURCE.sources.flatMap(source => source.units);
      if (units.length > 2) throw Object.assign(new Error("summary_response_json"), {
        code: "summary_response_json", parseErrorType: "SyntaxError", parseErrorPosition: 3,
      });
      return reply(request, { many: true });
    });
    assert.equal(result.status, "valid_summary", result.reason);
    assert.equal(calls, 4);
    assert.equal(result.batches.completed, 2);
    assert.equal(result.batches.splits.length, 1);
    assert.equal(result.batches.splits[0].reason, "summary_response_json");
    const job = JSON.parse(fs.readFileSync(path.join(path.dirname(directory), "checkpoint-summary-jobs",
      result.batches.job_id + ".json")));
    const parent = job.entries.find(entry => entry.status === "split");
    assert.deepEqual(parent.attempt_history.map(attempt => attempt.status), ["failed", "failed", "split"]);
  });
});
test("request budget preserves five completed batches and resumes only the failed JSON batch", async () => {
  await fixture(async ({ directory, run }) => {
    const logs = logsFor(Array.from({ length: 6 }, (_, index) => "记录" + index));
    const options = { maxUnitsPerBatch: 1, maxProviderCalls: 6 };
    const firstCalls = [];
    const partial = await run(logs, async request => {
      firstCalls.push(request.batchIndex);
      if (request.batchIndex === 5) throw Object.assign(new Error("summary_response_json"), {
        code: "summary_response_json", parseErrorType: "SyntaxError", parseErrorPosition: 1,
      });
      return reply(request);
    }, options);
    assert.equal(partial.status, "partial_summary");
    assert.equal(partial.batches.completed, 5);
    assert.equal(partial.batches.calls, 6);
    assert.deepEqual(firstCalls, [0, 1, 2, 3, 4, 5]);

    const resumedCalls = [];
    const complete = await run(logs, async request => {
      resumedCalls.push(request.batchIndex); return reply(request);
    }, options);
    assert.equal(complete.status, "valid_summary", complete.reason);
    assert.deepEqual(resumedCalls, [5]);
    assert.equal(complete.batches.reused, 5);
    assert.equal(complete.batches.calls, 1);
    const job = JSON.parse(fs.readFileSync(path.join(path.dirname(directory), "checkpoint-summary-jobs",
      complete.batches.job_id + ".json")));
    assert.deepEqual(job.entries[5].attempt_history.map(attempt => attempt.status), ["failed", "failed", "complete"]);
    assert.equal(job.entries[5].attempt_history[1].reason, "summary_request_budget");
  });
});
test("a version 2 job without attempt_history still reuses completed batches and resumes failures", async () => {
  await fixture(async ({ directory, run }) => {
    const logs = logsFor(["甲", "乙"]), options = { maxUnitsPerBatch: 1 };
    const first = await run(logs, async request => {
      if (request.batchIndex === 1) throw new Error("temporary");
      return reply(request);
    }, options);
    assert.equal(first.status, "partial_summary");
    const jobPath = path.join(path.dirname(directory), "checkpoint-summary-jobs", first.batches.job_id + ".json");
    const legacyJob = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    for (const entry of legacyJob.entries) delete entry.attempt_history;
    fs.writeFileSync(jobPath, JSON.stringify(legacyJob));

    const resumedCalls = [];
    const resumed = await run(logs, async request => {
      resumedCalls.push(request.batchIndex); return reply(request);
    }, options);
    assert.equal(resumed.status, "valid_summary", resumed.reason);
    assert.deepEqual(resumedCalls, [1]);
    assert.equal(resumed.batches.reused, 1);
  });
});
test("JSON split depth exhaustion is partial and a later run can recover the failed leaf", async () => {
  await fixture(async ({ directory, episode, run }) => {
    const logs = logsFor(["坏甲\n\n坏乙\n\n好甲\n\n好乙"]);
    let calls = 0;
    const result = await run(logs, async request => {
      calls++;
      const units = JSON.parse(request.prompt).SOURCE.sources.flatMap(source => source.units);
      if (units.some(unit => unit[3].startsWith("坏"))) {
        throw Object.assign(new Error("summary_response_json"), { code: "summary_response_json" });
      }
      return reply(request, { many: true });
    }, { maxUnitsPerBatch: 8, maxSplitDepth: 1 });
    assert.equal(result.status, "partial_summary");
    assert.equal(result.batches.completed, 1);
    assert.equal(result.batches.total, 2);
    assert.equal(calls, 5);
    const failed = result.batches.entries.find(entry => entry.status === "failed");
    assert.equal(failed.reason, "summary_response_json");
    assert.equal(failed.terminal, false);
    assert.match(fs.readFileSync(episode, "utf8"), /部分完成/);

    const resumedCalls = [];
    const resumed = await run(logs, async request => {
      resumedCalls.push(request.batchIndex); return reply(request, { many: true });
    }, { maxUnitsPerBatch: 8, maxSplitDepth: 1 });
    assert.equal(resumed.status, "valid_summary", resumed.reason);
    assert.equal(resumed.batches.reused, 1);
    assert.equal(resumed.batches.calls, 1);
    assert.deepEqual(resumedCalls, [0]);
    const job = JSON.parse(fs.readFileSync(path.join(path.dirname(directory), "checkpoint-summary-jobs",
      resumed.batches.job_id + ".json")));
    const recovered = job.entries.find(entry => entry.status === "complete"
      && entry.attempt_history?.some(attempt => attempt.reason === "summary_response_json"));
    assert.deepEqual(recovered.attempt_history.map(attempt => attempt.status), ["failed", "failed", "complete"]);
  });
});
test("later unexecuted batches recover after an earlier JSON retry exhausts this run's request budget", async () => {
  await fixture(async ({ directory, run }) => {
    const logs = logsFor(["甲", "乙", "丙"]), options = { maxUnitsPerBatch: 1, maxProviderCalls: 2 };
    const firstCalls = [];
    const partial = await run(logs, async request => {
      firstCalls.push(request.batchIndex);
      if (request.batchIndex === 1) throw Object.assign(new Error("summary_response_json"), {
        code: "summary_response_json", parseErrorType: "SyntaxError", parseErrorPosition: 2,
      });
      return reply(request);
    }, options);
    assert.equal(partial.status, "partial_summary");
    assert.equal(partial.batches.completed, 1);
    assert.deepEqual(firstCalls, [0, 1]);
    assert.ok(partial.batches.entries.filter(entry => entry.status === "failed").every(entry => !entry.terminal));
    const jobPath = path.join(path.dirname(directory), "checkpoint-summary-jobs", partial.batches.job_id + ".json");
    const legacyBudgetJob = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    for (const entry of legacyBudgetJob.entries) if (entry.status === "failed") entry.terminal = true;
    fs.writeFileSync(jobPath, JSON.stringify(legacyBudgetJob));

    const resumedCalls = [];
    const resumed = await run(logs, async request => {
      resumedCalls.push(request.batchIndex); return reply(request);
    }, options);
    assert.equal(resumed.status, "valid_summary", resumed.reason);
    assert.equal(resumed.batches.reused, 1);
    assert.equal(resumed.batches.calls, 2);
    assert.deepEqual(resumedCalls, [1, 2]);
    const job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    assert.deepEqual(job.entries[1].attempt_history.map(attempt => attempt.status), ["failed", "failed", "complete"]);
    assert.equal(job.entries[1].attempt_history[1].reason, "summary_request_budget");
    assert.deepEqual(job.entries[2].attempt_history.map(attempt => attempt.status), ["failed", "complete"]);
  });
});
test("one oversized paragraph splits at Unicode-safe original offsets with no content loss", () => {
  const logs = logsFor(["🙂文".repeat(5000)]);
  const plan = batching.planBatches(logs, DATE, { maxInputChars: 5000 });
  assert.ok(plan.batches.length > 1);
  const units = plan.input.sources[0].units;
  assert.equal(units.map(unit => unit.text).join(""), "🙂文".repeat(5000));
  for (const unit of units) {
    assert.ok(unit.text.isWellFormed());
    assert.equal(logs[0].text.slice(unit.start, unit.end), unit.text);
  }
  for (const batch of plan.batches) {
    assert.ok(batch.request.inputChars <= 5000);
    assert.equal(batch.request.inputChars, batch.request.system.length + batch.request.prompt.length);
  }
});
test("partial daily output exceeds one-batch output budget and resumes only the failed batch", async () => {
  await fixture(async ({ directory, episode, run }) => {
    const logs = logsFor(["甲".repeat(5000), "乙".repeat(5000), "丙".repeat(5000)]);
    const attempted = [];
    const partial = await run(logs, async request => {
      attempted.push(request.batchIndex);
      const response = reply(request, { text: "摘".repeat(12000) });
      if (request.batchIndex === 1) response.summary.items[0].evidence = ["not-in-this-batch"];
      return response;
    }, { maxInputChars: 9500 });
    assert.deepEqual(attempted, [0, 1, 2]);
    assert.equal(partial.status, "partial_summary", partial.reason);
    assert.equal(partial.batches.completed, 2); assert.equal(partial.batches.total, 3);
    const firstArchive = fs.readFileSync(path.join(directory, partial.archive_id + ".json"));
    const stored = archive.loadArchive(directory, partial.archive_id);
    assert.ok(stored.payload.body.length > 20000);
    assert.match(fs.readFileSync(episode, "utf8"), /部分完成/);
    assert.match(fs.readFileSync(episode, "utf8"), /本批未完成/);
    for (let index = 0; index < logs.length; index++) {
      assert.equal(derived.readDerivedSummary(partial.archive_id, {
        directory, sourceId: "s" + index }).record.text, logs[index].text);
    }
    const resumedCalls = [];
    const complete = await run(logs, async request => {
      resumedCalls.push(request.batchIndex); return reply(request, { text: "摘".repeat(12000) });
    }, { maxInputChars: 9500 });
    assert.equal(complete.status, "valid_summary", complete.reason);
    assert.deepEqual(resumedCalls, [1]); assert.equal(complete.batches.reused, 2);
    assert.equal(complete.source_snapshot_id, partial.source_snapshot_id);
    assert.equal(complete.previous_archive_id, partial.archive_id);
    assert.deepEqual(fs.readFileSync(path.join(directory, partial.archive_id + ".json")), firstArchive);
    assert.match(fs.readFileSync(episode, "utf8"), /批次完成：3\/3/);
    assert.ok(archive.loadArchive(directory, complete.archive_id).payload.body.length > 30000);
    const job = JSON.parse(fs.readFileSync(path.join(path.dirname(directory), "checkpoint-summary-jobs",
      complete.batches.job_id + ".json")));
    assert.equal(job.entries[1].attempt_history.length, 2);
    assert.equal(job.entries[1].attempt_history[0].reply.summary.items[0].evidence[0], "not-in-this-batch");
    const { createMemoryEngineGetExecute } = await import("../lib/tools/memory-engine-actions.js");
    const execute = createMemoryEngineGetExecute({ get: { memoryDir: path.dirname(directory),
      withCoreDb: () => { throw Error("no DB"); }, withEngineDb: () => { throw Error("no DB"); } } });
    const get = await execute("snapshot", { id: "checkpoint:" + complete.source_snapshot_id, source_id: "s1" });
    assert.equal(get.found, true); assert.equal(get.memory.kind, "raw_snapshot");
    assert.equal(get.memory.record.text, logs[1].text);
  });
});
test("256-unit and 256-item limits apply per batch; item 300 remains traceable", async () => {
  await fixture(async ({ directory, episode, run }) => {
    const logs = logsFor([Array.from({ length: 600 }, (_, index) => "段落" + index).join("\n\n")]);
    let calls = 0;
    const result = await run(logs, async request => { calls++; return reply(request, { many: true }); });
    assert.equal(result.status, "valid_summary", result.reason); assert.equal(calls, 3);
    const p = archive.loadArchive(directory, result.archive_id).payload;
    assert.equal(p.input.sources[0].units.length, 600);
    assert.equal(p.summary.items.length, 600);
    const read = derived.readDerivedSummary(result.archive_id, { directory, itemIndex: 300, purpose: "execution" });
    assert.equal(read.items[0].item_index, 300); assert.equal(read.original_records[0].record.text, logs[0].text);
    const locator = require("../lib/checkpoint/derived-summary-locator.cjs");
    const info = locator.inspectDerivedSnippet({ path: "memory/episodes/" + DATE + ".md",
      text: fs.readFileSync(episode, "utf8") });
    assert.equal(info.status, "unverified"); assert.ok(info.item_indexes.includes(300));
  });
});
test("cancellation keeps earlier progress and a subsequent run continues it", async () => {
  await fixture(async ({ root, run }) => {
    const logs = logsFor(["甲".repeat(5000), "乙".repeat(5000), "丙".repeat(5000)]);
    const controller = new AbortController();
    const first = await run(logs, async request => {
      if (request.batchIndex === 1) controller.abort();
      return reply(request);
    }, { maxInputChars: 9500, signal: controller.signal });
    assert.equal(first.reason, "derived_cancelled");
    assert.ok(first.source_snapshot_id);
    const jobPath = path.join(root, "checkpoint-summary-jobs",
      fs.readdirSync(path.join(root, "checkpoint-summary-jobs"))[0]);
    assert.equal(JSON.parse(fs.readFileSync(jobPath)).entries[0].status, "complete");
    const attempts = [];
    const second = await run(logs, async request => { attempts.push(request.batchIndex); return reply(request); },
      { maxInputChars: 9500 });
    assert.equal(second.status, "valid_summary", second.reason);
    assert.deepEqual(attempts, [1, 2]);
  });
});
test("heartbeat-only source units do not prevent useful batches", () => {
  const logs = logsFor(["HEARTBEAT_OK", "[OpenClaw heartbeat poll]", "保留这个决定。"]);
  const plan = batching.planBatches(logs, DATE);
  assert.deepEqual(plan.batches[0].source_ids, ["s2"]);
});
test("main reports partial publication as incomplete and exposes the snapshot and retry status", async t => {
  const previous = process.env.MEMORY_ENGINE_CHECKPOINT_SUMMARY_INPUT_CHARS;
  process.env.MEMORY_ENGINE_CHECKPOINT_SUMMARY_INPUT_CHARS = "9500";
  t.after(() => {
    if (previous === undefined) delete process.env.MEMORY_ENGINE_CHECKPOINT_SUMMARY_INPUT_CHARS;
    else process.env.MEMORY_ENGINE_CHECKPOINT_SUMMARY_INPUT_CHARS = previous;
  });
  await fixture(async () => {
    const logs = logsFor(["甲".repeat(5000), "乙".repeat(5000), "丙".repeat(5000)]);
    let fail = true;
    await withRuntime({
      flushCheckpointRawLog: () => ({ ok: true }), readCheckpointRawLogs: () => logs,
      syncCoreMemoryIndex: async ({ targetDate }) => ({
        ok: true, index_invocation: { status: "succeeded" },
        target_date_coverage: { status: "complete", target_date: targetDate,
          path: "memory/smart-add/" + targetDate + ".md", required_fingerprints: 1,
          matched_fingerprints: 1, missing_fingerprints: 0 },
      }),
      reconcileSessionFlushManagedState: () => ({ ok: true, target_date_input_complete: true, eligibleCoreRows: [] }),
      repairOrphanVectors: () => ({ lance_completion_state: "no_active_rows",
        lance_membership_complete: true, lance_vector_validation_complete: true }),
      resolveConfigConflicts: () => 0,
      derivedSummaryGenerator: async request => {
        if (fail && request.batchIndex === 1) throw Error("temporary");
        return reply(request);
      },
    }, async () => {
      const { main } = require("../bin/session-checkpoint");
      const first = await main(["--target-date", DATE]);
      assert.equal(first.ok, false); assert.equal(first.businessStatus.status, "partial_summary");
      assert.equal(first.businessStatus.business_complete, false);
      assert.equal(first.businessStatus.summary_batches.completed, 2);
      assert.ok(first.businessStatus.summary_source_snapshot_id);
      fail = false;
      const second = await main(["--target-date", DATE]);
      assert.equal(second.ok, true); assert.equal(second.businessStatus.business_complete, true);
      assert.equal(second.businessStatus.summary_batches.calls, 1);
      assert.equal(second.businessStatus.summary_batches.reused, 2);
    });
  });
});
test("input limit too small for even one character still leaves a readable raw snapshot", async () => {
  await fixture(async ({ directory, run }) => {
    const logs = logsFor(["保留原文"]);
    const result = await run(logs, async () => { throw Error("must not call"); }, { maxInputChars: 1 });
    assert.equal(result.reason, "comparison_input_budget");
    assert.equal(derived.readDerivedSummary(result.source_snapshot_id, { directory, sourceId: "s0" }).record.text, logs[0].text);
  });
});
