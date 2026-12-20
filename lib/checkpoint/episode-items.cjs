"use strict";
const PREFIX = /^- \[checkpoint-derived:v1 archive=([a-f0-9]{64}) item=([0-9]+)\] /;
function episodeDate(value) {
  if (typeof value !== "string") return null;
  return value.replace(/\\/g, "/").match(/^memory\/episodes\/(\d{4}-\d{2}-\d{2})\.md$/)?.[1] || null;
}

// A physical line is the unit emitted by renderDerivedItemLines. Never join
// adjacent items or reconstruct partial lines from another chunk.
function episodeItems(path, text) {
  if (!episodeDate(path) || !text.includes("checkpoint-derived:v1")) return null;
  const entries = [];
  const seen = new Set();
  let start = 0;
  for (const line of text.split("\n")) {
    const match = PREFIX.exec(line);
    if (match) {
      const index = Number(match[2]);
      const body = line.slice(match[0].length).trimEnd();
      const key = match[1] + ":" + index;
      if (seen.has(key) || !Number.isSafeInteger(index) || String(index) !== match[2]) return [];
      seen.add(key);
      if (body && !body.includes("checkpoint-derived:v1")) {
        entries.push({ lineStart: start, key, archive: match[1], index, body, start: start + match[0].length });
      }
    }
    start += line.length + 1;
  }
  return entries;
}

module.exports = { PREFIX, episodeDate, episodeItems };
