import test from "node:test";
import assert from "node:assert/strict";
import markers from "../lib/checkpoint/episode-items.cjs";

test("isolate checkpoint lines and reject duplicate locators", () => {
  const prefix = "- [checkpoint-derived:v1 archive=" + "a".repeat(64) + " item=8] ";
  const path = "memory/episodes/2026-11-30.md";
  const text = "partial\r\n" + prefix + "first 😃\r\n" + prefix.replace("=8]", "=9]") + "second";
  const items = markers.episodeItems(path, text);
  assert.deepEqual(items.map(x => x.body), ["first 😃", "second"]);
  assert.equal(text.slice(items[1].start), "second");
  assert.equal(markers.episodeItems("notes.md", text), null);
  assert.deepEqual(markers.episodeItems(path, text + "\n" + prefix + "duplicate"), []);
  assert.deepEqual(markers.episodeItems(path, "fake " + prefix), []);
});
