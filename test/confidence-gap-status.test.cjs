"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const Database = require("better-sqlite3");
const { collectConfidenceGaps } = require("../lib/confidence-gap-status.cjs");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "confidence-gaps-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const memoryDir = path.join(root, "custom-memory"), episodesDir = path.join(root, "custom-episodes");
  fs.mkdirSync(episodesDir, { recursive: true });
  fs.mkdirSync(path.join(memoryDir, "smart-add"), { recursive: true });
  const file = path.join(root, "core.sqlite"), db = new Database(file);
  db.exec("CREATE TABLE chunks(id TEXT PRIMARY KEY,path TEXT,text TEXT,start_line INTEGER,end_line INTEGER)");
  t.after(() => db.close());
  const rows = { coreRows: [], confidenceRows: [] };
  const add = (id, family, name, source, text = source) => {
    const relative = "memory/" + family + "/" + name;
    fs.writeFileSync(path.join(family === "episodes" ? episodesDir : path.join(memoryDir, family), name), source);
    db.prepare("INSERT INTO chunks VALUES(?,?,?,?,?)").run(id, relative, text, 1, source.split("\n").length);
    rows.coreRows.push({ id, path: relative });
  };
  return { db, file, rows, add, paths: { memoryDir, episodesDir } };
}

test("gap reasons reconcile totals and preserve files and DB bytes", t => {
  const f = fixture(t);
  const doc = body => "# Episode\n\ncategory: episodic\n\n" + body;
  f.add("incomplete", "episodes", "2026-08-21.md", doc("⚠️ **数据不完整 — 当日无有效对话记录**"));
  f.add("timeout", "episodes", "2026-08-22.md", doc("⚠️ llm超时 — 当日日志未处理"));
  f.add("legacy", "episodes", "2026-08-23.md", doc("历史摘要"));
  f.add("quoted", "episodes", "2026-08-24.md", doc("正常摘要\n⚠️ **数据不完整 — 被引用的旧文本**"));
  f.add("empty", "episodes", "2026-08-25.md", "# Episode\n\nstatus: empty\nsource_type: checkpoint_empty\n\n无记录");
  f.add("backup", "episodes", "2026-08-25.md.bak", doc("备份"));
  f.add("mixed", "smart-add", "2026-08-26.md",
    "# Smart Added Memory\n\n## first\nCategory: temporary\nProvenance: agent_smart_add\n\na\n\n## second\nCategory: raw_log\nProvenance: session_flush\n\nb");
  f.add("tracked", "episodes", "2026-08-27.md", doc("已补齐"));
  f.rows.confidenceRows.push({ chunk_id: "tracked" }, { chunk_id: "historical-orphan" });
  f.rows.coreRows.push({ id: "outside", path: "memory/2026-08-21.md" });
  const before = fs.readFileSync(f.file);
  const result = collectConfidenceGaps(f.db, f.rows, f.paths);
  assert.equal(result.confidence_gap_lifecycle_total, 7);
  assert.equal(result.confidence_gap_episode_incomplete, 1);
  assert.equal(result.confidence_gap_episode_timeout, 1);
  assert.equal(result.confidence_gap_episode_empty, 1);
  assert.equal(result.confidence_gap_episode_no_published_projection, 2);
  assert.equal(result.confidence_gap_episode_noncanonical_path, 1);
  assert.equal(result.confidence_gap_smart_add_mixed_source, 1);
  assert.equal(Object.entries(result).filter(([key]) => key !== "confidence_gap_lifecycle_total")
    .reduce((sum, [, count]) => sum + count, 0), 7);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(collectConfidenceGaps(f.db, f.rows, f.paths), result);
});

test("missing sources, mismatched chunks and unavailable details stay explicit", t => {
  const f = fixture(t);
  f.add("stale", "smart-add", "2026-09-01.md", "current", "old");
  f.rows.coreRows.push({ id: "missing", path: "memory/episodes/2026-09-02.md" });
  const result = collectConfidenceGaps(f.db, f.rows, f.paths);
  assert.equal(result.confidence_gap_source_chunk_mismatch, 1);
  assert.equal(result.confidence_gap_source_unavailable, 1);
  assert.equal(collectConfidenceGaps(f.db, f.rows).confidence_gap_details_unavailable, 2);
});
