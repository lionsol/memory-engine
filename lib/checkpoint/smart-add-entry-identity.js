const { isAbsolute, relative, resolve, sep } = require("node:path");

const FINGERPRINT_LINE_RE = /^\s*<!--\s*smart-add-fingerprint:\s*[a-f0-9]{8,64}\s*-->\s*$/i;
const HEADING_LINE_RE = /^\s*##\s+(.+?)\s*$/;
const CATEGORY_LINE_RE = /^\s*Category:\s*/i;
const PROVENANCE_LINE_RE = /^\s*Provenance:\s*/i;

function parseCanonicalEntryHeader(lines, headingIndex) {
  let metadataIndex = headingIndex + 1;
  while (metadataIndex < lines.length && String(lines[metadataIndex] || "").trim() === "") {
    metadataIndex += 1;
  }

  const categoryLine = lines[metadataIndex];
  if (!CATEGORY_LINE_RE.test(categoryLine || "")) return null;
  const category = String(categoryLine.replace(CATEGORY_LINE_RE, "").split("|")[0] || "")
    .trim()
    .toLowerCase();

  metadataIndex += 1;
  while (metadataIndex < lines.length && String(lines[metadataIndex] || "").trim() === "") {
    metadataIndex += 1;
  }

  const provenanceLine = lines[metadataIndex];
  const provenance = PROVENANCE_LINE_RE.test(provenanceLine || "")
    ? String(provenanceLine.replace(PROVENANCE_LINE_RE, "") || "").trim().toLowerCase()
    : "unknown";

  return { category, provenance };
}

function parseCanonicalSmartAddBlocks(content) {
  const lines = String(content || "").replace(/\r\n/g, "\n").split("\n");
  const canonicalHeaders = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!HEADING_LINE_RE.test(lines[index])) continue;
    const heading = String(lines[index] || "").match(HEADING_LINE_RE);
    const metadata = parseCanonicalEntryHeader(lines, index);
    if (!heading || !metadata) continue;
    canonicalHeaders.push({ headingIndex: index, heading, ...metadata });
  }

  return canonicalHeaders.map((header, position) => {
    const { headingIndex } = header;
    const previousLine = headingIndex > 0 ? lines[headingIndex - 1] : "";
    const startIndex = FINGERPRINT_LINE_RE.test(previousLine) ? headingIndex - 1 : headingIndex;
    const nextHeadingIndex = position + 1 < canonicalHeaders.length
      ? canonicalHeaders[position + 1].headingIndex
      : lines.length;
    const nextPreviousLine = nextHeadingIndex > 0 ? lines[nextHeadingIndex - 1] : "";
    const nextStartIndex = FINGERPRINT_LINE_RE.test(nextPreviousLine)
      ? nextHeadingIndex - 1
      : nextHeadingIndex;
    const blockLines = lines.slice(startIndex, nextStartIndex);
    return {
      entryId: header.heading[1].trim(),
      category: header.category,
      provenance: header.provenance,
      startLine: startIndex + 1,
      endLine: nextStartIndex,
      raw: blockLines.join("\n").trim(),
    };
  });
}


// Replay OpenClaw 2026.7.1-2's default Markdown boundaries only on an
// exact-span miss. Preserve real newlines and require the entire emitted row.
function estimatedChars(text) {
  const wide = text.match(/[\u2E80-\uA4FF\uAC00-\uD7AF\uF900-\uFAFF\uFF01-\uFF60\uFFE0-\uFFE6\u{20000}-\u{2FA1F}]/gu);
  return wide ? wide.reduce((total, ch) => total + 4 - ch.length, text.length) : text.length;
}

function* splitLine(line, width, fine = false) {
  if (!line.length) yield "";
  for (let offset = 0; offset < line.length;) {
    let end = Math.min(offset + width, line.length);
    if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1])) {
      // chunkMarkdown extends fine slices, while truncateUtf16Safe shortens coarse ones.
      if (fine) end++;
      else if (/[\uDC00-\uDFFF]/.test(line[end])) end--;
    }
    yield line.slice(offset, end);
    offset = end;
  }
}

function replaySplitSpans(source) {
  // Pinned to the verified main-agent chunkMarkdown profile (tokens, overlap).
  const tokens = 400, limit = tokens * 4, overlap = 80 * 4;
  const spans = new Set();
  let parts = [], size = 0;
  function flush() {
    if (!parts.some(part => part.split)) return;
    spans.add(JSON.stringify([parts[0].line, parts.at(-1).line, parts.map(p => p.text).join("\n")]));
  }
  for (const [index, line] of source.split("\n").entries()) {
    for (const coarse of splitLine(line, limit)) {
      const fine = estimatedChars(coarse) > limit;
      for (const text of fine ? splitLine(coarse, tokens, true) : [coarse]) {
        const cost = estimatedChars(text) + 1;
        if (parts.length && size + cost > limit) {
          flush();
          let keep = parts.length;
          size = 0;
          while (keep && size < overlap) size += parts[--keep].cost;
          parts = parts.slice(keep);
        }
        parts.push({ line: index + 1, text, cost, split: text !== line });
        size += cost;
      }
    }
  }
  flush();
  return spans;
}

function resolveMultiEntrySessionFlush(row, source, cache = {}) {
  const start = parseLineNumber(row.start_line), end = parseLineNumber(row.end_line);
  if (start === null || end === null || start > end || typeof row.text !== "string") return null;
  const lines = String(source).replace(/\r\n/g, "\n").split("\n");
  if (end > lines.length) return null;
  if (row.text.trim() !== lines.slice(start - 1, end).join("\n").trim()) {
    if (cache.splitSource !== source) {
      cache.splitSpans = replaySplitSpans(String(source));
      cache.splitSource = source;
    }
    if (!cache.splitSpans.has(JSON.stringify([start, end, row.text]))) return null;
  }
  const blocks = parseCanonicalSmartAddBlocks(source);
  const overlapping = blocks.filter(block => block.startLine <= end && block.endLine >= start);
  if (overlapping.length < 2 || overlapping.some(block => block.category !== "raw_log" || block.provenance !== "session_flush")) return null;
  const first = overlapping[0], last = overlapping[overlapping.length - 1];
  const preamble = lines.slice(0, first.startLine - 1).join("\n").trim();
  if (start < first.startLine && (first !== blocks[0] || preamble !== "# Smart Added Memory")) return null;
  if (end > last.endLine) return null;
  const ids = overlapping.map(block => block.entryId);
  return new Set(ids).size === ids.length ? ids : null;
}

function resolveSourcePath(workspaceDir, sourcePath) {
  const normalizedPath = String(sourcePath || "");
  if (!normalizedPath || isAbsolute(normalizedPath) || normalizedPath.includes("\\")) return null;
  const workspaceRoot = resolve(String(workspaceDir || ""));
  const candidate = resolve(workspaceRoot, normalizedPath);
  const relativePath = relative(workspaceRoot, candidate);
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    return null;
  }
  return candidate;
}

function parseLineNumber(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 ? number : null;
}

module.exports = {
  resolveMultiEntrySessionFlush,
  parseCanonicalSmartAddBlocks,
  parseLineNumber,
  resolveSourcePath,
};
